import { randomUUID } from 'crypto';
import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import { workspaceUris, type ParsedRunRequest } from './protocol';
import type { AgentSession } from './session';
import { heartbeat, checkpoint, kvMessage, summary, summaryCompleted, summaryStarted } from './stream';
import { clampTokenDetails, computeContextUsagePercent } from './usage';
import { resolveProviderRuntime } from '../llm';
import { hydrateHistoryEntries, repairHistoryEntries } from './historyManager';
import { createCompactionArtifacts, estimateMessagesTokens, formatMessageForSummary, planCompaction } from './compactionStrategy';
import { COMPACTION_CONTINUATION_TEXT, COMPACTION_SUMMARY_PREFIX } from './constants';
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
    const summaryContextLimit = parsed.historyTokenDetails?.maxTokens ?? parsed.contextTokenLimit ?? route.contextTokenLimit;
    const compactionPlan = planCompaction(historyEntries, { maxTokens: summaryContextLimit });
    const currentTokenDetails = clampTokenDetails(
        parsed.historyTokenDetails?.usedTokens ?? estimateMessagesTokens(historyEntries.map(entry => entry.message)),
        summaryContextLimit,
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

    let lastHeartbeatTime = Date.now();
    try {
        const llmStream = route.provider.stream({
            model: route.model,
            thinking: false,
            messages: [
                { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
                { role: 'user', content: buildSummaryUserMessage(summarySourceText) },
            ],
        });

        for await (const event of llmStream) {
            if (event.type === 'text_delta') {
                summaryText += event.text;
                yield summary(event.text);
            }
            // LLM 生成期间持续 yield heartbeat, 防止客户端 stall detector 误判
            if (Date.now() - lastHeartbeatTime >= 4000) {
                yield heartbeat();
                lastHeartbeatTime = Date.now();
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

    let nextKvId = 1;
    yield kvMessage(nextKvId++, artifacts.summaryBlobId, artifacts.summaryBlobData);
    if (artifacts.continuationBlobId && artifacts.continuationBlobData) {
        yield kvMessage(nextKvId++, artifacts.continuationBlobId, artifacts.continuationBlobData);
    }
    for (const archiveBlob of artifacts.archiveBlobs) {
        yield kvMessage(nextKvId++, archiveBlob.blobId, archiveBlob.blobData, archiveBlob.blobDataRaw);
    }

    const compactedUsedTokens = clampTokenDetails(
        estimateMessagesTokens([
            ...compactionPlan.leading.map(entry => entry.message),
            { role: 'assistant', content: `${COMPACTION_SUMMARY_PREFIX}${artifacts.summaryText}` },
            ...(artifacts.continuationBlobId ? [{ role: 'user' as const, content: COMPACTION_CONTINUATION_TEXT }] : []),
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
