import type { LLMContentBlock, LLMMessage } from './types'

export interface StoredMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | StoredBlock[]
  toolCallId?: string
  toolName?: string
  isError?: boolean
  id?: string
  providerOptions?: Record<string, unknown>
}

export type StoredBlock
  = | { type: 'text', text: string }
    | { type: 'image', mimeType: string, data: string }
    | { type: 'reasoning', text: string, signature?: string, providerOptions?: Record<string, unknown> }
    | { type: 'tool-call', toolCallId: string, toolName: string, args: Record<string, unknown> }
    | { type: 'tool-result', toolCallId: string, toolName?: string, result: string, isError?: boolean, structured?: unknown }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object'
}

/**
 * thinking 块的 sourceModel (`provider:apiModel`, transformMessages 据此判断签名能否原样回传) 的持久化位置:
 * 存储形态 reasoning 块的 providerOptions.byok.sourceModel。内存态仍是 LLMContentBlock.sourceModel,
 * 还原时从 providerOptions 里取出, 不留在内存态的 providerOptions 中。
 *
 * 不复用官方的 providerOptions.cursor.modelName: 客户端据它判断 signature 格式, 值域是官方模型名。
 * 此前存储不带来源, 从 blob 还原的同模型签名会被当作来源不明清空 —— 当前工具循环那一轮的 thinking
 * (内联压缩重水合的尾窗、resume) 签名为空, Anthropic 返回 400。
 */
const PERSISTED_SOURCE_MODEL_NS = 'byok'

function persistSourceModel(providerOptions: Record<string, unknown> | undefined, sourceModel: unknown): Record<string, unknown> | undefined {
  if (typeof sourceModel !== 'string' || !sourceModel)
    return providerOptions
  const ns = isRecord(providerOptions?.[PERSISTED_SOURCE_MODEL_NS]) ? providerOptions[PERSISTED_SOURCE_MODEL_NS] : {}
  return { ...providerOptions, [PERSISTED_SOURCE_MODEL_NS]: { ...ns, sourceModel } }
}

function takePersistedSourceModel(providerOptions: Record<string, unknown> | undefined): { providerOptions?: Record<string, unknown>, sourceModel?: string } {
  const ns = providerOptions?.[PERSISTED_SOURCE_MODEL_NS]
  if (!providerOptions || !isRecord(ns) || typeof ns.sourceModel !== 'string')
    return { providerOptions }
  const { sourceModel, ...restNs } = ns
  const { [PERSISTED_SOURCE_MODEL_NS]: _persisted, ...rest } = providerOptions
  const next = Object.keys(restNs).length > 0 ? { ...rest, [PERSISTED_SOURCE_MODEL_NS]: restNs } : rest
  return { providerOptions: Object.keys(next).length > 0 ? next : undefined, sourceModel }
}

export function normalizeStoredMessage(message: {
  role: string
  content: unknown
  toolCallId?: string
  toolName?: string
  isError?: boolean
  id?: string
  providerOptions?: Record<string, unknown>
}): StoredMessage {
  if (!Array.isArray(message.content)) {
    return {
      role: message.role as StoredMessage['role'],
      content: typeof message.content === 'string' ? message.content : '',
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      isError: message.isError,
      id: message.id,
      providerOptions: message.providerOptions,
    }
  }

  const normalized: StoredBlock[] = []
  for (const block of message.content as unknown[]) {
    if (!isRecord(block) || typeof block.type !== 'string')
      continue
    switch (block.type) {
      case 'text':
        normalized.push({ type: 'text', text: typeof block.text === 'string' ? block.text : '' })
        break
      case 'image':
        normalized.push({
          type: 'image',
          mimeType: typeof block.mimeType === 'string' ? block.mimeType : 'image/png',
          data: typeof block.data === 'string' ? block.data : '',
        })
        break
      case 'reasoning':
      case 'thinking': {
        // 内存态 thinking 块带着 sourceModel 进来 (写 blob 的主路径), 并入 providerOptions 持久化
        const providerOptions = persistSourceModel(isRecord(block.providerOptions) ? block.providerOptions : undefined, block.sourceModel)
        normalized.push({
          type: 'reasoning',
          text: typeof block.text === 'string' ? block.text : '',
          ...(typeof block.signature === 'string' ? { signature: block.signature } : {}),
          ...(providerOptions ? { providerOptions } : {}),
        })
        break
      }
      case 'tool-call':
        normalized.push({
          type: 'tool-call',
          toolCallId: typeof block.toolCallId === 'string' ? block.toolCallId : '',
          toolName: typeof block.toolName === 'string' ? block.toolName : '',
          args: isRecord(block.args) ? block.args : {},
        })
        break
      case 'tool_use':
        normalized.push({
          type: 'tool-call',
          toolCallId: typeof block.id === 'string' ? block.id : '',
          toolName: typeof block.name === 'string' ? block.name : '',
          args: isRecord(block.input) ? block.input : {},
        })
        break
      case 'tool-result':
        normalized.push({
          type: 'tool-result',
          toolCallId: typeof block.toolCallId === 'string' ? block.toolCallId : '',
          ...(typeof block.toolName === 'string' ? { toolName: block.toolName } : {}),
          result: typeof block.result === 'string' ? block.result : JSON.stringify(block.result ?? ''),
          ...(typeof block.isError === 'boolean' ? { isError: block.isError } : {}),
          ...(block.structured !== undefined ? { structured: block.structured } : {}),
        })
        break
      case 'tool_result':
        normalized.push({
          type: 'tool-result',
          toolCallId: typeof block.toolUseId === 'string' ? block.toolUseId : '',
          ...(typeof block.toolName === 'string' ? { toolName: block.toolName } : {}),
          result: typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''),
          ...(typeof block.isError === 'boolean' ? { isError: block.isError } : {}),
        })
        break
      default:
        break
    }
  }

  return {
    role: message.role as StoredMessage['role'],
    content: normalized,
    toolCallId: message.toolCallId,
    toolName: message.toolName,
    isError: message.isError,
    id: message.id,
    providerOptions: message.providerOptions,
  }
}

export function restoreStoredMessage(message: Record<string, unknown>): StoredMessage | null {
  if (typeof message.role !== 'string')
    return null

  if (!Array.isArray(message.content)) {
    return {
      role: message.role as StoredMessage['role'],
      content: typeof message.content === 'string' ? message.content : '',
      toolCallId: typeof message.toolCallId === 'string' ? message.toolCallId : undefined,
      toolName: typeof message.toolName === 'string' ? message.toolName : undefined,
      isError: typeof message.isError === 'boolean' ? message.isError : undefined,
      id: typeof message.id === 'string' ? message.id : undefined,
      providerOptions: isRecord(message.providerOptions) ? message.providerOptions : undefined,
    }
  }

  const content: StoredBlock[] = []
  for (const block of message.content) {
    if (!isRecord(block) || typeof block.type !== 'string')
      continue
    switch (block.type) {
      case 'text':
        content.push({ type: 'text', text: typeof block.text === 'string' ? block.text : '' })
        break
      case 'image':
        content.push({
          type: 'image',
          mimeType: typeof block.mimeType === 'string' ? block.mimeType : 'image/png',
          data: typeof block.data === 'string' ? block.data : '',
        })
        break
      case 'reasoning':
      case 'thinking': {
        const providerOptions = persistSourceModel(isRecord(block.providerOptions) ? block.providerOptions : undefined, block.sourceModel)
        content.push({
          type: 'reasoning',
          text: typeof block.text === 'string' ? block.text : '',
          ...(typeof block.signature === 'string' ? { signature: block.signature } : {}),
          ...(providerOptions ? { providerOptions } : {}),
        })
        break
      }
      case 'tool-call':
        content.push({
          type: 'tool-call',
          toolCallId: typeof block.toolCallId === 'string' ? block.toolCallId : '',
          toolName: typeof block.toolName === 'string' ? block.toolName : '',
          args: isRecord(block.args) ? block.args : {},
        })
        break
      case 'tool_use':
        content.push({
          type: 'tool-call',
          toolCallId: typeof block.id === 'string' ? block.id : '',
          toolName: typeof block.name === 'string' ? block.name : '',
          args: isRecord(block.input) ? block.input : {},
        })
        break
      case 'tool-result':
        content.push({
          type: 'tool-result',
          toolCallId: typeof block.toolCallId === 'string' ? block.toolCallId : '',
          ...(typeof block.toolName === 'string' ? { toolName: block.toolName } : {}),
          result: typeof block.result === 'string' ? block.result : '',
          ...(typeof block.isError === 'boolean' ? { isError: block.isError } : {}),
          ...(block.structured !== undefined ? { structured: block.structured } : {}),
        })
        break
      case 'tool_result':
        content.push({
          type: 'tool-result',
          toolCallId: typeof block.toolUseId === 'string' ? block.toolUseId : '',
          ...(typeof block.toolName === 'string' ? { toolName: block.toolName } : {}),
          result: typeof block.content === 'string' ? block.content : '',
          ...(typeof block.isError === 'boolean' ? { isError: block.isError } : {}),
        })
        break
      default:
        break
    }
  }

  return {
    role: message.role as StoredMessage['role'],
    content,
    toolCallId: typeof message.toolCallId === 'string' ? message.toolCallId : undefined,
    toolName: typeof message.toolName === 'string' ? message.toolName : undefined,
    isError: typeof message.isError === 'boolean' ? message.isError : undefined,
    id: typeof message.id === 'string' ? message.id : undefined,
    providerOptions: isRecord(message.providerOptions) ? message.providerOptions : undefined,
  }
}

export function storedMessageToLLMMessage(message: StoredMessage): LLMMessage {
  if (typeof message.content === 'string') {
    return {
      role: message.role,
      content: message.content,
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      isError: message.isError,
    }
  }

  const content: LLMContentBlock[] = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        content.push({ type: 'text', text: block.text })
        break
      case 'image':
        content.push({ type: 'image', mimeType: block.mimeType, data: block.data })
        break
      case 'reasoning': {
        // 持久化的 sourceModel 还原到内存态字段, 不留在 providerOptions 里
        const { providerOptions, sourceModel } = takePersistedSourceModel(block.providerOptions)
        content.push({
          type: 'thinking',
          text: block.text,
          ...(block.signature ? { signature: block.signature } : {}),
          ...(sourceModel ? { sourceModel } : {}),
          ...(providerOptions ? { providerOptions } : {}),
        })
        break
      }
      case 'tool-call':
        content.push({ type: 'tool_use', id: block.toolCallId, name: block.toolName, input: block.args })
        break
      case 'tool-result':
        content.push({
          type: 'tool_result',
          toolUseId: block.toolCallId,
          toolName: block.toolName,
          content: block.result,
          ...(block.isError ? { isError: true } : {}),
        })
        break
    }
  }

  return {
    role: message.role,
    content,
    toolCallId: message.toolCallId,
    toolName: message.toolName,
    isError: message.isError,
  }
}

export function llmMessageToStoredMessage(message: LLMMessage): StoredMessage {
  if (typeof message.content === 'string') {
    return {
      role: message.role,
      content: message.content,
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      isError: message.isError,
    }
  }

  const content: StoredBlock[] = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        content.push({ type: 'text', text: block.text })
        break
      case 'image':
        content.push({ type: 'image', mimeType: block.mimeType, data: block.data })
        break
      case 'thinking': {
        const providerOptions = persistSourceModel(block.providerOptions, block.sourceModel)
        content.push({
          type: 'reasoning',
          text: block.text,
          ...(typeof block.signature === 'string' ? { signature: block.signature } : {}),
          ...(providerOptions ? { providerOptions } : {}),
        })
        break
      }
      case 'tool_use':
        content.push({ type: 'tool-call', toolCallId: block.id, toolName: block.name, args: block.input })
        break
      case 'tool_result':
        content.push({
          type: 'tool-result',
          toolCallId: block.toolUseId,
          toolName: block.toolName,
          result: block.content,
          ...(block.isError ? { isError: true } : {}),
        })
        break
    }
  }

  return {
    role: message.role,
    content,
    toolCallId: message.toolCallId,
    toolName: message.toolName,
    isError: message.isError,
  }
}
