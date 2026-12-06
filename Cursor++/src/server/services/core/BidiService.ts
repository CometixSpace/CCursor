/**
 * aiserver.v1.BidiService — Bidi 辅助服务
 *
 * 1 方法:
 *   - BidiAppend (unary) — 向 bidi 流追加消息
 *     SSE 降级模式下，客户端通过此方法发送 AgentClientMessage，
 *     data 字段包含十六进制编码的序列化 protobuf，新版客户端也可通过 dataBinary
 *     直接发送 protobuf 字节；requestId 关联到 RunSSE 流。
 *
 * Transport: backendUrl (api2.cursor.sh)
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { BidiService } from '../../gen/aiserver_v1_pb';
import { appendMessage } from '../../handlers/agent/session';
import { logger } from '../../logger';

export default (router: ConnectRouter) => {
    router.service(BidiService, {
        bidiAppend: async (req) => {
            const requestId = req.requestId?.requestId;
            const data = req.data || (req.dataBinary?.length ? Buffer.from(req.dataBinary).toString('hex') : '');
            if (requestId && data) {
                logger.info({ requestId, dataLen: data.length, seqno: Number(req.appendSeqno) }, '[SVC] BidiAppend');
                appendMessage(requestId, data);
            } else {
                logger.warn({ hasRequestId: !!requestId, hasData: !!req.data, hasDataBinary: !!req.dataBinary?.length }, '[SVC] BidiAppend missing fields'); // 这里添加了对dataBinary的字节长度判断，看它是否为0，用 `?.` 是因为其有可能为undefined，反而会报错：`TypeError: Cannot read properties of undefined (reading 'length')`
            }
            return {};
        },
    });
};
