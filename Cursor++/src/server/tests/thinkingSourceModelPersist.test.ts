import type { LLMMessage } from '../handlers/llm/types'
import { describe, expect, it } from 'vitest'
import { decodeBlob, encodeBlob } from '../handlers/agent/blob'
import { llmMessageToBlobMessage, normalizeBlobMessage, restoreBlobMessageToLLMMessage } from '../handlers/agent/transcript'
import { transformMessages } from '../handlers/llm/transformMessages'

/**
 * thinking.sourceModel 随 blob 持久化 (PR #60 指出的问题)。
 *
 * 此前存储形态不带来源: 从 blob 还原的同模型签名被 transformMessages 当作来源不明清空,
 * 当前工具循环那一轮的 thinking (内联压缩重水合的尾窗) 以空签名发给 Anthropic → 400。
 */

const SIGNED: LLMMessage = {
  role: 'assistant',
  content: [
    { type: 'thinking', text: 'plan the edit', signature: 'sig-abc', sourceModel: 'anthropic:claude-x', providerOptions: { anthropic: { cacheControl: 'x' } } },
    { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.ts' } },
  ],
}

function roundTrip(stored: ReturnType<typeof normalizeBlobMessage>): LLMMessage {
  const blob = encodeBlob(stored)
  return restoreBlobMessageToLLMMessage(decodeBlob(blob.blobData) as Record<string, unknown>)!
}

describe('存储往返', () => {
  it.each([
    ['normalizeBlobMessage (写 blob 主路径)', () => normalizeBlobMessage(SIGNED as any)],
    ['llmMessageToBlobMessage', () => llmMessageToBlobMessage(SIGNED)],
  ])('%s: sourceModel 还原, 内存态 providerOptions 不变', (_label, store) => {
    const restored = roundTrip(store())
    expect(restored.content).toEqual(SIGNED.content)
  })

  it('存储形态里在 providerOptions.byok.sourceModel, 不占用官方的 cursor 命名空间', () => {
    const stored = normalizeBlobMessage(SIGNED as any)
    const reasoning = (stored.content as Array<Record<string, any>>)[0]
    expect(reasoning.providerOptions).toEqual({ anthropic: { cacheControl: 'x' }, byok: { sourceModel: 'anthropic:claude-x' } })
  })

  it('没有 sourceModel 的旧 blob 照常还原', () => {
    const legacy = { role: 'assistant', content: [{ type: 'reasoning', text: 'old', signature: 'sig-old' }] }
    expect(restoreBlobMessageToLLMMessage(legacy)!.content).toEqual([{ type: 'thinking', text: 'old', signature: 'sig-old' }])
  })
})

describe('还原后的签名处理', () => {
  const restored = [roundTrip(normalizeBlobMessage(SIGNED as any))]
  const thinkingOf = (messages: LLMMessage[]) => (messages[0].content as Array<Record<string, unknown>>).find(b => b.type === 'thinking')

  it('同模型: 签名原样保留', () => {
    expect(thinkingOf(transformMessages(restored, 'anthropic', undefined, 'claude-x'))).toMatchObject({ signature: 'sig-abc' })
  })

  it('换了模型: 仍按跨模型降级, 不带签名', () => {
    expect(thinkingOf(transformMessages(restored, 'anthropic', undefined, 'claude-y'))?.signature).toBeUndefined()
  })
})
