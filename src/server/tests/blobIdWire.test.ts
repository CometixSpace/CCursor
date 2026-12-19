import type { HistoryEntry } from '../handlers/agent/historyManager'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { ConversationStateStructureSchema, ConversationSummaryArchiveSchema, ConversationTurnStructureSchema } from '../gen/agent_v1_pb'
import { encodeBinaryBlob, encodeBlob } from '../handlers/agent/blob'
import { blobIdFromJsonWire, blobIdFromWire, blobIdToWire } from '../handlers/agent/blobIdWire'
import { cacheBlob } from '../handlers/agent/blobStore'
import { createCompactionArtifacts } from '../handlers/agent/compactionStrategy'
import { parseRunRequest } from '../handlers/agent/protocol'
import { checkpoint, kvMessage } from '../handlers/agent/stream'
import { ActiveTurnTracker, readTurnBaseline } from '../handlers/agent/turnTracker'
import { useTempAgentDatabase } from './helpers'

/**
 * blobId 线上字节改为官方的 32 字节原始摘要 (见 blobIdWire.ts)。
 *
 * 3.32.25 起由共享 agent-host daemon 执行的会话, host 写 checkpoint 前要求 turns / rootPromptMessagesJson /
 * summaryArchives 每项 32 字节; 此前发的 base64 文本 UTF-8 是 44 字节, 整轮报 Checkpoint persistence failed。
 * 旧会话 (客户端按 44 字节持有) 进来时是什么格式就原样发回。
 */

useTempAgentDatabase()

const KEY_A = encodeBlob({ role: 'user', content: 'a' }).blobId
const KEY_B = encodeBlob({ role: 'assistant', content: 'b' }).blobId
const utf8 = (id: string) => new TextEncoder().encode(id)
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

describe('编解码', () => {
  it('内部 key 发成 32 字节原始摘要, 还原回同一个 key', () => {
    const wire = blobIdToWire(KEY_A)
    expect(wire.byteLength).toBe(32)
    expect(blobIdFromWire(wire)).toEqual({ id: KEY_A, legacy: false })
  })

  it('旧格式 (44 字节 UTF-8 文本) 还原成同一个 key 并标记; 在 legacy 集合里的 key 原样发回 44 字节', () => {
    expect(utf8(KEY_A).byteLength).toBe(44)
    expect(blobIdFromWire(utf8(KEY_A))).toEqual({ id: KEY_A, legacy: true })
    expect(blobIdToWire(KEY_A, new Set([KEY_A]))).toEqual(utf8(KEY_A))
  })

  it('不是摘要形态的 id 按 UTF-8 收发, 与此前一致', () => {
    expect(blobIdToWire('turn-1')).toEqual(utf8('turn-1'))
    expect(blobIdFromWire(utf8('turn-1'))).toEqual({ id: 'turn-1', legacy: true })
  })

  it('收到 JSON 形态 (bytes 经 base64) 时两种格式都能还原', () => {
    expect(blobIdFromJsonWire(b64(blobIdToWire(KEY_A)))).toEqual({ id: KEY_A, legacy: false })
    expect(blobIdFromJsonWire(b64(utf8(KEY_A)))).toEqual({ id: KEY_A, legacy: true })
  })
})

describe('发往客户端的帧', () => {
  it('setBlobArgs.blobId 是 32 字节', () => {
    const frame = kvMessage(1, KEY_A, 'data')
    if (frame.message.case !== 'kvServerMessage' || frame.message.value.message.case !== 'setBlobArgs')
      throw new Error('unexpected frame')
    expect(frame.message.value.message.value.blobId).toEqual(blobIdToWire(KEY_A))
  })

  it('checkpoint 三个列表每项 32 字节; 客户端按旧格式持有的那项保持 44 字节', () => {
    const wireOf = (legacy?: Set<string>) => {
      const frame = checkpoint([KEY_A, KEY_B], 10, 1000, 'agent', undefined, { turnBlobIds: [KEY_B], summaryArchiveIds: [KEY_A], legacyWireBlobIds: legacy })
      if (frame.message.case !== 'conversationCheckpointUpdate')
        throw new Error('unexpected frame')
      // 走一遍线上编码, 与客户端收到的一致
      return fromBinary(ConversationStateStructureSchema, toBinary(ConversationStateStructureSchema, frame.message.value))
    }
    const fresh = wireOf()
    for (const id of [...fresh.rootPromptMessagesJson, ...fresh.turns, ...fresh.summaryArchives])
      expect(id.byteLength).toBe(32)

    const legacy = wireOf(new Set([KEY_A]))
    expect(legacy.rootPromptMessagesJson.map(id => id.byteLength)).toEqual([44, 32])
    expect(legacy.turns.map(id => id.byteLength)).toEqual([32])
    expect(legacy.summaryArchives.map(id => id.byteLength)).toEqual([44])
  })

  it('摘要归档: 被摘要消息的引用沿用客户端持有的格式, 摘要载体发 32 字节', () => {
    const entry = (blobId: string): HistoryEntry => ({ blobId, raw: { role: 'user', content: blobId }, message: { role: 'user', content: blobId } })
    const artifacts = createCompactionArtifacts({
      plan: { leading: [], summarizeEntries: [entry(KEY_A), entry(KEY_B)], keepTail: [], tailBeforeSummary: false, windowTail: 0 },
      summaryText: '- s',
      previousSummaryArchiveIds: [],
      legacyWireBlobIds: new Set([KEY_A]),
    })
    const archive = fromBinary(ConversationSummaryArchiveSchema, artifacts.archiveBlobs[0].blobDataRaw!)
    expect(archive.summarizedMessages.map(id => id.byteLength)).toEqual([44, 32])
    expect(archive.summaryMessage).toEqual(blobIdToWire(artifacts.summaryBlobId))
  })
})

describe('客户端回传', () => {
  it('parseRunRequest 两种格式还原成同一批 key, 只把旧格式的记进 legacyWireBlobIds', () => {
    const parsed = parseRunRequest({
      runRequest: {
        conversationId: 'conv-wire',
        action: { userMessageAction: { userMessage: { text: 'hi' } } },
        modelDetails: { modelId: 'claude-sonnet-4' },
        conversationState: {
          rootPromptMessagesJson: [b64(utf8(KEY_A)), b64(blobIdToWire(KEY_B))],
          turns: [b64(blobIdToWire(KEY_B))],
          summaryArchives: [b64(utf8(KEY_A))],
        },
      },
    })
    expect(parsed.historyBlobIds).toEqual([KEY_A, KEY_B])
    expect(parsed.historyTurnBlobIds).toEqual([KEY_B])
    expect(parsed.historySummaryArchiveIds).toEqual([KEY_A])
    expect([...parsed.legacyWireBlobIds!]).toEqual([KEY_A])
  })

  it('续写旧格式写成的 turn: 原有引用保持 44 字节, 新加的 step 发 32 字节', () => {
    const legacyTurn = encodeBinaryBlob(toBinary(ConversationTurnStructureSchema, create(ConversationTurnStructureSchema, {
      turn: { case: 'agentConversationTurn', value: { userMessage: utf8(KEY_A), steps: [utf8(KEY_B)] } },
    })))
    cacheBlob(legacyTurn.blobId, legacyTurn.blobData)

    expect(readTurnBaseline(legacyTurn.blobId)).toMatchObject({ userMessageBlobId: KEY_A, stepBlobIds: [KEY_B], legacyWireRefs: new Set([KEY_A, KEY_B]) })

    const resumed = ActiveTurnTracker.fromTurnBlobId(legacyTurn.blobId)!
    const step = resumed.addAssistantText('more')!
    const turn = fromBinary(ConversationTurnStructureSchema, new Uint8Array(Buffer.from(resumed.materializeTurnBlob().blobData, 'base64')))
    if (turn.turn.case !== 'agentConversationTurn')
      throw new Error('unexpected turn')
    expect(turn.turn.value.userMessage).toEqual(utf8(KEY_A))
    expect(turn.turn.value.steps).toEqual([utf8(KEY_B), blobIdToWire(step.blobId)])
  })
})
