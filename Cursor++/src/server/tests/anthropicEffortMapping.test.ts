import type { ProviderEntry } from '../data/defaults'
import type { LLMStreamRequest } from '../handlers/llm/types'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetCatalogCacheForTests } from '../config/catalogStore'
import { getModelsCatalogFilePath } from '../config/paths'
import { AnthropicProvider } from '../handlers/llm/anthropic'

/**
 * Anthropic output_config.effort 映射按模型的 reasoning_options 决定是否保留 xhigh。
 * 老模型只支持到 max，新模型 (例如 Opus 5.5) 还有独立的 xhigh 档位。
 */

let sentEffort: string | null | undefined
vi.mock('../handlers/llm/proxyFetch', () => ({
  createProxiedFetch: () => async (_url: unknown, init?: { body?: BodyInit }) => {
    const raw = typeof init?.body === 'string'
      ? init.body
      : init?.body instanceof Uint8Array
        ? new TextDecoder().decode(init.body)
        : ''
    try {
      sentEffort = JSON.parse(raw)?.output_config?.effort
    }
    catch {
      sentEffort = undefined
    }
    return new Response('{"type":"error","error":{"type":"invalid_request_error","message":"probe"}}', { status: 400 })
  },
}))

function entry(): ProviderEntry {
  return {
    id: 'effort-probe',
    name: 'Effort probe',
    type: 'anthropic',
    baseUrl: 'http://probe.invalid',
    auth: { kind: 'apiKey', value: 'k' },
    models: [],
  }
}

async function sentEffortFor(model: string, thinkingLevel: LLMStreamRequest['thinkingLevel']): Promise<string | null | undefined> {
  sentEffort = undefined
  try {
    for await (const _ of new AnthropicProvider(entry()).stream({
      model,
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16,
      thinking: true,
      thinkingLevel,
    })) {
      // 400 响应足够触发一次请求并捕获请求体
    }
  }
  catch {}
  return sentEffort
}

function writeCatalog(): void {
  const catalog = {
    anthropic: {
      id: 'anthropic',
      name: 'Anthropic',
      models: {
        'claude-opus-5-5': {
          id: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          reasoning: true,
          tool_call: true,
          modalities: { input: ['text', 'image'], output: ['text'] },
          limit: { context: 200_000, output: 64_000 },
          reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
        },
        'claude-opus-4-6': {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          reasoning: true,
          tool_call: true,
          modalities: { input: ['text', 'image'], output: ['text'] },
          limit: { context: 200_000, output: 64_000 },
          reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'max'] }],
        },
      },
    },
  }
  const path = getModelsCatalogFilePath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(catalog), 'utf-8')
}

describe('anthropic thinking level effort mapping', () => {
  beforeEach(() => {
    resetCatalogCacheForTests()
    writeCatalog()
  })

  afterEach(() => {
    resetCatalogCacheForTests()
    rmSync(getModelsCatalogFilePath(), { force: true })
  })

  it('keeps xhigh distinct from max for models that support it', async () => {
    expect(await sentEffortFor('claude-opus-5-5', 'xhigh')).toBe('xhigh')
    expect(await sentEffortFor('claude-opus-5-5', 'max')).toBe('max')
  })

  it('keeps mapping xhigh to max for models without an xhigh effort level', async () => {
    expect(await sentEffortFor('claude-opus-4-6', 'xhigh')).toBe('max')
  })
})
