import type { ProvidersConfig } from '../data/defaults'
import type { LLMStreamRequest } from '../handlers/llm/types'
import { beforeEach, expect, it, vi } from 'vitest'
import { setProvidersForTests } from '../config/providersStore'
import { parseRunRequest } from '../handlers/agent/protocol'
import { handleSummarizeAction } from '../handlers/agent/summarizeRuntime'
import { resolveProviderRuntime } from '../handlers/llm'
import { reply } from './doubles'
import { longHistory, useTempAgentDatabase } from './helpers'

/**
 * 摘要请求的 Anthropic beta (PR #62 指出)。
 *
 * 摘要请求不经 prepareStreamRequest, 此前不带任何 beta: 1M 窗口的模型压缩时, 摘要输入
 * (被摘要的历史) 远超 200K, 不带 context-1m 会被 API 以超长拒绝, 压缩必然失败。
 * 只补 context-1m; fast-mode 跟随客户端的 Fast 开关, 不进摘要请求。
 */

const PROVIDERS: ProvidersConfig = {
  $schemaVersion: 1,
  providers: [
    {
      id: 'sum-anthropic',
      name: 'Summary Anthropic',
      type: 'anthropic',
      baseUrl: '',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [
        { id: 'opus-1m', apiModel: 'opus-1m', displayName: 'Opus 1M', thinking: false, contextTokenLimit: 1_000_000, fastMode: true },
        { id: 'opus-200k', apiModel: 'opus-200k', displayName: 'Opus 200K', thinking: false, contextTokenLimit: 200_000, fastMode: true },
      ],
    },
    {
      id: 'sum-openai',
      name: 'Summary OpenAI',
      type: 'openai-chat',
      baseUrl: '',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [
        { id: 'gpt-1m', apiModel: 'gpt-1m', displayName: 'GPT 1M', thinking: false, contextTokenLimit: 1_000_000 },
      ],
    },
  ],
}

useTempAgentDatabase()

beforeEach(() => {
  setProvidersForTests(PROVIDERS)
})

it('summaryAnthropicBetas: 只带 context-1m, 不带 fast-mode', () => {
  expect(resolveProviderRuntime('opus-1m').summaryAnthropicBetas()).toEqual(['context-1m-2025-08-07'])
  // 200K 窗口: 静态配置的 fast-mode 不进摘要请求, 也没有需要的 beta
  expect(resolveProviderRuntime('opus-200k').summaryAnthropicBetas()).toBeUndefined()
  // 客户端 context 轴选了 ≥1M (覆盖值), 与主对话同样补上
  expect(resolveProviderRuntime('opus-200k').summaryAnthropicBetas(1_000_000)).toEqual(['context-1m-2025-08-07'])
  // 非 Anthropic 没有 beta 概念
  expect(resolveProviderRuntime('gpt-1m').summaryAnthropicBetas()).toBeUndefined()
})

it('手动 /summarize 的摘要请求带上 context-1m beta', async () => {
  const requests: LLMStreamRequest[] = []
  const stream = vi.spyOn(resolveProviderRuntime('opus-1m').provider, 'stream').mockImplementation((request) => {
    requests.push(request)
    return reply('- summary')
  })
  try {
    const parsed = parseRunRequest({
      runRequest: {
        conversationId: 'conv-summary-betas',
        action: { summarizeAction: {} },
        modelDetails: { modelId: 'opus-1m' },
      },
    })
    parsed.historyBlobIds = longHistory()

    // session 为 null: 跳过 PreCompact hook (它要等客户端执行 hook 的回应)
    for await (const _ of handleSummarizeAction(parsed, null)) {
      // 只关心发出的摘要请求
    }
  }
  finally {
    stream.mockRestore()
  }

  expect(requests).toHaveLength(1)
  expect(requests[0].anthropicBetas).toEqual(['context-1m-2025-08-07'])
})
