import type { HistoryEntry } from '../handlers/agent/historyManager'
import type { LLMMessage, LLMStreamEvent } from '../handlers/llm/types'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeBlob } from '../handlers/agent/blob'
import { cacheBlob, resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { estimateMessagesTokens } from '../handlers/agent/compactionStrategy'
import { computePostCompactionState, performInlineAutoSummarize } from '../handlers/agent/conversationRuntime'
import { estimateContextTokens, getAutoCompactThreshold, shouldTriggerCompaction } from '../handlers/agent/usage'
import { AnthropicProvider } from '../handlers/llm/anthropic'

function makeEntry(message: LLMMessage, extraRaw?: Record<string, unknown>): HistoryEntry {
  const raw: Record<string, unknown> = {
    role: message.role,
    content: message.content,
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
    ...(message.toolName ? { toolName: message.toolName } : {}),
    ...(message.isError !== undefined ? { isError: message.isError } : {}),
    ...extraRaw,
  }
  const blob = encodeBlob(raw)
  cacheBlob(blob.blobId, blob.blobData)
  return { blobId: blob.blobId, raw, message }
}

function makeConversationEntries(pairCount: number, contentChars = 200): HistoryEntry[] {
  const entries: HistoryEntry[] = [
    makeEntry({ role: 'system', content: 'You are a helpful assistant.' }),
    makeEntry({ role: 'user', content: '<user_info>workspace env</user_info>' }),
  ]
  for (let i = 0; i < pairCount; i++) {
    entries.push(makeEntry({ role: 'user', content: `Turn ${i + 1} question: ${'q'.repeat(contentChars)}` }))
    entries.push(makeEntry({ role: 'assistant', content: `Turn ${i + 1} answer: ${'a'.repeat(contentChars)}` }))
  }
  return entries
}

afterEach(() => {
  resetBlobCacheForTests()
})

describe('auto-compaction threshold & usage estimation safety', () => {
  it('returns Infinity and never triggers compaction when maxTokens <= 0 or non-finite', () => {
    expect(getAutoCompactThreshold(0)).toBe(Number.POSITIVE_INFINITY)
    expect(getAutoCompactThreshold(-100)).toBe(Number.POSITIVE_INFINITY)
    expect(getAutoCompactThreshold(Number.NaN)).toBe(Number.POSITIVE_INFINITY)
    expect(shouldTriggerCompaction(100_000, 0)).toBe(false)
    expect(shouldTriggerCompaction(100_000, -1)).toBe(false)
    expect(shouldTriggerCompaction(Number.NaN, 200_000)).toBe(false)
    expect(shouldTriggerCompaction(50_000, Number.POSITIVE_INFINITY)).toBe(false)
  })

  it('scales small windows (32K/64K) with 50% floor while preserving large windows (100K/128K/200K/1M)', () => {
    // 32K small windows (decimal & power-of-two)
    expect(getAutoCompactThreshold(32_000, 8192)).toBe(17_408)
    expect(getAutoCompactThreshold(32_768, 8192)).toBe(18_023)
    expect(getAutoCompactThreshold(32_768, 32_768)).toBe(16_384)

    // 64K small windows (decimal & power-of-two)
    expect(getAutoCompactThreshold(64_000, 8192)).toBe(43_008)
    expect(getAutoCompactThreshold(65_536, 8192)).toBe(44_237)
    expect(getAutoCompactThreshold(65_536, 32_768)).toBe(32_768)

    // Large windows keep expected absolute-buffer thresholds
    expect(getAutoCompactThreshold(100_000, 8192)).toBe(71_808)
    expect(getAutoCompactThreshold(128_000, 8192)).toBe(99_808)
    expect(getAutoCompactThreshold(128_000, 64_000)).toBe(88_000)
    expect(getAutoCompactThreshold(200_000, 8192)).toBe(171_808)
    expect(getAutoCompactThreshold(200_000, 64_000)).toBe(160_000)
    expect(getAutoCompactThreshold(1_000_000, 32_000)).toBe(960_000)

    for (const [win, out] of [
      [32_000, 8192],
      [32_768, 32_768],
      [64_000, 16_384],
      [128_000, 64_000],
      [200_000, 64_000],
      [1_000_000, 32_000],
    ] as const) {
      const threshold = getAutoCompactThreshold(win, out)
      expect(threshold).toBeGreaterThanOrEqual(Math.floor(win * 0.5))
      expect(threshold).toBeLessThan(win)
    }
  })

  it('passes maxOutputTokens through shouldTriggerCompaction', () => {
    // 200K / 8192 -> 171,808; 200K / 64000 -> 160,000
    expect(shouldTriggerCompaction(165_000, 200_000, 8192)).toBe(false)
    expect(shouldTriggerCompaction(165_000, 200_000, 64_000)).toBe(true)

    // 128K / 8192 -> 99,808; 128K / 64000 -> 88,000
    expect(shouldTriggerCompaction(90_000, 128_000, 8192)).toBe(false)
    expect(shouldTriggerCompaction(90_000, 128_000, 64_000)).toBe(true)
  })

  it('guards estimateContextTokens against non-finite values', () => {
    expect(estimateContextTokens({ inputTokens: Number.NaN, outputTokens: 500 })).toBe(500)
    expect(estimateContextTokens({ inputTokens: 1200, outputTokens: Number.NaN })).toBe(1200)
    expect(estimateContextTokens({ inputTokens: Number.POSITIVE_INFINITY, outputTokens: 250 })).toBe(250)
    expect(estimateContextTokens({ inputTokens: 1200, outputTokens: 300 })).toBe(1500)
  })
})

describe('anthropic provider cache usage aggregation & NaN protection', () => {
  async function collectAnthropicDoneEvent(mockUsage: Record<string, unknown>): Promise<Extract<LLMStreamEvent, { type: 'done' }>> {
    const provider = new AnthropicProvider({
      id: 'test-anthropic',
      name: 'Test Anthropic',
      type: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [],
    })

    const fakeStream = {
      async* [Symbol.asyncIterator]() {
        yield {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        }
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'ok' },
        }
        yield {
          type: 'content_block_stop',
          index: 0,
        }
      },
      async finalMessage() {
        return {
          stop_reason: 'end_turn',
          usage: mockUsage,
        }
      },
    }

    ;(provider as unknown as { client: { messages: { stream: () => unknown }, beta: { messages: { stream: () => unknown } } } }).client = {
      messages: { stream: () => fakeStream },
      beta: { messages: { stream: () => fakeStream } },
    }

    let doneEvent: Extract<LLMStreamEvent, { type: 'done' }> | undefined
    for await (const event of provider.stream({
      model: 'claude-sonnet-4',
      messages: [{ role: 'user', content: 'ping' }],
    })) {
      if (event.type === 'done') {
        doneEvent = event
      }
    }
    expect(doneEvent).toBeDefined()
    return doneEvent!
  }

  it('aggregates input_tokens + cache_read_input_tokens + cache_creation_input_tokens into total inputTokens', async () => {
    const done = await collectAnthropicDoneEvent({
      input_tokens: 1_200,
      cache_read_input_tokens: 85_000,
      cache_creation_input_tokens: 15_000,
      output_tokens: 450,
    })

    expect(done.usage).toEqual({
      inputTokens: 101_200,
      outputTokens: 450,
      cacheReadTokens: 85_000,
      cacheWriteTokens: 15_000,
    })
    expect(estimateContextTokens(done.usage)).toBe(101_650)
  })

  it('never produces NaN when Anthropic usage fields are missing or undefined', async () => {
    const allMissing = await collectAnthropicDoneEvent({})
    expect(Number.isFinite(allMissing.usage.inputTokens)).toBe(true)
    expect(Number.isFinite(allMissing.usage.outputTokens)).toBe(true)
    expect(allMissing.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    })

    const partialCacheOnly = await collectAnthropicDoneEvent({
      input_tokens: undefined,
      cache_read_input_tokens: 4_000,
      cache_creation_input_tokens: undefined,
      output_tokens: undefined,
    })
    expect(Number.isFinite(partialCacheOnly.usage.inputTokens)).toBe(true)
    expect(Number.isFinite(partialCacheOnly.usage.outputTokens)).toBe(true)
    expect(partialCacheOnly.usage).toEqual({
      inputTokens: 4_000,
      outputTokens: 0,
      cacheReadTokens: 4_000,
      cacheWriteTokens: undefined,
    })
  })
})

describe('net-reduction guard & fixed-overhead 3-strike circuit breaker', () => {
  it('aborts commit and returns null when compacted tokens do not decrease', async () => {
    const entries = makeConversationEntries(6, 100)
    const allBlobIds = entries.map(e => e.blobId)
    const messages = entries.map(e => e.message)

    const emittedCases: string[] = []
    const completionMessages: string[] = []

    const gen = performInlineAutoSummarize({
      parsed: {
        conversationId: 'conv-net-reduction-guard',
        mode: 'AGENT_MODE_AGENT',
        historyTurnBlobIds: [],
        env: { workspacePaths: [] },
      } as any,
      allBlobIds,
      summaryArchiveIds: [],
      usedTokensEstimate: 50_000,
      contextTokenLimit: 200_000,
      messages,
      route: {
        provider: {
          name: 'anthropic',
          async* stream() {
            yield { type: 'text_delta', text: 'bloated summary '.repeat(2_000) }
          },
        },
        model: 'claude-sonnet-4',
        maxOutputTokens: 8192,
      } as any,
      readPaths: [],
    })

    let result: Awaited<ReturnType<typeof gen.next>>['value'] = null
    while (true) {
      const next = await gen.next()
      if (next.done) {
        result = next.value
        break
      }
      const msg = next.value.message
      emittedCases.push(msg.case ?? 'unknown')
      if (msg.case === 'interactionUpdate' && msg.value.message.case === 'summaryCompleted') {
        completionMessages.push(msg.value.message.value.hookMessage ?? '')
      }
    }

    expect(result).toBeNull()
    expect(emittedCases).not.toContain('kvServerMessage')
    expect(emittedCases).not.toContain('conversationCheckpointUpdate')
    expect(completionMessages).toEqual(['Auto-compaction skipped: no net token reduction.'])
  })

  it('preserves fixed request overhead in computePostCompactionState so no-progress loops trip the 3-strike breaker', async () => {
    // 32K window with 8192 maxOutput -> threshold = 17,408 tokens
    const contextTokenLimit = 32_000
    const maxOutputTokens = 8192
    const entries = makeConversationEntries(8, 1_200)
    const allBlobIds = entries.map(e => e.blobId)
    const messages = entries.map(e => e.message)
    const historyTokens = estimateMessagesTokens(entries.map(e => e.message))
    // Simulate 16,000 tokens of fixed system/tool-schema request overhead on top of history
    const fixedOverhead = 16_000
    const simulatedUsedTokensEstimate = historyTokens + fixedOverhead

    const gen = performInlineAutoSummarize({
      parsed: {
        conversationId: 'conv-overhead-circuit-breaker',
        mode: 'AGENT_MODE_AGENT',
        historyTurnBlobIds: [],
        env: { workspacePaths: [] },
      } as any,
      allBlobIds,
      summaryArchiveIds: [],
      usedTokensEstimate: simulatedUsedTokensEstimate,
      contextTokenLimit,
      messages,
      route: {
        provider: {
          name: 'anthropic',
          async* stream() {
            yield { type: 'text_delta', text: 'Compact summary of earlier turns.' }
          },
        },
        model: 'claude-sonnet-4',
        maxOutputTokens,
      } as any,
      readPaths: [],
    })

    let compactionResult: Awaited<ReturnType<typeof gen.next>>['value'] = null
    while (true) {
      const next = await gen.next()
      if (next.done) {
        compactionResult = next.value
        break
      }
    }

    expect(compactionResult).not.toBeNull()
    expect(compactionResult!.previousEstimatedTokens).toBe(historyTokens)
    // Compacted message tokens alone are below threshold, so without preserving fixed overhead
    // consecutiveFailures would falsely reset to 0 and loop forever.
    expect(compactionResult!.newUsedTokens).toBeLessThan(getAutoCompactThreshold(contextTokenLimit, maxOutputTokens))

    let consecutiveFailures = 0
    for (let strike = 1; strike <= 3; strike++) {
      const state = computePostCompactionState({
        usedTokensEstimate: simulatedUsedTokensEstimate,
        previousEstimatedTokens: compactionResult!.previousEstimatedTokens,
        compactedUsedTokens: compactionResult!.newUsedTokens,
        contextTokenLimit,
        maxOutputTokens,
        consecutiveFailures,
      })
      expect(state.overhead).toBe(fixedOverhead)
      expect(state.nextUsedTokensEstimate).toBe(compactionResult!.newUsedTokens + fixedOverhead)
      expect(state.stillAboveThreshold).toBe(true)
      expect(state.nextConsecutiveFailures).toBe(strike)
      consecutiveFailures = state.nextConsecutiveFailures
    }
    expect(consecutiveFailures).toBe(3)

    // When projected post-compaction estimate (including overhead) drops below threshold, failures reset to 0
    const healthyState = computePostCompactionState({
      usedTokensEstimate: simulatedUsedTokensEstimate,
      previousEstimatedTokens: compactionResult!.previousEstimatedTokens,
      compactedUsedTokens: compactionResult!.newUsedTokens,
      contextTokenLimit: 200_000,
      maxOutputTokens,
      consecutiveFailures: 2,
    })
    expect(healthyState.overhead).toBe(fixedOverhead)
    expect(healthyState.stillAboveThreshold).toBe(false)
    expect(healthyState.nextConsecutiveFailures).toBe(0)

    // Overhead is clamped to >= 0 when usedTokensEstimate < previousEstimatedTokens
    const zeroOverheadState = computePostCompactionState({
      usedTokensEstimate: 5_000,
      previousEstimatedTokens: 8_000,
      compactedUsedTokens: 3_000,
      contextTokenLimit: 200_000,
      maxOutputTokens,
      consecutiveFailures: 1,
    })
    expect(zeroOverheadState.overhead).toBe(0)
    expect(zeroOverheadState.nextUsedTokensEstimate).toBe(3_000)
    expect(zeroOverheadState.stillAboveThreshold).toBe(false)
    expect(zeroOverheadState.nextConsecutiveFailures).toBe(0)
  })
})
