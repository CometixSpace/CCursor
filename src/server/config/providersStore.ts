/**
 * providers.json 单项原子读写 + 反向索引
 *
 * 单一真源:
 *   - 内存里维护 ProvidersConfig + Map<modelId, {provider, model}>
 *   - 加载时建立反向索引,modelId 跨 provider 重名 → first-wins + warn
 *   - 写入立即重建索引
 *
 * 读: 文件不存在 → 默认种子;损坏 → 默认种子并 warn
 * 写: tmp + rename, withSerial 串行化
 */
import type { ProviderEntry, ProviderModel, ProvidersConfig } from '../data/defaults'
import { existsSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { DEFAULT_PROVIDERS } from '../data/defaults'
import { normalizeAliases } from '../handlers/models/modelId'
import { logger } from '../logger'
import { readJsonOrNull, withSerial, writeJsonAtomic } from './atomic'
import { getProvidersFilePath } from './paths'

export interface ResolvedProviderModel {
  provider: ProviderEntry
  model: ProviderModel
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let cache: ProvidersConfig | null = null
let reverseIndex: Map<string, ResolvedProviderModel> = new Map()
let loadedStamp: string | null = null
let loadedFromTest = false

function readFileStamp(path: string): string | null {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}`
  }
  catch {
    return null
  }
}

function rebuildIndex(config: ProvidersConfig): Map<string, ResolvedProviderModel> {
  const idx = new Map<string, ResolvedProviderModel>()
  // Pass 1: 主 model.id 始终优先 (跨 provider 重名 → first-wins + warn)
  for (const provider of config.providers) {
    if (!Array.isArray(provider.models))
      continue
    for (const model of provider.models) {
      const existing = idx.get(model.id)
      if (existing) {
        logger.warn(
          {
            modelId: model.id,
            winner: existing.provider.id,
            loser: provider.id,
          },
          '[CFG] duplicate model id across providers, keeping first',
        )
        continue
      }
      idx.set(model.id, { provider, model })
    }
  }
  // Pass 2: 历史 aliases (永不覆盖主 model.id; 同 alias 冲突亦 first-wins)
  for (const provider of config.providers) {
    if (!Array.isArray(provider.models))
      continue
    for (const model of provider.models) {
      if (!Array.isArray(model.aliases) || model.aliases.length === 0)
        continue
      for (const alias of model.aliases) {
        if (!alias || idx.has(alias))
          continue
        idx.set(alias, { provider, model })
      }
    }
  }
  return idx
}

function normalizeModel(m: ProviderModel): ProviderModel {
  const aliases = normalizeAliases(m.aliases, m.id)
  if (aliases)
    return { ...m, aliases }
  if ('aliases' in m) {
    const { aliases: _drop, ...rest } = m
    return rest
  }
  return m
}

function withFallback(loaded: Partial<ProvidersConfig> | null): ProvidersConfig {
  if (!loaded || !Array.isArray(loaded.providers))
    return clone(DEFAULT_PROVIDERS)
  return {
    $schemaVersion: loaded.$schemaVersion ?? DEFAULT_PROVIDERS.$schemaVersion,
    providers: loaded.providers.map(p => ({
      id: p.id,
      name: p.name ?? p.id,
      type: p.type,
      baseUrl: p.baseUrl ?? '',
      auth: p.auth ?? { kind: 'apiKey', value: '' },
      models: Array.isArray(p.models) ? p.models.map(normalizeModel) : [],
      ...(p.proxyUrl ? { proxyUrl: p.proxyUrl } : {}),
      ...(p.headers && typeof p.headers === 'object' && Object.keys(p.headers).length > 0 ? { headers: p.headers } : {}),
    })),
  }
}

function ensureFresh(): void {
  if (loadedFromTest)
    return
  const path = getProvidersFilePath()
  const stamp = readFileStamp(path)
  if (cache && stamp === loadedStamp)
    return
  const loaded = readJsonOrNull<Partial<ProvidersConfig>>(path)
  cache = withFallback(loaded)
  reverseIndex = rebuildIndex(cache)
  loadedStamp = stamp
}

export function loadProviders(): ProvidersConfig {
  ensureFresh()
  return cache!
}

/**
 * 首次启动确保 providers.json 存在 (不存在 → 写默认种子)。
 *
 * 关键: 只在文件**物理不存在**时才写种子。如果文件存在但 readJsonOrNull 返回
 * null (权限错/JSON 损坏),**不覆盖** — 避免用户手动配置被空种子冲掉。
 * macOS 26+ 上曾观测到 extension host 因安全策略读文件失败的情况。
 */
export async function ensureProvidersFile(): Promise<ProvidersConfig> {
  const path = getProvidersFilePath()
  return withSerial(path, () => {
    loadedFromTest = false
    const existing = readJsonOrNull<Partial<ProvidersConfig>>(path)
    if (existing && Array.isArray(existing.providers)) {
      cache = withFallback(existing)
      reverseIndex = rebuildIndex(cache)
      loadedStamp = readFileStamp(path)
      return cache
    }
    // 文件物理存在但解析失败 → 不覆盖,用空默认值运行 (让用户修复文件)
    if (existsSync(path)) {
      logger.warn({ path }, '[CFG] providers.json exists but failed to parse — not overwriting, using empty defaults')
      cache = clone(DEFAULT_PROVIDERS)
      reverseIndex = rebuildIndex(cache)
      loadedStamp = readFileStamp(path)
      return cache
    }
    // 文件真的不存在 → 写入种子
    const seed = clone(DEFAULT_PROVIDERS)
    writeJsonAtomic(path, seed)
    cache = seed
    reverseIndex = rebuildIndex(cache)
    loadedStamp = readFileStamp(path)
    logger.info({ path }, '[CFG] providers.json seeded with defaults')
    return cache
  })
}

export async function updateProviders(updater: (draft: ProvidersConfig) => void): Promise<ProvidersConfig> {
  const path = getProvidersFilePath()
  return withSerial(path, () => {
    loadedFromTest = false
    const current = withFallback(readJsonOrNull<Partial<ProvidersConfig>>(path))
    updater(current)
    current.providers = current.providers.map(p => ({
      ...p,
      models: Array.isArray(p.models) ? p.models.map(normalizeModel) : [],
    }))
    writeJsonAtomic(path, current)
    cache = current
    reverseIndex = rebuildIndex(cache)
    loadedStamp = readFileStamp(path)
    return cache
  })
}

/**
 * 局部合并指定 targetIds 的 Provider 到最新磁盘列表，防止多面板（Editor 侧边栏 + Agent Settings）
 * 在同步间隙并发保存不同 Provider 时互相覆盖。
 */
export function mergeProvidersByTargetIds(
  currentProviders: ProviderEntry[],
  incomingProviders: ProviderEntry[],
  targetIds?: string[],
): ProviderEntry[] {
  if (!Array.isArray(targetIds) || targetIds.length === 0)
    return incomingProviders
  const incomingById = new Map(incomingProviders.map(p => [p.id, p]))
  const targetSet = new Set(targetIds)
  const merged = currentProviders.map(p => (targetSet.has(p.id) && incomingById.has(p.id) ? incomingById.get(p.id)! : p))
  const existingIds = new Set(currentProviders.map(p => p.id))
  for (const id of targetIds) {
    if (!existingIds.has(id) && incomingById.has(id))
      merged.push(incomingById.get(id)!)
  }
  return merged
}

/** 反向查找: modelId (或历史 alias) → {provider, model} */
export function lookupModel(modelId: string): ResolvedProviderModel | null {
  ensureFresh()
  return reverseIndex.get(modelId) ?? null
}

/** 铺平所有 provider × model, 返回展示用的列表 */
export function flattenModels(): ResolvedProviderModel[] {
  const config = loadProviders()
  const out: ResolvedProviderModel[] = []
  for (const provider of config.providers) {
    for (const model of provider.models) {
      // 与 reverseIndex 一致: 跨 provider 重名只保留第一个
      if (out.some(x => x.model.id === model.id))
        continue
      out.push({ provider, model })
    }
  }
  return out
}

export function getProvider(providerId: string): ProviderEntry | null {
  const config = loadProviders()
  return config.providers.find(p => p.id === providerId) ?? null
}

/** 测试用: 重置缓存 */
export function resetProvidersCacheForTests(): void {
  cache = null
  reverseIndex = new Map()
  loadedStamp = null
  loadedFromTest = false
}

/** 测试用: 直接注入 in-memory providers, 跳过磁盘读写 */
export function setProvidersForTests(config: ProvidersConfig): void {
  loadedFromTest = true
  cache = withFallback(clone(config))
  reverseIndex = rebuildIndex(cache)
  loadedStamp = null
}

// ── 文件监听: 外部变更 (其他实例 / 手动编辑) 自动重载 ──

type ProvidersChangeListener = () => void
const changeListeners: ProvidersChangeListener[] = []
let watching = false

/** 注册 providers.json 变更回调 (用于跨实例状态同步) */
export function onProvidersChange(fn: ProvidersChangeListener): () => void {
  changeListeners.push(fn)
  return () => {
    const idx = changeListeners.indexOf(fn)
    if (idx >= 0)
      changeListeners.splice(idx, 1)
  }
}

function reloadFromDisk() {
  loadedFromTest = false
  const path = getProvidersFilePath()
  const loaded = readJsonOrNull<Partial<ProvidersConfig>>(path)
  cache = withFallback(loaded)
  reverseIndex = rebuildIndex(cache)
  loadedStamp = readFileStamp(path)
}

/** 启动 providers.json 文件监听 */
export function startProvidersWatcher(): void {
  if (watching)
    return
  const path = getProvidersFilePath()
  watchFile(path, { interval: 2000, persistent: false }, () => {
    logger.info('[CFG] providers.json changed externally, reloading')
    reloadFromDisk()
    for (const fn of changeListeners)
      fn()
  })
  watching = true
}

/** 停止文件监听 */
export function stopProvidersWatcher(): void {
  if (!watching)
    return
  unwatchFile(getProvidersFilePath())
  watching = false
}
