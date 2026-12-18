import type { HistoryEntry } from '../handlers/agent/historyManager'
import type { LLMMessage } from '../handlers/llm/types'
import { unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { resetAgentDatabaseForTests } from '../database/sqlite'
import { encodeBlob } from '../handlers/agent/blob'
import { cacheBlob, resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { buildSummaryCarrierMessage, createCompactionArtifacts, estimateMessagesTokens, formatMessageForSummary, planCompaction } from '../handlers/agent/compactionStrategy'
import { hydrateHistoryEntries, isSummaryBlobMessage } from '../handlers/agent/historyManager'
import { autoCompactFailuresAfterSuccess, clampTokenDetails, computeContextUsagePercent, getAutoCompactThreshold, shouldTriggerCompaction } from '../handlers/agent/usage'

// ─── helpers ───

function makeBlobEntry(role: string, content: string, extra?: Record<string, unknown>): { blobId: string, raw: Record<string, unknown>, message: LLMMessage } {
  const raw: Record<string, unknown> = { role, content, ...extra }
  const blob = encodeBlob(raw)
  cacheBlob(blob.blobId, blob.blobData)
  return {
    blobId: blob.blobId,
    raw,
    message: { role: role as 'system' | 'user' | 'assistant', content },
  }
}

function makeHistoryEntries(count: number, opts?: { withSystem?: boolean, withPreamble?: boolean }): HistoryEntry[] {
  const entries: HistoryEntry[] = []
  if (opts?.withSystem) {
    entries.push(makeBlobEntry('system', 'You are a helpful assistant.'))
  }
  if (opts?.withPreamble) {
    entries.push(makeBlobEntry('user', '<user_info>\nUser context here\n</user_info>'))
  }
  for (let i = 0; i < count; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant'
    const content = role === 'user'
      ? `User message ${Math.floor(i / 2) + 1}: ${'x'.repeat(200)}`
      : `Assistant response ${Math.floor(i / 2) + 1}: ${'y'.repeat(300)}`
    entries.push(makeBlobEntry(role, content))
  }
  return entries
}

// ─── setup / teardown ───

let tmpDbPath = ''

beforeEach(async () => {
  tmpDbPath = join(tmpdir(), `.tmp-auto-summarize-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  process.env.BYOK_AGENT_DB_PATH = tmpDbPath
  await resetAgentDatabaseForTests()
  resetBlobCacheForTests()
})

afterEach(async () => {
  await resetAgentDatabaseForTests()
  resetBlobCacheForTests()
  delete process.env.BYOK_AGENT_DB_PATH
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      unlinkSync(`${tmpDbPath}${suffix}`)
    }
    catch {}
  }
})

// ─── shouldTriggerCompaction tests ───

it('shouldTriggerCompaction returns false below threshold', () => {
  expect(shouldTriggerCompaction(80000, 100000, { thresholdPercent: 85 })).toBe(false)
  expect(shouldTriggerCompaction(84000, 100000, { thresholdPercent: 85 })).toBe(false)
})

it('shouldTriggerCompaction returns true at/above threshold', () => {
  expect(shouldTriggerCompaction(85000, 100000, { thresholdPercent: 85 })).toBe(true)
  expect(shouldTriggerCompaction(90000, 100000, { thresholdPercent: 85 })).toBe(true)
  expect(shouldTriggerCompaction(100000, 100000, { thresholdPercent: 85 })).toBe(true)
})

it('shouldTriggerCompaction default uses absolute buffer threshold', () => {
  // 绝对 buffer 模式 (对齐 Claude Code):
  //   threshold = maxTokens - min(maxOutputTokens, 20K outputReserve) - 20K buffer
  // 默认 maxOutputTokens=8192 → 100K 模型 threshold = 100000 - 8192 - 20000 = 71808
  expect(getAutoCompactThreshold(100000)).toBe(71808)
  expect(shouldTriggerCompaction(71807, 100000)).toBe(false)
  expect(shouldTriggerCompaction(71808, 100000)).toBe(true)
})

it('shouldTriggerCompaction never fires when the context limit is unknown (0 / negative)', () => {
  // providers.json 缺 contextTokenLimit 时 mapper 兜底为 0, 阈值为负 —— 不能每轮都压缩
  expect(shouldTriggerCompaction(0, 0)).toBe(false)
  expect(shouldTriggerCompaction(500_000, 0)).toBe(false)
  expect(shouldTriggerCompaction(500_000, -1)).toBe(false)
  expect(shouldTriggerCompaction(500_000, 0, { thresholdPercent: 85 })).toBe(false)
})

it('shouldTriggerCompaction reserves the model\'s real output limit (capped at 20K)', () => {
  // 200K 窗口: 默认 8192 预留 → 171,808; 配了 64000 输出 (预留封顶 20K) → 160,000
  expect(getAutoCompactThreshold(200_000, 64_000)).toBe(160_000)
  expect(shouldTriggerCompaction(165_000, 200_000)).toBe(false)
  expect(shouldTriggerCompaction(165_000, 200_000, { maxOutputTokens: 64_000 })).toBe(true)
})

it('autoCompactFailuresAfterSuccess uses the same output reserve as the trigger', () => {
  // 压缩后 165K: 按默认预留在线下 (清零), 按 64K 输出在线上 (计入熔断)
  expect(autoCompactFailuresAfterSuccess(1, 165_000, 200_000)).toBe(0)
  expect(autoCompactFailuresAfterSuccess(1, 165_000, 200_000, 64_000)).toBe(2)
})

it('autoCompactFailuresAfterSuccess counts an ineffective compaction toward the circuit breaker', () => {
  const limit = 100_000 // 触发线 71808
  // 压缩后降到线下: 清零
  expect(autoCompactFailuresAfterSuccess(2, 30_000, limit)).toBe(0)
  // 压缩后仍在线上: 计入, 连续三次即达到熔断 (MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3)
  expect(autoCompactFailuresAfterSuccess(0, 80_000, limit)).toBe(1)
  expect(autoCompactFailuresAfterSuccess(2, 80_000, limit)).toBe(3)
})

it('getAutoCompactThreshold caps output reserve at 20K', () => {
  // maxOutputTokens 超过 20K 时按 20K 计 — 200K 模型 threshold=160K (~80%, 基准)
  expect(getAutoCompactThreshold(200000, 64000)).toBe(160000)
  // 1M 模型 threshold=960K (~96%)
  expect(getAutoCompactThreshold(1000000, 32000)).toBe(960000)
})

// ─── clampTokenDetails tests ───

it('clampTokenDetails clamps to valid range', () => {
  const result = clampTokenDetails(150000, 100000)
  expect(result.usedTokens).toBe(100000)
  expect(result.maxTokens).toBe(100000)
})

it('clampTokenDetails handles zero maxTokens', () => {
  const result = clampTokenDetails(5000, 0)
  expect(result.maxTokens).toBe(1)
  expect(result.usedTokens).toBe(1)
})

it('clampTokenDetails passes through valid values', () => {
  const result = clampTokenDetails(50000, 200000)
  expect(result.usedTokens).toBe(50000)
  expect(result.maxTokens).toBe(200000)
})

// ─── computeContextUsagePercent tests ───

it('computeContextUsagePercent computes correctly', () => {
  expect(computeContextUsagePercent(85000, 100000)).toBe(85)
  expect(computeContextUsagePercent(0, 100000)).toBe(0)
  expect(computeContextUsagePercent(100000, 100000)).toBe(100)
})

// ─── planCompaction tests ───

it('planCompaction preserves system and preamble in leading', () => {
  const entries = makeHistoryEntries(10, { withSystem: true, withPreamble: true })
  const plan = planCompaction(entries)

  expect(plan.leading.length).toBe(2)
  expect(plan.leading[0].message.role).toBe('system')
  expect((plan.leading[1].message.content as string).includes('<user_info>')).toBe(true)
  expect(plan.summarizeEntries.length > 0).toBeTruthy()
  expect(plan.keepTail.length > 0).toBeTruthy()
})

it('planCompaction keeps system+preamble in leading, compacts body', () => {
  // With system + preamble + 1 body entry:
  // leading = [system, preamble], body = [1 entry]
  // 唯一的请求在最前 (下标 0 ≤ 1) → 全量摘要; 它又是最后一条, 不单独留作尾窗
  const entries = makeHistoryEntries(1, { withSystem: true, withPreamble: true })
  const plan = planCompaction(entries)

  expect(plan.leading.length).toBe(2) // system + preamble
  expect(plan.summarizeEntries.length).toBe(1)
  expect(plan.keepTail).toEqual([])
})

/** 任意形态的历史条目 (raw 默认同 message; 摘要载体之类需要 raw 标记的另给) */
function entryOf(index: number, message: LLMMessage, raw?: Record<string, unknown>): HistoryEntry {
  return { blobId: `blob-${index}`, raw: raw ?? { role: message.role, content: message.content as unknown }, message }
}

/** [system, user_info 前言, 一条请求, 然后 rounds 轮工具调用]; finished 时最后再接一条纯文本回复 */
function toolChainEntries(rounds: number, finished: boolean): HistoryEntry[] {
  const messages: LLMMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '<user_info>\nenv\n</user_info>' },
    { role: 'user', content: '<user_query>\ndo the work\n</user_query>' },
  ]
  for (let i = 0; i < rounds; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Read', input: { path: `${i}.ts` } }] })
    messages.push({ role: 'tool', content: `file ${i}`, toolCallId: `t${i}`, toolName: 'Read' })
  }
  if (finished)
    messages.push({ role: 'assistant', content: 'done' })
  return messages.map((message, index) => entryOf(index, message))
}

const blobIdsOf = (entries: HistoryEntry[]) => entries.map(entry => entry.blobId)

it('planCompaction splits at the last request: it is summarized and also opens the kept tail', () => {
  // body = [u1, a1, u2, a2, u3, a3], 最后一条请求 u3
  const entries = makeHistoryEntries(6, { withSystem: true })
  const plan = planCompaction(entries)

  expect(plan.leading.length).toBe(1) // system
  expect(blobIdsOf(plan.summarizeEntries)).toEqual(blobIdsOf(entries.slice(1, 6)))
  expect(blobIdsOf(plan.keepTail)).toEqual(blobIdsOf(entries.slice(5)))
  expect(plan.tailBeforeSummary).toBe(false)
  expect(plan.windowTail).toBe(1)
})

it('planCompaction summarizes a tool chain that follows the first request, keeping the request ahead of the summary while the turn runs', () => {
  // 旧实现在这里切不出内容 (nothing to compact): 尾窗避让工具配对, 一路扩到第一条请求
  const entries = toolChainEntries(3, false)
  const plan = planCompaction(entries)

  expect(blobIdsOf(plan.leading)).toEqual(blobIdsOf(entries.slice(0, 2)))
  expect(blobIdsOf(plan.summarizeEntries)).toEqual(blobIdsOf(entries.slice(2)))
  expect(blobIdsOf(plan.keepTail)).toEqual([entries[2].blobId])
  expect(plan.tailBeforeSummary).toBe(true)
  expect(plan.windowTail).toBe(0)

  const artifacts = createCompactionArtifacts({ plan, summaryText: '- read three files', previousSummaryArchiveIds: [] })
  expect(artifacts.nextRootBlobIds).toEqual([entries[0].blobId, entries[1].blobId, entries[2].blobId, artifacts.summaryBlobId])
})

it('planCompaction puts the kept request after the summary once its turn has finished', () => {
  const entries = toolChainEntries(3, true)
  const plan = planCompaction(entries)

  expect(blobIdsOf(plan.keepTail)).toEqual([entries[2].blobId])
  expect(plan.tailBeforeSummary).toBe(false)

  const artifacts = createCompactionArtifacts({ plan, summaryText: '- done', previousSummaryArchiveIds: [] })
  expect(artifacts.nextRootBlobIds).toEqual([entries[0].blobId, entries[1].blobId, artifacts.summaryBlobId, entries[2].blobId])
})

it('planCompaction with fullSummarization summarizes everything and keeps no tail', () => {
  const entries = makeHistoryEntries(6, { withSystem: true })
  const plan = planCompaction(entries, { fullSummarization: true })

  expect(blobIdsOf(plan.summarizeEntries)).toEqual(blobIdsOf(entries.slice(1)))
  expect(plan.keepTail).toEqual([])
})

it('planCompaction falls back to full summarization when the tail alone would fill the context window', () => {
  const entries = makeHistoryEntries(6, { withSystem: true })

  // 尾窗 [u3, a3] 约 240 token: 窗口 1M 时照常切分, 窗口 50 时改为全量, 仍单独留下 u3
  expect(blobIdsOf(planCompaction(entries, { contextWindowTokens: 1_000_000 }).keepTail)).toEqual(blobIdsOf(entries.slice(5)))
  const plan = planCompaction(entries, { contextWindowTokens: 50 })
  expect(blobIdsOf(plan.summarizeEntries)).toEqual(blobIdsOf(entries.slice(1)))
  expect(blobIdsOf(plan.keepTail)).toEqual([entries[5].blobId])
  expect(plan.tailBeforeSummary).toBe(false)
})

it('planCompaction does not take a reminder-only user message as the request', () => {
  const entries = [
    entryOf(0, { role: 'system', content: 'sys' }),
    entryOf(1, { role: 'user', content: 'u1' }),
    entryOf(2, { role: 'assistant', content: 'a1' }),
    entryOf(3, { role: 'user', content: 'u2' }),
    entryOf(4, { role: 'assistant', content: 'a2' }),
    entryOf(5, { role: 'user', content: '<system_reminder>\nkeep going\n</system_reminder>' }),
    entryOf(6, { role: 'assistant', content: 'a3' }),
  ]
  const plan = planCompaction(entries)

  expect(blobIdsOf(plan.keepTail)).toEqual(blobIdsOf(entries.slice(3)))
})

it('planCompaction summarizes everything when a previous summary sits after the last request', () => {
  const summary: LLMMessage = { role: 'assistant', content: 'Previous conversation summary:\n- earlier' }
  const entries = [
    entryOf(0, { role: 'system', content: 'sys' }),
    entryOf(1, { role: 'user', content: 'u1' }),
    entryOf(2, { role: 'assistant', content: 'a1' }),
    entryOf(3, { role: 'user', content: 'u2' }),
    entryOf(4, summary, { role: 'assistant', content: summary.content as unknown, providerOptions: { cursor: { isSummary: true } } }),
    entryOf(5, { role: 'assistant', content: 'a2' }),
  ]
  const plan = planCompaction(entries)

  expect(blobIdsOf(plan.summarizeEntries)).toEqual(blobIdsOf(entries.slice(1)))
  expect(blobIdsOf(plan.keepTail)).toEqual([entries[3].blobId])
})

// ─── createCompactionArtifacts tests ───

it('createCompactionArtifacts produces valid summary blob and archive', () => {
  const entries = makeHistoryEntries(10, { withSystem: true, withPreamble: true })
  const plan = planCompaction(entries)

  const artifacts = createCompactionArtifacts({
    plan,
    summaryText: '- User asked about X.\n- Assistant explained Y.',
    previousSummaryArchiveIds: [],
  })

  expect(artifacts.summaryBlobId).toBeTruthy()
  expect(artifacts.summaryBlobData).toBeTruthy()
  expect(artifacts.archiveBlobs.length > 0).toBeTruthy()
  expect(artifacts.nextRootBlobIds.length > 0).toBeTruthy()
  expect(artifacts.nextSummaryArchiveIds.length > 0).toBeTruthy()

  // nextRootBlobIds = leading + summary + keepTail
  expect(
    artifacts.nextRootBlobIds.length,
  ).toBe(
    plan.leading.length + 1 + plan.keepTail.length,
  )

  // summary blob should be in root IDs
  expect(artifacts.nextRootBlobIds.includes(artifacts.summaryBlobId)).toBeTruthy()
})

it('createCompactionArtifacts preserves previous summary archive IDs', () => {
  const entries = makeHistoryEntries(10, { withSystem: true })
  const plan = planCompaction(entries)

  const artifacts = createCompactionArtifacts({
    plan,
    summaryText: '- Previous summary context.',
    previousSummaryArchiveIds: ['old-archive-1', 'old-archive-2'],
  })

  expect(artifacts.nextSummaryArchiveIds.includes('old-archive-1')).toBeTruthy()
  expect(artifacts.nextSummaryArchiveIds.includes('old-archive-2')).toBeTruthy()
  expect(artifacts.nextSummaryArchiveIds.length >= 3).toBeTruthy() // old + new
})

// ─── hydrateHistoryEntries tests ───

it('hydrateHistoryEntries recovers cached blobs', () => {
  const entries = makeHistoryEntries(4)
  const blobIds = entries.map(e => e.blobId)

  const hydrated = hydrateHistoryEntries(blobIds)

  expect(hydrated.length).toBe(4)
  expect(hydrated[0].message.role).toBe('user')
  expect(hydrated[1].message.role).toBe('assistant')
})

it('hydrateHistoryEntries skips missing blobs', () => {
  const entries = makeHistoryEntries(2)
  const blobIds = [entries[0].blobId, 'nonexistent-blob-id', entries[1].blobId]

  const hydrated = hydrateHistoryEntries(blobIds)

  expect(hydrated.length).toBe(2)
})

// ─── isSummaryBlobMessage tests ───

it('isSummaryBlobMessage detects summary blobs', () => {
  expect(isSummaryBlobMessage({
    role: 'assistant',
    content: 'Previous conversation summary:\n- stuff',
    providerOptions: { cursor: { isSummary: true } },
  })).toBe(true)

  expect(isSummaryBlobMessage({
    role: 'assistant',
    content: 'Normal response',
  })).toBe(false)
})

// ─── formatMessageForSummary tests ───

it('formatMessageForSummary formats string content', () => {
  const result = formatMessageForSummary({ role: 'user', content: 'Hello world' })
  expect(result).toMatch(/user:\nHello world/)
})

it('formatMessageForSummary formats content blocks', () => {
  const msg: LLMMessage = {
    role: 'assistant',
    content: [
      { type: 'thinking', text: 'I should help' },
      { type: 'text', text: 'Here is the answer' },
      { type: 'tool_use', id: 't1', name: 'readFile', input: { path: '/foo' } },
    ],
  }
  const result = formatMessageForSummary(msg)
  expect(result).toMatch(/\[thinking\] I should help/)
  expect(result).toMatch(/Here is the answer/)
  expect(result).toMatch(/\[tool call\] readFile/)
})

// ─── estimateMessagesTokens tests ───

it('estimateMessagesTokens provides reasonable estimates', () => {
  const messages: LLMMessage[] = [
    { role: 'user', content: 'a'.repeat(400) }, // ~100 tokens
    { role: 'assistant', content: 'b'.repeat(800) }, // ~200 tokens
  ]
  const estimate = estimateMessagesTokens(messages)
  expect(estimate >= 200, `expected >= 200, got ${estimate}`).toBeTruthy()
  expect(estimate <= 400, `expected <= 400, got ${estimate}`).toBeTruthy()
})

// ─── End-to-end compaction flow test ───

it('end-to-end: compaction reduces blob count and token estimate', () => {
  const entries = makeHistoryEntries(20, { withSystem: true, withPreamble: true })
  const originalBlobIds = entries.map(e => e.blobId)
  const originalTokenEstimate = estimateMessagesTokens(entries.map(e => e.message))

  const plan = planCompaction(entries)
  expect(plan.summarizeEntries.length > 0, 'should have entries to summarize').toBeTruthy()

  const artifacts = createCompactionArtifacts({
    plan,
    summaryText: '- User discussed topics A, B, C.\n- Assistant provided solutions.',
    previousSummaryArchiveIds: [],
  })

  const compactedTokenEstimate = estimateMessagesTokens([
    ...plan.leading.map(e => e.message),
    buildSummaryCarrierMessage(artifacts.summaryText),
    ...plan.keepTail.map(e => e.message),
  ])

  expect(artifacts.nextRootBlobIds.length < originalBlobIds.length, `expected fewer blobs: ${artifacts.nextRootBlobIds.length} < ${originalBlobIds.length}`).toBeTruthy()
  expect(compactedTokenEstimate < originalTokenEstimate, `expected fewer tokens: ${compactedTokenEstimate} < ${originalTokenEstimate}`).toBeTruthy()

  // Verify compacted blobs can be hydrated
  const hydrated = hydrateHistoryEntries(artifacts.nextRootBlobIds)
  expect(hydrated.length > 0, 'compacted blobs should be hydratable').toBeTruthy()

  // Summary blob should be among them
  const summaryEntry = hydrated.find(e => isSummaryBlobMessage(e.raw))
  expect(summaryEntry, 'should have a summary blob in compacted history').toBeTruthy()
  expect(summaryEntry!.message.content as string).toMatch(/Previous conversation summary/)
})

it('end-to-end: shouldTriggerCompaction integrates with token estimation', () => {
  // Simulate a conversation that's approaching context limit
  const contextLimit = 8000
  const entries = makeHistoryEntries(30, { withSystem: true })
  const estimate = estimateMessagesTokens(entries.map(e => e.message))

  // With a 30-message conversation and ~125+ chars each, estimate should be substantial
  expect(estimate > 0, `token estimate should be positive: ${estimate}`).toBeTruthy()

  // Test with tight limit to simulate pressure
  const shouldCompact = shouldTriggerCompaction(estimate, contextLimit, { thresholdPercent: 85 })
  if (estimate >= contextLimit * 0.85) {
    expect(shouldCompact, 'should trigger compaction when over 85%').toBe(true)
  }
})
