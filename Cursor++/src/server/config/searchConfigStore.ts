/**
 * web-tools.json 配置存储 — Search + Fetch Provider 管理
 */
import type { WebToolsConfig } from '../data/defaults'
import { existsSync, unwatchFile, watchFile } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { DEFAULT_WEB_TOOLS } from '../data/defaults'
import { logger } from '../logger'
import { readJsonOrNull, withSerial, writeJsonAtomic } from './atomic'
import { getWebToolsFilePath } from './paths'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let cache: WebToolsConfig | null = null

/** 旧配置按类型补齐缺少的引擎, 保留原有顺序, 新增项一律关闭 */
function withNewProviders(saved: WebToolsConfig['search']['providers'] | undefined) {
  if (!saved)
    return clone(DEFAULT_WEB_TOOLS.search.providers)
  const missing = DEFAULT_WEB_TOOLS.search.providers.filter(d => !saved.some(p => p.type === d.type))
  return [...saved, ...missing.map(p => ({ ...p, enabled: false }))]
}

function withFallback(loaded: Partial<WebToolsConfig> | null): WebToolsConfig {
  if (!loaded)
    return clone(DEFAULT_WEB_TOOLS)
  return {
    $schemaVersion: loaded.$schemaVersion ?? DEFAULT_WEB_TOOLS.$schemaVersion,
    search: {
      providers: withNewProviders(loaded.search?.providers),
      parallel: loaded.search?.parallel ?? DEFAULT_WEB_TOOLS.search.parallel,
      maxResults: loaded.search?.maxResults ?? DEFAULT_WEB_TOOLS.search.maxResults,
    },
    fetch: {
      provider: loaded.fetch?.provider ?? DEFAULT_WEB_TOOLS.fetch.provider,
      ...(loaded.fetch?.jina ? { jina: loaded.fetch.jina } : {}),
      ...(loaded.fetch?.firecrawl ? { firecrawl: loaded.fetch.firecrawl } : {}),
    },
  }
}

export function loadWebTools(): WebToolsConfig {
  if (cache)
    return cache
  const loaded = readJsonOrNull<Partial<WebToolsConfig>>(getWebToolsFilePath())
  cache = withFallback(loaded)
  return cache
}

export function updateWebTools(updater: (draft: WebToolsConfig) => void): Promise<WebToolsConfig> {
  return withSerial('web-tools', async () => {
    const path = getWebToolsFilePath()
    const existing = readJsonOrNull<Partial<WebToolsConfig>>(path)
    cache = withFallback(existing)
    const draft = clone(cache)
    updater(draft)
    writeJsonAtomic(path, draft)
    cache = draft
    logger.info({ searchProviders: draft.search.providers.length, fetchProvider: draft.fetch.provider }, '[CFG] web-tools updated')
    notifyChange()
    return clone(cache)
  })
}

export function getWebTools(): WebToolsConfig {
  return cache ?? loadWebTools()
}

// Backward compat aliases
export function getSearchConfig() {
  return getWebTools().search
}

export function getFetchConfig() {
  return getWebTools().fetch
}

// ── File watching ──

type ChangeListener = () => void
const changeListeners: ChangeListener[] = []
let watching = false

export function onWebToolsChange(fn: ChangeListener): () => void {
  changeListeners.push(fn)
  return () => {
    const idx = changeListeners.indexOf(fn)
    if (idx >= 0)
      changeListeners.splice(idx, 1)
  }
}

function notifyChange() {
  for (const fn of changeListeners)
    fn()
}

/**
 * 从磁盘重新读取 (文件监听的回调), 返回配置是否有变化。
 *
 * server 只在一个窗口里运行: 别的窗口保存 Web Tools 设置、或手改 web-tools.json,
 * 只能经由这里更新 server 进程的缓存。
 * - 文件还在却读不出来 (编辑器写到一半): 沿用上一次的配置; 文件被删除才回到默认值
 * - 本进程 updateWebTools 自己的写入也会触发监听: 内容没变就不通知
 */
export function reloadWebToolsFromDisk(): boolean {
  const path = getWebToolsFilePath()
  const loaded = readJsonOrNull<Partial<WebToolsConfig>>(path)
  if (!loaded && existsSync(path))
    return false
  const next = withFallback(loaded)
  if (cache && isDeepStrictEqual(next, cache))
    return false
  cache = next
  logger.info('[CFG] web-tools reloaded from disk')
  notifyChange()
  return true
}

export function startWebToolsWatcher(): void {
  if (watching)
    return
  // 与 providers / routes 一致, 文件还不存在也开始监听 (首次保存时才创建)
  watchFile(getWebToolsFilePath(), { interval: 2000, persistent: false }, () => {
    reloadWebToolsFromDisk()
  })
  watching = true
}

export function stopWebToolsWatcher(): void {
  if (!watching)
    return
  try {
    unwatchFile(getWebToolsFilePath())
  }
  catch {}
  watching = false
}
