import { expect, it } from 'vitest'
import { STREAM_IDLE_TICK, withIdleTicks } from '../handlers/agent/wait'

/**
 * withIdleTicks —— 摘要生成等不经 translateStream 的 LLM 流, 静默期按定时器补发 heartbeat。
 *
 * 回归点: 旧写法只在"收到事件时"顺带检查是否该发心跳, 首 token 前 / 推理期没有事件,
 * SSE 静默超过客户端 stall detector 阈值 (兜底 30s) 即被判死。
 */
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function* slowSource(delays: number[]): AsyncGenerator<string> {
  for (const [i, ms] of delays.entries()) {
    await sleep(ms)
    yield `e${i}`
  }
}

it('emits idle ticks while waiting for the first event, then passes events through in order', async () => {
  const out: Array<string | typeof STREAM_IDLE_TICK> = []
  for await (const item of withIdleTicks(slowSource([200, 0, 0]), 20))
    out.push(item)

  const events = out.filter(x => x !== STREAM_IDLE_TICK)
  expect(events).toEqual(['e0', 'e1', 'e2'])
  // 首事件前 200ms / 间隔 20ms → 理论约 9 个 tick, 只要求至少 2 个 (全量并行时定时器会被推迟),
  // 且都出现在 e0 之前
  const firstEvent = out.indexOf('e0')
  expect(out.slice(0, firstEvent).length).toBeGreaterThanOrEqual(2)
  expect(out.slice(0, firstEvent).every(x => x === STREAM_IDLE_TICK)).toBe(true)
})

it('emits no ticks when events arrive faster than the interval', async () => {
  const out: Array<string | typeof STREAM_IDLE_TICK> = []
  for await (const item of withIdleTicks(slowSource([0, 0, 0]), 50))
    out.push(item)
  expect(out).toEqual(['e0', 'e1', 'e2'])
})

it('closes the underlying source when the consumer stops early', async () => {
  let closed = false
  async function* source(): AsyncGenerator<string> {
    try {
      yield 'a'
      yield 'b'
    }
    finally {
      closed = true
    }
  }
  for await (const item of withIdleTicks(source(), 50)) {
    if (item === 'a')
      break
  }
  expect(closed).toBe(true)
})
