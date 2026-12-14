import { create, toBinary } from '@bufbuild/protobuf'
import { createClient, createRouterTransport } from '@connectrpc/connect'
import { expect, it } from 'vitest'
import { AgentClientMessageSchema } from '../gen/agent_v1_pb'
import { BidiAppendRequestSchema, BidiService } from '../gen/aiserver_v1_pb'
import { BidiRequestIdSchema } from '../gen/aiserver_v1_shared_pb'
import {
  appendMessage,
  closeSession,
  createEphemeralSession,
  getOrCreateSession,
  pushSessionMessage,
  waitForInteractionResponse,
  waitForMessage,
} from '../handlers/agent/session'
import {
  AgentRunAbortedError,
  waitForExecClientMessageWithHeartbeat,
  waitForExecStreamCloseWithHeartbeat,
  waitForPromiseWithHeartbeat,
} from '../handlers/agent/wait'
import registerBidiService from '../services/core/BidiService'

it('waitForInteractionResponse resolves when interaction response is pushed into session', async () => {
  const session = createEphemeralSession('bidi-test')
  const pending = waitForInteractionResponse(session, 3, 'askQuestionInteractionResponse', 1000)
  pushSessionMessage(session, {
    interactionResponse: {
      id: 3,
      askQuestionInteractionResponse: {
        result: {
          success: {
            answers: [
              {
                questionId: 'tool_test_q1',
                selectedOptionIds: ['opt1'],
              },
            ],
          },
        },
      },
    },
  })

  const response = await pending
  expect(response).toBeTruthy()
  const interaction = response?.interactionResponse as Record<string, unknown>
  expect(interaction.id).toBe(3)
  expect('askQuestionInteractionResponse' in interaction).toBeTruthy()
})

it('waitForInteractionResponse without timeout resolves after delayed response', async () => {
  const session = createEphemeralSession('bidi-test-no-timeout')
  const pending = waitForInteractionResponse(session, 7, 'askQuestionInteractionResponse', null)

  setTimeout(() => {
    pushSessionMessage(session, {
      interactionResponse: {
        id: 7,
        askQuestionInteractionResponse: {
          result: {
            success: {
              answers: [
                {
                  questionId: 'tool_test_q2',
                  selectedOptionIds: ['opt2'],
                },
              ],
            },
          },
        },
      },
    })
  }, 25)

  const response = await pending
  expect(response).toBeTruthy()
  const interaction = response?.interactionResponse as Record<string, unknown>
  expect(interaction.id).toBe(7)
  expect('askQuestionInteractionResponse' in interaction).toBeTruthy()
})

it('waitForPromiseWithHeartbeat yields heartbeat frames before resolving', async () => {
  const iterator = waitForPromiseWithHeartbeat(new Promise<string>((resolve) => {
    setTimeout(resolve, 15, 'done')
  }), 5)

  const first = await iterator.next()
  expect(first.done).toBe(false)
  if (first.done)
    throw new Error('unexpected done')
  expect(first.value.message.case).toBe('interactionUpdate')
  if (first.value.message.case !== 'interactionUpdate')
    throw new Error('unexpected case')
  expect(first.value.message.value.message.case).toBe('heartbeat')

  let final = await iterator.next()
  while (!final.done) {
    final = await iterator.next()
  }
  expect(final.value).toBe('done')
})

it('waitForExecClientMessageWithHeartbeat returns matching exec client message', async () => {
  const session = createEphemeralSession('exec-heartbeat')
  setTimeout(() => {
    pushSessionMessage(session, {
      execClientMessage: {
        id: 12,
        readResult: {
          success: {
            path: 'a.txt',
            content: 'hello',
          },
        },
      },
    })
  }, 10)

  const iterator = waitForExecClientMessageWithHeartbeat(session, 12, null, 5)
  let final = await iterator.next()
  while (!final.done) {
    final = await iterator.next()
  }

  expect(final.value).toBeTruthy()
  expect(!!(final.value as Record<string, unknown>).execClientMessage).toBe(true)
})

it('waitForExecStreamCloseWithHeartbeat returns matching stream close control message', async () => {
  const session = createEphemeralSession('exec-close-heartbeat')
  setTimeout(() => {
    pushSessionMessage(session, {
      execClientControlMessage: {
        streamClose: {
          id: 13,
        },
      },
    })
  }, 10)

  const iterator = waitForExecStreamCloseWithHeartbeat(session, 13, null, 5)
  let final = await iterator.next()
  while (!final.done) {
    final = await iterator.next()
  }

  expect(final.value).toBeTruthy()
  expect((((final.value as Record<string, unknown>).execClientControlMessage as Record<string, unknown>).streamClose as Record<string, unknown>).id).toBe(13)
})

it('waitForExecClientMessageWithHeartbeat throws AgentRunAbortedError on execClientControlMessage.throw', async () => {
  const session = createEphemeralSession('exec-throw-heartbeat')
  setTimeout(() => {
    pushSessionMessage(session, {
      execClientControlMessage: {
        throw: {
          id: 14,
          error: 'signal is aborted without reason',
          stackTrace: 'AbortError: signal is aborted without reason',
        },
      },
    })
  }, 10)

  const iterator = waitForExecClientMessageWithHeartbeat(session, 14, null, 5)
  try {
    let final = await iterator.next()
    while (!final.done) {
      final = await iterator.next()
    }
    expect.unreachable('should have thrown')
  }
  catch (error) {
    expect(error).toBeInstanceOf(AgentRunAbortedError)
    expect((error as AgentRunAbortedError).execMessageId).toBe(14)
    expect((error as Error).message).toMatch(/signal is aborted without reason/)
  }
})

it('appendMessage decodes both hex string (data) and raw Uint8Array (dataBinary)', async () => {
  const clientMsg = create(AgentClientMessageSchema, {
    message: {
      case: 'clientHeartbeat',
      value: {},
    },
  })
  const rawBytes = toBinary(AgentClientMessageSchema, clientMsg)
  const hexPayload = Buffer.from(rawBytes).toString('hex')

  const reqHex = 'bidi-append-hex-test'
  const reqBin = 'bidi-append-bin-test'
  try {
    const sessionHex = getOrCreateSession(reqHex)
    appendMessage(reqHex, hexPayload)
    const msgHex = await waitForMessage(sessionHex, 200)
    expect(msgHex).toBeTruthy()
    expect('clientHeartbeat' in (msgHex ?? {})).toBe(true)

    const sessionBin = getOrCreateSession(reqBin)
    appendMessage(reqBin, rawBytes)
    const msgBin = await waitForMessage(sessionBin, 200)
    expect(msgBin).toBeTruthy()
    expect('clientHeartbeat' in (msgBin ?? {})).toBe(true)
  }
  finally {
    closeSession(reqHex)
    closeSession(reqBin)
  }
})

it('bidiAppend via BidiService accepts Cursor 3.29+ dataBinary payloads over ConnectRPC', async () => {
  const transport = createRouterTransport((router) => {
    registerBidiService(router)
  })
  const client = createClient(BidiService, transport)
  const requestId = 'bidi-service-databinary-test'
  const clientMsg = create(AgentClientMessageSchema, {
    message: {
      case: 'clientHeartbeat',
      value: {},
    },
  })
  const rawBytes = toBinary(AgentClientMessageSchema, clientMsg)

  try {
    const session = getOrCreateSession(requestId)
    await client.bidiAppend(create(BidiAppendRequestSchema, {
      requestId: create(BidiRequestIdSchema, { requestId }),
      appendSeqno: 0n,
      data: '',
      dataBinary: rawBytes,
    }))

    const msg = await waitForMessage(session, 500)
    expect(msg).toBeTruthy()
    expect('clientHeartbeat' in (msg ?? {})).toBe(true)
  }
  finally {
    closeSession(requestId)
  }
})
