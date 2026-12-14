import type { HistoryEntry } from '../handlers/agent/historyManager'
import type { LLMMessage, LLMStreamEvent } from '../handlers/llm/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeBlob } from '../handlers/agent/blob'
import { cacheBlob, resetBlobCacheForTests } from '../handlers/agent/blobStore'
import {
  acquireCompactionLock,
  isCompactionInProgress,
  tryAcquireCompactionLock,
} from '../handlers/agent/compactionLock'
import {
  createCompactionArtifacts,
  estimateEntriesTokens,
  estimateMessageTokens,
  estimateTextTokens,
  isCompactionContinuationEntry,
  isImageOnlyUserEntry,
  isSummaryEntry,
  isUserInstruction,
  planCompaction,
} from '../handlers/agent/compactionStrategy'
import {
  COMPACTION_CONTINUATION_TEXT,
  COMPACTION_SUMMARY_PREFIX,
  IMAGE_BLOCK_ESTIMATED_TOKENS,
  SUMMARY_MAX_OUTPUT_TOKENS,
} from '../handlers/agent/constants'
import { computePostCompactionState, performInlineAutoSummarize, restoreThinkingSourceModels } from '../handlers/agent/conversationRuntime'
import { hydrateHistoryEntries, materializeHistoryEntries, repairHistoryEntries } from '../handlers/agent/historyManager'
import { createEphemeralSession, pushSessionMessage } from '../handlers/agent/session'
import {
  resolveSummaryAnthropicBetas,
  resolveSummaryMaxOutputTokens,
  streamSummaryWithHeartbeat,
} from '../handlers/agent/summarizeRuntime'
import { estimateContextTokens, getAutoCompactThreshold, shouldTriggerCompaction } from '../handlers/agent/usage'
import { AnthropicProvider } from '../handlers/llm/anthropic'
import { assertValidAnthropicToolUseContract } from '../handlers/llm/anthropicContract'
import { encodeAnthropicRequestMessages, encodeGeminiRequestMessages } from '../handlers/llm/conversationCodec'
import {
  createTransformDiagnostics,
  repairConversationHistory,
  transformMessages,
} from '../handlers/llm/transformMessages'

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

function makeToolRound(index: number, opts?: {
  toolResultChars?: number
  toolName?: string
  withThinking?: boolean
  withImage?: boolean
  sourceModel?: string
  signature?: string
}): HistoryEntry[] {
  const callId = `call_${index}`
  const toolName = opts?.toolName ?? 'Read'
  const blocks: Exclude<LLMMessage['content'], string> = []
  if (opts?.withThinking) {
    blocks.push({
      type: 'thinking',
      text: `reasoning step ${index}`,
      signature: opts.signature ?? `sig_${index}`,
      sourceModel: opts.sourceModel ?? 'anthropic:claude-sonnet-4',
    })
  }
  blocks.push({ type: 'tool_use', id: callId, name: toolName, input: { path: `file_${index}.ts` } })

  const entries: HistoryEntry[] = [
    makeEntry({ role: 'assistant', content: blocks }),
    makeEntry({
      role: 'tool',
      toolCallId: callId,
      toolName,
      content: `result-${index}:${'x'.repeat(opts?.toolResultChars ?? 200)}`,
    }),
  ]
  if (opts?.withImage) {
    entries.push(makeEntry({
      role: 'user',
      content: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    }))
  }
  return entries
}

function makeParallelToolRound(roundIndex: number, opts?: {
  parallelCount?: number
  toolResultChars?: number
  imageCount?: number
  withThinking?: boolean
}): HistoryEntry[] {
  const parallelCount = opts?.parallelCount ?? 3
  const toolResultChars = opts?.toolResultChars ?? 1200
  const imageCount = opts?.imageCount ?? 1
  const blocks: Exclude<LLMMessage['content'], string> = []
  if (opts?.withThinking) {
    blocks.push({
      type: 'thinking',
      text: `parallel reasoning round ${roundIndex}`,
      signature: `sig_parallel_${roundIndex}`,
      sourceModel: 'anthropic:claude-sonnet-4',
    })
  }
  for (let c = 1; c <= parallelCount; c++) {
    blocks.push({
      type: 'tool_use',
      id: `call_r${roundIndex}_${c}`,
      name: 'Read',
      input: { path: `round_${roundIndex}_file_${c}.png` },
    })
  }

  const entries: HistoryEntry[] = [
    makeEntry({ role: 'assistant', content: blocks }),
  ]
  for (let c = 1; c <= parallelCount; c++) {
    entries.push(makeEntry({
      role: 'tool',
      toolCallId: `call_r${roundIndex}_${c}`,
      toolName: 'Read',
      content: `round-${roundIndex}-res-${c}:${'a'.repeat(toolResultChars)}`,
    }))
  }
  for (let img = 0; img < imageCount; img++) {
    entries.push(makeEntry({
      role: 'user',
      content: [{ type: 'image', mimeType: 'image/png', data: `img_r${roundIndex}_${img}` }],
    }))
  }
  return entries
}

function assertProviderContracts(messages: LLMMessage[], opts?: { expectThinkingFirstAfterContinuation?: boolean }): void {
  const anthropicMessages = transformMessages(messages, 'anthropic', undefined, 'claude-sonnet-4')
  const encodedAnthropic = encodeAnthropicRequestMessages(anthropicMessages)
  expect(() => assertValidAnthropicToolUseContract(encodedAnthropic.messages)).not.toThrow()
  for (let i = 1; i < encodedAnthropic.messages.length; i++) {
    expect(
      encodedAnthropic.messages[i].role === 'assistant' && encodedAnthropic.messages[i - 1].role === 'assistant',
    ).toBe(false)
  }

  const geminiMessages = transformMessages(messages, 'gemini', undefined, 'gemini-2.5-pro')
  const encodedGemini = encodeGeminiRequestMessages(geminiMessages)
  for (let i = 1; i < encodedGemini.contents.length; i++) {
    expect(
      encodedGemini.contents[i].role === 'model' && encodedGemini.contents[i - 1].role === 'model',
    ).toBe(false)
  }

  if (opts?.expectThinkingFirstAfterContinuation) {
    const anthropicContIdx = encodedAnthropic.messages.findIndex(
      m => m.role === 'user' && m.content === COMPACTION_CONTINUATION_TEXT,
    )
    expect(anthropicContIdx).toBeGreaterThanOrEqual(0)
    const nextAnthropicAssistant = encodedAnthropic.messages[anthropicContIdx + 1]
    expect(nextAnthropicAssistant?.role).toBe('assistant')
    expect(Array.isArray(nextAnthropicAssistant?.content)).toBe(true)
    expect((nextAnthropicAssistant?.content as Array<{ type: string }>)[0]?.type).toBe('thinking')

    const geminiContIdx = encodedGemini.contents.findIndex(
      c => c.role === 'user' && c.parts?.some(p => 'text' in p && p.text === COMPACTION_CONTINUATION_TEXT),
    )
    expect(geminiContIdx).toBeGreaterThanOrEqual(0)
    const nextGeminiModel = encodedGemini.contents[geminiContIdx + 1]
    expect(nextGeminiModel?.role).toBe('model')
    expect((nextGeminiModel?.parts?.[0] as { thought?: boolean } | undefined)?.thought).toBe(true)
  }
}

afterEach(() => {
  vi.useRealTimers()
  resetBlobCacheForTests()
})

describe('usage threshold & small-window safety', () => {
  it('returns Infinity and never triggers compaction when maxTokens <= 0 or non-finite', () => {
    expect(getAutoCompactThreshold(0)).toBe(Number.POSITIVE_INFINITY)
    expect(getAutoCompactThreshold(-100)).toBe(Number.POSITIVE_INFINITY)
    expect(getAutoCompactThreshold(Number.NaN)).toBe(Number.POSITIVE_INFINITY)
    expect(shouldTriggerCompaction(100000, 0)).toBe(false)
    expect(shouldTriggerCompaction(100000, -1)).toBe(false)
    expect(shouldTriggerCompaction(Number.NaN, 200000)).toBe(false)
  })

  it('produces safe positive thresholds on 16K/32K/64K small windows while preserving large-window values', () => {
    // Large windows keep exact expected thresholds
    expect(getAutoCompactThreshold(100_000, 8192)).toBe(71_808)
    expect(getAutoCompactThreshold(200_000, 8192)).toBe(171_808)
    expect(getAutoCompactThreshold(200_000, 64_000)).toBe(160_000)
    expect(getAutoCompactThreshold(1_000_000, 32_000)).toBe(960_000)

    // Decimal & power-of-two small windows stay safely positive (>= 50% and < maxTokens)
    expect(getAutoCompactThreshold(64_000, 8192)).toBe(43_008)
    expect(getAutoCompactThreshold(65_536, 8192)).toBe(44_237)
    expect(getAutoCompactThreshold(32_000, 8192)).toBe(17_408)
    expect(getAutoCompactThreshold(32_768, 8192)).toBe(18_023)
    expect(getAutoCompactThreshold(32_768, 32_768)).toBe(16_384)
    expect(getAutoCompactThreshold(16_000, 8192)).toBe(8_000)
    expect(getAutoCompactThreshold(16_384, 8192)).toBe(8_192)
    for (const [win, out] of [
      [16_384, 8192],
      [16_384, 16_384],
      [32_768, 8192],
      [32_768, 32_768],
      [65_536, 16_384],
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
  })

  it('guards estimateContextTokens against NaN', () => {
    expect(estimateContextTokens({ inputTokens: Number.NaN, outputTokens: 500 })).toBe(500)
    expect(estimateContextTokens({ inputTokens: 1200, outputTokens: Number.NaN })).toBe(1200)
    expect(estimateContextTokens({ inputTokens: 1200, outputTokens: 300 })).toBe(1500)
  })
})

describe('token estimation accuracy', () => {
  it('estimates CJK, non-ASCII, and ASCII text accurately', () => {
    expect(estimateTextTokens('')).toBe(0)
    expect(estimateTextTokens('abcd')).toBe(1) // 4 ASCII chars -> 1 token
    expect(estimateTextTokens('你好世界')).toBe(4) // 4 CJK chars -> 4 tokens
    expect(estimateTextTokens('Привет')).toBe(3) // 6 Cyrillic chars -> 3 tokens
  })

  it('counts image blocks at 1600 tokens each and real GetDynamicTools tool results without placeholder shrinkage', () => {
    expect(IMAGE_BLOCK_ESTIMATED_TOKENS).toBe(1600)
    const imgMsg: LLMMessage = {
      role: 'user',
      content: [{ type: 'image', mimeType: 'image/png', data: 'abc' }],
    }
    expect(estimateMessageTokens(imgMsg)).toBe(1600)

    const twoImagesMsg: LLMMessage = {
      role: 'user',
      content: [
        { type: 'image', mimeType: 'image/png', data: 'abc' },
        { type: 'image', mimeType: 'image/jpeg', data: 'def' },
      ],
    }
    expect(estimateMessageTokens(twoImagesMsg)).toBe(3200)

    const largeSchema = 'x'.repeat(24_000) // ~6000 tokens
    const toolRoleMsg: LLMMessage = {
      role: 'tool',
      toolCallId: 'c1',
      toolName: 'GetDynamicTools',
      content: largeSchema,
    }
    expect(estimateMessageTokens(toolRoleMsg)).toBe(6000)

    const anthropicBlockMsg: LLMMessage = {
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 'c1', toolName: 'GetDynamicTools', content: largeSchema }],
    }
    expect(estimateMessageTokens(anthropicBlockMsg)).toBeGreaterThanOrEqual(6000)
  })
})

describe('planCompaction on long tool chains', () => {
  it('compacts long consecutive assistant(tool_use) -> tool(result) chains instead of rewinding to 0', () => {
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: '<user_info>env</user_info>' }),
      makeEntry({ role: 'user', content: 'Please refactor the parser and run all tests.' }),
      ...Array.from({ length: 10 }, (_, i) => makeToolRound(i + 1)).flat(),
    ]

    const plan = planCompaction(entries, { maxTokens: 200_000 })
    expect(plan.leading.length).toBe(2)
    expect(plan.summarizeEntries.length).toBeGreaterThan(0)
    expect(plan.replacedEntries.length).toBeGreaterThan(0)
    // Latest user instruction pinned into keepTail and kept in summarizeEntries for context
    expect(plan.keepTail[0].message.role).toBe('user')
    expect(plan.keepTail[0].message.content).toBe('Please refactor the parser and run all tests.')
    expect(plan.keepTail[1].message.role).toBe('assistant')
    expect(plan.summarizeEntries.some(e => e.blobId === plan.keepTail[0].blobId)).toBe(true)
    expect(plan.replacedEntries.some(e => e.blobId === plan.keepTail[0].blobId)).toBe(false)
  })

  it.each([
    { label: '128K window', windowLimit: 128_000, maxOutputTokens: 8192, toolResultChars: 32_000 },
    { label: '200K window', windowLimit: 200_000, maxOutputTokens: 64_000, toolResultChars: 40_000 },
  ])('simulates a 40-round serial tool chain on $label without runaway growth, repeated triggers, or lost user goal', ({ windowLimit, maxOutputTokens, toolResultChars }) => {
    const originalInstruction = 'Refactor the entire parser pipeline and verify every module passes.'
    let entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: `System prompt: ${'s'.repeat(4_000)}` }),
      makeEntry({ role: 'user', content: `<user_info>${'e'.repeat(2_000)}</user_info>` }),
      makeEntry({ role: 'user', content: originalInstruction }),
    ]
    let summaryArchiveIds: string[] = []
    const compactionRounds: number[] = []
    const threshold = getAutoCompactThreshold(windowLimit, maxOutputTokens)

    for (let round = 1; round <= 40; round++) {
      entries = [
        ...entries,
        ...makeToolRound(round, { toolResultChars, withThinking: true }),
      ]

      const usedBefore = estimateEntriesTokens(entries)
      if (shouldTriggerCompaction(usedBefore, windowLimit, maxOutputTokens)) {
        const repaired = repairHistoryEntries(entries)
        const plan = planCompaction(repaired, { maxTokens: windowLimit })

        expect(plan.summarizeEntries.length).toBeGreaterThan(0)
        expect(plan.replacedEntries.length).toBeGreaterThan(0)
        // Must never compact solely prior summaries/continuations
        expect(
          plan.replacedEntries.some(e => !isSummaryEntry(e) && !isCompactionContinuationEntry(e)),
        ).toBe(true)

        const artifacts = createCompactionArtifacts({
          plan,
          summaryText: `Round ${round} progress: inspected files up to file_${round}.ts.`,
          previousSummaryArchiveIds: summaryArchiveIds,
        })
        summaryArchiveIds = artifacts.nextSummaryArchiveIds
        entries = hydrateHistoryEntries(artifacts.nextRootBlobIds)
        compactionRounds.push(round)

        const usedAfter = estimateEntriesTokens(entries)
        expect(usedAfter).toBeLessThan(usedBefore)
        expect(usedAfter).toBeLessThan(threshold)
        expect(usedAfter).toBeLessThan(windowLimit)

        // Ensure an immediate re-plan right after compaction does NOT compact only the old summary
        const immediatePlan = planCompaction(repairHistoryEntries(entries), { maxTokens: windowLimit })
        if (immediatePlan.replacedEntries.length > 0) {
          expect(
            immediatePlan.replacedEntries.some(e => !isSummaryEntry(e) && !isCompactionContinuationEntry(e)),
          ).toBe(true)
        }
      }

      // Context stays bounded inside the window on every round and original user task is preserved
      expect(estimateEntriesTokens(entries)).toBeLessThan(windowLimit)
      expect(entries.some(e => e.message.role === 'user' && e.message.content === originalInstruction)).toBe(true)
    }

    // Multiple compactions occurred over 40 rounds, never back-to-back on consecutive rounds
    expect(compactionRounds.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < compactionRounds.length; i++) {
      expect(compactionRounds[i] - compactionRounds[i - 1]).toBeGreaterThan(1)
    }
    expect(summaryArchiveIds.length).toBe(compactionRounds.length)

    // Final compacted history satisfies both Anthropic and Gemini contracts
    assertProviderContracts(entries.map(e => e.message))
  })

  it('shrinks keepTail by atomic execution units (including Read images) to fit tailBudget', () => {
    // maxTokens = 40_000 -> tailBudget = 10_000 tokens (~40_000 ASCII chars)
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: 'Inspect these screenshots and fix layout.' }),
      ...makeToolRound(1, { toolResultChars: 20_000, withImage: true }),
      ...makeToolRound(2, { toolResultChars: 24_000, withImage: true }), // ~6000 + 1600 = 7600 tokens
      ...makeToolRound(3, { toolResultChars: 24_000, withImage: true }), // ~7600 tokens
    ]

    const plan = planCompaction(entries, { maxTokens: 40_000 })
    // Rounds 2+3 together exceed tailBudget (15200 > 10000), so only round 3 (+ pinned user) remains
    expect(plan.keepTail[0].message.content).toBe('Inspect these screenshots and fix layout.')
    // Round 3 stays intact as [assistant, tool, imageUser]
    expect(plan.keepTail.length).toBe(4)
    expect(plan.keepTail[1].message.role).toBe('assistant')
    expect(plan.keepTail[2].message.role).toBe('tool')
    expect(isImageOnlyUserEntry(plan.keepTail[3])).toBe(true)
    expect(estimateEntriesTokens(plan.keepTail.slice(1))).toBeLessThanOrEqual(10_000)
  })

  it('splits 12 rounds x 3 parallel tool calls + Read image-only user messages strictly on atomic execution units', () => {
    // Each round = 1 assistant(3 tool_use) + 3 tool(result ~2000 chars = 500 tok each => 1500) + 1 image user (1600 tok)
    // => ~3200 tokens per round. 12 rounds => ~38.4K tokens.
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: '<user_info>env</user_info>' }),
      makeEntry({ role: 'user', content: 'Compare all 12 screenshot batches and list regressions.' }),
      ...Array.from({ length: 12 }, (_, i) => makeParallelToolRound(i + 1, { parallelCount: 3, toolResultChars: 2000, imageCount: 1, withThinking: true })).flat(),
    ]

    // Verify image entry is counted at exactly 1600 tokens
    const firstImageEntry = entries.find(isImageOnlyUserEntry)!
    expect(estimateMessageTokens(firstImageEntry.message)).toBe(1600)

    // Test both 64K (tailBudget = 16_000) and 40K (tailBudget = 10_000)
    for (const maxTokens of [64_000, 40_000]) {
      const tailBudget = Math.floor(maxTokens * 0.25)
      const plan = planCompaction(entries, { maxTokens })

      expect(plan.keepTail[0].message.role).toBe('user')
      expect(plan.keepTail[0].message.content).toBe('Compare all 12 screenshot batches and list regressions.')

      // Last entry of summarizeEntries must be the trailing image-only user message of a complete round
      expect(isImageOnlyUserEntry(plan.summarizeEntries.at(-1)!)).toBe(true)

      // Remaining tail entries must consist exclusively of intact 5-entry units: [assistant(3), tool1, tool2, tool3, imageUser]
      const tailUnits = plan.keepTail.slice(1)
      expect(tailUnits.length).toBeGreaterThanOrEqual(5)
      expect(tailUnits.length % 5).toBe(0)
      expect(estimateEntriesTokens(tailUnits)).toBeLessThanOrEqual(tailBudget)

      for (let i = 0; i < tailUnits.length; i += 5) {
        const assistantEntry = tailUnits[i]
        expect(assistantEntry.message.role).toBe('assistant')
        const toolUses = (assistantEntry.message.content as Exclude<LLMMessage['content'], string>).filter(b => b.type === 'tool_use')
        expect(toolUses.length).toBe(3)
        expect(tailUnits[i + 1].message.role).toBe('tool')
        expect(tailUnits[i + 2].message.role).toBe('tool')
        expect(tailUnits[i + 3].message.role).toBe('tool')
        expect([
          tailUnits[i + 1].message.toolCallId,
          tailUnits[i + 2].message.toolCallId,
          tailUnits[i + 3].message.toolCallId,
        ]).toEqual(toolUses.map(tu => tu.id))
        expect(isImageOnlyUserEntry(tailUnits[i + 4])).toBe(true)
      }

      // Artifacts must satisfy both Anthropic and Gemini parallel tool contracts
      const artifacts = createCompactionArtifacts({
        plan,
        summaryText: 'Summarized earlier screenshot batches.',
        previousSummaryArchiveIds: [],
      })
      const hydratedMessages = hydrateHistoryEntries(artifacts.nextRootBlobIds).map(e => e.message)
      assertProviderContracts(hydratedMessages)

      // Gemini merges 3 parallel tool results into a single user Content with 3 functionResponse parts
      const encodedGemini = encodeGeminiRequestMessages(
        transformMessages(hydratedMessages, 'gemini', undefined, 'gemini-2.5-pro'),
      )
      for (let i = 0; i < encodedGemini.contents.length; i++) {
        const turn = encodedGemini.contents[i]
        const fnCalls = turn.parts?.filter(p => 'functionCall' in p) ?? []
        if (fnCalls.length > 0) {
          const nextTurn = encodedGemini.contents[i + 1]
          expect(nextTurn?.role).toBe('user')
          const fnResps = nextTurn?.parts?.filter(p => 'functionResponse' in p) ?? []
          expect(fnResps.length).toBe(fnCalls.length)
        }
      }
    }
  })

  it('never drops the final atomic execution unit even when it exceeds tailBudget', () => {
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: 'Read this huge file.' }),
      ...makeToolRound(1, { toolResultChars: 1000 }),
      ...makeToolRound(2, { toolResultChars: 80_000, withImage: true }), // > tailBudget
    ]

    const plan = planCompaction(entries, { maxTokens: 40_000 })
    expect(plan.keepTail.some(e => e.message.role === 'assistant')).toBe(true)
    expect(plan.keepTail.some(e => e.message.role === 'tool')).toBe(true)
    expect(plan.keepTail.some(isImageOnlyUserEntry)).toBe(true)
  })

  it('skips meaningless compaction when replaced entries are empty or only prior summaries (even after repairHistoryEntries strips providerOptions)', () => {
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: '<user_info>env</user_info>' }),
      makeEntry(
        { role: 'assistant', content: `${COMPACTION_SUMMARY_PREFIX}Earlier summary.` },
        { providerOptions: { cursor: { isSummary: true } } },
      ),
      makeEntry({ role: 'user', content: 'Keep working on task X.' }),
      ...makeToolRound(1),
    ]

    // repairHistoryEntries strips providerOptions.cursor.isSummary
    const repaired = repairHistoryEntries(entries)
    expect(isSummaryEntry(repaired[2])).toBe(true)

    const plan = planCompaction(repaired, { maxTokens: 200_000 })
    // User instruction would be pinned, leaving only the prior summary in replacedEntries -> skipped!
    expect(plan.summarizeEntries).toEqual([])
    expect(plan.replacedEntries).toEqual([])
  })

  it('rejects non-instruction user messages in isUserInstruction', () => {
    // Valid user instructions
    expect(isUserInstruction(makeEntry({ role: 'user', content: 'Real user task' }))).toBe(true)
    expect(isUserInstruction(makeEntry({
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect this screenshot' },
        { type: 'image', mimeType: 'image/png', data: 'abc' },
      ],
    }))).toBe(true)

    // Non-user roles
    expect(isUserInstruction(makeEntry({ role: 'assistant', content: 'hello' }))).toBe(false)
    expect(isUserInstruction(makeEntry({ role: 'tool', toolCallId: 'c1', content: 'ok' }))).toBe(false)
    expect(isUserInstruction(makeEntry({ role: 'system', content: 'sys' }))).toBe(false)

    // Whitespace-only text (string & content block array)
    expect(isUserInstruction(makeEntry({ role: 'user', content: '   \n\t  ' }))).toBe(false)
    expect(isUserInstruction(makeEntry({
      role: 'user',
      content: [{ type: 'text', text: '  \n\t  ' }],
    }))).toBe(false)

    // Textified orphan tool results (both string & content block array)
    expect(isUserInstruction(makeEntry({ role: 'user', content: '[Prior tool result: Read]\nhello' }))).toBe(false)
    expect(isUserInstruction(makeEntry({ role: 'user', content: '[previous tool result: Read]\nhello' }))).toBe(false)
    expect(isUserInstruction(makeEntry({
      role: 'user',
      content: [{ type: 'text', text: '[Prior tool result: Shell]\nexit 0' }],
    }))).toBe(false)
    expect(isUserInstruction(makeEntry({
      role: 'user',
      content: [{ type: 'text', text: '[previous tool result: Shell]\nexit 0' }],
    }))).toBe(false)

    // Continuation messages (string, array, and providerOptions flag)
    expect(isUserInstruction(makeEntry({ role: 'user', content: COMPACTION_CONTINUATION_TEXT }))).toBe(false)
    expect(isUserInstruction(makeEntry({
      role: 'user',
      content: [{ type: 'text', text: COMPACTION_CONTINUATION_TEXT }],
    }))).toBe(false)
    expect(isUserInstruction(makeEntry(
      { role: 'user', content: 'Custom continuation marker' },
      { providerOptions: { cursor: { isCompactionContinuation: true } } },
    ))).toBe(false)
    expect(isCompactionContinuationEntry(makeEntry({ role: 'user', content: COMPACTION_CONTINUATION_TEXT }))).toBe(true)

    // Image-only & mixed tool_result user messages
    expect(isUserInstruction(makeEntry({
      role: 'user',
      content: [{ type: 'image', mimeType: 'image/png', data: 'abc' }],
    }))).toBe(false)
    expect(isUserInstruction(makeEntry({
      role: 'user',
      content: [
        { type: 'tool_result', toolUseId: 'c1', content: 'ok' },
        { type: 'text', text: 'mixed text' },
      ],
    }))).toBe(false)
  })
})

describe('gemini & anthropic role alternation contract', () => {
  it('inserts continuation user message and keeps thinking first when oversized user prompt cannot be pinned', () => {
    // maxTokens = 40_000 -> tailBudget = 10_000 tokens
    // User prompt is 60_000 ASCII chars (~15_000 tokens > tailBudget)
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: '<user_info>env</user_info>' }),
      makeEntry({ role: 'user', content: `Huge pasted log: ${'z'.repeat(60_000)}` }),
      ...Array.from({ length: 6 }, (_, i) => makeToolRound(i + 1, { toolResultChars: 800, withThinking: true })).flat(),
    ]

    const plan = planCompaction(entries, { maxTokens: 40_000 })
    // Oversized user prompt was NOT pinned, so keepTail starts with assistant([thinking, tool_use])
    expect(plan.keepTail[0].message.role).toBe('assistant')

    const artifacts = createCompactionArtifacts({
      plan,
      summaryText: 'User pasted a huge log; inspected files 1..3.',
      previousSummaryArchiveIds: [],
    })
    expect(artifacts.continuationBlobId).toBeTruthy()
    expect(artifacts.continuationBlobData).toBeTruthy()

    const hydrated = hydrateHistoryEntries(artifacts.nextRootBlobIds)
    const messages = hydrated.map(e => e.message)
    // Roles: system -> user(preamble) -> assistant(summary) -> user(continuation) -> assistant([thinking, tool_use])...
    expect(messages[2].role).toBe('assistant')
    expect(messages[3].role).toBe('user')
    expect(messages[3].content).toBe(COMPACTION_CONTINUATION_TEXT)
    expect(messages[4].role).toBe('assistant')

    assertProviderContracts(messages, { expectThinkingFirstAfterContinuation: true })
  })

  it('inserts continuation user message and keeps thinking first when keepTail already contains a later user follow-up (pinned is empty)', () => {
    // body has 11 entries (> LONG_BODY_THRESHOLD=8 -> keepTailCount=6):
    // [0] user(initial)
    // [1,2] round 1 (assistant, tool)
    // [3,4] round 2 (assistant, tool)
    // [5,6] round 3 (assistant([thinking, tool_use]), tool)  <-- keepTail[0]!
    // [7,8] round 4 (assistant([thinking, tool_use]), tool)
    // [9]   user('Follow-up: also check error handling.')   <-- real user instruction already in keepTail!
    // [10]  assistant('Checking error handling now.')
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: '<user_info>env</user_info>' }),
      makeEntry({ role: 'user', content: 'Initial task: audit parser.' }),
      ...makeToolRound(1, { toolResultChars: 400, withThinking: true }),
      ...makeToolRound(2, { toolResultChars: 400, withThinking: true }),
      ...makeToolRound(3, { toolResultChars: 400, withThinking: true }),
      ...makeToolRound(4, { toolResultChars: 400, withThinking: true }),
      makeEntry({ role: 'user', content: 'Follow-up: also check error handling.' }),
      makeEntry({ role: 'assistant', content: 'Checking error handling now.' }),
    ]

    const plan = planCompaction(entries, { maxTokens: 200_000 })
    // keepTail already has a user follow-up, so no earlier user was pinned and keepTail[0] is assistant([thinking, tool_use])
    expect(plan.keepTail[0].message.role).toBe('assistant')
    expect(plan.keepTail.some(e => e.message.content === 'Follow-up: also check error handling.')).toBe(true)
    expect(plan.keepTail.some(e => e.message.content === 'Initial task: audit parser.')).toBe(false)

    const artifacts = createCompactionArtifacts({
      plan,
      summaryText: 'Completed initial audit rounds 1..2.',
      previousSummaryArchiveIds: [],
    })
    expect(artifacts.continuationBlobId).toBeTruthy()

    const messages = hydrateHistoryEntries(artifacts.nextRootBlobIds).map(e => e.message)
    expect(messages[2].role).toBe('assistant')
    expect(messages[3].role).toBe('user')
    expect(messages[3].content).toBe(COMPACTION_CONTINUATION_TEXT)
    expect(messages[4].role).toBe('assistant')

    assertProviderContracts(messages, { expectThinkingFirstAfterContinuation: true })
  })

  it('never produces consecutive user messages when keepTail starts on image-only user, textified prior tool result, or stale continuation (P1-1 + P2-4)', () => {
    // Case A: standalone image-only user message at initial keepTail[0] (body.length=12, keepTailCount=6 -> body[6])
    const imageTailEntries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: 'Analyze the attached screenshots.' }),
      ...makeToolRound(1, { toolResultChars: 1200 }),
      ...makeToolRound(2, { toolResultChars: 1200 }),
      makeEntry({ role: 'assistant', content: 'Ready for the next screenshot.' }),
      makeEntry({ role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'standalone_img' }] }),
      ...makeToolRound(3, { toolResultChars: 1200 }),
      ...makeToolRound(4, { toolResultChars: 1200 }),
      makeEntry({ role: 'assistant', content: 'Finished reviewing.' }),
    ]
    const imagePlan = planCompaction(imageTailEntries, { maxTokens: 200_000 })
    expect(isImageOnlyUserEntry(imagePlan.keepTail[0])).toBe(true)
    for (let i = 1; i < imagePlan.keepTail.length; i++) {
      expect(
        imagePlan.keepTail[i].message.role === 'user' && imagePlan.keepTail[i - 1].message.role === 'user',
      ).toBe(false)
    }

    // Case B: textified "[Prior tool result: ...]" user message at initial keepTail[0] (body[6])
    const priorToolResultEntries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: 'Run diagnostics.' }),
      ...makeToolRound(1, { toolResultChars: 1200 }),
      ...makeToolRound(2, { toolResultChars: 1200 }),
      makeEntry({ role: 'assistant', content: 'Earlier step done.' }),
      makeEntry({ role: 'user', content: '[Prior tool result: Read]\nlegacy textified output' }),
      ...makeToolRound(3, { toolResultChars: 1200 }),
      ...makeToolRound(4, { toolResultChars: 1200 }),
      makeEntry({ role: 'assistant', content: 'Diagnostics finished.' }),
    ]
    const priorPlan = planCompaction(priorToolResultEntries, { maxTokens: 200_000 })
    expect(priorPlan.keepTail[0].message.role).toBe('user')
    expect(priorPlan.keepTail[0].message.content).toBe('[Prior tool result: Read]\nlegacy textified output')
    for (let i = 1; i < priorPlan.keepTail.length; i++) {
      expect(
        priorPlan.keepTail[i].message.role === 'user' && priorPlan.keepTail[i - 1].message.role === 'user',
      ).toBe(false)
    }

    // Case C: stale compaction continuation at initial keepTail[0] (body.length=10 -> body[4]) is moved to summarizeEntries
    const staleContinuationEntries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: 'Continue fixing build errors.' }),
      ...makeToolRound(1, { toolResultChars: 1200 }),
      makeEntry({ role: 'assistant', content: `${COMPACTION_SUMMARY_PREFIX}old summary` }),
      makeEntry(
        { role: 'user', content: COMPACTION_CONTINUATION_TEXT },
        { providerOptions: { cursor: { isCompactionContinuation: true } } },
      ),
      ...makeParallelToolRound(2, { parallelCount: 3, toolResultChars: 800, imageCount: 1 }),
    ]
    const contPlan = planCompaction(staleContinuationEntries, { maxTokens: 200_000 })
    expect(isCompactionContinuationEntry(contPlan.keepTail[0])).toBe(false)
    expect(contPlan.keepTail[0].message.content).toBe('Continue fixing build errors.')
    expect(contPlan.keepTail[1].message.role).toBe('assistant')
    for (let i = 1; i < contPlan.keepTail.length; i++) {
      expect(
        contPlan.keepTail[i].message.role === 'user' && contPlan.keepTail[i - 1].message.role === 'user',
      ).toBe(false)
    }
    const contArtifacts = createCompactionArtifacts({
      plan: contPlan,
      summaryText: 'Fresh summary replacing stale continuation.',
      previousSummaryArchiveIds: [],
    })
    assertProviderContracts(hydrateHistoryEntries(contArtifacts.nextRootBlobIds).map(e => e.message))

    // Case D: rewind loop across multiple consecutive image-only user entries attached to a tool round
    // body: [0] user, [1..5] round 1 (asst, t1, t2, img1, img2), [6..10] round 2 (asst, t1, t2, img1, img2)
    // body.length=11 -> initial summarizeCount=5 lands directly on img2 of round 1!
    const multiImageRewindEntries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: 'Compare multi-image tool outputs.' }),
      ...makeParallelToolRound(1, { parallelCount: 2, toolResultChars: 800, imageCount: 2 }),
      ...makeParallelToolRound(2, { parallelCount: 2, toolResultChars: 800, imageCount: 2 }),
    ]
    // Use an unbudgeted plan to test raw boundary rewind across consecutive images
    const multiImgPlan = planCompaction(multiImageRewindEntries)
    expect(isImageOnlyUserEntry(multiImgPlan.keepTail[0])).toBe(false)

    // Case E: pinning a user instruction never bloats keepTail past tailBudget (e.g. 2x budget)
    // maxTokens = 40_000 -> tailBudget = 10_000. User instruction = 6_000 tokens, three rounds = 4_500 tokens each.
    const budgetedEntries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: `Spec: ${'u'.repeat(24_000)}` }), // ~6_000 tokens
      ...makeToolRound(1, { toolResultChars: 18_000 }), // ~4_500 tokens
      ...makeToolRound(2, { toolResultChars: 18_000 }), // ~4_500 tokens
      ...makeToolRound(3, { toolResultChars: 18_000 }), // ~4_500 tokens
    ]
    const budgetedPlan = planCompaction(budgetedEntries, { maxTokens: 40_000 })
    expect(estimateEntriesTokens(budgetedPlan.keepTail)).toBeLessThanOrEqual(10_000)
  })
})

describe('thinking sourceModel preservation across compaction (RC-06)', () => {
  it('preserves same-model thinking signature after blob serialization, restoreThinkingSourceModels, transformMessages, and Anthropic encoding', () => {
    const signature = 'EqoBCkYICxgCKkB_real_anthropic_signature_12345'
    const originalMessages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '<user_info>env</user_info>' },
      { role: 'user', content: 'Debug the compaction flow.' },
      ...Array.from({ length: 5 }, (_, i) => ([
        {
          role: 'assistant' as const,
          content: [
            {
              type: 'thinking' as const,
              text: `deep thought step ${i + 1}`,
              signature: i === 4 ? signature : `sig_step_${i + 1}`,
              sourceModel: 'anthropic:claude-sonnet-4',
            },
            {
              type: 'tool_use' as const,
              id: `call_rc06_${i + 1}`,
              name: 'Read',
              input: { path: `src/step_${i + 1}.ts` },
            },
          ],
        },
        {
          role: 'tool' as const,
          toolCallId: `call_rc06_${i + 1}`,
          toolName: 'Read',
          content: `content_${i + 1}:${'z'.repeat(800)}`,
        },
      ])).flat(),
    ]

    // Serialize through real blob store (strips in-memory thinking.sourceModel)
    const materialized = materializeHistoryEntries(originalMessages)
    const plan = planCompaction(materialized, { maxTokens: 200_000 })
    expect(plan.summarizeEntries.length).toBeGreaterThan(0)

    const artifacts = createCompactionArtifacts({
      plan,
      summaryText: 'Read steps 1..2.',
      previousSummaryArchiveIds: [],
    })

    // Rehydrate from blobs & repair (same path as performInlineAutoSummarize)
    const hydratedMessages = hydrateHistoryEntries(artifacts.nextRootBlobIds).map(e => e.message)
    const repairedMessages = repairConversationHistory(hydratedMessages)

    // Sanity check: blob round-trip indeed stripped sourceModel; without restoreThinkingSourceModels,
    // transformMessages would downgrade the signature to empty string ''
    const unRestoredDiagnostics = createTransformDiagnostics('anthropic', repairedMessages.length)
    const unRestoredEncoded = encodeAnthropicRequestMessages(
      transformMessages(repairedMessages, 'anthropic', unRestoredDiagnostics, 'claude-sonnet-4'),
    )
    expect(unRestoredDiagnostics.signedThinkingDowngraded).toBeGreaterThan(0)
    const degradedTarget = unRestoredEncoded.messages.find(
      m => m.role === 'assistant'
        && Array.isArray(m.content)
        && m.content.some(b => b.type === 'tool_use' && b.id === 'call_rc06_5'),
    )
    expect((degradedTarget?.content as Array<{ type: string, signature?: string }>)[0]?.signature).toBe('')

    // With restoreThinkingSourceModels: same-model signature is fully preserved!
    const restoredMessages = restoreThinkingSourceModels(repairedMessages, originalMessages)
    const diagnostics = createTransformDiagnostics('anthropic', restoredMessages.length)
    const transformed = transformMessages(restoredMessages, 'anthropic', diagnostics, 'claude-sonnet-4')
    expect(diagnostics.signedThinkingDowngraded).toBe(0)

    const encoded = encodeAnthropicRequestMessages(transformed)
    expect(() => assertValidAnthropicToolUseContract(encoded.messages)).not.toThrow()

    const preservedTarget = encoded.messages.find(
      m => m.role === 'assistant'
        && Array.isArray(m.content)
        && m.content.some(b => b.type === 'tool_use' && b.id === 'call_rc06_5'),
    )
    expect(preservedTarget).toBeDefined()
    const firstBlock = (preservedTarget!.content as Array<{ type: string, thinking?: string, signature?: string }>)[0]
    expect(firstBlock.type).toBe('thinking')
    expect(firstBlock.thinking).toBe('deep thought step 5')
    expect(firstBlock.signature).toBe(signature)

    // Cross-model safety still holds: switching to a different model properly strips the signature
    const crossModelDiagnostics = createTransformDiagnostics('anthropic', restoredMessages.length)
    const crossModelEncoded = encodeAnthropicRequestMessages(
      transformMessages(restoredMessages, 'anthropic', crossModelDiagnostics, 'claude-opus-4'),
    )
    expect(crossModelDiagnostics.signedThinkingDowngraded).toBeGreaterThan(0)
    const crossModelTarget = crossModelEncoded.messages.find(
      m => m.role === 'assistant'
        && Array.isArray(m.content)
        && m.content.some(b => b.type === 'tool_use' && b.id === 'call_rc06_5'),
    )
    expect((crossModelTarget?.content as Array<{ type: string, signature?: string }>)[0]?.signature).toBe('')
  })

  it('never falls back to text matching for signed thinking blocks or ambiguous multi-model thinking text (P2-1)', () => {
    const sharedText = 'Let me check the configuration file.'
    const originalMessages: LLMMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            text: sharedText,
            signature: 'sig_current_claude_sonnet',
            sourceModel: 'anthropic:claude-sonnet-4',
          },
          { type: 'text', text: 'turn 1' },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            text: 'ambiguous unsigned thought',
            sourceModel: 'anthropic:claude-sonnet-4',
          },
          { type: 'text', text: 'turn 2' },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            text: 'ambiguous unsigned thought',
            sourceModel: 'deepseek:deepseek-reasoner',
          },
          { type: 'text', text: 'turn 3' },
        ],
      },
    ]

    const rebuiltMessages: LLMMessage[] = [
      {
        role: 'assistant',
        content: [
          // Foreign-model signature whose text collides with current model's thinking text
          {
            type: 'thinking',
            text: sharedText,
            signature: 'sig_foreign_opus_unknown',
          },
          // Unsigned block whose text appeared under two different models
          {
            type: 'thinking',
            text: 'ambiguous unsigned thought',
          },
          // Signed block whose signature matches current model
          {
            type: 'thinking',
            text: sharedText,
            signature: 'sig_current_claude_sonnet',
          },
        ],
      },
    ]

    const restored = restoreThinkingSourceModels(rebuiltMessages, originalMessages)
    const blocks = restored[0].content as Array<{ type: string, signature?: string, sourceModel?: string }>
    // Foreign signature must NOT receive current model's sourceModel via text fallback
    expect(blocks[0].sourceModel).toBeUndefined()
    // Ambiguous multi-model text must NOT be backfilled
    expect(blocks[1].sourceModel).toBeUndefined()
    // Exact signature match IS restored
    expect(blocks[2].sourceModel).toBe('anthropic:claude-sonnet-4')
  })
})

describe('anthropic real usage, NaN protection & summary betas', () => {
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

  it('merges input_tokens + cache_read_input_tokens + cache_creation_input_tokens into total inputTokens', async () => {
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
    expect(estimateContextTokens(done.usage!)).toBe(101_650)
  })

  it('never produces NaN when Anthropic usage fields are missing or undefined', async () => {
    const allMissing = await collectAnthropicDoneEvent({})
    expect(Number.isFinite(allMissing.usage!.inputTokens)).toBe(true)
    expect(Number.isFinite(allMissing.usage!.outputTokens)).toBe(true)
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
    expect(Number.isFinite(partialCacheOnly.usage!.inputTokens)).toBe(true)
    expect(Number.isFinite(partialCacheOnly.usage!.outputTokens)).toBe(true)
    expect(partialCacheOnly.usage).toEqual({
      inputTokens: 4_000,
      outputTokens: 0,
      cacheReadTokens: 4_000,
      cacheWriteTokens: undefined,
    })
  })

  it('resolves summary anthropicBetas (keeps 1M beta, strips fast-mode) and caps summary maxOutputTokens', () => {
    const fakeAnthropicRoute = {
      provider: { name: 'anthropic' },
      anthropicBetas: ['fast-mode-2026-02-01', 'custom-beta'],
      maxOutputTokens: 64_000,
    } as any

    // 1M model: strips fast-mode and appends context-1m-2025-08-07
    expect(resolveSummaryAnthropicBetas(fakeAnthropicRoute, 1_000_000)).toEqual([
      'custom-beta',
      'context-1m-2025-08-07',
    ])
    // Does not duplicate existing context-1m beta
    expect(resolveSummaryAnthropicBetas({
      provider: { name: 'anthropic' },
      anthropicBetas: ['fast-mode-2026-02-01', 'context-1m-2025-08-07'],
    } as any, 1_000_000)).toEqual(['context-1m-2025-08-07'])
    // Non-1M model with only fast-mode -> stripped cleanly to undefined
    expect(resolveSummaryAnthropicBetas({
      provider: { name: 'anthropic' },
      anthropicBetas: ['fast-mode-2026-02-01'],
    } as any, 200_000)).toBeUndefined()
    // Non-Anthropic provider is untouched
    expect(resolveSummaryAnthropicBetas({
      provider: { name: 'openai-chat' },
      anthropicBetas: undefined,
    } as any, 1_000_000)).toBeUndefined()

    expect(resolveSummaryMaxOutputTokens(fakeAnthropicRoute)).toBe(SUMMARY_MAX_OUTPUT_TOKENS)
    expect(resolveSummaryMaxOutputTokens({ maxOutputTokens: 4096 } as any)).toBe(4096)
    expect(resolveSummaryMaxOutputTokens({ maxOutputTokens: 0 } as any)).toBe(SUMMARY_MAX_OUTPUT_TOKENS)
  })
})

describe('compaction mutex lock', () => {
  it('prevents concurrent compaction on the same conversationId and allows different conversations', async () => {
    const leaseA = tryAcquireCompactionLock('conv-1')
    expect(leaseA).not.toBeNull()
    expect(isCompactionInProgress('conv-1')).toBe(true)
    expect(tryAcquireCompactionLock('conv-1')).toBeNull()

    const leaseOther = tryAcquireCompactionLock('conv-2')
    expect(leaseOther).not.toBeNull()
    leaseOther!.release()

    let acquiredSecond = false
    const waiter = acquireCompactionLock('conv-1').then((lease) => {
      acquiredSecond = true
      return lease
    })

    await Promise.resolve()
    expect(acquiredSecond).toBe(false)

    leaseA!.release()
    const leaseB = await waiter
    expect(acquiredSecond).toBe(true)
    expect(isCompactionInProgress('conv-1')).toBe(true)
    // Calling stale leaseA.release() again must NOT unlock leaseB
    leaseA!.release()
    expect(isCompactionInProgress('conv-1')).toBe(true)
    expect(tryAcquireCompactionLock('conv-1')).toBeNull()

    leaseB.release()
    expect(isCompactionInProgress('conv-1')).toBe(false)
  })

  it('releases cleanly on thrown errors, serializes multiple waiters, and handles empty conversationId', async () => {
    const noopLease = tryAcquireCompactionLock('')
    expect(noopLease).not.toBeNull()
    expect(isCompactionInProgress('')).toBe(false)
    noopLease!.release()

    const order: string[] = []
    const lease1 = await acquireCompactionLock('conv-err')

    const waiter1 = (async () => {
      const lease = await acquireCompactionLock('conv-err')
      order.push('waiter1:start')
      try {
        throw new Error('simulated compaction failure')
      }
      finally {
        order.push('waiter1:finally')
        lease.release()
      }
    })()

    const waiter2 = (async () => {
      const lease = await acquireCompactionLock('conv-err')
      order.push('waiter2:start')
      try {
        expect(tryAcquireCompactionLock('conv-err')).toBeNull()
      }
      finally {
        order.push('waiter2:finally')
        lease.release()
      }
    })()

    lease1.release()
    await expect(waiter1).rejects.toThrow('simulated compaction failure')
    await waiter2

    expect(order).toEqual([
      'waiter1:start',
      'waiter1:finally',
      'waiter2:start',
      'waiter2:finally',
    ])
    expect(isCompactionInProgress('conv-err')).toBe(false)
    const reacquired = tryAcquireCompactionLock('conv-err')
    expect(reacquired).not.toBeNull()
    reacquired!.release()
  })
})

describe('summary streaming helpers, timer hygiene & failure safety', () => {
  it('emits heartbeats during slow TTFT/chunks, leaves zero leaked timers, and propagates mid-stream errors', async () => {
    vi.useFakeTimers()
    const session = createEphemeralSession('conv-fake-timers')

    // 1. Slow stream emits heartbeats at intervalMs and leaves 0 pending timers on completion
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
        if (next.done) {
          return next.value
        }
        const msg = next.value.message
        if (msg.case === 'interactionUpdate') {
          frames.push(msg.value.message.case ?? 'unknown')
        }
      }
    })()

    await vi.advanceTimersByTimeAsync(120)
    const result = await runPromise
    expect(result).toEqual({ summaryText: 'part 1 part 2', cancelled: false })
    expect(frames.filter(f => f === 'heartbeat').length).toBeGreaterThanOrEqual(3)
    expect(frames.filter(f => f === 'summary').length).toBe(2)
    expect(vi.getTimerCount()).toBe(0)

    // 2. Mid-stream LLM error must propagate (not silently return partial text) and leave 0 timers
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

  it('aborts promptly on session cancellation without waiting for a hung stream and clears timers', async () => {
    const convId = `conv-summary-cancel-${Date.now()}`
    const session = createEphemeralSession(convId)

    let returnRequested = false
    const hangingIterable: AsyncIterable<LLMStreamEvent> = {
      [Symbol.asyncIterator]() {
        let timer: ReturnType<typeof setTimeout> | undefined
        return {
          next() {
            return new Promise<IteratorResult<LLMStreamEvent>>((resolve) => {
              timer = setTimeout(resolve, 5000, { done: true, value: undefined })
            })
          },
          return() {
            returnRequested = true
            if (timer)
              clearTimeout(timer)
            return Promise.resolve({ done: true, value: undefined })
          },
        }
      },
    }

    const cancelStart = Date.now()
    const cancelGen = streamSummaryWithHeartbeat({
      stream: hangingIterable,
      session,
      intervalMs: 15,
    })
    setTimeout(() => {
      session.cancelledReason = 'user_stopped_generation'
    }, 25)
    let cancelResult: { summaryText: string, cancelled: boolean } | undefined
    while (true) {
      const next = await cancelGen.next()
      if (next.done) {
        cancelResult = next.value
        break
      }
    }
    expect(cancelResult?.cancelled).toBe(true)
    expect(returnRequested).toBe(true)
    expect(Date.now() - cancelStart).toBeLessThan(1000)
  })

  it('wakes immediately on session cancel event during long TTFT heartbeat interval and cleans up listeners (P2-3)', async () => {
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
            // Simulate an iterator whose synchronous return throws — must be swallowed cleanly
            throw new Error('iterator already torn down')
          },
        }
      },
    }

    const start = Date.now()
    const gen = streamSummaryWithHeartbeat({
      stream: stalledStream,
      session,
      intervalMs: 4_000, // Full 4s heartbeat interval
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
    // Woke via session listener long before the 4000ms heartbeat interval elapsed
    expect(Date.now() - start).toBeLessThan(500)
    expect(session.listeners.size).toBe(0)

    // Also verify rejecting with `undefined` still propagates as an error (hasStepError guard)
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
    const errGen = streamSummaryWithHeartbeat({ stream: undefinedRejectStream, session: errSession, intervalMs: 50 })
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

  it('preserves fixed request overhead after inline compaction so the circuit breaker trips instead of looping forever (P1-2 + P2-2)', async () => {
    // 32K small window with 8192 maxOutput -> threshold = 17_408 tokens
    const contextTokenLimit = 32_000
    const maxOutputTokens = 8192
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: '<user_info>env</user_info>' }),
      makeEntry({ role: 'user', content: 'Inspect files.' }),
      ...Array.from({ length: 6 }, (_, i) => makeToolRound(i + 1, { toolResultChars: 2_000 })).flat(),
    ]
    const allBlobIds = entries.map(e => e.blobId)
    const messages = entries.map(e => e.message)
    const historyTokens = estimateEntriesTokens(entries)
    // Simulate 16_000 tokens of fixed tool-schema / IDE request overhead on top of history
    const simulatedUsedTokensEstimate = historyTokens + 16_000

    const session = createEphemeralSession(`conv-overhead-breaker-${Date.now()}`)
    let blobCounter = 0
    const gen = performInlineAutoSummarize({
      parsed: {
        conversationId: 'conv-overhead-breaker',
        mode: 'AGENT_MODE_AGENT',
        historyTurnBlobIds: [],
        env: { workspacePaths: [] },
      } as any,
      session,
      allBlobIds,
      summaryArchiveIds: [],
      usedTokensEstimate: simulatedUsedTokensEstimate,
      contextTokenLimit,
      messages,
      route: {
        provider: {
          name: 'anthropic',
          async* stream() {
            yield { type: 'text_delta', text: 'Compact summary of rounds 1..3.' }
          },
        },
        model: 'claude-sonnet-4',
        maxOutputTokens,
      } as any,
      readPaths: [],
      allocateBlobId: () => ++blobCounter,
    })

    let compactionResult: Awaited<ReturnType<typeof gen.next>>['value'] | null = null
    while (true) {
      const next = await gen.next()
      if (next.done) {
        compactionResult = next.value
        break
      }
    }

    expect(compactionResult).not.toBeNull()
    expect(compactionResult!.previousEstimatedTokens).toBe(historyTokens)

    // Without preserving overhead, newUsedTokens alone would be below threshold (17_408) and reset failures to 0.
    // With overhead preserved, nextUsedTokensEstimate stays above threshold so consecutiveFailures increments 1 -> 2 -> 3!
    expect(compactionResult!.newUsedTokens).toBeLessThan(getAutoCompactThreshold(contextTokenLimit, maxOutputTokens))
    let failures = 0
    for (let attempt = 1; attempt <= 3; attempt++) {
      const nextState = computePostCompactionState({
        usedTokensEstimate: simulatedUsedTokensEstimate,
        previousEstimatedTokens: compactionResult!.previousEstimatedTokens,
        compactedUsedTokens: compactionResult!.newUsedTokens,
        contextTokenLimit,
        maxOutputTokens,
        consecutiveFailures: failures,
      })
      expect(nextState.overhead).toBe(16_000)
      expect(nextState.nextUsedTokensEstimate).toBe(compactionResult!.newUsedTokens + 16_000)
      expect(nextState.stillAboveThreshold).toBe(true)
      expect(nextState.nextConsecutiveFailures).toBe(attempt)
      failures = nextState.nextConsecutiveFailures
    }
    expect(failures).toBe(3)

    // Conversely, on a larger window where compacted + overhead drops safely below threshold, failures reset to 0
    const healthyState = computePostCompactionState({
      usedTokensEstimate: simulatedUsedTokensEstimate,
      previousEstimatedTokens: compactionResult!.previousEstimatedTokens,
      compactedUsedTokens: compactionResult!.newUsedTokens,
      contextTokenLimit: 200_000,
      maxOutputTokens,
      consecutiveFailures: 2,
    })
    expect(healthyState.stillAboveThreshold).toBe(false)
    expect(healthyState.nextConsecutiveFailures).toBe(0)
  })

  it('does not silently overwrite history on LLM error, empty summary, or negative token optimization in performInlineAutoSummarize', async () => {
    const entries: HistoryEntry[] = [
      makeEntry({ role: 'system', content: 'sys' }),
      makeEntry({ role: 'user', content: '<user_info>env</user_info>' }),
      makeEntry({ role: 'user', content: 'Analyze files.' }),
      ...Array.from({ length: 6 }, (_, i) => makeToolRound(i + 1, { toolResultChars: 120 })).flat(),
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
      {
        name: 'negative token optimization (bloated summary)',
        async* streamFactory() {
          yield { type: 'text_delta', text: 'bloated summary '.repeat(2000) }
        },
        expectedCompletionText: 'Auto-compaction skipped: no net token reduction.',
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
        if (msg.case === 'interactionUpdate' && msg.value.message.case === 'summaryCompleted') {
          completionMessages.push(msg.value.message.value.hookMessage ?? '')
        }
      }

      // Must abort without emitting any kvServerMessage or checkpoint, preserving original history
      expect(returnValue).toBeNull()
      expect(emittedCases).not.toContain('kvServerMessage')
      expect(emittedCases).not.toContain('checkpoint')
      expect(blobCounter).toBe(0)
      expect(completionMessages).toEqual([scenario.expectedCompletionText])
    }
  })
})
