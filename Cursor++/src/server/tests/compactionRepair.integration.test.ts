import type { HistoryEntry } from '../handlers/agent/historyManager'
import type { LLMContentBlock, LLMMessage } from '../handlers/llm/types'
import { fromBinary } from '@bufbuild/protobuf'
import { expect, it } from 'vitest'
import { ConversationSummaryArchiveSchema } from '../gen/agent_v1_pb'
import { createCompactionArtifacts, planCompaction } from '../handlers/agent/compactionStrategy'
import { isSummaryBlobMessage, repairHistoryEntries } from '../handlers/agent/historyManager'
import { repairConversationHistory } from '../handlers/llm/transformMessages'

function makeEntry(index: number, message: LLMMessage): HistoryEntry {
  return {
    blobId: `blob-${index}`,
    raw: { role: message.role, content: message.content as unknown },
    message,
  }
}

function hasToolUse(message: LLMMessage): boolean {
  return message.role === 'assistant'
    && typeof message.content !== 'string'
    && message.content.some((block: LLMContentBlock) => block.type === 'tool_use')
}

function buildLegacyCompactionEntries(): HistoryEntry[] {
  return [
    makeEntry(0, { role: 'system', content: 'sys prompt' }),
    makeEntry(1, { role: 'user', content: '<user_info>env</user_info>' }),
    makeEntry(2, { role: 'user', content: 'user-1' }),
    makeEntry(3, { role: 'assistant', content: 'assistant-1' }),
    makeEntry(4, { role: 'user', content: 'user-2' }),
    makeEntry(5, {
      role: 'assistant',
      content: [
        { type: 'text', text: '先查一下。' },
        { type: 'tool_use', id: 'call_A', name: 'Read', input: { path: 'a.ts' } },
      ],
    }),
    makeEntry(6, {
      role: 'user',
      content: [
        { type: 'tool_result', toolUseId: 'call_A', toolName: 'Read', content: 'read result' },
      ],
    }),
    makeEntry(7, { role: 'assistant', content: 'assistant-tail' }),
  ]
}

function toEntries(messages: LLMMessage[]): HistoryEntry[] {
  return messages.map((message, index) => makeEntry(index, message))
}

it('diagnostic: before repair, a legacy anthropic tool_result (a user message) passes for the last request and opens the tail without its tool_use', () => {
  const entries = buildLegacyCompactionEntries()
  const plan = planCompaction(entries)

  expect(plan.leading.map(entry => entry.message.role)).toEqual(['system', 'user'])
  expect(plan.summarizeEntries.some(entry => hasToolUse(entry.message))).toBe(true)
  expect(plan.keepTail[0]?.message.role).toBe('user')
  expect(Array.isArray(plan.keepTail[0]?.message.content)).toBe(true)
  expect(((plan.keepTail[0]?.message.content as LLMContentBlock[])[0] as Extract<LLMContentBlock, { type: 'tool_result' }>).type).toBe('tool_result')
  expect(plan.keepTail.some(entry => hasToolUse(entry.message))).toBe(false)
})

it('after repairConversationHistory canonicalizes legacy anthropic tool results, planCompaction no longer splits the assistant/tool boundary', () => {
  const repairedMessages = repairConversationHistory(buildLegacyCompactionEntries().map(entry => entry.message))
  const repairedEntries = toEntries(repairedMessages)
  const plan = planCompaction(repairedEntries)

  expect(plan.leading.map(entry => entry.message.role)).toEqual(['system', 'user'])
  expect(plan.summarizeEntries.some(entry => hasToolUse(entry.message))).toBe(false)
  expect(plan.keepTail[0]?.message.role).toBe('user')
  expect(plan.keepTail[1]?.message.role).toBe('assistant')
  expect(hasToolUse(plan.keepTail[1]!.message)).toBe(true)
  expect(plan.keepTail[2]?.message.role).toBe('tool')
  expect(plan.keepTail[2]?.message.toolCallId).toBe('call_A')
})

it('runtime helper repairHistoryEntries materializes canonicalized entries before compaction planning', () => {
  const plan = planCompaction(repairHistoryEntries(buildLegacyCompactionEntries()))

  expect(plan.keepTail[1]?.message.role).toBe('assistant')
  expect(hasToolUse(plan.keepTail[1]!.message)).toBe(true)
  expect(plan.keepTail[2]?.message.role).toBe('tool')
  expect(plan.keepTail[2]?.message.toolCallId).toBe('call_A')
})

it('repairHistoryEntries keeps untouched entries (incl. the summary marker) instead of re-encoding them', () => {
  const summaryMessage: LLMMessage = { role: 'assistant', content: 'Previous conversation summary:\n- earlier work' }
  const summaryEntry: HistoryEntry = {
    blobId: 'blob-summary',
    raw: { role: 'assistant', content: summaryMessage.content as unknown, providerOptions: { cursor: { isSummary: true } } },
    message: summaryMessage,
  }
  const entries = [
    makeEntry(0, { role: 'system', content: 'sys prompt' }),
    summaryEntry,
    ...buildLegacyCompactionEntries().slice(2).map((entry, i) => makeEntry(10 + i, entry.message)),
  ]

  const repaired = repairHistoryEntries(entries)

  // 未改动的摘要条目原样沿用: blobId 不变, isSummary 标记仍在
  const keptSummary = repaired.find(entry => entry.message === summaryMessage)
  expect(keptSummary?.blobId).toBe('blob-summary')
  expect(isSummaryBlobMessage(keptSummary!.raw)).toBe(true)
  // 被修复改动的旧格式 tool_result 重新编码 (不再是 makeEntry 的 blob-N)
  const toolResult = repaired.find(entry => entry.message.role === 'tool')
  expect(toolResult?.blobId.startsWith('blob-')).toBe(false)

  // 摘要不会被当作普通历史再次归档
  const plan = planCompaction(repaired)
  expect(plan.summarizeEntries.some(entry => entry.blobId === 'blob-summary')).toBe(true)
  const artifacts = createCompactionArtifacts({ plan, summaryText: '- new summary', previousSummaryArchiveIds: [] })
  const archived = artifacts.archiveBlobs.flatMap((blob) => {
    const raw = blob.blobDataRaw ?? new Uint8Array(Buffer.from(blob.blobData, 'hex'))
    return fromBinary(ConversationSummaryArchiveSchema, raw).summarizedMessages.map(id => new TextDecoder().decode(id))
  })
  expect(archived.length).toBeGreaterThan(0)
  expect(archived).not.toContain('blob-summary')
})
