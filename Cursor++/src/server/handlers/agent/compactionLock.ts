/**
 * Per-conversation compaction mutex.
 *
 * Serializes inline auto-compaction and manual `/summarize` on the same
 * conversation so concurrent runs cannot race and overwrite checkpoints.
 */

const activeCompactions = new Map<string, Promise<void>>();

export interface CompactionLease {
    release: () => void;
}

/**
 * Non-blocking acquire for inline auto-compaction:
 * returns a lease if no compaction is currently running for `conversationId`,
 * otherwise returns `null` so inline compaction can cleanly skip.
 */
export function tryAcquireCompactionLock(conversationId: string): CompactionLease | null {
    if (!conversationId) {
        return { release: () => {} };
    }
    if (activeCompactions.has(conversationId)) {
        return null;
    }

    let releasePromise!: () => void;
    const gate = new Promise<void>((resolve) => {
        releasePromise = resolve;
    });
    activeCompactions.set(conversationId, gate);

    let released = false;
    return {
        release() {
            if (released) return;
            released = true;
            if (activeCompactions.get(conversationId) === gate) {
                activeCompactions.delete(conversationId);
            }
            releasePromise();
        },
    };
}

/**
 * Blocking acquire for manual `/summarize`:
 * waits for any in-flight compaction on `conversationId` to finish before acquiring.
 */
export async function acquireCompactionLock(conversationId: string): Promise<CompactionLease> {
    if (!conversationId) {
        return { release: () => {} };
    }

    while (true) {
        const inflight = activeCompactions.get(conversationId);
        if (!inflight) {
            const lease = tryAcquireCompactionLock(conversationId);
            if (lease) return lease;
            continue;
        }
        await inflight;
    }
}

export function isCompactionInProgress(conversationId: string): boolean {
    return !!conversationId && activeCompactions.has(conversationId);
}
