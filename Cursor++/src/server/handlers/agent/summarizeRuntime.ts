import { randomUUID } from 'crypto';
import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import type { LLMStreamEvent } from '../llm/types';
import { workspaceUris, type ParsedRunRequest } from './protocol';
import { isSessionCancelled, type AgentSession } from './session';
import { heartbeat, checkpoint, kvMessage, summary, summaryCompleted, summaryStarted } from './stream';
import { clampTokenDetails, computeContextUsagePercent } from './usage';
import { resolveProviderRuntime } from '../llm';
import { hydrateHistoryEntries, repairHistoryEntries } from './historyManager';
import { createCompactionArtifacts, estimateMessagesTokens, formatMessageForSummary, planCompaction } from './compactionStrategy';
import { acquireCompactionLock, isCompactionInProgress } from './compactionLock';
import {
    COMPACTION_CONTINUATION_TEXT,
    COMPACTION_SUMMARY_PREFIX,
    SUMMARY_HEARTBEAT_INTERVAL_MS,
    SUMMARY_MAX_OUTPUT_TOKENS,
} from './constants';
import { executePreCompactHook } from './hookRuntime';
import {
    getPersistedConversationCheckpoint,
    persistConversationCheckpoint,
    type PersistedConversationCheckpoint,
} from '../../database/checkpoints';
import { SUMMARY_SYSTEM_PROMPT, buildSummaryUserMessage } from './summaryPrompt';
import { logger } from '../../logger';

export function resolveSummaryAnthropicBetas(
    route: ReturnType<typeof resolveProviderRuntime>,
    contextTokenLimit: number,
): string[] | undefined {
    if (route.provider.name !== 'anthropic') {
        return route.anthropicBetas?.length ? [...route.anthropicBetas] : undefined;
    }
    const betas = route.anthropicBetas
        ? route.anthropicBetas.filter(beta => !beta.startsWith('fast-mode'))
        : [];
    if (contextTokenLimit >= 1_000_000 && !betas.some(beta => beta.startsWith('context-1m'))) {
        betas.push('context-1m-2025-08-07');
    }
    return betas.length > 0 ? betas : undefined;
}

export function resolveSummaryMaxOutputTokens(
    route: ReturnType<typeof resolveProviderRuntime>,
): number {
    return route.maxOutputTokens > 0
        ? Math.min(SUMMARY_MAX_OUTPUT_TOKENS, route.maxOutputTokens)
        : SUMMARY_MAX_OUTPUT_TOKENS;
}

function stringArraysEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * Consume a summary LLM stream while periodically emitting heartbeats (including during
 * long TTFT) and aborting promptly if the client session is cancelled.
 */
export async function* streamSummaryWithHeartbeat(params: {
    stream: AsyncIterable<LLMStreamEvent>;
    session: AgentSession | null;
    intervalMs?: number;
}): AsyncGenerator<AgentServerMessage, { summaryText: string; cancelled: boolean }> {
    const intervalMs = params.intervalMs ?? SUMMARY_HEARTBEAT_INTERVAL_MS;
    const iterator = params.stream[Symbol.asyncIterator]();
    let summaryText = '';
    let lastHeartbeatTime = Date.now();
    let completed = false;

    const abortIterator = (): void => {
        // Fire-and-forget: in JS async generators, `await iterator.return()` blocks until
        // an in-flight `iterator.next()` settles, which would stall cancellation on a slow LLM stream.
        try {
            void iterator.return?.().catch(() => {});
        } catch {
            // Ignore synchronous throws from custom iterators during cancellation cleanup.
        }
    };

    let cancelWake: (() => void) | null = null;
    const onSessionEvent = (): void => {
        if (params.session && isSessionCancelled(params.session)) {
            cancelWake?.();
        }
    };
    params.session?.listeners.add(onSessionEvent);

    try {
        while (true) {
            if (params.session && isSessionCancelled(params.session)) {
                abortIterator();
                completed = true;
                return { summaryText, cancelled: true };
            }

            const nextPromise = iterator.next();
            let settled = false;
            let stepResult: IteratorResult<LLMStreamEvent> | undefined;
            let hasStepError = false;
            let stepError: unknown;

            const watched = nextPromise.then(
                (res) => {
                    settled = true;
                    stepResult = res;
                },
                (err) => {
                    settled = true;
                    hasStepError = true;
                    stepError = err;
                },
            );

            while (!settled) {
                if (params.session && isSessionCancelled(params.session)) {
                    abortIterator();
                    completed = true;
                    return { summaryText, cancelled: true };
                }
                const remaining = Math.max(10, intervalMs - (Date.now() - lastHeartbeatTime));
                let timer: ReturnType<typeof setTimeout> | undefined;
                const tickPromise = new Promise<'tick'>((resolve) => {
                    timer = setTimeout(() => resolve('tick'), remaining);
                });
                const racers: Array<Promise<'done' | 'tick' | 'cancelled'>> = [
                    watched.then(() => 'done' as const),
                    tickPromise,
                ];
                if (params.session) {
                    const activeSession = params.session;
                    racers.push(new Promise<'cancelled'>((resolve) => {
                        if (isSessionCancelled(activeSession)) {
                            resolve('cancelled');
                            return;
                        }
                        cancelWake = () => resolve('cancelled');
                    }));
                }
                let raced: 'done' | 'tick' | 'cancelled';
                try {
                    raced = await Promise.race(racers);
                } finally {
                    cancelWake = null;
                    if (timer) clearTimeout(timer);
                }
                if (raced === 'cancelled' || (params.session && isSessionCancelled(params.session))) {
                    abortIterator();
                    completed = true;
                    return { summaryText, cancelled: true };
                }
                if (raced === 'tick' && !settled) {
                    yield heartbeat();
                    lastHeartbeatTime = Date.now();
                }
            }

            if (hasStepError) {
                completed = true;
                throw stepError;
            }
            if (!stepResult || stepResult.done) {
                completed = true;
                break;
            }

            const event = stepResult.value;
            if (event.type === 'text_delta') {
                summaryText += event.text;
                yield summary(event.text);
            }
            if (Date.now() - lastHeartbeatTime >= intervalMs) {
                yield heartbeat();
                lastHeartbeatTime = Date.now();
            }
        }
    } finally {
        cancelWake = null;
        params.session?.listeners.delete(onSessionEvent);
        if (!completed) {
            abortIterator();
        }
    }

    return { summaryText, cancelled: false };
}

export async function* handleSummarizeAction(
    parsed: ParsedRunRequest,
    session: AgentSession | null,
): AsyncIterable<AgentServerMessage> {
    const hadConcurrentCompaction = isCompactionInProgress(parsed.conversationId);
    const lease = await acquireCompactionLock(parsed.conversationId);
    try {
        if (session && isSessionCancelled(session)) {
            logger.info({ conversationId: parsed.conversationId }, '[SUMMARIZE] cancelled while waiting for compaction lock');
            return;
        }

        if (hadConcurrentCompaction && parsed.conversationId) {
            let latestCommitted: PersistedConversationCheckpoint | null = null;
            try {
                latestCommitted = await getPersistedConversationCheckpoint(parsed.conversationId, 'committed');
            } catch {
                latestCommitted = null;
            }
            const summaryArchiveUpdated = latestCommitted !== null
                && !stringArraysEqual(latestCommitted.summaryArchiveIds, parsed.historySummaryArchiveIds);
            const rootBlobsUpdated = latestCommitted !== null
                && latestCommitted.rootBlobIds.length > 0
                && !stringArraysEqual(latestCommitted.rootBlobIds, parsed.historyBlobIds);

            if (latestCommitted && (summaryArchiveUpdated || rootBlobsUpdated)) {
                logger.info({
                    conversationId: parsed.conversationId,
                    staleRootBlobCount: parsed.historyBlobIds.length,
                    latestRootBlobCount: latestCommitted.rootBlobIds.length,
                    staleArchiveCount: parsed.historySummaryArchiveIds.length,
                    latestArchiveCount: latestCommitted.summaryArchiveIds.length,
                }, '[SUMMARIZE] skipping stale manual compaction after concurrent compaction completed');

                const route = resolveProviderRuntime(parsed.modelId);
                yield heartbeat();
                yield summaryStarted();
                yield checkpoint(
                    latestCommitted.rootBlobIds,
                    latestCommitted.tokenDetails.usedTokens,
                    latestCommitted.tokenDetails.maxTokens,
                    latestCommitted.mode || parsed.mode,
                    undefined,
                    {
                        turnBlobIds: latestCommitted.turnBlobIds,
                        summaryArchiveIds: latestCommitted.summaryArchiveIds,
                        workspaceUris: workspaceUris(parsed),
                        readPaths: parsed.readPaths,
                        modelName: route.model,
                        gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
                    },
                );
                yield summaryCompleted('Chat context was already summarized by an in-flight compaction.');
                return;
            }
        }
        const route = resolveProviderRuntime(parsed.modelId);
        const hydratedHistoryEntries = hydrateHistoryEntries(parsed.historyBlobIds);
        const missingHistoryBlobs = Math.max(0, parsed.historyBlobIds.length - hydratedHistoryEntries.length);
        const historyEntries = repairHistoryEntries(hydratedHistoryEntries);
        const effectiveMaxTokens = parsed.historyTokenDetails?.maxTokens ?? parsed.contextTokenLimit ?? route.contextTokenLimit;
        const compactionPlan = planCompaction(historyEntries, { maxTokens: effectiveMaxTokens });
        const currentTokenDetails = clampTokenDetails(
            parsed.historyTokenDetails?.usedTokens ?? estimateMessagesTokens(historyEntries.map(entry => entry.message)),
            effectiveMaxTokens,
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
        let summaryErrorMessage: string | undefined;
        const llmStartTime = Date.now();
        const anthropicBetas = resolveSummaryAnthropicBetas(route, currentTokenDetails.maxTokens);
        const summaryMaxTokens = resolveSummaryMaxOutputTokens(route);

        logger.info({
            conversationId: parsed.conversationId,
            model: route.model,
            sourceTextLen: summarySourceText.length,
            summarizeEntries: compactionPlan.summarizeEntries.length,
            keepTail: compactionPlan.keepTail.length,
            summaryMaxTokens,
            anthropicBetas,
        }, '[SUMMARIZE] LLM summary starting');

        try {
            const llmStream = route.provider.stream({
                model: route.model,
                thinking: false,
                maxTokens: summaryMaxTokens,
                ...(anthropicBetas ? { anthropicBetas } : {}),
                messages: [
                    { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
                    { role: 'user', content: buildSummaryUserMessage(summarySourceText) },
                ],
            });

            const streamed = yield* streamSummaryWithHeartbeat({
                stream: llmStream,
                session,
            });
            if (streamed.cancelled) {
                logger.info({
                    conversationId: parsed.conversationId,
                    durationMs: Date.now() - llmStartTime,
                }, '[SUMMARIZE] cancelled by client');
                return;
            }
            summaryText = streamed.summaryText;
        } catch (error) {
            summaryErrorMessage = (error as Error).message;
            logger.warn({ error: summaryErrorMessage, durationMs: Date.now() - llmStartTime }, '[SUMMARIZE] LLM failed; preserving original history');
        }

        logger.info({
            conversationId: parsed.conversationId,
            summaryLen: summaryText.length,
            durationMs: Date.now() - llmStartTime,
        }, '[SUMMARIZE] LLM summary done');

        summaryText = summaryText.trim();
        if (!summaryText) {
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
            const failureDetail = summaryErrorMessage
                ? `Compaction failed (${summaryErrorMessage}). Original conversation history preserved.`
                : 'Compaction failed: summary generation returned empty output. Original conversation history preserved.';
            yield summaryCompleted(hookMessage ?? failureDetail);
            return;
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
    } finally {
        lease.release();
    }
}
