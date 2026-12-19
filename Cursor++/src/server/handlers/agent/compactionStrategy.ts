import { createHash } from 'crypto';
import { create, toBinary } from '@bufbuild/protobuf';
import { ConversationSummaryArchiveSchema } from '../../gen/agent_v1_pb';
import { cacheBlob } from './blobStore';
import { encodeBlob } from './blob';
import { blobIdToWire } from './blobIdWire';
import type { LLMMessage } from '../llm/types';
import type { HistoryEntry } from './historyManager';
import { isSummaryBlobMessage } from './historyManager';

export interface CompactionPlan {
    /** 摘要后原样留在最前面的上下文: [system, user_info 前言] */
    leading: HistoryEntry[];
    /** 交给摘要的消息 (官方 messagesToSummarize) */
    summarizeEntries: HistoryEntry[];
    /**
     * 摘要后原样保留的尾窗 (官方 preservedTailMessages)。
     * 非空时首条是最后一条用户请求, 它同时也在 summarizeEntries 里。
     */
    keepTail: HistoryEntry[];
    /** 尾窗放在摘要之前: 全量摘要后只留下最后一条请求、且那一轮还没结束时 */
    tailBeforeSummary: boolean;
    /** ConversationSummaryArchive.windowTail: 参与切分的消息里没进摘要的条数 */
    windowTail: number;
}

export interface CompactionPlanOptions {
    /** 手动 /summarize (官方 summarizeActionMode 默认 "full"): 全部进摘要, 不留尾窗 */
    fullSummarization?: boolean;
    /** 尾窗估算达到窗口大小时改为全量摘要; 不给则不做这项检查 */
    contextWindowTokens?: number;
}

export interface CompactionArtifacts {
    summaryText: string;
    summaryBlobId: string;
    summaryBlobData: string;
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
    return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateMessagesTokens(messages: Array<LLMMessage | { role: string; content: string }>): number {
    return messages.reduce((sum, message) => sum + estimateTextTokens(typeof message.content === 'string' ? message.content : formatMessageForSummary(message as LLMMessage)), 0);
}

const USER_INFO_TAG_REGEX = /<user_info>[\s\S]*<\/user_info>/;
const SYSTEM_REMINDER_OPEN = '<system_reminder>';
const SYSTEM_REMINDER_CLOSE = '</system_reminder>';
const SYSTEM_REMINDER_ONLY_RE = /^\s*(?:<system_reminder>(?:(?!<\/system_reminder>)[\s\S])*<\/system_reminder>\s*)+$/;

/** 尾窗估算 (官方 estimateTokenCount, includeNonTextContent): 2.5 字符/token, 每条消息另加 25 字符, 工具调用/结果各加 50 */
const ESTIMATE_CHARS_PER_TOKEN = 2.5;
const ESTIMATE_MESSAGE_OVERHEAD_CHARS = 25;
const ESTIMATE_TOOL_CALL_OVERHEAD_CHARS = 50;

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
    for (let i = items.length - 1; i >= 0; i--) {
        if (predicate(items[i]))
            return i;
    }
    return -1;
}

function hasToolUse(message: LLMMessage): boolean {
    if (typeof message.content === 'string') return false;
    return message.content.some(b => b.type === 'tool_use');
}

/** 只由 text 块组成时返回拼接后的文本, 否则 undefined */
function textOnlyContent(message: LLMMessage): string | undefined {
    if (typeof message.content === 'string')
        return message.content;
    let text = '';
    for (const block of message.content) {
        if (block.type !== 'text')
            return undefined;
        text += block.text;
    }
    return text;
}

function isEmptyAssistantMessage(message: LLMMessage): boolean {
    return message.role === 'assistant' && message.content.length === 0;
}

function hasUserInfoTag(message: LLMMessage): boolean {
    const text = typeof message.content === 'string'
        ? message.content
        : message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    return USER_INFO_TAG_REGEX.test(text);
}

/** 整条消息只有 <system_reminder> 段 (运行中注入的提醒), 不算用户请求 */
function isInjectedReminderMessage(message: LLMMessage): boolean {
    if (message.role !== 'user')
        return false;
    const text = textOnlyContent(message);
    if (text === undefined)
        return false;
    const trimmed = text.trim();
    return trimmed.startsWith(SYSTEM_REMINDER_OPEN) && trimmed.endsWith(SYSTEM_REMINDER_CLOSE) && SYSTEM_REMINDER_ONLY_RE.test(trimmed);
}

/** 用户请求: user 消息, 且不是摘要载体、不是注入的提醒 */
function isRequestEntry(entry: HistoryEntry): boolean {
    return entry.message.role === 'user' && !isSummaryBlobMessage(entry.raw) && !isInjectedReminderMessage(entry.message);
}

/** 请求之后的这一轮是否还没结束: 最后一条 (忽略注入的提醒) 不是 assistant, 或者是还在调工具的 assistant */
function isTurnUnfinished(entriesAfterRequest: HistoryEntry[]): boolean {
    const lastIndex = findLastIndex(entriesAfterRequest, entry => !isInjectedReminderMessage(entry.message));
    if (lastIndex < 0)
        return false;
    const last = entriesAfterRequest[lastIndex].message;
    return last.role !== 'assistant' || hasToolUse(last);
}

function estimateTailTokens(entries: HistoryEntry[]): number {
    let totalChars = 0;
    for (const { message } of entries) {
        if (typeof message.content === 'string') {
            totalChars += message.content.length;
            // OpenAI/Gemini 形态的工具结果是字符串内容的 tool 消息; 官方形态里它是 tool-result 块
            if (message.role === 'tool')
                totalChars += ESTIMATE_TOOL_CALL_OVERHEAD_CHARS;
        }
        else {
            for (const block of message.content) {
                if (block.type === 'text')
                    totalChars += block.text.length;
                // 工具调用只计开销: 官方 args 是解析后的对象, safeLength 取不到长度, 按 0 算
                else if (block.type === 'tool_use')
                    totalChars += ESTIMATE_TOOL_CALL_OVERHEAD_CHARS;
                else if (block.type === 'tool_result')
                    totalChars += block.content.length + ESTIMATE_TOOL_CALL_OVERHEAD_CHARS;
                // thinking (官方 reasoning 块) 与图片不计
            }
        }
        totalChars += ESTIMATE_MESSAGE_OVERHEAD_CHARS;
    }
    return Math.ceil(totalChars / ESTIMATE_CHARS_PER_TOKEN);
}

function tailOverflowsContextWindow(tail: HistoryEntry[], contextWindowTokens: number | undefined): boolean {
    return tail.length > 1 && contextWindowTokens !== undefined && contextWindowTokens > 0 && estimateTailTokens(tail) >= contextWindowTokens;
}

/**
 * 压缩切分, 复刻官方 SummarizationHandler.partitionMessages (3.34.23 agent-summarization/summarization-handler.js),
 * 取本地 agent 循环的生产配置 LOCAL_LOOP_SUMMARIZATION_HANDLER_OPTIONS:
 * useRelaxedSplitIndexGuard=false, preserveLastUserMessage=true, summaryAfterUnfinishedRequest=true,
 * currentTurn 取默认 "kept" (只在 "summarized" 下生效的分支因此不复刻)。
 *
 * 以最后一条用户请求为界: 它和之前的消息进摘要, 它和之后的消息 (当前这一轮) 作为尾窗原样保留。
 * 切点总在 user 消息上, assistant(tool_use) 与紧随其后的 tool 结果不会被拆到两边 —— 尾窗以 tool 结果开头时
 * OpenAI 报 "No tool call found for function call output"; 旧实现按条数切, 得向前扩展避让, 纯工具链里一路扩到
 * 第一条请求, 切不出可摘要的内容。
 * 以下情况改为全量摘要:
 *   - 请求太靠前 (参与切分的消息里下标 ≤ 1), 例如整段历史就是一轮很长的工具链
 *   - fullSummarization (手动 /summarize)
 *   - 请求之后已经有摘要载体
 *   - 尾窗估算达到窗口大小
 * 自动压缩的全量摘要仍保留最后一条请求: 那一轮还没结束时放在摘要之前, 让模型读完摘要接着做; 结束了放在摘要之后。
 */
export function planCompaction(entries: HistoryEntry[], options: CompactionPlanOptions = {}): CompactionPlan {
    // prepareMessagesForCompaction: 取出 system 与 user_info 前言 (后面紧跟另一条 user 时才算), 空的 assistant 丢弃
    const systemEntry = entries.find(entry => entry.message.role === 'system');
    let body = entries.filter(entry => entry.message.role !== 'system' && !isEmptyAssistantMessage(entry.message));
    let userInfoEntry: HistoryEntry | undefined;
    if (body.length >= 2 && body[0].message.role === 'user' && body[1].message.role === 'user' && hasUserInfoTag(body[0].message)) {
        userInfoEntry = body[0];
        body = body.slice(1);
    }

    let splitIndex = findLastIndex(body, isRequestEntry);
    const requestNearStart = splitIndex <= 1;
    const tailHasSummaryCarrier = body.slice(splitIndex + 1).some(entry => isSummaryBlobMessage(entry.raw));
    if (requestNearStart || options.fullSummarization || tailHasSummaryCarrier || tailOverflowsContextWindow(body.slice(splitIndex), options.contextWindowTokens))
        splitIndex = body.length;

    const preserveLastUser = options.fullSummarization !== true;
    const summarizeEntries = body.slice(0, preserveLastUser ? splitIndex + 1 : splitIndex);
    let keepTail = body.slice(splitIndex);
    let tailBeforeSummary = false;
    if (preserveLastUser && keepTail.length === 0 && summarizeEntries.length > 0) {
        const lastUserIndex = findLastIndex(summarizeEntries, isRequestEntry);
        // 请求就是最后一条时不单独保留 (官方 keepsFinalRequest 只在 currentTurn === "summarized" 时成立)
        if (lastUserIndex !== -1 && lastUserIndex !== summarizeEntries.length - 1) {
            keepTail = [summarizeEntries[lastUserIndex]];
            tailBeforeSummary = isTurnUnfinished(summarizeEntries.slice(lastUserIndex + 1));
        }
    }

    return {
        leading: [systemEntry, userInfoEntry].filter((entry): entry is HistoryEntry => entry !== undefined),
        summarizeEntries,
        keepTail,
        tailBeforeSummary,
        windowTail: Math.max(0, body.length - summarizeEntries.length),
    };
}

function encodeBinaryBlob(bytes: Uint8Array): { blobId: string; blobData: string; blobDataRaw: Uint8Array } {
    const blobData = Buffer.from(bytes).toString('base64');
    const blobId = createHash('sha256').update(blobData).digest('base64');
    return { blobId, blobData, blobDataRaw: bytes };
}

const PREVIOUS_CONVERSATION_SUMMARY_PREFIX = '[Previous conversation summary]:';

/**
 * 摘要载体, 照官方 buildSummaryMessage: user 消息 "[Previous conversation summary]: <摘要>",
 * 以 providerOptions.cursor.isSummary 标记 (3.17.19 起各版本一致)。
 *
 * 必须是 user: 尾窗放在摘要之前时 (tailBeforeSummary) 摘要是最后一条消息, 若是 assistant,
 * Anthropic 会把它当作预填充的回复去续写 (开着 thinking 时直接 400)。
 * 此前写成的 assistant "Previous conversation summary:\n..." 载体仍按 isSummary 标记识别。
 */
export function buildSummaryCarrierMessage(summaryText: string): LLMMessage {
    return { role: 'user', content: `${PREVIOUS_CONVERSATION_SUMMARY_PREFIX} ${summaryText}` };
}

export function createCompactionArtifacts(params: {
    plan: CompactionPlan;
    summaryText: string;
    previousSummaryArchiveIds: string[];
    /** 客户端按旧格式持有的 blobId (parsed.legacyWireBlobIds): 归档里对它们的引用保持原格式 */
    legacyWireBlobIds?: ReadonlySet<string>;
}): CompactionArtifacts {
    const summaryBlob = encodeBlob({
        ...buildSummaryCarrierMessage(params.summaryText),
        providerOptions: { cursor: { isSummary: true } },
    });
    cacheBlob(summaryBlob.blobId, summaryBlob.blobData);

    const archiveSourceBlobIds = params.plan.summarizeEntries
        .filter(entry => !isSummaryBlobMessage(entry.raw))
        .map(entry => entry.blobId);

    const archiveBlobs: Array<{ blobId: string; blobData: string; blobDataRaw?: Uint8Array }> = [];
    let nextSummaryArchiveIds = [...params.previousSummaryArchiveIds];
    if (archiveSourceBlobIds.length > 0) {
        // 引用字节与 setBlobArgs.blobId 一致 (见 blobIdWire.ts); 摘要载体是新 blob, 发 32 字节
        const archiveMessage = create(ConversationSummaryArchiveSchema, {
            summarizedMessages: archiveSourceBlobIds.map(blobId => blobIdToWire(blobId, params.legacyWireBlobIds)),
            summary: params.summaryText,
            windowTail: params.plan.windowTail,
            summaryMessage: blobIdToWire(summaryBlob.blobId),
        });
        const archiveBlob = encodeBinaryBlob(toBinary(ConversationSummaryArchiveSchema, archiveMessage));
        cacheBlob(archiveBlob.blobId, archiveBlob.blobData);
        archiveBlobs.push(archiveBlob);
        nextSummaryArchiveIds = [...nextSummaryArchiveIds, archiveBlob.blobId];
    }

    // 官方 assembleFinalMessages: [system, user_info] 之后, 摘要与尾窗按 tailBeforeSummary 排列
    const tailBlobIds = params.plan.keepTail.map(entry => entry.blobId);
    return {
        summaryText: params.summaryText,
        summaryBlobId: summaryBlob.blobId,
        summaryBlobData: summaryBlob.blobData,
        archiveBlobs,
        nextRootBlobIds: [
            ...params.plan.leading.map(entry => entry.blobId),
            ...(params.plan.tailBeforeSummary ? [...tailBlobIds, summaryBlob.blobId] : [summaryBlob.blobId, ...tailBlobIds]),
        ],
        nextSummaryArchiveIds,
    };
}
