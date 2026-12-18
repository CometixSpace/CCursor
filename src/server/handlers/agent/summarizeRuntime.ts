import { randomUUID } from 'crypto';
import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import { workspaceUris, type ParsedRunRequest } from './protocol';
import type { AgentSession } from './session';
import { heartbeat, checkpoint, kvMessage, summary, summaryCompleted, summaryStarted } from './stream';
import { clampTokenDetails, computeContextUsagePercent } from './usage';
import { STREAM_IDLE_TICK, withIdleTicks } from './wait';
import { resolveProviderRuntime } from '../llm';
import { hydrateHistoryEntries, repairHistoryEntries } from './historyManager';
import { createCompactionArtifacts, estimateMessagesTokens, formatMessageForSummary, planCompaction } from './compactionStrategy';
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
    const compactionPlan = planCompaction(historyEntries);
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
            },
        );
        return;
    }

    const summarySourceText = compactionPlan.summarizeEntries
        .map(entry => formatMessageForSummary(entry.message))
        .filter(text => text.length > 0)
        .join('\n\n');

    let summaryText = '';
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
        logger.warn({ error: (error as Error).message, durationMs: Date.now() - llmStartTime }, '[SUMMARIZE] LLM failed, falling back to local summary');
    }

    logger.info({
        conversationId: parsed.conversationId,
        summaryLen: summaryText.length,
        durationMs: Date.now() - llmStartTime,
    }, '[SUMMARIZE] LLM summary done');

    summaryText = summaryText.trim();
    if (!summaryText) {
        summaryText = summarySourceText
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean)
            .slice(0, 12)
            .map(line => `- ${line.replace(/^-\s*/, '')}`)
            .join('\n')
            .slice(0, 4000);
    }
    if (!summaryText) {
        summaryText = '- Prior conversation compacted.';
    }

    const artifacts = createCompactionArtifacts({
        plan: compactionPlan,
        summaryText,
        previousSummaryArchiveIds: parsed.historySummaryArchiveIds,
    });

    yield kvMessage(1, artifacts.summaryBlobId, artifacts.summaryBlobData);
    for (const [index, archiveBlob] of artifacts.archiveBlobs.entries()) {
        yield kvMessage(2 + index, archiveBlob.blobId, archiveBlob.blobData, archiveBlob.blobDataRaw);
    }

    const compactedUsedTokens = clampTokenDetails(
        estimateMessagesTokens([
            ...compactionPlan.leading.map(entry => entry.message),
            { role: 'assistant', content: `Previous conversation summary:\n${artifacts.summaryText}` },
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
        },
    );
    yield summaryCompleted(hookMessage ?? 'Chat context summarized.');
}
