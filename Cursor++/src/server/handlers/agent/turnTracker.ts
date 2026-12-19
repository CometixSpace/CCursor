import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import type { ToolCall, UserMessage } from '../../gen/agent_v1_pb'
import {
  AgentMode,
  AssistantMessageSchema,
  ConversationStepSchema,
  ConversationTurnStructureSchema,
  SimulatedMsgReason,
  ThinkingMessageSchema,
  UserMessageSchema,
} from '../../gen/agent_v1_pb'
import type { ParsedRunRequest } from './protocol/types'
import { encodeBinaryBlob } from './blob'
import { blobIdFromWire, blobIdToWire } from './blobIdWire'
import { getCachedBlob } from './blobStore'
import { logger } from '../../logger'

function resolveAgentMode(mode: string): AgentMode {
  const normalized = mode.replace('AGENT_MODE_', '').toLowerCase()
  switch (normalized) {
    case 'agent': return AgentMode.AGENT
    case 'ask': return AgentMode.ASK
    case 'plan': return AgentMode.PLAN
    case 'debug': return AgentMode.DEBUG
    case 'triage': return AgentMode.TRIAGE
    default: return AgentMode.AGENT
  }
}

export interface EncodedBlob {
  blobId: string
  blobData: string
}

export interface TurnBaseline {
  userMessageBlobId: string
  stepBlobIds: string[]
  requestId?: string
  dynamicToolCount?: number
  /** 引用里按旧格式 (44 字节 UTF-8 文本) 写入的 blobId, 续写这一轮时保持原格式 */
  legacyWireRefs?: ReadonlySet<string>
}

export class ActiveTurnTracker {
  private readonly stepBlobIds: string[]

  constructor(
    readonly userMessageBlobId: string,
    stepBlobIds: string[] = [],
    readonly requestId?: string,
    private dynamicToolCount?: number,
    private readonly legacyWireRefs?: ReadonlySet<string>,
  ) {
    this.stepBlobIds = [...stepBlobIds]
  }

  static fromTurnBlobId(turnBlobId: string): ActiveTurnTracker | null {
    const baseline = readTurnBaseline(turnBlobId)
    if (!baseline)
      return null
    return new ActiveTurnTracker(
      baseline.userMessageBlobId,
      baseline.stepBlobIds,
      baseline.requestId,
      baseline.dynamicToolCount,
      baseline.legacyWireRefs,
    )
  }

  setDynamicToolCount(count: number): void {
    this.dynamicToolCount = count
  }

  addThinking(text: string, durationMs = 0): EncodedBlob | null {
    if (!text)
      return null
    const blob = encodeBinaryBlob(toBinary(ConversationStepSchema, create(ConversationStepSchema, {
      message: {
        case: 'thinkingMessage',
        value: create(ThinkingMessageSchema, {
          text,
          durationMs,
        }),
      },
    })))
    this.stepBlobIds.push(blob.blobId)
    return blob
  }

  addAssistantText(text: string): EncodedBlob | null {
    if (!text)
      return null
    const blob = encodeBinaryBlob(toBinary(ConversationStepSchema, create(ConversationStepSchema, {
      message: {
        case: 'assistantMessage',
        value: create(AssistantMessageSchema, {
          text,
        }),
      },
    })))
    this.stepBlobIds.push(blob.blobId)
    return blob
  }

  addCompletedToolCall(toolCall: ToolCall): EncodedBlob {
    const blob = encodeBinaryBlob(toBinary(ConversationStepSchema, create(ConversationStepSchema, {
      message: {
        case: 'toolCall',
        value: toolCall,
      },
    })))
    this.stepBlobIds.push(blob.blobId)
    return blob
  }

  materializeTurnBlob(): EncodedBlob {
    // userMessage / steps 是指向其它 blob 的引用 (blobId)。这些引用的字节必须与
    // setBlobArgs.blobId 完全一致，fork (deepCloneComposer)
    // 时 Client 才能用该引用从本地 KV store getBlob 命中。
    // (历史 bug: 曾用 Buffer.from(id,'base64') 得到 32 字节 sha256 raw, 与 44 字节的
    //  store key 不匹配, fork 时抛 "[composer] Missing user message blob")
    // 现在两边都走 blobIdToWire: 新 blob 统一发 32 字节, 续写旧轮次时它原有的引用保持 44 字节旧格式
    const toWire = (id: string) => blobIdToWire(id, this.legacyWireRefs)
    return encodeBinaryBlob(toBinary(ConversationTurnStructureSchema, create(ConversationTurnStructureSchema, {
      turn: {
        case: 'agentConversationTurn',
        value: {
          userMessage: toWire(this.userMessageBlobId),
          steps: this.stepBlobIds.map(toWire),
          ...(this.requestId ? { requestId: this.requestId } : {}),
          ...(this.dynamicToolCount !== undefined ? { dynamicToolCount: this.dynamicToolCount } : {}),
        },
      },
    })))
  }
}

export function createCurrentTurnUserMessageBlob(params: {
  parsed: ParsedRunRequest
  fallbackMessageId: string
}): { blob: EncodedBlob, messageId: string } {
  const raw = params.parsed.rawUserMessage
  const messageId = typeof raw?.messageId === 'string' && raw.messageId.length > 0
    ? raw.messageId
    : params.fallbackMessageId

  const init: Partial<UserMessage> & Record<string, unknown> = {
    text: params.parsed.userText,
    messageId,
    mode: resolveAgentMode(params.parsed.mode),
  }

  if (typeof raw?.richText === 'string' && raw.richText.length > 0)
    init.richText = raw.richText

  if (params.parsed.isBackgroundTaskCompletion) {
    init.isSimulatedMsg = true
    init.simulatedMsgReason = SimulatedMsgReason.BACKGROUND_TASK_COMPLETION
  }

  const blob = encodeBinaryBlob(toBinary(UserMessageSchema, create(UserMessageSchema, init as any)))
  return { blob, messageId }
}

export function readTurnBaseline(turnBlobId: string): TurnBaseline | null {
  const blobData = getCachedBlob(turnBlobId)
  if (!blobData)
    return null
  try {
    const turn = fromBinary(ConversationTurnStructureSchema, Buffer.from(blobData, 'base64'))
    if (turn.turn.case !== 'agentConversationTurn')
      return null
    const value = turn.turn.value
    // 与 materializeTurnBlob 对称: 32 字节引用还原为 base64 key, 旧格式 (UTF-8 of blobId 文本) 按 UTF-8 还原并记下
    const legacyWireRefs = new Set<string>()
    const fromWire = (bytes: Uint8Array) => {
      const { id, legacy } = blobIdFromWire(bytes)
      if (legacy)
        legacyWireRefs.add(id)
      return id
    }
    return {
      userMessageBlobId: fromWire(value.userMessage),
      stepBlobIds: value.steps.map(fromWire),
      requestId: value.requestId,
      dynamicToolCount: value.dynamicToolCount,
      legacyWireRefs,
    }
  }
  catch (error) {
    logger.warn({ turnBlobId, error: (error as Error).message }, '[TURN] failed to decode turn baseline')
    return null
  }
}
