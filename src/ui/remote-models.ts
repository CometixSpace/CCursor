import type { ProviderType } from '../server/data/defaults'
import { matchCatalogEntry } from '../server/config/catalogStore'

const RE_TRAILING_SLASH = /\/+$/
const RE_GEMINI_MODELS_PREFIX = /^models\//

export const DEFAULT_FETCH_BASE_URLS: Record<ProviderType, string> = {
  'anthropic': 'https://api.anthropic.com',
  'openai-chat': 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  'gemini': 'https://generativelanguage.googleapis.com',
}

export function buildRemoteModelsUrl(type: ProviderType, rawBaseUrl: string): string {
  const effective = (rawBaseUrl || '').trim() || DEFAULT_FETCH_BASE_URLS[type] || ''
  const base = effective.replace(RE_TRAILING_SLASH, '')
  if (type === 'anthropic')
    return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
  if (type === 'gemini')
    return base.endsWith('/v1beta') ? `${base}/models` : `${base}/v1beta/models`
  return `${base}/models`
}

export interface FetchedRemoteModel {
  id: string
  created: number
  ownedBy: string
  displayName: string
  catalog: {
    id: string
    name: string
    providerName: string
    contextLimit: number
    outputLimit?: number
    reasoning: boolean
    toolCall: boolean
    hasImages: boolean
  } | null
}

export type FetchRemoteModelsOutcome
  = | { ok: true, models: FetchedRemoteModel[] }
    | { ok: false, error: string }

/**
 * 拉取 Provider 端点的可用模型列表并自动用本地 Catalog 补全上下文/能力元数据。
 * 由 Editor 侧边栏 (PanelProvider) 与 Agent Window 设置页 (/byok/panel/api/remote-models) 共用。
 */
export async function fetchRemoteModelsForProvider(p: any): Promise<FetchRemoteModelsOutcome> {
  if (!p?.auth?.value?.trim())
    return { ok: false, error: 'Auth value not set' }

  const pType = (p.type || 'anthropic') as ProviderType
  const url = buildRemoteModelsUrl(pType, p.baseUrl || '')
  if (!url || url === '/models')
    return { ok: false, error: 'Base URL not set' }

  try {
    const headers: Record<string, string> = {}
    if (pType === 'gemini') {
      headers['x-goog-api-key'] = p.auth.value.trim()
      headers['x-goog-api-client'] = 'google-genai-sdk/2.7.0'
    }
    else if (pType === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01'
      if (p.auth.kind === 'token') {
        headers.Authorization = `Bearer ${p.auth.value.trim()}`
      }
      else {
        headers['x-api-key'] = p.auth.value.trim()
        headers.Authorization = `Bearer ${p.auth.value.trim()}`
      }
    }
    else {
      headers.Authorization = `Bearer ${p.auth.value.trim()}`
    }

    if (p.headers && typeof p.headers === 'object') {
      for (const [k, v] of Object.entries(p.headers)) {
        if (typeof v === 'string' && k.trim())
          headers[k.trim()] = v
      }
    }

    const resp = await fetch(url, { headers, signal: AbortSignal.timeout(12_000) })
    if (!resp.ok) {
      const body = await resp.text().catch(() => '')
      return {
        ok: false,
        error: `${resp.status} ${resp.statusText}${body ? `: ${body.slice(0, 180)}` : ''}`,
      }
    }

    const json = await resp.json() as any
    const raw = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : []
    const seenIds = new Set<string>()
    const models: FetchedRemoteModel[] = raw.map((m: any) => {
      const rawId = String(m.id || m.name || m.model || '').trim()
      const id = pType === 'gemini' ? rawId.replace(RE_GEMINI_MODELS_PREFIX, '') : rawId
      const matched = id ? matchCatalogEntry(id, pType) : null
      return {
        id,
        created: m.created || 0,
        ownedBy: m.owned_by || '',
        displayName: m.display_name || m.displayName || '',
        catalog: matched
          ? {
              id: matched.id,
              name: matched.name,
              providerName: matched.providerName,
              contextLimit: matched.contextLimit,
              outputLimit: matched.outputLimit,
              reasoning: matched.reasoning,
              toolCall: matched.toolCall,
              hasImages: matched.hasImages,
            }
          : null,
      }
    }).filter((m: FetchedRemoteModel) => {
      if (!m.id || seenIds.has(m.id))
        return false
      seenIds.add(m.id)
      return true
    })

    models.sort((a, b) => (b.created || 0) - (a.created || 0) || a.id.localeCompare(b.id))
    return { ok: true, models }
  }
  catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
