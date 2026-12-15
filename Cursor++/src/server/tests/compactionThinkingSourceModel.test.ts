import type { LLMMessage } from '../handlers/llm/types'
import { afterEach, describe, expect, it } from 'vitest'
import { resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { createCompactionArtifacts, planCompaction } from '../handlers/agent/compactionStrategy'
import { restoreThinkingSourceModels } from '../handlers/agent/conversationRuntime'
import { hydrateHistoryEntries, materializeHistoryEntries } from '../handlers/agent/historyManager'
import { assertValidAnthropicToolUseContract } from '../handlers/llm/anthropicContract'
import { encodeAnthropicRequestMessages } from '../handlers/llm/conversationCodec'
import {
  createTransformDiagnostics,
  repairConversationHistory,
  transformMessages,
} from '../handlers/llm/transformMessages'

afterEach(() => {
  resetBlobCacheForTests()
})

describe('thinking sourceModel preservation across inline compaction', () => {
  it('preserves same-model thinking signature after blob serialization, restoreThinkingSourceModels, transformMessages, and Anthropic encoding', () => {
    const signature = 'EqoBCkYICxgCKkB_real_anthropic_signature_12345'
    const originalMessages: LLMMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '<user_info>env</user_info>' },
      { role: 'user', content: 'Earlier question 1.' },
      { role: 'assistant', content: 'Earlier answer 1.' },
      { role: 'user', content: 'Earlier question 2.' },
      { role: 'assistant', content: 'Earlier answer 2.' },
      { role: 'user', content: 'Debug the compaction flow.' },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            text: 'deep thought step 5',
            signature,
            sourceModel: 'anthropic:claude-sonnet-4',
          },
          {
            type: 'tool_use',
            id: 'call_rc06_5',
            name: 'Read',
            input: { path: 'src/step_5.ts' },
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_rc06_5',
        toolName: 'Read',
        content: `content_5:${'z'.repeat(800)}`,
      },
    ]

    // Serialize through real blob store (strips in-memory thinking.sourceModel)
    const materialized = materializeHistoryEntries(originalMessages)
    const plan = planCompaction(materialized)
    expect(plan.summarizeEntries.length).toBeGreaterThan(0)

    const artifacts = createCompactionArtifacts({
      plan,
      summaryText: 'Answered earlier questions 1..2.',
      previousSummaryArchiveIds: [],
    })

    // Rehydrate from blobs & repair (same path as performInlineAutoSummarize)
    const hydratedMessages = hydrateHistoryEntries(artifacts.nextRootBlobIds).map(e => e.message)
    const repairedMessages = repairConversationHistory(hydratedMessages)

    // Sanity check: blob round-trip indeed stripped sourceModel; without restoreThinkingSourceModels,
    // transformMessages would downgrade the signature to empty string ''
    const unRestoredDiagnostics = createTransformDiagnostics('anthropic', repairedMessages.length)
    const unRestoredEncoded = encodeAnthropicRequestMessages(
      transformMessages(repairedMessages, 'anthropic', unRestoredDiagnostics, 'claude-sonnet-4'),
    )
    expect(unRestoredDiagnostics.signedThinkingDowngraded).toBeGreaterThan(0)
    const degradedTarget = unRestoredEncoded.messages.find(
      m => m.role === 'assistant'
        && Array.isArray(m.content)
        && m.content.some(b => b.type === 'tool_use' && b.id === 'call_rc06_5'),
    )
    expect((degradedTarget?.content as Array<{ type: string, signature?: string }>)[0]?.signature).toBe('')

    // With restoreThinkingSourceModels: same-model signature is fully preserved!
    const restoredMessages = restoreThinkingSourceModels(repairedMessages, originalMessages)
    const diagnostics = createTransformDiagnostics('anthropic', restoredMessages.length)
    const transformed = transformMessages(restoredMessages, 'anthropic', diagnostics, 'claude-sonnet-4')
    expect(diagnostics.signedThinkingDowngraded).toBe(0)

    const encoded = encodeAnthropicRequestMessages(transformed)
    expect(() => assertValidAnthropicToolUseContract(encoded.messages)).not.toThrow()

    const preservedTarget = encoded.messages.find(
      m => m.role === 'assistant'
        && Array.isArray(m.content)
        && m.content.some(b => b.type === 'tool_use' && b.id === 'call_rc06_5'),
    )
    expect(preservedTarget).toBeDefined()
    const firstBlock = (preservedTarget!.content as Array<{ type: string, thinking?: string, signature?: string }>)[0]
    expect(firstBlock.type).toBe('thinking')
    expect(firstBlock.thinking).toBe('deep thought step 5')
    expect(firstBlock.signature).toBe(signature)

    // Cross-model safety still holds: switching to a different model properly strips the signature
    const crossModelDiagnostics = createTransformDiagnostics('anthropic', restoredMessages.length)
    const crossModelEncoded = encodeAnthropicRequestMessages(
      transformMessages(restoredMessages, 'anthropic', crossModelDiagnostics, 'claude-opus-4'),
    )
    expect(crossModelDiagnostics.signedThinkingDowngraded).toBeGreaterThan(0)
    const crossModelTarget = crossModelEncoded.messages.find(
      m => m.role === 'assistant'
        && Array.isArray(m.content)
        && m.content.some(b => b.type === 'tool_use' && b.id === 'call_rc06_5'),
    )
    expect((crossModelTarget?.content as Array<{ type: string, signature?: string }>)[0]?.signature).toBe('')
  })

  it('never falls back to text matching for signed thinking blocks or ambiguous multi-model thinking text', () => {
    const sharedText = 'Let me check the configuration file.'
    const originalMessages: LLMMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            text: sharedText,
            signature: 'sig_current_claude_sonnet',
            sourceModel: 'anthropic:claude-sonnet-4',
          },
          { type: 'text', text: 'turn 1' },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            text: 'ambiguous unsigned thought',
            sourceModel: 'anthropic:claude-sonnet-4',
          },
          { type: 'text', text: 'turn 2' },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            text: 'ambiguous unsigned thought',
            sourceModel: 'deepseek:deepseek-reasoner',
          },
          { type: 'text', text: 'turn 3' },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            text: 'unique unsigned thought',
            sourceModel: 'deepseek:deepseek-reasoner',
          },
          { type: 'text', text: 'turn 4' },
        ],
      },
    ]

    const rebuiltMessages: LLMMessage[] = [
      {
        role: 'assistant',
        content: [
          // Foreign-model signature whose text collides with current model's thinking text
          {
            type: 'thinking',
            text: sharedText,
            signature: 'sig_foreign_opus_unknown',
          },
          // Unsigned block whose text appeared under two different models
          {
            type: 'thinking',
            text: 'ambiguous unsigned thought',
          },
          // Signed block whose signature matches current model
          {
            type: 'thinking',
            text: sharedText,
            signature: 'sig_current_claude_sonnet',
          },
          // Unsigned block whose text maps unambiguously to a single model
          {
            type: 'thinking',
            text: 'unique unsigned thought',
          },
        ],
      },
    ]

    const restored = restoreThinkingSourceModels(rebuiltMessages, originalMessages)
    const blocks = restored[0].content as Array<{ type: string, signature?: string, sourceModel?: string }>
    // Foreign signature must NOT receive current model's sourceModel via text fallback
    expect(blocks[0].sourceModel).toBeUndefined()
    // Ambiguous multi-model text must NOT be backfilled
    expect(blocks[1].sourceModel).toBeUndefined()
    // Exact signature match IS restored
    expect(blocks[2].sourceModel).toBe('anthropic:claude-sonnet-4')
    // Unambiguous unsigned text IS restored
    expect(blocks[3].sourceModel).toBe('deepseek:deepseek-reasoner')
  })
})
