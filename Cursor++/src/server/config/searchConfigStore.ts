/**
 * web-tools.json 配置存储 — Search + Fetch Provider 管理
 */
import type { WebToolsConfig } from '../data/defaults'
import { existsSync, unwatchFile, watchFile } from 'node:fs'
import { DEFAULT_WEB_TOOLS } from '../data/defaults'
import { logger } from '../logger'
import { readJsonOrNull, withSerial, writeJsonAtomic } from './atomic'
import { getWebToolsFilePath } from './paths'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let cache: WebToolsConfig | null = null

type StoredWebTools = Partial<Pick<WebToolsConfig, '$schemaVersion' | 'proxyUrl'>> & {
  search?: Partial<WebToolsConfig['search']>
  fetch?: Partial<WebToolsConfig['fetch']>
}

function integer(value: number | undefined, fallback: number, min = 1): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : fallback
}

export function normalizeWebTools(loaded: StoredWebTools | null): WebToolsConfig {
  if (!loaded)
    return clone(DEFAULT_WEB_TOOLS)
  const { search, fetch } = DEFAULT_WEB_TOOLS
  const existing = loaded.search?.providers
  // Array order is priority. A migration must never opt users into another engine.
  const providers = Array.isArray(existing)
    ? [...existing, ...search.providers.filter(p => !existing.some(e => e.type === p.type)).map(p => ({ ...p, enabled: false }))]
    : clone(search.providers)
  return {
    $schemaVersion: loaded.$schemaVersion ?? DEFAULT_WEB_TOOLS.$schemaVersion,
    proxyUrl: loaded.proxyUrl?.trim() ?? '',
    search: {
      providers,
      parallel: loaded.search?.parallel ?? search.parallel,
      maxResults: Math.min(25, integer(loaded.search?.maxResults, search.maxResults)),
      timeoutMs: integer(loaded.search?.timeoutMs, search.timeoutMs),
      cacheTtlSec: integer(loaded.search?.cacheTtlSec, search.cacheTtlSec, 0),
      maxOutputChars: integer(loaded.search?.maxOutputChars, search.maxOutputChars),
      maxSnippetChars: integer(loaded.search?.maxSnippetChars, search.maxSnippetChars),
      fallbackToDdg: loaded.search?.fallbackToDdg === true,
    },
    fetch: {
      provider: loaded.fetch?.provider ?? fetch.provider,
      timeoutMs: integer(loaded.fetch?.timeoutMs, fetch.timeoutMs),
      maxOutputChars: integer(loaded.fetch?.maxOutputChars, fetch.maxOutputChars),
      ...(loaded.fetch?.jina ? { jina: loaded.fetch.jina } : {}),
      ...(loaded.fetch?.firecrawl ? { firecrawl: loaded.fetch.firecrawl } : {}),
    },
  }
}

export function loadWebTools(): WebToolsConfig {
  if (cache)
    return cache
  cache = normalizeWebTools(readJsonOrNull<StoredWebTools>(getWebToolsFilePath()))
  return cache
}

export function updateWebTools(updater: (draft: WebToolsConfig) => void): Promise<WebToolsConfig> {
  return withSerial('web-tools', async () => {
    const path = getWebToolsFilePath()
    const draft = normalizeWebTools(readJsonOrNull<StoredWebTools>(path))
    updater(draft)
    const next = normalizeWebTools(draft)
    writeJsonAtomic(path, next)
    cache = next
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

export function startWebToolsWatcher(): void {
  if (watching)
    return
  const path = getWebToolsFilePath()
  // watchFile also observes creation after activation on older installations.
  watchFile(path, { interval: 2000, persistent: false }, () => {
    const loaded = readJsonOrNull<StoredWebTools>(path)
    if (!loaded && existsSync(path))
      return // Keep the last valid settings during a partial write.
    const next = normalizeWebTools(loaded)
    if (JSON.stringify(cache) === JSON.stringify(next))
      return
    cache = next
    logger.info('[CFG] web-tools reloaded from disk')
    notifyChange()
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
