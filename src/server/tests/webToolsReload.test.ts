import type { WebToolsConfig } from '../data/defaults'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_WEB_TOOLS } from '../data/defaults'

/**
 * web-tools.json 的磁盘重载 (文件监听的回调)。
 * server 只在一个窗口里运行, 别的窗口保存设置或手改文件, 只能经由它更新 server 进程的缓存。
 */

let dir = ''
let file = ''

function configWith(maxResults: number): WebToolsConfig {
  return { ...structuredClone(DEFAULT_WEB_TOOLS), search: { ...structuredClone(DEFAULT_WEB_TOOLS.search), maxResults } }
}

async function loadStore(initial: WebToolsConfig) {
  vi.resetModules()
  writeFileSync(file, JSON.stringify(initial))
  const paths = await import('../config/paths')
  vi.spyOn(paths, 'getWebToolsFilePath').mockReturnValue(file)
  const store = await import('../config/searchConfigStore')
  store.loadWebTools()
  const changes = vi.fn()
  store.onWebToolsChange(changes)
  return { store, changes }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ccursor-web-tools-'))
  file = join(dir, 'web-tools.json')
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

it('别的进程改了文件: 换成新配置并通知', async () => {
  const { store, changes } = await loadStore(configWith(5))
  writeFileSync(file, JSON.stringify(configWith(8)))

  expect(store.reloadWebToolsFromDisk()).toBe(true)
  expect(store.getWebTools().search.maxResults).toBe(8)
  expect(changes).toHaveBeenCalledTimes(1)
})

it('文件写到一半读不出来: 沿用上一次的配置, 不通知', async () => {
  const { store, changes } = await loadStore(configWith(5))
  writeFileSync(file, '{"search": {"providers": [')

  expect(store.reloadWebToolsFromDisk()).toBe(false)
  expect(store.getWebTools().search.maxResults).toBe(5)
  expect(changes).not.toHaveBeenCalled()
})

it('内容没变 (如本进程自己的写入): 不通知', async () => {
  const { store, changes } = await loadStore(configWith(5))
  writeFileSync(file, JSON.stringify(configWith(5), null, 2))

  expect(store.reloadWebToolsFromDisk()).toBe(false)
  expect(changes).not.toHaveBeenCalled()
})

it('文件被删除: 回到默认配置并通知', async () => {
  const { store, changes } = await loadStore(configWith(5))
  unlinkSync(file)

  expect(store.reloadWebToolsFromDisk()).toBe(true)
  expect(store.getWebTools()).toEqual(DEFAULT_WEB_TOOLS)
  expect(changes).toHaveBeenCalledTimes(1)
})
