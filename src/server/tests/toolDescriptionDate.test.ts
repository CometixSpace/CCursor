import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { listBuiltinLlmTools } from '../handlers/agent/toolkit/registry'

/**
 * 工具描述的日期占位 — 官方下发 WebSearch 时填入当天日期
 * ("Today's date is 2026-04-12"), 此前 Anthropic 版原样带着 {{currentDate}},
 * Gemini 版写死了抓取当天的日期。
 */

beforeEach(() => {
  vi.useFakeTimers()
  // 本地时间, 与 listBuiltinLlmTools 取本地日期的口径一致
  vi.setSystemTime(new Date(2026, 11, 17, 9, 30))
})

afterEach(() => {
  vi.useRealTimers()
})

function webSearchDescription(provider: 'anthropic' | 'gemini' | 'openai-chat'): string {
  const tool = listBuiltinLlmTools(provider).find(t => t.name === 'WebSearch')
  expect(tool).toBeDefined()
  return tool!.description
}

it.each(['anthropic', 'gemini'] as const)('%s: WebSearch 描述填入当天日期', (provider) => {
  const description = webSearchDescription(provider)
  expect(description).toContain('Today\'s date is 2026-12-17.')
  expect(description).not.toContain('{{currentDate}}')
  expect(description).not.toContain('2026-04-12')
})

it('任何内置工具描述都不残留日期占位', () => {
  for (const provider of ['anthropic', 'gemini', 'openai-chat', 'openai-responses'] as const) {
    for (const tool of listBuiltinLlmTools(provider))
      expect(tool.description, `${provider}/${tool.name}`).not.toContain('{{currentDate}}')
  }
})

it('openai: WebSearch 描述本就不带日期, 原样下发', () => {
  expect(webSearchDescription('openai-chat')).not.toContain('Today\'s date')
})
