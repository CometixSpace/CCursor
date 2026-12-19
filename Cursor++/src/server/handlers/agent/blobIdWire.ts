/**
 * blobId 的线上字节 — setBlobArgs.blobId、ConversationStateStructure 的 turns / rootPromptMessagesJson /
 * summaryArchives、turn 结构里的 userMessage / steps、摘要归档里的 summarizedMessages / summaryMessage。
 *
 * 内部 key 是 sha256 摘要的 base64 文本 (见 blob.ts), 缓存与 SQLite 都按它存取, 不变。
 * 官方 blobId 是摘要的原始 32 字节。此前这里一律发「base64 文本的 UTF-8」(44 字节):
 * 3.32.25 起 IDE 以 --detached 拉起共享 agent-host daemon, 交给它执行的会话写进 host 自管存储
 * (linear 布局), 写 checkpoint 前校验每项必须 32 字节 (planLinearCommit → assertBlobIds), 整轮报
 * "Checkpoint persistence failed: UndecodableHistoryError: turns holds a 44-byte entry where a 32-byte blob id is required"。
 * host 存 blob 时按 id 原样存、不校验内容哈希, 所以只改线上字节, 不改哈希算法。
 *
 * 旧会话: 客户端本地按 44 字节 id 存着这些 blob; 已有轮次的会话留在 renderer 存储, 不做长度校验。
 * 进来时是旧格式的 id 原样发回 (legacy 集合), 新产生的引用一律 32 字节 —— 旧会话行为不变,
 * 客户端在任何地方看到的同一 id 字节都一致 (fork 时 deepCloneComposer 靠引用从本地 KV 取 blob)。
 */

const BLOB_ID_BYTES = 32

const utf8Encoder = new TextEncoder()

export interface DecodedBlobId {
  id: string
  /** 线上不是 32 字节 (旧的 UTF-8 文本格式, 或测试里的短 id): 回发时按 UTF-8 */
  legacy: boolean
}

/**
 * 内部 key → 线上字节。key 是 32 字节摘要的规范 base64 时发原始 32 字节;
 * 在 legacy 集合里 (客户端按旧格式持有) 或不是这种形态的 key 按 UTF-8。
 */
export function blobIdToWire(id: string, legacy?: ReadonlySet<string>): Uint8Array {
  if (!legacy?.has(id)) {
    const raw = Buffer.from(id, 'base64')
    if (raw.byteLength === BLOB_ID_BYTES && raw.toString('base64') === id)
      return new Uint8Array(raw)
  }
  return utf8Encoder.encode(id)
}

/** 线上字节 → 内部 key。32 字节按原始摘要还原 base64; 其余按 UTF-8 文本 (旧格式) */
export function blobIdFromWire(bytes: Uint8Array): DecodedBlobId {
  if (bytes.byteLength === BLOB_ID_BYTES)
    return { id: Buffer.from(bytes).toString('base64'), legacy: false }
  return { id: Buffer.from(bytes).toString('utf-8'), legacy: true }
}

/** ConversationState 的 JSON 形态: bytes 字段经 protobuf JSON 转成 base64 字符串, 先解开再按线上字节还原 */
export function blobIdFromJsonWire(value: string): DecodedBlobId {
  return blobIdFromWire(new Uint8Array(Buffer.from(value, 'base64')))
}
