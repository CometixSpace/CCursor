import { userInfo } from 'node:os'
import { expect, it } from 'vitest'
import { getCcursorDir } from '../config/paths'
import { resolveAgentDatabasePath } from '../database/sqlite'

/**
 * 测试不碰真实的 ~/.ccursor (setup.ts 把 HOME 指向临时目录)。
 * userInfo().homedir 读系统账户记录、不看 HOME, 用它确认路径确实被换走了。
 */
it('~/.ccursor 与默认数据库都落在临时目录, 不在真实的用户目录下', () => {
  const realHome = userInfo().homedir
  expect(getCcursorDir().startsWith(realHome)).toBe(false)
  expect(resolveAgentDatabasePath().startsWith(realHome)).toBe(false)
})
