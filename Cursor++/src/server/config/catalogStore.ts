/**
 * models-catalog.json —— 上游模型清单快照 (来源: https://models.dev/api.json)
 *
 * 用途: 面板"添加模型"时给出模糊搜索补全 + 默认值预填,
 *       特别是 contextTokenLimit 这种查官方文档才知道的数字。
 *
 * 格式 (部分字段):
 *   {
 *     [providerKey]: {
 *       id, name, npm, doc, env,
 *       models: {
 *         [modelId]: { id, name, reasoning, tool_call, modalities, limit: { context, output }, ... }
 *       }
 *     }
 *   }
 *
 * 设计:
 *   - 懒加载 + 进程内缓存 + statSync(mtimeMs:size) 轻量热重载
 *     (安装器覆盖、跨窗口更新或用户点击 UI 更新按钮后立即生效，无需重启 Cursor)
 *   - 模糊搜索走 fuse.js, 只索引 id + name —— 符合用户"按模型名找"的直觉
 *   - 支持用户主动从 models.dev 在线拉取最新快照，经结构校验后原子落盘替换
 */
import type { ProviderType } from '../data/defaults'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import Fuse from 'fuse.js'
import { createProxiedFetch } from '../handlers/llm/proxyFetch'
import { logger } from '../logger'
import { getModelsCatalogFilePath } from './paths'

export const MODELS_CATALOG_REMOTE_URL = 'https://models.dev/api.json'
const CATALOG_MIN_PROVIDERS = 5
const CATALOG_MIN_MODELS = 50
const DEFAULT_REFRESH_TIMEOUT_MS = 30_000

export interface CatalogEntry {
  /** 上游 provider key, e.g. "anthropic", "openai", "moark" */
  providerKey: string
  /** 上游 provider 展示名, e.g. "Anthropic" */
  providerName: string
  /** 模型 id, e.g. "claude-opus-4-5" */
  id: string
  /** 展示名, e.g. "Claude Opus 4.5 (latest)" */
  name: string
  /** 上下文 token 限制 (catalog.limit.context) */
  contextLimit: number
  /** 输出 token 限制 (catalog.limit.output) — 暂未使用,保留以便未来扩展 */
  outputLimit?: number
  /** 原生 reasoning / thinking 支持 */
  reasoning: boolean
  /** reasoning_options 中 effort 可用的档位 (如 low/medium/high/xhigh/max) */
  effortLevels?: string[]
  /** 原生 tool_call 支持 */
  toolCall: boolean
  /** 输入模态含 image → 可映射到 supportsImages */
  hasImages: boolean
  /** 发布日期 (YYYY-MM-DD) — 用于搜索结果降序排列 */
  releaseDate?: string
}

export interface CatalogMeta {
  available: boolean
  providerCount: number
  modelCount: number
  /** 文件最后修改时间戳 (ms)，文件不存在时为 null */
  updatedAt: number | null
  filePath: string
}

export type CatalogRefreshResult
  = | { ok: true, meta: CatalogMeta, prevModelCount: number, deltaModels: number }
    | { ok: false, error: string, meta: CatalogMeta }

export interface RefreshCatalogOptions {
  url?: string
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
  proxyUrl?: string
}

interface CatalogRaw {
  [providerKey: string]: {
    id?: string
    name?: string
    models?: {
      [modelId: string]: {
        id?: string
        name?: string
        reasoning?: boolean
        reasoning_options?: Array<{ type?: string, values?: unknown[] }>
        tool_call?: boolean
        release_date?: string
        modalities?: { input?: string[], output?: string[] }
        limit?: { context?: number, output?: number }
      }
    }
  }
}

let cache: CatalogEntry[] | null = null
let fuse: Fuse<CatalogEntry> | null = null
let loadedStatKey: string | null = null
let cachedProviderCount = 0
let cachedUpdatedAt: number | null = null
let loadedFromTest = false
let unavailableWarnedKey: string | null = null
let inFlightRefresh: Promise<CatalogRefreshResult> | null = null

function buildFuse(entries: CatalogEntry[]): Fuse<CatalogEntry> {
  return new Fuse(entries, {
    keys: [
      { name: 'id', weight: 2 },
      { name: 'name', weight: 1 },
    ],
    threshold: 0.4, // 0 = exact, 1 = match anything
    ignoreLocation: true, // 命中位置无所谓 (不偏好开头)
    minMatchCharLength: 2,
    includeScore: false,
  })
}

function flattenWithStats(raw: CatalogRaw): { entries: CatalogEntry[], providerCount: number } {
  // 不做 id 去重 —— 不同聚合商对同一模型的 contextLimit 可能不一致 (catalog 未清理),
  // 全部保留让用户自己挑正确的来源。
  const out: CatalogEntry[] = []
  let providerCount = 0
  for (const [providerKey, prov] of Object.entries(raw)) {
    if (!prov || typeof prov !== 'object')
      continue
    const providerName = prov.name || providerKey
    const models = prov.models
    if (!models || typeof models !== 'object')
      continue
    let provModels = 0
    for (const [modelId, m] of Object.entries(models)) {
      if (!m || typeof m !== 'object')
        continue
      const ctx = m.limit?.context
      if (typeof ctx !== 'number')
        continue // 只保留有 context 的条目,否则预填意义不大
      const effortValues = Array.isArray(m.reasoning_options)
        ? m.reasoning_options.find(option => option?.type === 'effort')?.values
        : undefined
      const effortLevels = Array.isArray(effortValues)
        ? effortValues.filter((value): value is string => typeof value === 'string')
        : undefined
      provModels++
      out.push({
        providerKey,
        providerName,
        id: m.id || modelId,
        name: m.name || m.id || modelId,
        contextLimit: ctx,
        outputLimit: typeof m.limit?.output === 'number' ? m.limit.output : undefined,
        reasoning: m.reasoning === true,
        ...(effortLevels && effortLevels.length > 0 ? { effortLevels } : {}),
        toolCall: m.tool_call === true,
        hasImages: Array.isArray(m.modalities?.input) && m.modalities!.input!.includes('image'),
        releaseDate: typeof m.release_date === 'string' ? m.release_date : undefined,
      })
    }
    if (provModels > 0)
      providerCount++
  }
  return { entries: out, providerCount }
}

function loadCatalog(): CatalogEntry[] {
  if (loadedFromTest && cache)
    return cache

  const path = getModelsCatalogFilePath()
  let statKey: string
  let mtimeMs: number
  try {
    const st = statSync(path)
    mtimeMs = Math.round(st.mtimeMs)
    statKey = `${st.mtimeMs}:${st.size}`
  }
  catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (unavailableWarnedKey !== `missing:${path}`) {
      unavailableWarnedKey = `missing:${path}`
      logger.warn({ err: msg }, '[CFG] models catalog unavailable (autocomplete disabled)')
    }
    cache = []
    fuse = buildFuse(cache)
    loadedStatKey = null
    cachedProviderCount = 0
    cachedUpdatedAt = null
    return cache
  }

  if (cache && loadedStatKey === statKey)
    return cache

  try {
    const raw = readFileSync(path, 'utf-8')
    const parsed = JSON.parse(raw) as CatalogRaw
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('catalog JSON root must be an object')
    const { entries, providerCount } = flattenWithStats(parsed)
    cache = entries
    fuse = buildFuse(cache)
    loadedStatKey = statKey
    cachedProviderCount = providerCount
    cachedUpdatedAt = mtimeMs
    unavailableWarnedKey = null
    logger.info({ providers: providerCount, count: cache.length }, '[CFG] models catalog loaded')
    return cache
  }
  catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (unavailableWarnedKey !== `parse:${statKey}`) {
      unavailableWarnedKey = `parse:${statKey}`
      logger.warn({ err: msg }, '[CFG] models catalog unreadable (autocomplete disabled)')
    }
    cache = []
    fuse = buildFuse(cache)
    loadedStatKey = statKey
    cachedProviderCount = 0
    cachedUpdatedAt = mtimeMs
    return cache
  }
}

export function getCatalogMeta(): CatalogMeta {
  const entries = loadCatalog()
  return {
    available: entries.length > 0,
    providerCount: cachedProviderCount,
    modelCount: entries.length,
    updatedAt: cachedUpdatedAt,
    filePath: getModelsCatalogFilePath(),
  }
}

function resolveEnvProxyUrl(): string | undefined {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
  return raw?.trim() || undefined
}

async function doRefreshCatalogFromRemote(options?: RefreshCatalogOptions): Promise<CatalogRefreshResult> {
  const prevModelCount = loadCatalog().length
  const url = options?.url || MODELS_CATALOG_REMOTE_URL
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS
  const proxyUrl = options?.proxyUrl ?? resolveEnvProxyUrl()
  const fetchFn = options?.fetchImpl ?? (proxyUrl ? createProxiedFetch(proxyUrl) : globalThis.fetch)

  try {
    const resp = await fetchFn(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'CursorPlus-BYOK',
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!resp.ok) {
      const body = await resp.text().catch(() => '')
      throw new Error(`HTTP ${resp.status} ${resp.statusText}${body ? `: ${body.slice(0, 140)}` : ''}`)
    }

    const text = await resp.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    }
    catch (e) {
      throw new Error(`Invalid JSON from catalog source: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('Invalid catalog format: root JSON must be an object')

    const { entries, providerCount } = flattenWithStats(parsed as CatalogRaw)
    if (providerCount < CATALOG_MIN_PROVIDERS || entries.length < CATALOG_MIN_MODELS) {
      throw new Error(
        `Catalog payload too small (${providerCount} providers / ${entries.length} models), refusing to overwrite local database`,
      )
    }

    const dest = getModelsCatalogFilePath()
    mkdirSync(dirname(dest), { recursive: true })
    const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`
    try {
      writeFileSync(tmp, text, 'utf-8')
      renameSync(tmp, dest)
    }
    catch (e) {
      try {
        unlinkSync(tmp)
      }
      catch { /* ignore cleanup error */ }
      throw e
    }

    // 刷新内存缓存与 stat 指纹
    let nextStatKey: string | null = null
    let nextUpdatedAt = Date.now()
    try {
      const st = statSync(dest)
      nextStatKey = `${st.mtimeMs}:${st.size}`
      nextUpdatedAt = Math.round(st.mtimeMs)
    }
    catch { /* fallback to Date.now() */ }

    cache = entries
    fuse = buildFuse(entries)
    loadedStatKey = nextStatKey
    cachedProviderCount = providerCount
    cachedUpdatedAt = nextUpdatedAt
    loadedFromTest = false
    unavailableWarnedKey = null

    logger.info(
      { providers: providerCount, count: entries.length, prevCount: prevModelCount },
      '[CFG] models catalog refreshed from remote',
    )

    return {
      ok: true,
      meta: {
        available: true,
        providerCount,
        modelCount: entries.length,
        updatedAt: nextUpdatedAt,
        filePath: dest,
      },
      prevModelCount,
      deltaModels: entries.length - prevModelCount,
    }
  }
  catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn({ err: msg, url }, '[CFG] models catalog remote refresh failed')
    return {
      ok: false,
      error: msg,
      meta: getCatalogMeta(),
    }
  }
}

/**
 * 主动从 models.dev 拉取最新模型目录并原子覆盖本地 ~/.ccursor/models-catalog.json。
 * 默认调用共享进程内并发锁，避免重复点击同时发起多次大文件下载与写竞争。
 */
export function refreshCatalogFromRemote(options?: RefreshCatalogOptions): Promise<CatalogRefreshResult> {
  if (options?.fetchImpl || options?.url)
    return doRefreshCatalogFromRemote(options)
  if (inFlightRefresh)
    return inFlightRefresh
  inFlightRefresh = doRefreshCatalogFromRemote(options).finally(() => {
    inFlightRefresh = null
  })
  return inFlightRefresh
}

const PREFERRED_PROVIDER_KEYS: Record<ProviderType, readonly string[]> = {
  'anthropic': ['anthropic'],
  'openai-chat': ['openai'],
  'openai-responses': ['openai'],
  'gemini': ['google', 'google-vertex'],
}

function providerRank(entry: CatalogEntry, providerType?: ProviderType): number {
  if (!providerType)
    return 0
  const preferred = PREFERRED_PROVIDER_KEYS[providerType]
  if (!preferred)
    return 0
  const idx = preferred.indexOf(entry.providerKey)
  return idx >= 0 ? idx : preferred.length + 1
}

function sortEntries(entries: CatalogEntry[], providerType?: ProviderType): CatalogEntry[] {
  return [...entries].sort((a, b) => {
    const rankDiff = providerRank(a, providerType) - providerRank(b, providerType)
    if (rankDiff !== 0)
      return rankDiff
    return (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '')
  })
}

function normalizeModelId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
}

function stripVendorPrefix(id: string): string {
  const idx = id.lastIndexOf('/')
  return idx >= 0 ? id.slice(idx + 1) : id
}

/**
 * Fuse.js 模糊搜索 id + name,返回前 N 条。
 * query 为空时返回按 providerType 优先 + releaseDate 降序的最新条目 (browse 模式)。
 */
export function searchCatalog(query: string, limit = 20, providerType?: ProviderType): CatalogEntry[] {
  const entries = loadCatalog()
  if (!query.trim()) {
    return sortEntries(entries, providerType).slice(0, limit)
  }
  if (!fuse)
    return []
  // 多取一些候选以便在 providerType 提权排序后仍保留最佳上游条目
  const rawLimit = providerType ? Math.max(limit * 3, 60) : limit
  const matched = fuse.search(query, { limit: rawLimit }).map(r => r.item)
  return sortEntries(matched, providerType).slice(0, limit)
}

/**
 * 根据远程 /v1/models 返回的 modelId 精准/规范化匹配一条最优 Catalog 条目，
 * 用于 Fetch 列表预览与一键/批量导入自动回填上下文和能力参数。
 */
export function matchCatalogEntry(modelId: string, providerType?: ProviderType): CatalogEntry | null {
  const norm = normalizeModelId(modelId)
  if (!norm)
    return null
  const entries = loadCatalog()
  if (!entries.length)
    return null

  const bare = stripVendorPrefix(norm)

  // 1. 精确 id 匹配
  const exact = entries.filter(e => normalizeModelId(e.id) === norm)
  if (exact.length > 0)
    return sortEntries(exact, providerType)[0]

  // 2. 去 vendor 前缀后的精确匹配 (如 openrouter 的 "anthropic/claude-sonnet-4-5" 或中转前缀)
  const bareMatches = entries.filter(e => stripVendorPrefix(normalizeModelId(e.id)) === bare)
  if (bareMatches.length > 0)
    return sortEntries(bareMatches, providerType)[0]

  // 3. 去掉常见日期后缀 (如 -20250929 / -2025-04-14) 后的匹配
  const noDate = bare.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|\d{8})$/, '')
  if (noDate !== bare) {
    const datedMatches = entries.filter((e) => {
      const eBare = stripVendorPrefix(normalizeModelId(e.id))
      return eBare === noDate || eBare.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|\d{8})$/, '') === noDate
    })
    if (datedMatches.length > 0)
      return sortEntries(datedMatches, providerType)[0]
  }

  return null
}

/** 测试用 */
export function resetCatalogCacheForTests(): void {
  cache = null
  fuse = null
  loadedStatKey = null
  cachedProviderCount = 0
  cachedUpdatedAt = null
  loadedFromTest = false
  unavailableWarnedKey = null
  inFlightRefresh = null
}

export function setCatalogForTests(entries: CatalogEntry[]): void {
  cache = entries
  fuse = buildFuse(entries)
  loadedStatKey = null
  cachedProviderCount = new Set(entries.map(e => e.providerKey)).size
  cachedUpdatedAt = Date.now()
  loadedFromTest = true
  unavailableWarnedKey = null
}
