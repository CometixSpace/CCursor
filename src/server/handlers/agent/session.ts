/**
 * Agent Session 管理
 *
 * SSE 降级模式下，Client 通过两个独立通道通信:
 *   - BidiAppend (unary) — 发送 AgentClientMessage (data=base64 proto)
 *   - RunSSE (server_streaming) — 接收 AgentServerMessage 流
 *
 * 两者通过 requestId 关联。Session 维护一个 per-requestId 的消息队列，
 * BidiAppend 写入消息，RunSSE 消费消息并驱动 LLM 调用。
 */
import { fromBinary, toJson } from '@bufbuild/protobuf';
import { AgentClientMessageSchema } from '../../gen/agent_v1_pb';
import { logger } from '../../logger';

/**
 * 后台 job 登记项。
 *
 * Shell 转后台(ShellStreamBackgrounded)与 Subagent 转后台(SubagentSuccess.backgroundReason)后,
 * LLM 会在后续轮次调用 AwaitShell(task_id=...) 轮询其状态。AwaitShell 需要据 task_id 区分:
 *   - shell  : 走 readArgs 通道, 读取 {terminalsFolder}/{shellId}.txt 终端文件
 *   - subagent: 走 subagentAwaitArgs 通道 (agentId)
 * 因此必须在转后台时按 task_id 登记 kind + 路由所需信息。
 *
 * 作用域选择: 后台 shell 的 AwaitShell 轮询发生在 **同一个 agent run** 的后续工具调用里,
 * 与转后台事件共享同一 requestId/session(handleConversationRun 单次调用贯穿全部 round)。
 * 故注册表挂在 session 上, 而非全局 Map。
 */
export interface BackgroundJob {
    kind: 'shell' | 'subagent';
    /** shell job: 执行侧回报的 shell_id (AwaitShell 的 task_id) */
    shellId?: number;
    /** subagent job: SubagentSuccess.agentId (AwaitShell 的 task_id) */
    agentId?: string;
    /** shell job: 终端输出文件所在目录 (env.terminalsFolder), 文件为 {terminalsFolder}/{shellId}.txt */
    terminalsFolder?: string;
    /** subagent job: transcript 文件路径 (SubagentSuccess.transcriptPath), 供日志/降级使用 */
    transcriptPath?: string;
    command?: string;
}

export interface AgentSession {
    requestId: string;
    messages: Array<Record<string, unknown>>;
    /** @deprecated 保留向后兼容，新代码使用 listeners */
    notify: (() => void) | null;
    listeners: Set<() => void>;
    closed: boolean;
    /**
     * 后台 job 注册表 (key = task_id 字符串形式: shell 用 shellId, subagent 用 agentId)。
     * 转后台时登记, AwaitShell 据此分流 readArgs / subagentAwaitArgs。
     */
    backgroundJobs: Map<string, BackgroundJob>;
    /** env.terminalsFolder — 用于构造后台 shell 的终端文件路径 {terminalsFolder}/{shellId}.txt */
    terminalsFolder?: string;
    /**
     * 客户端 cancelAction 携带的 reason;一经设置即表示本 run 已被客户端中断。
     *
     * 客户端中断当前生成 (点停止、提交新消息抢占、steer 降级后升级为 interrupt)
     * 时,ControlledConversationActionManager.abort() 会往同一条 BiDi 客户端流
     * 发 ConversationAction{cancelAction},随后才本地 abort。这是服务端唯一能
     * 感知"该停了"的信号 —— 不消费它,旧 run 会一直跑到 LLM 流自然结束,
     * 表现为"发新消息时前一条没有被终止"。
     *
     * 与 closed 的区别: closed 是传输层断开,cancelled 是应用层中断,
     * 后者到达时连接仍然活着(客户端还要用它接收后续帧)。
     */
    cancelledReason?: string;
    /**
     * BidiAppend 按 appendSeqno 顺序投递的状态 (仅 SSE 降级通道; bidi 直连流本身有序)。
     *
     * 客户端 BidiTransport.startYieldingInputsToTheServer 对每个 requestId 从 0 递增编号,
     * 但不串行发送: 3.0.13–3.27 用 32 路信号量并发, 3.28+ 用 32 路滑动窗口 (AppendWindow,
     * 按 seqno 确认), 两种都会让后发的 append 先到。3.3.30 起单条失败还会以同一 seqno 重发
     * (3.3.30–3.33 受 gate bidi_append_fix 控制, 3.34 起无条件; 最多 5 次, 退避 1–30s);
     * 网络错误这类可重试错误下服务端可能已经收过, 于是又有重复。
     *
     * nextAppendSeqno: 下一条该投递的序号, 小于它的都是重复。
     * pendingAppends:  先到的后续序号, 缺口补齐后按序投递; 值为 null 表示该序号负载为空或
     *                  解码失败, 只占位推进序号。
     */
    nextAppendSeqno: number;
    pendingAppends: Map<number, Record<string, unknown> | null>;
}

export function createEphemeralSession(requestId: string): AgentSession {
    return {
        requestId,
        messages: [],
        notify: null,
        listeners: new Set(),
        closed: false,
        backgroundJobs: new Map(),
        nextAppendSeqno: 0,
        pendingAppends: new Map(),
    };
}

/**
 * 判定一条 AgentClientMessage 是否为 steer 的运行中上下文注入。
 *
 * injectContextAction 与 userMessageAction / cancelAction 平级挂在
 * ConversationAction 上,走同一条 BiDi 客户端流发来。
 */
function isContextInjection(json: Record<string, unknown>): boolean {
    const action = json.conversationAction as Record<string, unknown> | undefined;
    return action !== undefined && 'injectContextAction' in action;
}

/**
 * 判定一条 AgentClientMessage 是否为客户端中断信号,并取出 reason。
 *
 * 判据是 cancelAction 存不存在,不是 reason 有没有值 —— proto3 里空字符串
 * 与缺省不可区分,而客户端确实可能发不带 reason 的中断。
 *
 * 实测 reason (3.17.19):
 *   "new_message_submitted"    submitChatMaybeAbortCurrent,提交新消息抢占当前生成
 *   "user_stopped_generation"  用户点停止按钮
 */
function extractCancelReason(json: Record<string, unknown>): string | undefined {
    const action = json.conversationAction as Record<string, unknown> | undefined;
    if (!action || !('cancelAction' in action))
        return undefined;
    const cancel = action.cancelAction as Record<string, unknown> | undefined;
    const reason = cancel?.reason;
    return typeof reason === 'string' && reason ? reason : 'cancelled';
}

/**
 * 消息入队的统一入口。两条上行通道 (bidi 的 pushSessionMessage、SSE 降级的
 * appendMessage) 都经过这里,保证不论客户端走哪条路都是同一套处理。
 *
 * 三类去向:
 *   injectContextAction — 丢弃 (见下)
 *   cancelAction        — 记为中断信号
 *   其余                — 进 messages 供 waitForMessageMatching 消费
 *
 * 丢弃注入的理由: 我们不支持运行中注入,而客户端对"服务端没有应答"本就有兜底 ——
 * run 结束时 reconcileSteerItemsWhenIdle 会撤掉乐观气泡、把消息退回队列,
 * 随后 tryDispatchNextQueueItem 自动发出,消息不会丢。但它没有任何
 * waitForMessageMatching 的 predicate 会匹配,留在 messages 里只会无限堆积。
 */
function ingestSessionMessage(session: AgentSession, json: Record<string, unknown>): void {
    if (isContextInjection(json)) {
        logger.debug({ requestId: session.requestId }, '[SESSION] dropping context injection (run-time injection unsupported)');
        return;
    }
    const cancelReason = extractCancelReason(json);
    if (cancelReason !== undefined) {
        // 只认第一次 —— 客户端可能重复发,reason 以最先到达的为准
        if (session.cancelledReason === undefined) {
            session.cancelledReason = cancelReason;
            logger.info({ requestId: session.requestId, reason: cancelReason }, '[CANCEL] client cancelled the run');
        }
    }
    else {
        session.messages.push(json);
    }
    notifyAll(session);
}

/** 客户端是否已中断本 run。 */
export function isSessionCancelled(session: AgentSession): boolean {
    return session.cancelledReason !== undefined;
}

/** 登记一个后台 job, 供后续 AwaitShell 分流。key = task_id 字符串形式。 */
export function registerBackgroundJob(session: AgentSession, taskId: string, job: BackgroundJob): void {
    session.backgroundJobs.set(taskId, job);
    logger.info({ requestId: session.requestId, taskId, kind: job.kind }, '[SESSION] background job registered');
}

/** 按 task_id 查找已登记的后台 job。 */
export function getBackgroundJob(session: AgentSession, taskId: string): BackgroundJob | undefined {
    return session.backgroundJobs.get(taskId);
}

function notifyAll(session: AgentSession): void {
    session.notify?.();
    for (const fn of session.listeners) fn();
}

export function pushSessionMessage(session: AgentSession, json: Record<string, unknown>): void {
    ingestSessionMessage(session, json);
}

export function markSessionClosed(session: AgentSession): void {
    session.closed = true;
    notifyAll(session);
}

const sessions = new Map<string, AgentSession>();

export function getOrCreateSession(requestId: string): AgentSession {
    let session = sessions.get(requestId);
    if (!session) {
        // 复用 createEphemeralSession —— 两处各自写字面量时,新增字段容易只补一处
        session = createEphemeralSession(requestId);
        sessions.set(requestId, session);
        logger.debug({ requestId }, '[SESSION] created');
    }
    return session;
}

/** 解码 BidiAppend 负载; 空负载或解码失败返回 null (该 seqno 照样占位, 不挡住后续投递) */
function decodeAppendPayload(requestId: string, data: string | Uint8Array, seqno: number): Record<string, unknown> | null {
    const encoding = typeof data === 'string' ? 'hex' : 'binary';

    // Cursor <=3.28 通过 BidiAppendRequest.data (field #1, string) 发送 protobuf binary 的 hex 编码;
    // Cursor >=3.29 默认开启二进制编码, 改由 BidiAppendRequest.data_binary (field #4, bytes) 直接传原始字节。
    try {
        const bytes = typeof data === 'string' ? Buffer.from(data, 'hex') : data;
        if (bytes.length === 0) {
            logger.warn({ requestId, seqno, encoding, dataLen: data.length }, '[SESSION] appendMessage empty payload');
            return null;
        }
        const clientMsg = fromBinary(AgentClientMessageSchema, bytes);
        const json = toJson(AgentClientMessageSchema, clientMsg) as Record<string, unknown>;
        const keys = Object.keys(json);
        logger.info({ requestId, seqno, keys, encoding, protoBytes: bytes.length }, '[SESSION] appendMessage');
        return json;
    } catch (e) {
        logger.warn({ requestId, seqno, encoding, dataLen: data.length, error: (e as Error).message }, '[SESSION] proto decode failed');
        return null;
    }
}

/**
 * BidiAppend 调用时，将消息推入 session 队列 (兼容 hex string 与 3.29+ dataBinary bytes)
 *
 * 按 appendSeqno 重排、去重后再投递 (见 AgentSession.nextAppendSeqno)。
 *
 * 序号空间按 requestId 独立: 客户端每次重试 run 都换新的 x-request-id (3.4+ 无条件
 * randomUUID; 3.0–3.3 由 gate nal_fresh_retry_ids 控制), 同一 requestId 下不会有第二条
 * 从 0 开始的流, 所以小于 nextAppendSeqno 的只可能是重发。
 *
 * 缺口补不上时不主动跳过: 某个 seqno 最终发送失败 (不可重试错误或重试用尽) 时, 客户端
 * 把整条流判为失败并断开, RunSSE 的 finally 随之 closeSession, 缓冲一并释放。
 */
export function appendMessage(requestId: string, data: string | Uint8Array, seqno: number): void {
    const session = getOrCreateSession(requestId);
    if (seqno < session.nextAppendSeqno || session.pendingAppends.has(seqno)) {
        logger.info({ requestId, seqno, nextSeqno: session.nextAppendSeqno }, '[SESSION] duplicate BidiAppend dropped');
        return;
    }

    session.pendingAppends.set(seqno, decodeAppendPayload(requestId, data, seqno));
    if (seqno !== session.nextAppendSeqno) {
        logger.debug({ requestId, seqno, nextSeqno: session.nextAppendSeqno, pending: session.pendingAppends.size }, '[SESSION] BidiAppend arrived ahead of order, buffered');
        return;
    }

    // 投递到下一个缺口为止
    while (session.pendingAppends.has(session.nextAppendSeqno)) {
        const json = session.pendingAppends.get(session.nextAppendSeqno) ?? null;
        session.pendingAppends.delete(session.nextAppendSeqno);
        session.nextAppendSeqno++;
        if (json)
            ingestSessionMessage(session, json);
    }
}

/** 等待下一条消息（任意类型） */
export async function waitForMessage(
    session: AgentSession,
    timeoutMs: number | null = 30_000,
): Promise<Record<string, unknown> | null> {
    return waitForMessageMatching(session, () => true, timeoutMs);
}

/**
 * 等待匹配特定条件的消息
 *
 * 不匹配的消息会被跳过（留在队列中供后续消费）。
 * 用于在 tool call 场景下等待 execClientMessage，
 * 而不被 kvClientMessage/clientHeartbeat 干扰。
 */
export async function waitForMessageMatching(
    session: AgentSession,
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs: number | null = 30_000,
): Promise<Record<string, unknown> | null> {
    // 先检查队列中是否已有匹配消息
    const idx = session.messages.findIndex(predicate);
    if (idx >= 0) {
        return session.messages.splice(idx, 1)[0];
    }
    // cancelled 与 closed 同样立即结束等待 —— 调用方 (wait.ts) 据
    // session.cancelledReason 区分二者,把前者转成 AgentRunAbortedError
    if (session.closed || session.cancelledReason !== undefined) return null;

    return new Promise<Record<string, unknown> | null>((resolve) => {
        let resolved = false;

        const cleanup = () => {
            resolved = true;
            if (timer != null)
                clearTimeout(timer);
            session.listeners.delete(listener);
        };

        const timer = timeoutMs == null ? null : setTimeout(() => {
            if (resolved)
                return;
            cleanup();
            logger.warn({ requestId: session.requestId, timeoutMs }, '[SESSION] waitForMessage timeout');
            resolve(null);
        }, timeoutMs);

        const listener = () => {
            if (resolved)
                return;
            const i = session.messages.findIndex(predicate);
            if (i >= 0) {
                cleanup();
                resolve(session.messages.splice(i, 1)[0]);
                return;
            }
            if (session.closed || session.cancelledReason !== undefined) {
                cleanup();
                resolve(null);
            }
        };

        session.listeners.add(listener);
    });
}

export async function waitForInteractionResponse(
    session: AgentSession,
    id: number,
    expectedCase: string,
    timeoutMs: number | null = 60_000,
): Promise<Record<string, unknown> | null> {
    return waitForMessageMatching(
        session,
        (msg) => {
            if (!('interactionResponse' in msg)) return false;
            const response = msg.interactionResponse as Record<string, unknown> | undefined;
            if (!response) return false;
            const responseId = typeof response.id === 'number' ? response.id : Number(response.id);
            return responseId === id && expectedCase in response;
        },
        timeoutMs,
    );
}

export function closeSession(requestId: string): void {
    const session = sessions.get(requestId);
    if (session) {
        session.closed = true;
        notifyAll(session);
        sessions.delete(requestId);
        logger.debug({ requestId }, '[SESSION] closed');
    }
}
