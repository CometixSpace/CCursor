import type { HistoryEntry } from '../handlers/agent/historyManager'
import type { LLMMessage } from '../handlers/llm/types'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeBlob } from '../handlers/agent/blob'
import { cacheBlob, resetBlobCacheForTests } from '../handlers/agent/blobStore'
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
} from '../handlers/agent/constants'
import { hydrateHistoryEntries, repairHistoryEntries } from '../handlers/agent/historyManager'
import { getAutoCompactThreshold } from '../handlers/agent/usage'
import { assertValidAnthropicToolUseContract } from '../handlers/llm/anthropicContract'
import { encodeAnthropicRequestMessages, encodeGeminiRequestMessages } from '../handlers/llm/conversationCodec'
import { transformMessages } from '../handlers/llm/transformMessages'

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
  resetBlobCacheForTests()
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
      if (usedBefore >= threshold) {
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

  it('never produces consecutive user messages when keepTail starts on image-only user, textified prior tool result, or stale continuation', () => {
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
