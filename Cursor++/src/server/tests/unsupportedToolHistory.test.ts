import type { LLMMessage } from '../handlers/llm/types'
import { expect, it } from 'vitest'
import { assertValidAnthropicToolUseContract } from '../handlers/llm/anthropicContract'
import { encodeAnthropicRequestMessages } from '../handlers/llm/conversationCodec'
import { transformMessages } from '../handlers/llm/transformMessages'

/**
 * 跨 provider 切换: 历史里有目标 provider 不支持的工具 (ApplyPatch 只属于 OpenAI 侧),
 * 与支持的工具 (Edit) 在同一轮并行调用 —— 典型场景是 GPT 并行调用工具后切到 Claude。
 *
 * 不支持的 tool_use 降级为说明文本、其 tool_result 降级为 user 说明消息。两个回归点:
 *   1. 说明文本留在 tool_use 之后 → assistant 消息 "contains text after tool_use", 发送前即抛错
 *   2. 说明消息插在被保留的 tool 结果之前 → Edit 被补成 "No result provided", 真实结果被文本化丢弃
 */
function buildHistory(order: 'supported-first' | 'unsupported-first'): LLMMessage[] {
  const edit = { type: 'tool_use' as const, id: 'call_edit', name: 'Edit', input: { path: 'a.ts' } }
  const patch = { type: 'tool_use' as const, id: 'call_patch', name: 'ApplyPatch', input: { patch: 'x' } }
  const editResult: LLMMessage = { role: 'tool', toolCallId: 'call_edit', toolName: 'Edit', content: 'edit ok' }
  const patchResult: LLMMessage = { role: 'tool', toolCallId: 'call_patch', toolName: 'ApplyPatch', content: 'patch ok' }
  return [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: order === 'supported-first' ? [edit, patch] : [patch, edit] },
    ...(order === 'supported-first' ? [editResult, patchResult] : [patchResult, editResult]),
    { role: 'user', content: 'next' },
  ]
}

for (const order of ['supported-first', 'unsupported-first'] as const) {
  it(`downgraded tool history satisfies the Anthropic contract and keeps real results (${order})`, () => {
    const encoded = encodeAnthropicRequestMessages(transformMessages(buildHistory(order), 'anthropic'))
    expect(() => assertValidAnthropicToolUseContract(encoded.messages)).not.toThrow()

    const serialized = JSON.stringify(encoded.messages)
    // 被保留的 Edit 拿到真实结果, 而不是合成的占位
    expect(serialized).toContain('edit ok')
    expect(serialized).not.toContain('No result provided')
    // 不支持的 ApplyPatch 调用与结果都以说明文本保留下来
    expect(serialized).toContain('ApplyPatch')
    expect(serialized).toContain('patch ok')
  })
}
