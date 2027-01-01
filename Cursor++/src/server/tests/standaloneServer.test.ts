import type { StandaloneServerHandle } from '../standalone'
import * as net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { isServerRunning } from '../index'
import { startStandaloneServer } from '../standalone'

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => {
        if (err)
          reject(err)
        else
          resolve(port)
      })
    })
  })
}

describe('standalone BYOK server (bare Molten Agent Window)', () => {
  let handle: StandaloneServerHandle | null = null

  afterEach(async () => {
    if (handle) {
      await handle.stop()
      handle = null
    }
  })

  it('starts without vscode API, sets server running state, and stops idempotently', async () => {
    const port = await allocateFreePort()
    expect(isServerRunning()).toBe(false)

    handle = await startStandaloneServer({
      host: '127.0.0.1',
      port,
      onLog: () => {},
    })

    expect(handle.host).toBe('127.0.0.1')
    expect(handle.port).toBe(port)
    expect(isServerRunning()).toBe(true)

    // stop() 应幂等关闭 Fastify、SQLite 与文件监听
    const current = handle
    handle = null
    await current.stop()
    await current.stop()
    expect(isServerRunning()).toBe(false)
  })
})
