/**
 * 语义化模型 ID 派生、校验与兼容工具 (纯 TS, Server 与 Webview 共用)
 *
 * 设计目标:
 *   1. 告别无语义随机串 `model-xxxxxx`, 让日志、SQLite 历史与外部工具一眼可辨模型身份;
 *   2. 解决 BYOK 多供应商重名冲突:
 *        - 全局无冲突 → 直接用规范化 apiModel (如 `gpt-5.4`, `claude-sonnet-4-6`)
 *        - 跨供应商冲突 → `<provider-slug>/<apiModel>` (如 `wendavid/gpt-5.4`)
 *        - 同供应商复制 → 追加 `-2`, `-3` (如 `gpt-5.4-2`)
 *   3. 通过 `aliases` 保留旧随机 ID 或改名前的 ID, 配合服务端反向索引与客户端 `idAliases` 实现历史会话零断链。
 */

const LEGACY_RANDOM_MODEL_ID_RE = /^model-[a-z0-9]{6}$/
const DISALLOWED_ID_CHARS_RE = /[\s[\],"'`\u0000-\u001F\u007F]/
const MAX_MODEL_ID_LEN = 160

export interface ProviderSlugSource {
  id?: string
  name?: string
  baseUrl?: string
  type?: string
}

/** 是否为旧版 UI 随机生成的无语义模型 ID (如 model-4vauvz) */
export function isLegacyRandomModelId(id: string | undefined | null): boolean {
  return typeof id === 'string' && LEGACY_RANDOM_MODEL_ID_RE.test(id.trim())
}

/**
 * 清洗候选模型 ID 字符串:
 *   - 空白折叠为 `-`
 *   - 去除会与 Cursor `variantStringRepresentation` (`id[k=v]`) 冲突的方括号/引号/逗号/控制字符
 *   - 折叠连续斜杠并去掉首尾斜杠
 */
export function sanitizeModelIdSegment(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[\[\],"'`\u0000-\u001F\u007F]+/g, '')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .slice(0, MAX_MODEL_ID_LEN)
}

function asciiSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
}

function extractHostSlug(baseUrl: string | undefined): string {
  if (!baseUrl?.trim())
    return ''
  try {
    const parsed = new URL(baseUrl.trim())
    const host = parsed.hostname.toLowerCase()
    if (!host)
      return ''
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1')
      return 'local'
    // IPv4 直接规范化
    if (/^\d+(?:\.\d+){3}$/.test(host))
      return `ip-${host.replaceAll('.', '-')}`
    const parts = host.split('.').filter(Boolean)
    const noisyPrefixes = new Set(['www', 'api', 'llm', 'ai', 'proxy', 'gateway', 'v1', 'chat', 'relay'])
    while (parts.length > 2 && noisyPrefixes.has(parts[0]))
      parts.shift()
    const main = parts.length >= 2 ? parts[parts.length - 2] : parts[0]
    return asciiSlug(main || '')
  }
  catch {
    return ''
  }
}

function shortTypeSlug(type: string | undefined): string {
  switch (type) {
    case 'openai-responses':
    case 'openai-chat':
      return 'openai'
    case 'anthropic':
      return 'anthropic'
    case 'gemini':
      return 'gemini'
    default:
      return asciiSlug(type || '')
  }
}

/**
 * 为跨供应商重名冲突派生简短、可读的 ASCII Provider 前缀:
 *   1. Provider 名称包含有效 ASCII 词 (如 "WenDavid" → "wendavid", "OpenRouter Pro" → "openrouter-pro")
 *   2. 纯中文/符号名 (如 "中转A") 优先从 baseUrl 主机名取短名 (如 `api.coreloop.cool` → `coreloop`)
 *   3. 回退到 provider.type 短名 / provider.id
 */
export function deriveProviderSlug(provider: ProviderSlugSource): string {
  const rawName = (provider.name ?? '').trim()
  const hasNonAscii = /[^\u0020-\u007E]/.test(rawName)
  const nameSlug = asciiSlug(rawName)
  // 纯英文名直接用; 含中文且剩余 ASCII ≥ 2 字符也可用 (如 "主力 OpenRouter" → "openrouter"),
  // 若仅剩单字母 (如 "中转A" → "a") 则优先走域名
  if (nameSlug && (!hasNonAscii || nameSlug.length >= 2))
    return nameSlug

  const hostSlug = extractHostSlug(provider.baseUrl)
  if (hostSlug)
    return hostSlug

  if (nameSlug)
    return nameSlug

  const typeSlug = shortTypeSlug(provider.type)
  if (typeSlug)
    return typeSlug

  return asciiSlug(provider.id || '') || 'provider'
}

export interface DeriveSemanticModelIdOptions {
  /** 全部已占用 ID (含本 Provider 内其他模型 + 其他 Provider 模型) */
  usedIds: ReadonlySet<string>
  /** 其他 Provider 占用的 ID (用于区分「跨供应商重名」还是「同供应商复制」) */
  otherProviderIds?: ReadonlySet<string>
}

/**
 * 根据 apiModel 与当前冲突情况生成确定性语义模型 ID:
 *   1. 全局无冲突 → 直接返回清洗后的 apiModel (如 `gpt-5.4`)
 *   2. 跨供应商冲突 → `<provider-slug>/<apiModel>` (如 `wendavid/gpt-5.4`), 仍冲突追 `-2`, `-3`
 *   3. 仅同供应商内部重复 (如 Duplicate) → `<apiModel>-2`, `<apiModel>-3`
 */
export function deriveSemanticModelId(
  apiModel: string,
  provider: ProviderSlugSource,
  options: DeriveSemanticModelIdOptions,
): string {
  const base = sanitizeModelIdSegment(apiModel)
  if (!base)
    return ''

  const { usedIds, otherProviderIds } = options
  if (!usedIds.has(base))
    return base

  const crossProviderConflict = otherProviderIds ? otherProviderIds.has(base) : true
  if (crossProviderConflict) {
    const slug = deriveProviderSlug(provider)
    const namespaced = base.toLowerCase().startsWith(`${slug.toLowerCase()}/`)
      ? base
      : `${slug}/${base}`
    if (!usedIds.has(namespaced))
      return namespaced
    let n = 2
    while (usedIds.has(`${namespaced}-${n}`))
      n++
    return `${namespaced}-${n}`
  }

  let n = 2
  while (usedIds.has(`${base}-${n}`))
    n++
  return `${base}-${n}`
}

/** 剥离可能附带的 Cursor variant 后缀 (`id[reasoning=high]` → `id`) */
export function stripVariantSuffix(rawModelId: string): string {
  const trimmed = rawModelId.trim()
  const bracketIdx = trimmed.indexOf('[')
  if (bracketIdx > 0 && trimmed.endsWith(']'))
    return trimmed.slice(0, bracketIdx)
  return trimmed
}

/** 清洗并去重 aliases，排除空串与当前主 ID 自身；为空时返回 undefined 以保持 JSON 干净 */
export function normalizeAliases(aliases: unknown, primaryId: string): string[] | undefined {
  if (!Array.isArray(aliases))
    return undefined
  const seen = new Set<string>([primaryId.trim()])
  const out: string[] = []
  for (const item of aliases) {
    if (typeof item !== 'string')
      continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed))
      continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out.length > 0 ? out : undefined
}

/** 校验用户手动填写的 Model ID */
export function validateModelIdValue(id: string | undefined | null): string | null {
  const trimmed = typeof id === 'string' ? id.trim() : ''
  if (!trimmed)
    return 'Model ID is required'
  if (trimmed.length > MAX_MODEL_ID_LEN)
    return `Max ${MAX_MODEL_ID_LEN} characters`
  if (DISALLOWED_ID_CHARS_RE.test(trimmed))
    return 'Cannot contain spaces, brackets [ ], quotes, or commas'
  return null
}
