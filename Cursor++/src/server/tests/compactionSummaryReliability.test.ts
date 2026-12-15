import type { HistoryEntry } from '../handlers/agent/historyManager'
import type { LLMMessage, LLMStreamEvent, LLMStreamRequest } from '../handlers/llm/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeBlob } from '../handlers/agent/blob'
import { cacheBlob, resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { SUMMARY_MAX_OUTPUT_TOKENS } from '../handlers/agent/constants'
import { performInlineAutoSummarize } from '../handlers/agent/conversationRuntime'
import { createEphemeralSession, pushSessionMessage } from '../handlers/agent/session'
import {
  resolveSummaryAnthropicBetas,
  resolveSummaryMaxOutputTokens,
  streamSummaryWithHeartbeat,
} from '../handlers/agent/summarizeRuntime'

vi.mock('../database/checkpoints', () => ({
  persistConversationCheckpoint: vi.fn().mockResolvedValue(undefined),
  clearDraftCheckpoint: vi.fn().mockResolvedValue(undefined),
}))

function makeEntry(message: LLMMessage): HistoryEntry {
  const raw: Record<string, unknown> = {
    role: message.role,
    content: message.content,
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
    ...(message.toolName ? { toolName: message.toolName } : {}),
    ...(message.isError !== undefined ? { isError: message.isError } : {}),
  }
  const blob = encodeBlob(raw)
  cacheBlob(blob.blobId, blob.blobData)
  return { blobId: blob.blobId, raw, message }
}

function makeTurn(index: number): HistoryEntry[] {
  return [
    makeEntry({
      role: 'user',
      content: `User turn ${index}: ${'x'.repeat(120)}`,
    }),
    makeEntry({
      role: 'assistant',
      content: `Assistant reply ${index}: ${'y'.repeat(160)}`,
    }),
  ]
}

afterEach(() => {
  vi.useRealTimers()
  resetBlobCacheForTests()
})

describe('summary betas and output token cap', () => {
  it('resolves summary anthropicBetas (keeps 1M beta, strips fast-mode) and caps maxOutputTokens', () => {
    const fakeAnthropicRoute = {
      provider: { name: 'anthropic' },
      anthropicBetas: ['fast-mode-2026-02-01', 'custom-beta'],
      maxOutputTokens: 64_000,
    } as any

    expect(resolveSummaryAnthropicBetas(fakeAnthropicRoute, 1_000_000)).toEqual([
      'custom-beta',
      'context-1m-2025-08-07',
    ])

    expect(resolveSummaryAnthropicBetas({
      provider: { name: 'anthropic' },
      anthropicBetas: ['fast-mode-2026-02-01', 'context-1m-2025-08-07'],
    } as any, 1_000_000)).toEqual(['context-1m-2025-08-07'])

    expect(resolveSummaryAnthropicBetas({
      provider: { name: 'anthropic' },
      anthropicBetas: ['fast-mode-2026-02-01'],
    } as any, 200_000)).toBeUndefined()

    expect(resolveSummaryAnthropicBetas({
      provider: { name: 'openai-chat' },
      anthropicBetas: undefined,
    } as any, 1_000_000)).toBeUndefined()

    expect(resolveSummaryMaxOutputTokens(fakeAnthropicRoute)).toBe(SUMMARY_MAX_OUTPUT_TOKENS)
    expect(resolveSummaryMaxOutputTokens({ maxOutputTokens: 4096 } as any)).toBe(4096)
    expect(resolveSummaryMaxOutputTokens({ maxOutputTokens: 0 } as any)).toBe(SUMMARY_MAX_OUTPUT_TOKENS)
  })
})

describe('streamSummaryWithHeartbeat', () => {
  it('emits heartbeats during slow TTFT/chunks, leaves zero leaked timers, and propagates mid-stream errors', async () => {
    vi.useFakeTimers()
    const session = createEphemeralSession('conv-fake-timers')

    async function* slowStream(): AsyncIterable<LLMStreamEvent> {
      await new Promise(resolve => setTimeout(resolve, 45))
      yield { type: 'text_delta', text: 'part 1 ' }
      await new Promise(resolve => setTimeout(resolve, 45))
      yield { type: 'text_delta', text: 'part 2' }
    }

    const frames: string[] = []
    const runPromise = (async () => {
      const gen = streamSummaryWithHeartbeat({
        stream: slowStream(),
        session,
        intervalMs: 15,
      })
      while (true) {
        const next = await gen.next()
        if (next.done)
          return next.value
        const msg = next.value.message
        if (msg.case === 'interactionUpdate')
          frames.push(msg.value.message.case ?? 'unknown')
      }
    })()

    await vi.advanceTimersByTimeAsync(120)
    const result = await runPromise
    expect(result).toEqual({ summaryText: 'part 1 part 2', cancelled: false })
    expect(frames.filter(f => f === 'heartbeat').length).toBeGreaterThanOrEqual(3)
    expect(frames.filter(f => f === 'summary').length).toBe(2)
    expect(vi.getTimerCount()).toBe(0)

    async function* failingStream(): AsyncIterable<LLMStreamEvent> {
      await new Promise(resolve => setTimeout(resolve, 20))
      yield { type: 'text_delta', text: 'partial' }
      await new Promise(resolve => setTimeout(resolve, 20))
      throw new Error('upstream 503 overloaded')
    }

    const errGen = streamSummaryWithHeartbeat({
      stream: failingStream(),
      session,
      intervalMs: 15,
    })
    const errPromise = (async () => {
      while (true) {
        const next = await errGen.next()
        if (next.done)
          return next.value
      }
    })()
    const capturedError = errPromise.catch(err => err)

    await vi.advanceTimersByTimeAsync(60)
    const err = await capturedError
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('upstream 503 overloaded')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('wakes immediately on pushSessionMessage cancelAction during long heartbeat interval and propagates reject(undefined)', async () => {
    const session = createEphemeralSession(`conv-instant-cancel-${Date.now()}`)

    let returnRequested = false
    const stalledStream: AsyncIterable<LLMStreamEvent> = {
      [Symbol.asyncIterator]() {
        let timer: ReturnType<typeof setTimeout> | undefined
        return {
          next() {
            return new Promise<IteratorResult<LLMStreamEvent>>((resolve) => {
              timer = setTimeout(resolve, 10_000, { done: true, value: undefined })
            })
          },
          return() {
            returnRequested = true
            if (timer)
              clearTimeout(timer)
            throw new Error('iterator already torn down')
          },
        }
      },
    }

    const start = Date.now()
    const gen = streamSummaryWithHeartbeat({
      stream: stalledStream,
      session,
      intervalMs: 4_000,
    })

    setTimeout(() => {
      pushSessionMessage(session, {
        conversationAction: { cancelAction: { reason: 'user_stopped_generation' } },
      })
    }, 20)

    let result: { summaryText: string, cancelled: boolean } | undefined
    while (true) {
      const next = await gen.next()
      if (next.done) {
        result = next.value
        break
      }
    }

    expect(result?.cancelled).toBe(true)
    expect(returnRequested).toBe(true)
    expect(Date.now() - start).toBeLessThan(500)
    expect(session.listeners.size).toBe(0)

    const undefinedRejectStream: AsyncIterable<LLMStreamEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            // eslint-disable-next-line prefer-promise-reject-errors
            return Promise.reject(undefined)
          },
        }
      },
    }
    const errSession = createEphemeralSession(`conv-undef-err-${Date.now()}`)
    const errGen = streamSummaryWithHeartbeat({
      stream: undefinedRejectStream,
      session: errSession,
      intervalMs: 50,
    })
    let caught = false
    try {
      await errGen.next()
    }
    catch (err) {
      caught = true
      expect(err).toBeUndefined()
    }
    expect(caught).toBe(true)
    expect(errSession.listeners.size).toBe(0)
  })
})

describe('performInlineAutoSummarize reliability guards', () => {
  it('does not silently overwrite history on LLM failure or empty summary', async () => {
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: '<user_info>env</user_info>' }),
      makeEntry({ role: 'user', content: 'Analyze files.' }),
      ...Array.from({ length: 6 }, (_, i) => makeTurn(i + 1)).flat(),
    ]
    const allBlobIds = entries.map(e => e.blobId)
    const messages = entries.map(e => e.message)

    const scenarios: Array<{
      name: string
      streamFactory: () => AsyncIterable<LLMStreamEvent>
      expectedCompletionText: string
    }> = [
      {
        name: 'LLM stream error',
        async* streamFactory() {
          yield { type: 'text_delta', text: 'partial...' }
          throw new Error('rate limit exceeded')
        },
        expectedCompletionText: 'Auto-compaction skipped: summary generation failed.',
      },
      {
        name: 'empty/whitespace summary',
        async* streamFactory() {
          yield { type: 'text_delta', text: '   \n\t  ' }
        },
        expectedCompletionText: 'Auto-compaction skipped: empty summary returned.',
      },
    ]

    for (const scenario of scenarios) {
      const convId = `conv-inline-guard-${scenario.name}`
      const session = createEphemeralSession(convId)
      let blobCounter = 0
      const emittedCases: string[] = []
      const completionMessages: string[] = []

      const gen = performInlineAutoSummarize({
        parsed: { conversationId: convId } as any,
        session,
        allBlobIds,
        summaryArchiveIds: [],
        usedTokensEstimate: 50_000,
        contextTokenLimit: 200_000,
        messages,
        route: {
          provider: {
            name: 'anthropic',
            stream: () => scenario.streamFactory(),
          },
          model: 'claude-sonnet-4',
          maxOutputTokens: 8192,
        } as any,
        readPaths: [],
        allocateBlobId: () => ++blobCounter,
      })

      let returnValue: unknown
      while (true) {
        const next = await gen.next()
        if (next.done) {
          returnValue = next.value
          break
        }
        const msg = next.value.message
        emittedCases.push(msg.case ?? 'unknown')
        if (msg.case === 'interactionUpdate' && msg.value.message.case === 'summaryCompleted')
          completionMessages.push(msg.value.message.value.hookMessage ?? '')
      }

      expect(returnValue).toBeNull()
      expect(emittedCases).not.toContain('kvServerMessage')
      expect(emittedCases).not.toContain('checkpoint')
      expect(blobCounter).toBe(0)
      expect(completionMessages).toEqual([scenario.expectedCompletionText])
    }
  })

  it('skips inline compaction when history blobs are missing, and uses monotonic allocateBlobId + 1M betas on success', async () => {
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: '<user_info>env</user_info>' }),
      makeEntry({ role: 'user', content: 'Inspect project.' }),
      ...Array.from({ length: 6 }, (_, i) => makeTurn(i + 1)).flat(),
    ]
    const allBlobIds = entries.map(e => e.blobId)
    const messages = entries.map(e => e.message)
    const session = createEphemeralSession('conv-missing-and-monotonic')

    // Missing history blob guard: must skip before invoking provider or emitting frames
    const streamSpy = vi.fn()
    const missingGen = performInlineAutoSummarize({
      parsed: { conversationId: 'conv-missing', mode: 'AGENT_MODE_AGENT', historyTurnBlobIds: [] } as any,
      session,
      allBlobIds: [...allBlobIds, 'nonexistent-blob-id'],
      summaryArchiveIds: [],
      usedTokensEstimate: 50_000,
      contextTokenLimit: 1_000_000,
      messages,
      route: {
        provider: { name: 'anthropic', stream: streamSpy },
        model: 'claude-sonnet-4',
        maxOutputTokens: 64_000,
      } as any,
      readPaths: [],
      allocateBlobId: () => 1,
    })
    const missingFirst = await missingGen.next()
    expect(missingFirst.done).toBe(true)
    expect(missingFirst.value).toBeNull()
    expect(streamSpy).not.toHaveBeenCalled()

    // Happy path: monotonic KV IDs starting from caller counter + 1M beta + capped maxTokens
    let capturedRequest: LLMStreamRequest | undefined
    let blobCounter = 10
    const kvIds: number[] = []
    const okGen = performInlineAutoSummarize({
      parsed: {
        conversationId: 'conv-monotonic',
        mode: 'AGENT_MODE_AGENT',
        historyTurnBlobIds: [],
        env: { workspacePaths: [] },
      } as any,
      session,
      allBlobIds,
      summaryArchiveIds: [],
      usedTokensEstimate: 50_000,
      contextTokenLimit: 1_000_000,
      messages,
      route: {
        provider: {
          name: 'anthropic',
          async* stream(req: LLMStreamRequest) {
            capturedRequest = req
            yield { type: 'text_delta', text: 'Concise summary of earlier steps.' }
          },
        },
        model: 'claude-sonnet-4',
        maxOutputTokens: 64_000,
        anthropicBetas: ['fast-mode-2026-02-01', 'custom-beta'],
      } as any,
      readPaths: [],
      allocateBlobId: () => ++blobCounter,
    })

    let okResult: unknown
    while (true) {
      const next = await okGen.next()
      if (next.done) {
        okResult = next.value
        break
      }
      const msg = next.value.message
      if (msg.case === 'kvServerMessage')
        kvIds.push(msg.value.id)
    }

    expect(okResult).not.toBeNull()
    expect(capturedRequest?.maxTokens).toBe(SUMMARY_MAX_OUTPUT_TOKENS)
    expect(capturedRequest?.anthropicBetas).toEqual(['custom-beta', 'context-1m-2025-08-07'])
    expect(kvIds.length).toBeGreaterThanOrEqual(2)
    expect(kvIds).toEqual(Array.from({ length: kvIds.length }, (_, i) => 11 + i))
    expect(blobCounter).toBe(10 + kvIds.length)
  })
})
