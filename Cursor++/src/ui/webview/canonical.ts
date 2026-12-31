import type { HeaderRow, ModelDraft, ProviderDraft } from './types'
import { normalizeAliases } from '../../server/handlers/models/modelId'

const RE_TOKEN_SHORTHAND = /^(-?\d+(?:\.\d+)?)\s*([km])?$/i
const RE_SEPARATORS = /[,\s_]+/g

export function uid(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`
}

export function modelKey(m: Partial<ModelDraft> | undefined | null): string {
  return (m?._rowKey || m?.id || '') as string
}

export function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v))
}

/** 剥离前端临时字段 (`_rowKey` / `_autoId` / `_savedId`) 并规范化 `aliases` */
export function stripModelUiFields(model: Partial<ModelDraft>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(model)) {
    if (key.startsWith('_') || val === undefined)
      continue
    out[key] = val
  }
  const primaryId = typeof out.id === 'string' ? out.id.trim() : ''
  out.id = primaryId
  const aliases = normalizeAliases(out.aliases, primaryId)
  if (aliases)
    out.aliases = aliases
  else
    delete out.aliases
  return out
}

export function stripProviderUiFields(provider: Partial<ProviderDraft>): Record<string, unknown> {
  // 先深拷贝脱壳 Alpine 响应式 Proxy，避免 VS Code Webview postMessage 触发 DataCloneError
  const plain = clone(provider)
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(plain)) {
    if (key.startsWith('_') || val === undefined)
      continue
    out[key] = val
  }
  out.models = Array.isArray(plain.models) ? plain.models.map(m => stripModelUiFields(m)) : []
  return out
}

function sortedRecord(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    const v = value[key]
    if (v !== undefined)
      out[key] = canonicalValue(v)
  }
  return out
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(canonicalValue)
  if (value && typeof value === 'object')
    return sortedRecord(value as Record<string, unknown>)
  return value
}

export function canonicalProvider(provider: Partial<ProviderDraft> | undefined): Record<string, unknown> {
  if (!provider)
    return {}
  const headers = provider.headers && typeof provider.headers === 'object' && !Array.isArray(provider.headers)
    ? sortedRecord(provider.headers)
    : undefined
  return {
    id: provider.id,
    name: provider.name ?? provider.id,
    type: provider.type,
    baseUrl: provider.baseUrl ?? '',
    auth: canonicalValue(provider.auth ?? { kind: 'apiKey', value: '' }),
    models: canonicalValue(Array.isArray(provider.models) ? provider.models.map(m => stripModelUiFields(m)) : []),
    ...(provider.proxyUrl ? { proxyUrl: provider.proxyUrl } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
  }
}

export function providersEqual(a: Partial<ProviderDraft> | undefined, b: Partial<ProviderDraft> | undefined): boolean {
  return JSON.stringify(canonicalValue(canonicalProvider(a))) === JSON.stringify(canonicalValue(canonicalProvider(b)))
}

/**
 * 解析 token 数量输入：支持纯整数、千位分隔符与 k/m 简写。
 * 例: "200k" -> 200000, "1.5m" -> 1500000, "128,000" -> 128000, "-1" -> -1
 * 空串返回 undefined，无法解析返回 NaN。
 */
export function parseTokenInput(raw: string): number | undefined {
  const cleaned = raw.trim().replace(RE_SEPARATORS, '')
  if (!cleaned)
    return undefined
  const m = RE_TOKEN_SHORTHAND.exec(cleaned)
  if (!m)
    return Number.NaN
  const base = Number(m[1])
  if (!Number.isFinite(base))
    return Number.NaN
  const unit = m[2]?.toLowerCase()
  if (unit === 'k')
    return Math.round(base * 1_000)
  if (unit === 'm')
    return Math.round(base * 1_000_000)
  return base
}

/** 将 token 整数格式化为人类可读简写 (如 200000 -> "200K", 1000000 -> "1M") */
export function formatTokenShort(value: unknown): string {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0)
    return ''
  if (n >= 1_000_000) {
    const v = n / 1_000_000
    return `${Number.isInteger(v) ? v : Number(v.toFixed(1))}M`
  }
  if (n >= 1_000) {
    const v = n / 1_000
    return `${Math.round(v)}K`
  }
  return String(n)
}

export function headersToRows(headers?: Record<string, string>): HeaderRow[] {
  if (!headers || typeof headers !== 'object')
    return []
  return Object.entries(headers).map(([key, value]) => ({
    id: uid('hdr'),
    key,
    value: typeof value === 'string' ? value : String(value ?? ''),
  }))
}

export function rowsToHeaders(rows: HeaderRow[]): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const row of rows) {
    const k = row.key.trim()
    if (k)
      out[k] = row.value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 无 catalog 匹配时从 modelId 派生一个干净的可读 displayName */
export function deriveDisplayName(modelId: string, remoteDisplayName?: string): string {
  const explicit = (remoteDisplayName || '').trim()
  if (explicit)
    return explicit
  const trimmed = modelId.trim()
  const slash = trimmed.lastIndexOf('/')
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}
