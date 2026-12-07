import { randomUUID } from 'node:crypto'
import { create, toBinary } from '@bufbuild/protobuf'
import { createClient, createRouterTransport } from '@connectrpc/connect'
import { describe, expect, it } from 'vitest'
import { AgentClientMessageSchema } from '../gen/agent_v1_pb'
import { BidiService } from '../gen/aiserver_v1_pb'
import { closeSession, getOrCreateSession, waitForMessage } from '../handlers/agent/session'
import registerBidiService from '../services/core/BidiService'

const client = createClient(BidiService, createRouterTransport(registerBidiService))
const heartbeat = toBinary(AgentClientMessageSchema, create(AgentClientMessageSchema, {
  message: { case: 'clientHeartbeat', value: {} },
}))
const runRequest = toBinary(AgentClientMessageSchema, create(AgentClientMessageSchema, {
  message: { case: 'runRequest', value: {} },
}))
const hex = Buffer.from(heartbeat).toString('hex')
const padded = Buffer.concat([Buffer.from([255, 255]), heartbeat, Buffer.from([255])])

async function expectDelivery(payload: { data?: string, dataBinary?: Uint8Array }) {
  const requestId = `bidi-${randomUUID()}`
  const session = getOrCreateSession(requestId)
  try {
    const pending = waitForMessage(session, 1000)
    await client.bidiAppend({ requestId: { requestId }, appendSeqno: 1n, ...payload })
    expect(await pending).toEqual({ clientHeartbeat: {} })
    expect(session.messages).toHaveLength(0)
    expect(session.listeners.size).toBe(0)
  }
  finally {
    closeSession(requestId)
  }
}

describe('bidiAppend payload compatibility (#42)', () => {
  it('delivers the legacy hexadecimal data field', async () => {
    await expectDelivery({ data: hex })
  })

  it('delivers dataBinary when the legacy data field is empty', async () => {
    await expectDelivery({ data: '', dataBinary: heartbeat })
  })

  it('delivers dataBinary when the legacy data field is omitted', async () => {
    await expectDelivery({ dataBinary: heartbeat })
  })

  it('preserves legacy data precedence when both fields are populated', async () => {
    await expectDelivery({ data: hex, dataBinary: runRequest })
  })

  it('uses only the selected bytes of a binary buffer view', async () => {
    await expectDelivery({ dataBinary: padded.subarray(2, padded.length - 1) })
  })

  it('does not enqueue an empty payload', async () => {
    const requestId = `bidi-empty-${randomUUID()}`
    const session = getOrCreateSession(requestId)
    try {
      await client.bidiAppend({ requestId: { requestId }, data: '', dataBinary: new Uint8Array() })
      expect(session.messages).toHaveLength(0)
    }
    finally {
      closeSession(requestId)
    }
  })

  it('does not enqueue a payload without a request ID', async () => {
    const session = getOrCreateSession('')
    try {
      await client.bidiAppend({ dataBinary: heartbeat })
      expect(session.messages).toHaveLength(0)
    }
    finally {
      closeSession('')
    }
  })
})
