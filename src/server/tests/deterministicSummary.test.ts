import type { ProvidersConfig } from '../data/defaults'
import type { AgentServerMessage } from '../gen/agent_v1_pb'
import type { LLMStreamEvent } from '../handlers/llm/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setProvidersForTests } from '../config/providersStore'
import { decodeBlob } from '../handlers/agent/blob'
import { buildDeterministicSummaryText, computeDeterministicFallbackMaxChars, messageToTranscriptString } from '../handlers/agent/deterministicSummary'
import { parseRunRequest } from '../handlers/agent/protocol'
import { handleSummarizeAction } from '../handlers/agent/summarizeRuntime'
import { AgentRunAbortedError } from '../handlers/agent/wait'
import { resolveProviderRuntime } from '../handlers/llm'
import { reply } from './doubles'
import { longHistory, useTempAgentDatabase } from './helpers'

/**
 * 摘要出错时的确定性降级 — 复刻官方 agent-summarization (3.34.23 daemon)。
 * 截断算法与官方函数的逐例差分 (3000+ 随机用例) 在开发时对照 daemon.cjs 做过, 这里固定关键行为。
 */

const PREAMBLE_HEAD = 'The text below is a partial transcript of a prior conversation between an AI agent and a user.'

describe('buildDeterministicSummaryText', () => {
  it('预算宽裕时整条保留, 带官方说明前缀', () => {
    const built = buildDeterministicSummaryText([
      { role: 'user', content: '<user_query>\nfix it\n</user_query>' },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.ts' } }] },
      { role: 'tool', toolName: 'Read', content: 'file body' },
    ], { maxChars: 50_000 })!
    expect(built.text.startsWith(PREAMBLE_HEAD)).toBe(true)
    expect(built.text).toContain('user: <user_query>\nfix it\n</user_query>')
    expect(built.text).toContain('assistant: ok\n\n[Tool call] Read {"path":"a.ts"}')
    expect(built.text).toContain('tool: [Tool result] Read "file body"')
    expect(built).toMatchObject({ fullyPreservedMessageCount: 3, truncatedCount: 0, droppedCount: 0 })
  })

  it('超出预算时公平截断, user 消息保留 <user_query> 原文', () => {
    const query = '<user_query>\nkeep this instruction\n</user_query>'
    const built = buildDeterministicSummaryText([
      { role: 'user', content: `${'noise '.repeat(20_000)}\n${query}` },
      { role: 'assistant', content: 'a'.repeat(200_000) },
    ], { maxChars: 50_000 })!
    expect(built.text.length).toBeLessThanOrEqual(50_000)
    expect(built.text).toContain(query)
    expect(built.truncatedCount).toBe(2)
    expect(built.text).toMatch(/\[\.\.\. truncated, \d+ chars\]/)
  })

  it('没有待摘要消息时返回 null', () => {
    expect(buildDeterministicSummaryText([], { maxChars: 50_000 })).toBeNull()
  })

  it('工具结果超过 10 万字符时截断并标注总长度', () => {
    const text = messageToTranscriptString({ role: 'tool', toolName: 'Shell', content: 'x'.repeat(150_000) })
    expect(text).toMatch(/^\[Tool result\] Shell "x+\n\[\.\.\. truncated, 150002 total chars\]$/)
  })

  it('预算 = 窗口 × 2% × 4 字符, 夹在 [5 万, 320 万]', () => {
    expect(computeDeterministicFallbackMaxChars(200_000)).toBe(50_000)
    expect(computeDeterministicFallbackMaxChars(1_000_000)).toBe(80_000)
    expect(computeDeterministicFallbackMaxChars(0)).toBe(50_000)
    expect(computeDeterministicFallbackMaxChars(1e9)).toBe(3_200_000)
  })
})

describe('手动 /summarize 的失败分支', () => {
  const PROVIDERS: ProvidersConfig = {
    $schemaVersion: 1,
    providers: [{
      id: 'det-anthropic',
      name: 'Det Anthropic',
      type: 'anthropic',
      baseUrl: '',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [{ id: 'det-model', apiModel: 'det-model', displayName: 'Det', thinking: false, contextTokenLimit: 200_000 }],
    }],
  }

  useTempAgentDatabase()
  beforeEach(() => {
    setProvidersForTests(PROVIDERS)
  })

  /** 跑一次手动摘要, 返回写入的摘要 blob 文本 (没写则 undefined) 与 summaryCompleted 的提示 */
  async function summarizeWith(answer: () => AsyncIterable<LLMStreamEvent>) {
    const stream = vi.spyOn(resolveProviderRuntime('det-model').provider, 'stream').mockImplementation(answer)
    const frames: AgentServerMessage[] = []
    try {
      const parsed = parseRunRequest({
        runRequest: { conversationId: 'conv-det', action: { summarizeAction: {} }, modelDetails: { modelId: 'det-model' } },
      })
      parsed.historyBlobIds = longHistory()
      for await (const frame of handleSummarizeAction(parsed, null))
        frames.push(frame)
    }
    finally {
      stream.mockRestore()
    }
    const summaryBlob = frames.find(f => f.message.case === 'kvServerMessage')
    const blobData = summaryBlob?.message.case === 'kvServerMessage' && summaryBlob.message.value.message.case === 'setBlobArgs'
      ? new TextDecoder().decode(summaryBlob.message.value.message.value.blobData)
      : undefined
    const decoded = blobData ? decodeBlob(blobData) as { content?: string } : undefined
    const completed = frames.map(f => f.message.case === 'interactionUpdate' && f.message.value.message.case === 'summaryCompleted' ? f.message.value.message.value.hookMessage : undefined).find(Boolean)
    return { summary: decoded?.content, completed }
  }

  it('模型正常返回: 用模型的摘要', async () => {
    const { summary } = await summarizeWith(() => reply('- model summary'))
    expect(summary).toBe('[Previous conversation summary]: - model summary')
  })

  it('模型出错: 确定性降级, 摘要是部分转录而不是前 12 行', async () => {
    const { summary } = await summarizeWith(() => (async function* () {
      throw new Error('upstream 500')
    })())
    expect(summary?.startsWith(`[Previous conversation summary]: ${PREAMBLE_HEAD}`)).toBe(true)
    // 手动 /summarize 全量摘要: 10 条全部进入转录 (约 20K 字符, 在 50K 预算内原样保留)
    expect(summary).toContain('user: message 0:')
    expect(summary).toContain('assistant: message 1:')
    expect(summary).toContain('assistant: message 9:')
  })

  it('模型返回空摘要: 同样降级', async () => {
    const { summary } = await summarizeWith(() => reply('   '))
    expect(summary?.startsWith(`[Previous conversation summary]: ${PREAMBLE_HEAD}`)).toBe(true)
  })

  it('取消: 不降级、不写摘要, 保留原历史', async () => {
    const { summary, completed } = await summarizeWith(() => (async function* () {
      throw new AgentRunAbortedError('cancelled')
    })())
    expect(summary).toBeUndefined()
    expect(completed).toBe('Summarization cancelled; history preserved.')
  })
})
