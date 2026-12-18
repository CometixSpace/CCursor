import type { ProviderEntry } from '../data/defaults'
import type { LLMStreamRequest } from '../handlers/llm/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AnthropicProvider, buildAnthropicBetas, parseCustomAnthropicBetas } from '../handlers/llm/anthropic'

/**
 * anthropic-beta 与 provider 自定义 headers 的合并。
 *
 * SDK 不累加 anthropic-beta: 请求带 betas 时生成的头整个替换 client defaultHeaders 里同名的头,
 * provider 自定义的 beta (配置说明正推荐这样写, 如 prompt-caching-scope) 随之丢失。
 */

let sentBeta: string | null | undefined
vi.mock('../handlers/llm/proxyFetch', () => ({
  createProxiedFetch: () => async (_url: unknown, init?: { headers?: HeadersInit }) => {
    sentBeta = new Headers(init?.headers).get('anthropic-beta')
    return new Response('{"type":"error","error":{"type":"invalid_request_error","message":"probe"}}', { status: 400 })
  },
}))

function entry(headers?: Record<string, string>): ProviderEntry {
  return {
    id: 'beta-probe',
    name: 'Beta probe',
    type: 'anthropic',
    baseUrl: 'http://probe.invalid',
    auth: { kind: 'apiKey', value: 'k' },
    models: [],
    ...(headers ? { headers } : {}),
  }
}

async function sentHeader(provider: AnthropicProvider, request: Partial<LLMStreamRequest>): Promise<string | null | undefined> {
  sentBeta = undefined
  try {
    for await (const _ of provider.stream({ model: 'm', messages: [{ role: 'user', content: 'hi' }], maxTokens: 16, ...request } as LLMStreamRequest)) {
      // 400 → 流里抛错或给出 error 事件, 只关心发出的头
    }
  }
  catch {}
  return sentBeta
}

describe('parseCustomAnthropicBetas', () => {
  it('头名大小写不敏感, 逗号拆分, 去空去重', () => {
    expect(parseCustomAnthropicBetas({ 'Anthropic-Beta': ' a, b ,,a', 'x-other': 'c' })).toEqual(['a', 'b'])
    expect(parseCustomAnthropicBetas(undefined)).toEqual([])
  })
})

describe('buildAnthropicBetas', () => {
  it('没有请求级 beta 时返回空 (自定义头经 defaultHeaders 原样发出)', () => {
    expect(buildAnthropicBetas(['custom-1'], { thinking: false })).toEqual([])
  })

  it('有请求级 beta 时并入自定义的, 去重', () => {
    expect(buildAnthropicBetas(['custom-1', 'context-1m-2025-08-07'], { thinking: true, anthropicBetas: ['context-1m-2025-08-07'] }))
      .toEqual(['custom-1', 'context-1m-2025-08-07', 'interleaved-thinking-2025-05-14'])
  })
})

describe('实际发出的 anthropic-beta 头', () => {
  const custom = { 'anthropic-beta': 'prompt-caching-scope-2026-01-05' }

  beforeEach(() => {
    sentBeta = undefined
  })

  it('请求带 betas 时保留 provider 自定义的 beta', async () => {
    const header = await sentHeader(new AnthropicProvider(entry(custom)), { anthropicBetas: ['context-1m-2025-08-07'] })
    expect(header?.split(',')).toEqual(['prompt-caching-scope-2026-01-05', 'context-1m-2025-08-07'])
  })

  it('请求不带 betas 时自定义头原样发出', async () => {
    expect(await sentHeader(new AnthropicProvider(entry(custom)), {})).toBe('prompt-caching-scope-2026-01-05')
  })

  it('没有自定义头时只带请求级 beta', async () => {
    expect(await sentHeader(new AnthropicProvider(entry()), { anthropicBetas: ['context-1m-2025-08-07'] })).toBe('context-1m-2025-08-07')
  })
})
