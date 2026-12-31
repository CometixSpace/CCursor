import type { ProviderDraft, ProviderType, ValidationErrorItem, ValidationResult } from './types'
import { validateModelIdValue } from '../../server/handlers/models/modelId'
import { modelKey } from './canonical'

const VALID_TYPES: readonly ProviderType[] = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  }
  catch {
    return false
  }
}

export function validateProvider(
  p: ProviderDraft,
  allProviders: ProviderDraft[],
  headersInvalid = false,
): ValidationResult {
  const pid = p.id || ''
  const errors: Record<string, string> = {}
  const modelErrors: Record<string, Record<string, string>> = {}
  const orderedErrors: ValidationErrorItem[] = []

  const addProviderError = (field: string, label: string, message: string) => {
    if (errors[field])
      return
    errors[field] = message
    orderedErrors.push({
      scope: 'provider',
      pid,
      field,
      domKey: `p:${pid}:${field}`,
      label,
      message,
    })
  }

  if (!p.name?.trim()) {
    addProviderError('name', 'Name', 'Name is required')
  }
  else {
    const lower = p.name.trim().toLowerCase()
    const dupCount = allProviders.filter(x => (x.name || '').trim().toLowerCase() === lower).length
    if (dupCount > 1)
      addProviderError('name', 'Name', 'Duplicate provider name')
  }

  if (!VALID_TYPES.includes(p.type))
    addProviderError('type', 'Type', 'Invalid provider type')

  if (p.baseUrl?.trim() && !isValidHttpUrl(p.baseUrl))
    addProviderError('baseUrl', 'Base URL', 'Must be a valid http(s) URL')

  if (!p.auth?.value?.trim())
    addProviderError('authValue', 'Auth Value', 'API key or token is required')

  if (p.type === 'anthropic') {
    if (!['apiKey', 'token'].includes(p.auth?.kind))
      addProviderError('authKind', 'Auth Kind', 'Invalid auth kind')
  }
  else if (p.auth?.kind !== 'apiKey') {
    addProviderError('authKind', 'Auth Kind', `${p.type} only supports API Key`)
  }

  if (p.type !== 'gemini' && p.proxyUrl?.trim() && !isValidHttpUrl(p.proxyUrl))
    addProviderError('proxyUrl', 'Proxy URL', 'Must be a valid http(s) URL')

  if (headersInvalid)
    addProviderError('headers', 'Custom Headers', 'Invalid JSON object')

  // 收集其他 Provider 的所有主 Model ID，禁止跨供应商重名被静默 first-wins 丢弃
  const otherProviderModelIds = new Set<string>()
  for (const other of allProviders) {
    if (other.id === pid)
      continue
    for (const om of other.models || []) {
      const oid = (om.id || '').trim()
      if (oid)
        otherProviderModelIds.add(oid)
    }
  }

  const localModelIds = new Set<string>()
  for (const m of p.models || []) {
    const mKey = modelKey(m)
    const me: Record<string, string> = {}
    const modelLabel = m.displayName?.trim() || m.apiModel?.trim() || m.id || 'Model'

    const addModelError = (field: string, fieldLabel: string, message: string) => {
      if (me[field])
        return
      me[field] = message
      orderedErrors.push({
        scope: 'model',
        pid,
        mid: mKey,
        field,
        domKey: `m:${pid}:${mKey}:${field}`,
        label: `${modelLabel} · ${fieldLabel}`,
        message,
      })
    }

    if (!m.apiModel?.trim())
      addModelError('apiModel', 'API Model', 'API model ID is required')
    if (!m.displayName?.trim())
      addModelError('displayName', 'Display Name', 'Display name is required')

    const trimmedId = (m.id || '').trim()
    // 刚新建且 apiModel 尚未填写时由 apiModel 校验提示即可，避免空行双重报错
    if (m.apiModel?.trim() || !m._autoId) {
      const idErr = validateModelIdValue(trimmedId)
      if (idErr)
        addModelError('id', 'Model ID', idErr)
      else if (localModelIds.has(trimmedId))
        addModelError('id', 'Model ID', 'Duplicate model ID in this provider')
      else if (otherProviderModelIds.has(trimmedId))
        addModelError('id', 'Model ID', 'Already used by another provider (add prefix like provider/model)')
    }
    if (trimmedId)
      localModelIds.add(trimmedId)

    // contextTokenLimit 必填 — 影响 Cursor UI 上下文进度条
    if (m.contextTokenLimit === undefined || m.contextTokenLimit === null || m.contextTokenLimit === '') {
      addModelError('contextTokenLimit', 'Context Limit', 'Required (e.g. 200k)')
    }
    else {
      const n = Number(m.contextTokenLimit)
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n))
        addModelError('contextTokenLimit', 'Context Limit', 'Must be a positive integer')
    }

    // maxOutputTokens — noMaxTokens 开启时跳过必填校验
    if (!m.noMaxTokens) {
      if (m.maxOutputTokens === undefined || m.maxOutputTokens === null || m.maxOutputTokens === '') {
        addModelError('maxOutputTokens', 'Max Output', 'Required (e.g. 16k)')
      }
      else {
        const n = Number(m.maxOutputTokens)
        if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n))
          addModelError('maxOutputTokens', 'Max Output', 'Must be a positive integer')
      }
    }

    // Thinking Budget 校验: 按 provider.type 区分规则
    //   - Anthropic: ≥ 1024 且 < maxOutputTokens
    //   - Gemini:    -1 (auto) 或 ≥ 0 整数 (0 = off)
    if (m.thinking && !m.thinkingLevel && (p.type === 'anthropic' || p.type === 'gemini')) {
      const b = m.thinkingBudgetTokens
      if (b === undefined || b === null || b === '') {
        addModelError('thinkingBudgetTokens', 'Thinking Budget', p.type === 'gemini' ? 'Required (-1 auto, 0 off, or tokens)' : 'Required (≥ 1024)')
      }
      else {
        const n = Number(b)
        if (!Number.isFinite(n) || !Number.isInteger(n)) {
          addModelError('thinkingBudgetTokens', 'Thinking Budget', 'Must be an integer')
        }
        else if (p.type === 'gemini') {
          if (n < -1)
            addModelError('thinkingBudgetTokens', 'Thinking Budget', 'Min -1 (-1 auto, 0 off)')
        }
        else {
          const maxOut = Number(m.maxOutputTokens) || 0
          if (n < 1024)
            addModelError('thinkingBudgetTokens', 'Thinking Budget', 'Min 1024 tokens')
          else if (!m.noMaxTokens && maxOut === 0)
            addModelError('thinkingBudgetTokens', 'Thinking Budget', 'Set Max Output first')
          else if (!m.noMaxTokens && maxOut > 0 && n >= maxOut)
            addModelError('thinkingBudgetTokens', 'Thinking Budget', `Must be < Max Output (${maxOut})`)
        }
      }
    }

    if (Object.keys(me).length > 0)
      modelErrors[mKey] = me
  }

  return {
    errors,
    modelErrors,
    orderedErrors,
    ok: orderedErrors.length === 0,
  }
}
