import { unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import { resetAgentDatabaseForTests } from '../database/sqlite'
import { resetBlobCacheForTests } from '../handlers/agent/blobStore'

/** 每条用例用一个全新的临时库和空的 blob 缓存, 不碰 ~/.ccursor 下的真实数据 */
export function useTempAgentDatabase(): void {
  let dbPath = ''

  beforeEach(async () => {
    dbPath = join(tmpdir(), `.tmp-agent-db-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    process.env.BYOK_AGENT_DB_PATH = dbPath
    await resetAgentDatabaseForTests()
    resetBlobCacheForTests()
  })

  afterEach(async () => {
    await resetAgentDatabaseForTests()
    resetBlobCacheForTests()
    delete process.env.BYOK_AGENT_DB_PATH
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        unlinkSync(`${dbPath}${suffix}`)
      }
      catch {}
    }
  })
}
