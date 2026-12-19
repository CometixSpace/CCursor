import { randomUUID } from 'crypto';
import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import { workspaceUris, type ParsedRunRequest } from './protocol';
import type { AgentSession } from './session';
import { heartbeat, checkpoint, kvMessage, summary, summaryCompleted, summaryStarted } from './stream';
import { clampTokenDetails, computeContextUsagePercent } from './usage';
import { isAgentRunAbortedError, STREAM_IDLE_TICK, withIdleTicks } from './wait';
import { resolveProviderRuntime } from '../llm';
import { hydrateHistoryEntries, repairHistoryEntries } from './historyManager';
import { buildSummaryCarrierMessage, createCompactionArtifacts, estimateMessagesTokens, formatMessageForSummary, planCompaction } from './compactionStrategy';
import { buildDeterministicSummaryText, computeDeterministicFallbackMaxChars } from './deterministicSummary';
import { executePreCompactHook } from './hookRuntime';
import { persistConversationCheckpoint } from '../../database/checkpoints';
import { SUMMARY_SYSTEM_PROMPT, buildSummaryUserMessage } from './summaryPrompt';
import { logger } from '../../logger';

export async function* handleSummarizeAction(
    parsed: ParsedRunRequest,
    session: AgentSession | null,
): AsyncIterable<AgentServerMessage> {
    const route = resolveProviderRuntime(parsed.modelId);
    const hydratedHistoryEntries = hydrateHistoryEntries(parsed.historyBlobIds);
    const missingHistoryBlobs = Math.max(0, parsed.historyBlobIds.length - hydratedHistoryEntries.length);
    const historyEntries = repairHistoryEntries(hydratedHistoryEntries);
    // 手动 /summarize 全量摘要, 不留尾窗 (官方 summarizeAction 在默认 summarizeActionMode "full" 下传 fullSummarization: true)
    const compactionPlan = planCompaction(historyEntries, { fullSummarization: true });
    const currentTokenDetails = clampTokenDetails(
        parsed.historyTokenDetails?.usedTokens ?? estimateMessagesTokens(historyEntries.map(entry => entry.message)),
        parsed.historyTokenDetails?.maxTokens ?? parsed.contextTokenLimit ?? route.contextTokenLimit,
    );
    const contextUsagePercent = computeContextUsagePercent(currentTokenDetails.usedTokens, currentTokenDetails.maxTokens);
    const generationId = randomUUID();

    logger.info({
        conversationId: parsed.conversationId,
        model: route.model,
        historyBlobIds: parsed.historyBlobIds.length,
        hydratedEntries: hydratedHistoryEntries.length,
        missingBlobs: missingHistoryBlobs,
        summarizeEntries: compactionPlan.summarizeEntries.length,
        keepTail: compactionPlan.keepTail.length,
        contextUsagePercent: contextUsagePercent.toFixed(1),
        usedTokens: currentTokenDetails.usedTokens,
        maxTokens: currentTokenDetails.maxTokens,
    }, '[SUMMARIZE] action started');

    yield heartbeat();

    const hookMessage = yield* executePreCompactHook({
        session,
        conversationId: parsed.conversationId,
        generationId,
        modelId: parsed.modelId,
        contextUsagePercent,
        contextTokens: currentTokenDetails.usedTokens,
        contextWindowSize: currentTokenDetails.maxTokens,
        messageCount: historyEntries.length,
        messagesToCompact: compactionPlan.summarizeEntries.length,
        isFirstCompaction: parsed.historySummaryArchiveIds.length === 0,
        execMessageId: 1,
    });

    yield summaryStarted();

    if (missingHistoryBlobs > 0) {
        logger.warn({
            conversationId: parsed.conversationId,
            requestedBlobs: parsed.historyBlobIds.length,
            resolvedBlobs: hydratedHistoryEntries.length,
            missingHistoryBlobs,
        }, '[AGENT] summarizeAction skipped due to incomplete history');

        persistConversationCheckpoint({
            kind: 'committed',
            conversationId: parsed.conversationId,
            rootBlobIds: parsed.historyBlobIds,
            turnBlobIds: parsed.historyTurnBlobIds,
            summaryArchiveIds: parsed.historySummaryArchiveIds,
            tokenDetails: currentTokenDetails,
            mode: parsed.mode,
            updatedAt: Date.now(),
        });

        yield checkpoint(
            parsed.historyBlobIds,
            currentTokenDetails.usedTokens,
            currentTokenDetails.maxTokens,
            parsed.mode,
            undefined,
            {
                turnBlobIds: parsed.historyTurnBlobIds,
                summaryArchiveIds: parsed.historySummaryArchiveIds,
                workspaceUris: workspaceUris(parsed),
                readPaths: parsed.readPaths,
                modelName: route.model,
                gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
                legacyWireBlobIds: parsed.legacyWireBlobIds,
            },
        );
        yield summaryCompleted(hookMessage ?? 'Compaction deferred: conversation history is incomplete.');
        return;
    }

    if (compactionPlan.summarizeEntries.length === 0) {
        persistConversationCheckpoint({
            kind: 'committed',
            conversationId: parsed.conversationId,
            rootBlobIds: parsed.historyBlobIds,
            turnBlobIds: parsed.historyTurnBlobIds,
            summaryArchiveIds: parsed.historySummaryArchiveIds,
            tokenDetails: currentTokenDetails,
            mode: parsed.mode,
            updatedAt: Date.now(),
        });

        yield summaryCompleted(hookMessage ?? 'Conversation already compact enough.');
        yield checkpoint(
            parsed.historyBlobIds,
            currentTokenDetails.usedTokens,
            currentTokenDetails.maxTokens,
            parsed.mode,
            undefined,
            {
                turnBlobIds: parsed.historyTurnBlobIds,
                summaryArchiveIds: parsed.historySummaryArchiveIds,
                workspaceUris: workspaceUris(parsed),
                readPaths: parsed.readPaths,
                modelName: route.model,
                gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
                legacyWireBlobIds: parsed.legacyWireBlobIds,
            },
        );
        return;
    }

    const summarySourceText = compactionPlan.summarizeEntries
        .map(entry => formatMessageForSummary(entry.message))
        .filter(text => text.length > 0)
        .join('\n\n');

    let summaryText = '';
    let summaryFailure: string | undefined;
    const llmStartTime = Date.now();
    logger.info({
        conversationId: parsed.conversationId,
        model: route.model,
        sourceTextLen: summarySourceText.length,
        summarizeEntries: compactionPlan.summarizeEntries.length,
        keepTail: compactionPlan.keepTail.length,
    }, '[SUMMARIZE] LLM summary starting');

    try {
        // 1M 窗口的摘要输入可远超 200K: 不带 context-1m beta 会被 API 以超长拒绝。
        // 窗口口径与 run 路径一致 (parsed.contextTokenLimit ?? route.contextTokenLimit)
        const summaryBetas = route.summaryAnthropicBetas(parsed.contextTokenLimit ?? route.contextTokenLimit);
        const llmStream = route.provider.stream({
            model: route.model,
            thinking: false,
            messages: [
                { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
                { role: 'user', content: buildSummaryUserMessage(summarySourceText) },
            ],
            ...(summaryBetas ? { anthropicBetas: summaryBetas } : {}),
        });

        // LLM 生成期间持续 yield heartbeat, 防止客户端 stall detector 误判 ——
        // 按定时器而非"收到事件时顺带检查": 首 token 前 / 推理期没有任何事件, 旧写法在静默期发不出心跳
        for await (const event of withIdleTicks(llmStream)) {
            if (event === STREAM_IDLE_TICK) {
                yield heartbeat();
                continue;
            }
            if (event.type === 'text_delta') {
                summaryText += event.text;
                yield summary(event.text);
            }
        }
    } catch (error) {
        // 取消 / 中止不降级 (官方 shouldUseDeterministicFallback): 保留压缩前的历史
        if (isAgentRunAbortedError(error)) {
            logger.info({ conversationId: parsed.conversationId }, '[SUMMARIZE] aborted, keeping the pre-summary context');
            yield summaryCompleted(hookMessage ?? 'Summarization cancelled; history preserved.');
            return;
        }
        summaryFailure = (error as Error).message;
        logger.warn({ error: summaryFailure, durationMs: Date.now() - llmStartTime }, '[SUMMARIZE] LLM failed, using deterministic fallback');
    }

    logger.info({
        conversationId: parsed.conversationId,
        summaryLen: summaryText.length,
        durationMs: Date.now() - llmStartTime,
    }, '[SUMMARIZE] LLM summary done');

    summaryText = summaryText.trim();
    if (!summaryText) {
        // 摘要出错或为空 → 确定性降级, 照常完成压缩 (见 deterministicSummary.ts)。
        // 窗口口径与 run 路径一致 (parsed.contextTokenLimit ?? route.contextTokenLimit)
        const maxChars = computeDeterministicFallbackMaxChars(parsed.contextTokenLimit ?? route.contextTokenLimit);
        const fallback = buildDeterministicSummaryText(compactionPlan.summarizeEntries.map(entry => entry.message), { maxChars });
        if (!fallback) {
            // 官方: 预算内一条都放不下 → 占位摘要, 拒绝持久化, 保留压缩前的上下文
            logger.error({ conversationId: parsed.conversationId, maxChars, error: summaryFailure ?? 'empty summary' }, '[SUMMARIZE] deterministic fallback could not fit within budget, keeping the pre-summary context');
            yield summaryCompleted(hookMessage ?? 'Summarization failed; history preserved.');
            return;
        }
        logger.info({
            conversationId: parsed.conversationId,
            error: summaryFailure ?? 'empty summary',
            maxChars,
            fallbackTextLength: fallback.text.length,
            fullyPreservedMessageCount: fallback.fullyPreservedMessageCount,
            truncatedCount: fallback.truncatedCount,
            droppedCount: fallback.droppedCount,
        }, '[SUMMARIZE] deterministic fallback produced summary');
        summaryText = fallback.text;
    }

    const artifacts = createCompactionArtifacts({
        plan: compactionPlan,
        summaryText,
        previousSummaryArchiveIds: parsed.historySummaryArchiveIds,
        legacyWireBlobIds: parsed.legacyWireBlobIds,
    });

    yield kvMessage(1, artifacts.summaryBlobId, artifacts.summaryBlobData);
    for (const [index, archiveBlob] of artifacts.archiveBlobs.entries()) {
        yield kvMessage(2 + index, archiveBlob.blobId, archiveBlob.blobData, archiveBlob.blobDataRaw);
    }

    const compactedUsedTokens = clampTokenDetails(
        estimateMessagesTokens([
            ...compactionPlan.leading.map(entry => entry.message),
            buildSummaryCarrierMessage(artifacts.summaryText),
            ...compactionPlan.keepTail.map(entry => entry.message),
        ]),
        currentTokenDetails.maxTokens,
    );

    persistConversationCheckpoint({
        kind: 'committed',
        conversationId: parsed.conversationId,
        rootBlobIds: artifacts.nextRootBlobIds,
        turnBlobIds: parsed.historyTurnBlobIds,
        summaryArchiveIds: artifacts.nextSummaryArchiveIds,
        tokenDetails: compactedUsedTokens,
        mode: parsed.mode,
        updatedAt: Date.now(),
    });

    yield checkpoint(
        artifacts.nextRootBlobIds,
        compactedUsedTokens.usedTokens,
        compactedUsedTokens.maxTokens,
        parsed.mode,
        undefined,
        {
            turnBlobIds: parsed.historyTurnBlobIds,
            summaryArchiveIds: artifacts.nextSummaryArchiveIds,
            workspaceUris: workspaceUris(parsed),
            readPaths: parsed.readPaths,
            modelName: route.model,
            gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
            legacyWireBlobIds: parsed.legacyWireBlobIds,
        },
    );
    yield summaryCompleted(hookMessage ?? 'Chat context summarized.');
}
