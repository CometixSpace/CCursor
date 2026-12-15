import { createHash } from 'crypto';
import { create, toBinary } from '@bufbuild/protobuf';
import { ConversationSummaryArchiveSchema } from '../../gen/agent_v1_pb';
import { cacheBlob } from './blobStore';
import { encodeBlob } from './blob';
import {
    COMPACTION_CONTINUATION_TEXT,
    COMPACTION_LONG_BODY_KEEP_TAIL,
    COMPACTION_LONG_BODY_THRESHOLD,
    COMPACTION_MEDIUM_BODY_KEEP_TAIL,
    COMPACTION_MEDIUM_BODY_THRESHOLD,
    COMPACTION_SUMMARY_PREFIX,
    COMPACTION_TAIL_BUDGET_RATIO,
    IMAGE_BLOCK_ESTIMATED_TOKENS,
} from './constants';
import type { LLMMessage } from '../llm/types';
import type { HistoryEntry } from './historyManager';
import { isPreambleUserMessage, isSummaryBlobMessage } from './historyManager';

export interface CompactionPlan {
    leading: HistoryEntry[];
    summarizeEntries: HistoryEntry[];
    keepTail: HistoryEntry[];
    /**
     * Entries actually removed from history and replaced by the summary.
     * Excludes a user instruction that is pinned into `keepTail` while still
     * retained in `summarizeEntries` for summary context.
     */
    replacedEntries: HistoryEntry[];
}

export interface CompactionPlanOptions {
    maxTokens?: number;
}

export interface CompactionArtifacts {
    summaryText: string;
    summaryBlobId: string;
    summaryBlobData: string;
    continuationBlobId?: string;
    continuationBlobData?: string;
    archiveBlobs: Array<{ blobId: string; blobData: string; blobDataRaw?: Uint8Array }>;
    nextRootBlobIds: string[];
    nextSummaryArchiveIds: string[];
}

/**
 * 被摘要吞掉的 MCP schema 占位符。
 *
 * GetDynamicTools 返回的是工具 schema —— 事实性数据,不是对话历史。
 * 把它原样喂给摘要器有两个害处:
 *   1. 单次 namespace 查询约 6k tokens,白白撑大 summary prompt
 *   2. 摘要成自然语言后 schema 精度丢失,而 LLM 会"记得"自己查过这些工具,
 *      于是拿着编造的参数去调 CallDynamicTool
 *
 * 好在 <dynamic_tools> 段在 system prompt 里,compaction 的 leading 会完整保留 ——
 * namespace 清单不丢,只丢 schema。所以这里显式告诉后续轮次"重查一次"即可。
 */
const DYNAMIC_TOOLS_SCHEMA_PLACEHOLDER
    = '<tool schemas omitted from summary — call GetDynamicTools again before using these tools>';

function formatToolResultForSummary(toolName: string | undefined, content: string): string {
    if (toolName === 'GetDynamicTools')
        return `[tool result] GetDynamicTools: ${DYNAMIC_TOOLS_SCHEMA_PLACEHOLDER}`;
    return `[tool result] ${toolName ?? ''}: ${content.trim()}`;
}

export function formatMessageForSummary(message: LLMMessage): string {
    const lines: string[] = [];

    if (typeof message.content === 'string') {
        const text = message.content.trim();
        // OpenAI/Gemini 形态: 工具结果是 role='tool' 的字符串消息。
        // 只拦 GetDynamicTools,其余保持原有输出格式不动。
        if (message.role === 'tool' && message.toolName === 'GetDynamicTools')
            lines.push(formatToolResultForSummary(message.toolName, text));
        else if (text)
            lines.push(text);
    } else {
        for (const block of message.content) {
            switch (block.type) {
                case 'text':
                    if (block.text.trim()) lines.push(block.text.trim());
                    break;
                case 'thinking':
                    if (block.text.trim()) lines.push(`[thinking] ${block.text.trim()}`);
                    break;
                case 'tool_use':
                    lines.push(`[tool call] ${block.name} ${JSON.stringify(block.input)}`);
                    break;
                case 'tool_result':
                    // Anthropic 形态: 工具结果是 user 消息里的 content block
                    lines.push(formatToolResultForSummary(block.toolName ?? block.toolUseId, block.content));
                    break;
            }
        }
    }

    const text = lines.join('\n').trim();
    return text ? `${message.role}:\n${text}` : '';
}

export function estimateTextTokens(text: string): number {
    if (!text) return 0;
    // Count in quarter-tokens to avoid floating-point drift:
    //   CJK / fullwidth / surrogate code units (>= 0x2E80) -> 1.0 token (4 units)
    //   Other non-ASCII (Cyrillic, Arabic, Indic, Thai, ...) -> 0.5 token (2 units)
    //   ASCII (< 0x80) -> 0.25 token (1 unit)
    let quarterTokens = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 0x2E80) {
            quarterTokens += 4;
        } else if (code >= 0x80) {
            quarterTokens += 2;
        } else {
            quarterTokens += 1;
        }
    }
    return Math.max(1, Math.ceil(quarterTokens / 4));
}

export function estimateMessageTokens(message: LLMMessage | { role: string; content: string }): number {
    if (typeof message.content === 'string') {
        return estimateTextTokens(message.content);
    }
    let tokens = 0;
    for (const block of message.content) {
        switch (block.type) {
            case 'text':
            case 'thinking':
                tokens += estimateTextTokens(block.text);
                break;
            case 'image':
                tokens += IMAGE_BLOCK_ESTIMATED_TOKENS;
                break;
            case 'tool_use':
                tokens += estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.input));
                break;
            case 'tool_result':
                // Count real tool_result payload directly (do NOT shrink GetDynamicTools via formatToolResultForSummary)
                tokens += estimateTextTokens(block.toolName ?? '') + estimateTextTokens(block.content);
                break;
        }
    }
    return tokens;
}

export function estimateMessagesTokens(messages: Array<LLMMessage | { role: string; content: string }>): number {
    let total = 0;
    for (const message of messages) {
        total += estimateMessageTokens(message);
    }
    return total;
}

export function estimateEntriesTokens(entries: HistoryEntry[]): number {
    let total = 0;
    for (const entry of entries) {
        total += estimateMessageTokens(entry.message);
    }
    return total;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object';
}

function isSyntheticToolResultText(text: string): boolean {
    const trimmed = text.trim();
    return trimmed.startsWith('[Prior tool result:') || trimmed.startsWith('[previous tool result');
}

export function isSummaryEntry(entry: HistoryEntry): boolean {
    if (isSummaryBlobMessage(entry.raw)) return true;
    const { message } = entry;
    if (message.role !== 'assistant') return false;
    if (typeof message.content === 'string') {
        return message.content.startsWith(COMPACTION_SUMMARY_PREFIX);
    }
    return message.content.length === 1
        && message.content[0].type === 'text'
        && message.content[0].text.startsWith(COMPACTION_SUMMARY_PREFIX);
}

export function isCompactionContinuationEntry(entry: HistoryEntry): boolean {
    const providerOptions = entry.raw.providerOptions;
    if (isRecord(providerOptions) && isRecord(providerOptions.cursor) && providerOptions.cursor.isCompactionContinuation === true) {
        return true;
    }
    const { message } = entry;
    if (message.role !== 'user') return false;
    if (typeof message.content === 'string') {
        return message.content === COMPACTION_CONTINUATION_TEXT;
    }
    return message.content.length === 1
        && message.content[0].type === 'text'
        && message.content[0].text === COMPACTION_CONTINUATION_TEXT;
}

export function isImageOnlyUserEntry(entry: HistoryEntry): boolean {
    const { message } = entry;
    if (message.role !== 'user' || typeof message.content === 'string') {
        return false;
    }
    return message.content.length > 0 && message.content.every(block => block.type === 'image');
}

export function isUserInstruction(entry: HistoryEntry): boolean {
    const { message } = entry;
    if (message.role !== 'user') return false;
    if (isCompactionContinuationEntry(entry)) return false;
    if (typeof message.content === 'string') {
        const trimmed = message.content.trim();
        return trimmed.length > 0 && !isSyntheticToolResultText(trimmed);
    }
    if (message.content.some(block => block.type === 'tool_result')) {
        return false;
    }
    return message.content.some(
        block => block.type === 'text'
            && block.text.trim().length > 0
            && !isSyntheticToolResultText(block.text),
    );
}

/**
 * Given the start index of an atomic execution unit in `body`, return the start index
 * of the next unit.
 *
 * An atomic execution unit consists of:
 *   1. One leading non-tool message (user, plain assistant, or assistant with tool_use)
 *   2. All immediately following `role === 'tool'` messages
 *   3. Any immediately following image-only `user` messages (injected by Read tool results)
 *      attached to that tool round.
 */
function nextExecutionUnitStart(body: HistoryEntry[], startIndex: number): number {
    if (startIndex >= body.length) return body.length;
    let i = startIndex + 1;
    let sawTool = body[startIndex].message.role === 'tool';
    while (i < body.length && body[i].message.role === 'tool') {
        sawTool = true;
        i++;
    }
    if (sawTool) {
        while (i < body.length && isImageOnlyUserEntry(body[i])) {
            i++;
        }
    }
    return i;
}

function fitTailToBudget(
    body: HistoryEntry[],
    initialSummarizeCount: number,
    entryTokens: number[],
    tailBudget: number,
): number {
    if (tailBudget <= 0 || initialSummarizeCount >= body.length) {
        return initialSummarizeCount;
    }

    // O(N) suffix sum: suffixTokens[i] = sum(entryTokens[i..body.length-1])
    const suffixTokens = new Array<number>(body.length + 1);
    suffixTokens[body.length] = 0;
    for (let i = body.length - 1; i >= 0; i--) {
        suffixTokens[i] = suffixTokens[i + 1] + entryTokens[i];
    }

    let summarizeCount = initialSummarizeCount;
    while (summarizeCount < body.length && suffixTokens[summarizeCount] > tailBudget) {
        const nextStart = nextExecutionUnitStart(body, summarizeCount);
        // Always keep at least the final complete execution unit.
        if (nextStart >= body.length) {
            break;
        }
        summarizeCount = nextStart;
    }

    return summarizeCount;
}

export function planCompaction(entries: HistoryEntry[], options?: CompactionPlanOptions): CompactionPlan {
    const leading: HistoryEntry[] = [];
    let index = 0;

    if (entries[index]?.message.role === 'system') {
        leading.push(entries[index]);
        index += 1;
    }
    if (entries[index] && isPreambleUserMessage(entries[index].message)) {
        leading.push(entries[index]);
        index += 1;
    }

    const body = entries.slice(index);
    let keepTailCount = body.length > COMPACTION_LONG_BODY_THRESHOLD
        ? COMPACTION_LONG_BODY_KEEP_TAIL
        : body.length > COMPACTION_MEDIUM_BODY_THRESHOLD
            ? COMPACTION_MEDIUM_BODY_KEEP_TAIL
            : 0;
    let summarizeCount = Math.max(0, body.length - keepTailCount);

    if (summarizeCount === 0 && body.length > COMPACTION_MEDIUM_BODY_THRESHOLD) {
        keepTailCount = COMPACTION_MEDIUM_BODY_KEEP_TAIL;
        summarizeCount = Math.max(0, body.length - keepTailCount);
    }

    // Tool-pair boundary integrity:
    // keepTail must NOT start on a `role === 'tool'` message (whose matching assistant(tool_use)
    // is in summarizeEntries) or on a run of Read-injected image-only user messages attached to
    // a preceding tool result (symmetric with `nextExecutionUnitStart`). Note that starting
    // keepTail on assistant(tool_use) is SAFE because all its tool results follow it inside keepTail.
    while (summarizeCount > 0) {
        const first = body[summarizeCount];
        if (!first) break;
        if (first.message.role === 'tool') {
            summarizeCount--;
            continue;
        }
        if (isImageOnlyUserEntry(first)) {
            let prev = summarizeCount - 1;
            while (prev >= 0 && isImageOnlyUserEntry(body[prev])) {
                prev--;
            }
            if (prev >= 0 && body[prev].message.role === 'tool') {
                summarizeCount = prev;
                continue;
            }
        }
        break;
    }

    const tailBudget = options?.maxTokens && options.maxTokens > 0
        ? Math.floor(options.maxTokens * COMPACTION_TAIL_BUDGET_RATIO)
        : undefined;
    const entryTokens = body.map(entry => estimateMessageTokens(entry.message));

    if (tailBudget !== undefined && summarizeCount < body.length) {
        summarizeCount = fitTailToBudget(body, summarizeCount, entryTokens, tailBudget);
    }

    // Move any stale compaction continuation entry at the head of keepTail back to
    // summarizeEntries so outdated continuation scaffolding does not linger in keepTail.
    while (summarizeCount < body.length - 1 && isCompactionContinuationEntry(body[summarizeCount])) {
        summarizeCount++;
    }

    let summarizeEntries = body.slice(0, summarizeCount);
    let keepTail = body.slice(summarizeCount);
    let pinnedUserIndex = -1;

    // Pin the latest user instruction into keepTail when keepTail has no real user instruction
    // (common in long tool chains) and keepTail[0] is not already a user message (preventing
    // consecutive user turns on Gemini/Anthropic), while keeping total keepTail within tailBudget.
    if (
        keepTail.length > 0
        && keepTail[0].message.role !== 'user'
        && !keepTail.some(isUserInstruction)
    ) {
        for (let i = summarizeCount - 1; i >= 0; i--) {
            if (!isUserInstruction(body[i])) continue;
            const userTokens = entryTokens[i];
            if (tailBudget === undefined) {
                keepTail = [body[i], ...keepTail];
                pinnedUserIndex = i;
            } else if (userTokens <= tailBudget) {
                let keepTailTokens = 0;
                for (let k = summarizeCount; k < body.length; k++) {
                    keepTailTokens += entryTokens[k];
                }
                if (userTokens + keepTailTokens <= tailBudget) {
                    keepTail = [body[i], ...keepTail];
                    pinnedUserIndex = i;
                } else {
                    // Try to free space from the front of keepTail by whole atomic execution units
                    // while always preserving at least the final execution unit.
                    let candidateStart = summarizeCount;
                    let candidateTailTokens = keepTailTokens;
                    while (candidateStart < body.length && userTokens + candidateTailTokens > tailBudget) {
                        const nextStart = nextExecutionUnitStart(body, candidateStart);
                        if (nextStart >= body.length) {
                            break;
                        }
                        for (let k = candidateStart; k < nextStart; k++) {
                            candidateTailTokens -= entryTokens[k];
                        }
                        candidateStart = nextStart;
                    }
                    while (candidateStart < body.length - 1 && isCompactionContinuationEntry(body[candidateStart])) {
                        candidateTailTokens -= entryTokens[candidateStart];
                        candidateStart++;
                    }
                    if (
                        userTokens + candidateTailTokens <= tailBudget
                        && body[candidateStart].message.role !== 'user'
                        && !body.slice(candidateStart).some(isUserInstruction)
                    ) {
                        summarizeCount = candidateStart;
                        summarizeEntries = body.slice(0, summarizeCount);
                        keepTail = [body[i], ...body.slice(summarizeCount)];
                        pinnedUserIndex = i;
                    }
                }
            }
            break;
        }
    }

    const replacedEntries = pinnedUserIndex >= 0
        ? summarizeEntries.filter((_, i) => i !== pinnedUserIndex)
        : summarizeEntries;

    // Skip meaningless compaction when nothing real would be replaced (e.g. only old summaries).
    if (
        replacedEntries.length === 0
        || replacedEntries.every(entry => isSummaryEntry(entry) || isCompactionContinuationEntry(entry))
    ) {
        return {
            leading,
            summarizeEntries: [],
            keepTail: body,
            replacedEntries: [],
        };
    }

    return {
        leading,
        summarizeEntries,
        keepTail,
        replacedEntries,
    };
}

function encodeBinaryBlob(bytes: Uint8Array): { blobId: string; blobData: string; blobDataRaw: Uint8Array } {
    const blobData = Buffer.from(bytes).toString('base64');
    const blobId = createHash('sha256').update(blobData).digest('base64');
    return { blobId, blobData, blobDataRaw: bytes };
}

export function createCompactionArtifacts(params: {
    plan: CompactionPlan;
    summaryText: string;
    previousSummaryArchiveIds: string[];
}): CompactionArtifacts {
    const summaryBlob = encodeBlob({
        role: 'assistant',
        content: `${COMPACTION_SUMMARY_PREFIX}${params.summaryText}`,
        providerOptions: { cursor: { isSummary: true } },
    });
    cacheBlob(summaryBlob.blobId, summaryBlob.blobData);

    // Avoid consecutive assistant messages (summary -> assistant keepTail[0]), which violates
    // strict role alternation on Gemini and Anthropic (and avoids merging text before thinking).
    const needsContinuation = params.plan.keepTail.length > 0
        && params.plan.keepTail[0].message.role === 'assistant';
    let continuationBlob: { blobId: string; blobData: string } | undefined;
    if (needsContinuation) {
        continuationBlob = encodeBlob({
            role: 'user',
            content: COMPACTION_CONTINUATION_TEXT,
            providerOptions: { cursor: { isCompactionContinuation: true } },
        });
        cacheBlob(continuationBlob.blobId, continuationBlob.blobData);
    }

    const replacedEntries = params.plan.replacedEntries ?? params.plan.summarizeEntries;
    const archiveSourceBlobIds = replacedEntries
        .filter(entry => !isSummaryEntry(entry) && !isCompactionContinuationEntry(entry))
        .map(entry => entry.blobId);

    const archiveBlobs: Array<{ blobId: string; blobData: string; blobDataRaw?: Uint8Array }> = [];
    let nextSummaryArchiveIds = [...params.previousSummaryArchiveIds];
    if (archiveSourceBlobIds.length > 0) {
        const encoder = new TextEncoder();
        const archiveMessage = create(ConversationSummaryArchiveSchema, {
            summarizedMessages: archiveSourceBlobIds.map(blobId => encoder.encode(blobId)),
            summary: params.summaryText,
            windowTail: params.plan.keepTail.length + (continuationBlob ? 1 : 0),
            summaryMessage: encoder.encode(summaryBlob.blobId),
        });
        const archiveBlob = encodeBinaryBlob(toBinary(ConversationSummaryArchiveSchema, archiveMessage));
        cacheBlob(archiveBlob.blobId, archiveBlob.blobData);
        archiveBlobs.push(archiveBlob);
        nextSummaryArchiveIds = [...nextSummaryArchiveIds, archiveBlob.blobId];
    }

    return {
        summaryText: params.summaryText,
        summaryBlobId: summaryBlob.blobId,
        summaryBlobData: summaryBlob.blobData,
        ...(continuationBlob
            ? {
                continuationBlobId: continuationBlob.blobId,
                continuationBlobData: continuationBlob.blobData,
            }
            : {}),
        archiveBlobs,
        nextRootBlobIds: [
            ...params.plan.leading.map(entry => entry.blobId),
            summaryBlob.blobId,
            ...(continuationBlob ? [continuationBlob.blobId] : []),
            ...params.plan.keepTail.map(entry => entry.blobId),
        ],
        nextSummaryArchiveIds,
    };
}
