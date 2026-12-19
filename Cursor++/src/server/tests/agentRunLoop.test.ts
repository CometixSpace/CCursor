import type { ProvidersConfig } from '../data/defaults'
import type { LLMStreamEvent } from '../handlers/llm/types'
import type { ModelAnswer } from './doubles'
import { fromBinary } from '@bufbuild/protobuf'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { setProvidersForTests } from '../config/providersStore'
import { ConversationTurnStructureSchema } from '../gen/agent_v1_pb'
import { handleConversationRun } from '../handlers/agent/conversationRuntime'
import { parseRunRequest } from '../handlers/agent/protocol'
import { createEphemeralSession } from '../handlers/agent/session'
import { logger } from '../logger'
import { reply, stubModel } from './doubles'
import { longHistory, useTempAgentDatabase } from './helpers'

/** 两个 200K 窗口的模型, 只差输出上限 (默认的 8192 / 配了 64000) */
const PROVIDERS: ProvidersConfig = {
  $schemaVersion: 1,
  providers: [{
    id: 'loop-anthropic',
    name: 'Loop Anthropic',
    type: 'anthropic',
    baseUrl: '',
    auth: { kind: 'apiKey', value: 'test-key' },
    models: [
      { id: 'default-output', apiModel: 'default-output', displayName: 'Default output', thinking: false, contextTokenLimit: 200_000 },
      { id: 'large-output', apiModel: 'large-output', displayName: 'Large output', thinking: false, contextTokenLimit: 200_000, maxOutputTokens: 64_000 },
    ],
  }],
}

useTempAgentDatabase()

beforeEach(() => {
  setProvidersForTests(PROVIDERS)
})

interface ToolCall {
  id: string
  name: string
  input: Record<string, unknown>
}

function todoWrite(id: string): ToolCall {
  return {
    id,
    name: 'TodoWrite',
    input: { merge: false, todos: [{ id: '1', content: 'do the work', status: 'in_progress' }] },
  }
}

/** 上报的输入用量: 数字即 inputTokens; 对象可另给 promptTokens (Anthropic 含缓存的完整 prompt 规模) */
type ReportedInput = number | { inputTokens: number, promptTokens: number }

async function* callTools(input: ReportedInput, ...calls: ToolCall[]): AsyncGenerator<LLMStreamEvent> {
  for (const call of calls) {
    yield { type: 'tool_use_start', id: call.id, name: call.name }
    yield { type: 'tool_use_done', id: call.id, arguments: JSON.stringify(call.input) }
  }
  const usage = typeof input === 'number' ? { inputTokens: input } : input
  yield { type: 'done', stopReason: 'tool_use', usage: { ...usage, outputTokens: 50 } }
}

const TRIGGER_LOG = '[AGENT] auto-summarize: threshold exceeded, triggering inline compaction'

/**
 * 记录触发了自动压缩判定的轮次 (round 从 0 起)。
 *
 * 只看触发判定; 摘要请求是否真的发出看 stubModel 的 compactedAfter。
 */
function watchCompactionTriggers(): number[] {
  const rounds: number[] = []
  const spy = vi.spyOn(logger, 'info').mockImplementation(((obj: unknown, msg?: string) => {
    if (msg === TRIGGER_LOG && obj && typeof obj === 'object')
      rounds.push((obj as { round: number }).round)
  }) as any)
  onTestFinished(() => spy.mockRestore())
  return rounds
}

/** 在一个新会话里发一条消息并跑完整个循环, 模型由 answer 充当 (见 stubModel); history 为既有历史的 blobId */
async function run(modelId: string, answer: ModelAnswer, history: string[] = []) {
  const triggeredRounds = watchCompactionTriggers()
  const model = { ...stubModel(modelId, answer), triggeredRounds }
  const session = createEphemeralSession(`run-loop-${Math.random()}`)
  const parsed = parseRunRequest({
    runRequest: {
      conversationId: 'conv-run-loop',
      action: { userMessageAction: { userMessage: { text: 'do the work' }, requestContext: {} } },
      modelDetails: { modelId },
    },
  })
  if (history.length > 0)
    parsed.historyBlobIds = history

  for await (const _ of handleConversationRun(parsed, session)) {
    // 只关心模型收到了什么
  }
  return model
}

it('reserves the model\'s real output limit when deciding to compact', async () => {
  // 200K 窗口: 按默认的 8192 输出预留, 触发线是 171,808; 按配置的 64000 (预留封顶 20K) 是 160,000。
  // 第二轮模型上报占用 165K —— 只有后者该触发。(第一轮是铺垫: 得先有一轮能被摘要取代的历史)
  const answer = (attempt: number) => attempt <= 2 ? callTools(attempt === 1 ? 1_000 : 165_000, todoWrite(`call_${attempt}`)) : reply('done')

  const withDefaultOutput = await run('default-output', answer)
  const withLargeOutput = await run('large-output', answer)

  expect(withDefaultOutput.triggeredRounds).toEqual([])
  expect(withLargeOutput.triggeredRounds).toEqual([1])
})

it('counts the tool results of the current round on top of the usage the model reported', async () => {
  // 第二轮模型上报占用 150K, 离 171,808 的触发线还差两万多。这一轮 30 个工具结果各约 1K token ——
  // 而全部消息的估算远小于 150K, 只取两者较大值的话占用纹丝不动, 不会触发。
  const calls = Array.from({ length: 30 }, (_, i): ToolCall => ({
    id: `call_${i}`,
    name: 'TodoWrite',
    input: { merge: false, todos: [{ id: String(i), content: 'x'.repeat(5_000), status: 'pending' }] },
  }))

  const { triggeredRounds } = await run('default-output', (attempt) => {
    if (attempt === 1)
      return callTools(1_000, todoWrite('call_first'))
    return attempt === 2 ? callTools(150_000, ...calls) : reply('done')
  })

  expect(triggeredRounds).toEqual([1])
})

it('lets the usage the model reports bring an inflated estimate back down', async () => {
  // 第一轮上报 100K, 60 个工具结果各约 1K token 叠上去, 估算到了 160K。第二轮模型上报 110K ——
  // 以它为准再叠 15 个结果是 125K, 不触线; 只增不减的话是 160K 再叠 15K, 越过 171,808。
  const calls = (count: number) => Array.from({ length: count }, (_, i): ToolCall => ({
    id: `call_${count}_${i}`,
    name: 'TodoWrite',
    input: { merge: false, todos: [{ id: String(i), content: 'x'.repeat(4_100), status: 'pending' }] },
  }))

  const { triggeredRounds } = await run('default-output', (attempt) => {
    if (attempt === 1)
      return callTools(100_000, ...calls(60))
    return attempt === 2 ? callTools(110_000, ...calls(15)) : reply('done')
  })

  expect(triggeredRounds).toEqual([])
})

it('takes the cache-inclusive prompt size as the reported usage (Anthropic cache hits)', async () => {
  // Anthropic 命中缓存时 input_tokens 只剩未命中的零头 (这里是 0), 完整 prompt 规模在 promptTokens。
  // 以 inputTokens > 0 判断 "有没有上报" 会把这一轮当成没上报, 占用停在第一轮的 1K。
  const answer = (attempt: number) => attempt <= 2
    ? callTools(attempt === 1 ? 1_000 : { inputTokens: 0, promptTokens: 165_000 }, todoWrite(`call_${attempt}`))
    : reply('done')

  const { triggeredRounds } = await run('large-output', answer)

  expect(triggeredRounds).toEqual([1])
})

it('compacts a history that can be split (plain-text turns before the current tool chain)', async () => {
  // 既有历史是一段能切分的往来, 触发后应当真的发出摘要请求 —— 作为下一个用例的对照
  const answer = (attempt: number) => attempt === 1 ? callTools(165_000, todoWrite('call_1')) : reply('done')

  const { triggeredRounds, compactedAfter } = await run('large-output', answer, longHistory())

  expect(triggeredRounds).toEqual([0])
  expect(compactedAfter).toEqual([1])
})

it('compacts a fresh conversation that is one long tool chain, keeping the request ahead of the summary', async () => {
  // 没有既有历史, 只有这一轮的请求和工具链。旧切分在这里 "nothing to compact";
  // 按官方切分是全量摘要, 留下这条请求, 这一轮还没结束所以摘要排在它后面, 模型读完摘要接着做
  const answer = (attempt: number) => attempt <= 2 ? callTools(attempt === 1 ? 1_000 : 165_000, todoWrite(`call_${attempt}`)) : reply('done')

  const { triggeredRounds, compactedAfter, conversationRequests } = await run('large-output', answer)

  expect(triggeredRounds).toEqual([1])
  expect(compactedAfter).toEqual([2])
  const afterCompaction = conversationRequests[2].messages
  const summary = afterCompaction.at(-1)
  expect(summary?.role).toBe('user')
  expect(String(summary?.content)).toMatch(/^\[Previous conversation summary\]: - summary/)
  const request = afterCompaction.at(-2)
  expect(request?.role).toBe('user')
  expect(String(request?.content)).toContain('<user_query>\ndo the work\n</user_query>')
  // 工具链全部进了摘要
  expect(afterCompaction.some(m => m.role === 'tool' || m.role === 'assistant')).toBe(false)
})

it('references every blob by the same 32-byte id it was sent under (host-owned storage rejects any other length)', async () => {
  // 3.32.25 起由共享 agent-host daemon 执行的会话, host 写 checkpoint 前要求每项 32 字节, 否则整轮
  // "Checkpoint persistence failed: UndecodableHistoryError"; 引用与 setBlobArgs 的字节不一致则客户端取不到 blob
  stubModel('large-output', attempt => attempt === 1 ? callTools(1_000, todoWrite('call_1')) : reply('done'))
  const parsed = parseRunRequest({
    runRequest: {
      conversationId: 'conv-wire-ids',
      action: { userMessageAction: { userMessage: { text: 'do the work' }, requestContext: {} } },
      modelDetails: { modelId: 'large-output' },
    },
  })
  const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
  const sent = new Map<string, Uint8Array>()
  const references: Uint8Array[] = []
  let checkpoints = 0
  for await (const frame of handleConversationRun(parsed, createEphemeralSession(`run-loop-${Math.random()}`))) {
    if (frame.message.case === 'kvServerMessage' && frame.message.value.message.case === 'setBlobArgs') {
      const { blobId, blobData } = frame.message.value.message.value
      sent.set(hex(blobId), blobData)
    }
    if (frame.message.case === 'conversationCheckpointUpdate') {
      checkpoints++
      const { rootPromptMessagesJson, turns, summaryArchives } = frame.message.value
      references.push(...rootPromptMessagesJson, ...turns, ...summaryArchives)
      // turn 结构里的 userMessage / steps 同样是引用
      for (const turnId of turns) {
        const turn = fromBinary(ConversationTurnStructureSchema, sent.get(hex(turnId))!)
        if (turn.turn.case === 'agentConversationTurn')
          references.push(turn.turn.value.userMessage, ...turn.turn.value.steps)
      }
    }
  }

  expect(checkpoints).toBeGreaterThan(0)
  expect(references.length).toBeGreaterThan(0)
  for (const id of references) {
    expect(id.byteLength).toBe(32)
    expect(sent.has(hex(id))).toBe(true)
  }
})

it('skips inline compaction when some history blobs cannot be resolved', async () => {
  // 取不到的 blob 不在 summarizeEntries 里, 压缩后的新 root 不再引用它们 = 永久丢失; 宁可不压
  const answer = (attempt: number) => attempt === 1 ? callTools(165_000, todoWrite('call_1')) : reply('done')

  const { triggeredRounds, compactedAfter } = await run('large-output', answer, [...longHistory(), 'missing-blob-id'])

  expect(triggeredRounds).toEqual([0])
  expect(compactedAfter).toEqual([])
})

it('keeps the signed thinking of the current round usable after inline compaction rehydrates it from blobs', async () => {
  // 第一轮: 带签名的 thinking + 工具调用, 上报 165K 触发压缩。当前这一轮落在尾窗里, 压缩后从 blob 重水合。
  // 下一次请求里它必须还带着来源 (sourceModel) 和签名, 否则 transformMessages 把签名当来源不明清空 → Anthropic 400
  async function* thinkThenCall(): AsyncGenerator<LLMStreamEvent> {
    yield { type: 'thinking_delta', text: 'plan the edit' }
    yield { type: 'thinking_done', signature: 'sig-1' }
    yield* callTools(165_000, todoWrite('call_1'))
  }
  const { conversationRequests, compactedAfter } = await run('large-output', attempt => attempt === 1 ? thinkThenCall() : reply('done'), longHistory())

  expect(compactedAfter).toEqual([1])
  const thinking = conversationRequests[1].messages
    .flatMap(m => (m.role === 'assistant' && Array.isArray(m.content) ? m.content : []))
    .find(b => b.type === 'thinking')
  expect(thinking).toMatchObject({ text: 'plan the edit', signature: 'sig-1', sourceModel: 'anthropic:large-output' })
})
