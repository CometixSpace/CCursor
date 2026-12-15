import { describe, expect, it } from 'vitest'
import {
  acquireCompactionLock,
  isCompactionInProgress,
  tryAcquireCompactionLock,
} from '../handlers/agent/compactionLock'

describe('compaction mutex lock', () => {
  it('prevents concurrent compaction on the same conversationId and allows different conversations', async () => {
    const leaseA = tryAcquireCompactionLock('conv-1')
    expect(leaseA).not.toBeNull()
    expect(isCompactionInProgress('conv-1')).toBe(true)
    expect(tryAcquireCompactionLock('conv-1')).toBeNull()

    const leaseOther = tryAcquireCompactionLock('conv-2')
    expect(leaseOther).not.toBeNull()
    expect(isCompactionInProgress('conv-2')).toBe(true)
    leaseOther!.release()
    expect(isCompactionInProgress('conv-2')).toBe(false)

    let acquiredSecond = false
    const waiter = acquireCompactionLock('conv-1').then((lease) => {
      acquiredSecond = true
      return lease
    })

    await Promise.resolve()
    expect(acquiredSecond).toBe(false)

    leaseA!.release()
    const leaseB = await waiter
    expect(acquiredSecond).toBe(true)
    expect(isCompactionInProgress('conv-1')).toBe(true)

    // Calling stale leaseA.release() again must NOT unlock leaseB
    leaseA!.release()
    expect(isCompactionInProgress('conv-1')).toBe(true)
    expect(tryAcquireCompactionLock('conv-1')).toBeNull()

    leaseB.release()
    expect(isCompactionInProgress('conv-1')).toBe(false)
  })

  it('releases cleanly on thrown errors, serializes multiple waiters, and handles empty conversationId', async () => {
    const noopTryLease = tryAcquireCompactionLock('')
    expect(noopTryLease).not.toBeNull()
    expect(isCompactionInProgress('')).toBe(false)
    noopTryLease!.release()

    const noopAcquireLease = await acquireCompactionLock('')
    expect(isCompactionInProgress('')).toBe(false)
    noopAcquireLease.release()

    const order: string[] = []
    const lease1 = await acquireCompactionLock('conv-err')

    const waiter1 = (async () => {
      const lease = await acquireCompactionLock('conv-err')
      order.push('waiter1:start')
      try {
        throw new Error('simulated compaction failure')
      }
      finally {
        order.push('waiter1:finally')
        lease.release()
      }
    })()

    const waiter2 = (async () => {
      const lease = await acquireCompactionLock('conv-err')
      order.push('waiter2:start')
      try {
        expect(tryAcquireCompactionLock('conv-err')).toBeNull()
      }
      finally {
        order.push('waiter2:finally')
        lease.release()
      }
    })()

    lease1.release()
    await expect(waiter1).rejects.toThrow('simulated compaction failure')
    await waiter2

    expect(order).toEqual([
      'waiter1:start',
      'waiter1:finally',
      'waiter2:start',
      'waiter2:finally',
    ])
    expect(isCompactionInProgress('conv-err')).toBe(false)
    const reacquired = tryAcquireCompactionLock('conv-err')
    expect(reacquired).not.toBeNull()
    reacquired!.release()
  })
})
