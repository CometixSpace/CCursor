/** Webview 共享类型与静态元数据 */

export type ProviderType = 'anthropic' | 'openai-chat' | 'openai-responses' | 'gemini'

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ModelParameters {
  thinking?: boolean
  effort?: ThinkingLevel[]
  reasoning?: ThinkingLevel[]
  budget?: number[]
  context?: number[]
  fast?: boolean
  custom?: Array<{
    id: string
    name: string
    type: 'boolean' | 'enum'
    values?: string[]
    displayNames?: string[]
    default?: string
    tooltip?: string
  }>
}

export interface ModelDraft {
  id: string
  aliases?: string[]
  apiModel: string
  displayName: string
  thinking: boolean
  thinkingLevel?: ThinkingLevel
  thinkingBudgetTokens?: number | string
  supportsAgent?: boolean
  supportsImages?: boolean
  supportsCmdK?: boolean
  contextTokenLimit?: number | string
  contextTokenLimitForMaxMode?: number | string
  maxOutputTokens?: number | string
  noMaxTokens?: boolean
  defaultOn?: boolean
  fastMode?: boolean
  tooltipMarkdown?: string
  parameters?: ModelParameters
  /** 纯前端内存态行键 (x-for / 展开态 / 校验定位用，保存与比较时剥离) */
  _rowKey?: string
  /** 新建未手动改名时为 true：apiModel 变更自动派生语义 id */
  _autoId?: boolean
  /** 保存前在磁盘上记录的原始 id：用于改名时自动收入 aliases */
  _savedId?: string
  [key: string]: unknown
}

export interface ProviderDraft {
  id: string
  name: string
  type: ProviderType
  baseUrl: string
  auth: { kind: 'apiKey' | 'token', value: string }
  models: ModelDraft[]
  proxyUrl?: string
  headers?: Record<string, string>
  [key: string]: unknown
}

export interface HeaderRow {
  id: string
  key: string
  value: string
}

export interface CatalogMeta {
  available: boolean
  providerCount: number
  modelCount: number
  updatedAt: number | null
  filePath: string
}

export interface CatalogItem {
  providerKey?: string
  providerName: string
  id: string
  name: string
  contextLimit: number
  outputLimit?: number
  reasoning: boolean
  toolCall: boolean
  hasImages: boolean
  releaseDate?: string
}

export interface RemoteModelItem {
  id: string
  created?: number
  ownedBy?: string
  displayName?: string
  catalog?: CatalogItem | null
}

export interface RemoteModelsState {
  loading: boolean
  models?: RemoteModelItem[]
  error?: string
  query: string
  selected: Record<string, boolean>
}

export interface AutocompleteState {
  pid: string
  mid: string
  query?: string
  loading: boolean
  results: CatalogItem[]
  selected: number
  reqId: number
}

export interface ToastItem {
  id: number
  text: string
  level: 'info' | 'warn' | 'error'
}

export interface ValidationErrorItem {
  scope: 'provider' | 'model'
  pid: string
  mid?: string
  field: string
  domKey: string
  label: string
  message: string
}

export interface ValidationResult {
  errors: Record<string, string>
  modelErrors: Record<string, Record<string, string>>
  orderedErrors: ValidationErrorItem[]
  ok: boolean
}

export interface ProviderTypeMeta {
  value: ProviderType
  label: string
  shortLabel: string
  defaultBaseUrl: string
  authPlaceholder: string
  thinkingLevels: readonly ThinkingLevel[]
  supportsBudget: boolean
  supportsProxy: boolean
  supportsAuthKind: boolean
}

export const PROVIDER_META: Record<ProviderType, ProviderTypeMeta> = {
  'anthropic': {
    value: 'anthropic',
    label: 'Anthropic',
    shortLabel: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    authPlaceholder: 'sk-ant-...',
    thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    supportsBudget: true,
    supportsProxy: true,
    supportsAuthKind: true,
  },
  'openai-chat': {
    value: 'openai-chat',
    label: 'OpenAI Chat',
    shortLabel: 'OpenAI Chat',
    defaultBaseUrl: 'https://api.openai.com/v1',
    authPlaceholder: 'sk-...',
    thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    supportsBudget: false,
    supportsProxy: true,
    supportsAuthKind: false,
  },
  'openai-responses': {
    value: 'openai-responses',
    label: 'OpenAI Responses',
    shortLabel: 'Responses',
    defaultBaseUrl: 'https://api.openai.com/v1',
    authPlaceholder: 'sk-...',
    thinkingLevels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    supportsBudget: false,
    supportsProxy: true,
    supportsAuthKind: false,
  },
  'gemini': {
    value: 'gemini',
    label: 'Gemini',
    shortLabel: 'Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    authPlaceholder: 'AIza...',
    thinkingLevels: ['minimal', 'low', 'medium', 'high'],
    supportsBudget: true,
    supportsProxy: false,
    supportsAuthKind: false,
  },
}

export const CONTEXT_PRESETS = [
  { label: '128K', value: 128_000 },
  { label: '200K', value: 200_000 },
  { label: '1M', value: 1_000_000 },
] as const

export const OUTPUT_PRESETS = [
  { label: '8K', value: 8_192 },
  { label: '16K', value: 16_384 },
  { label: '64K', value: 64_000 },
] as const

export const HEADER_PRESETS: Record<ProviderType, Array<{ label: string, key: string, value: string }>> = {
  'anthropic': [
    { label: 'interleaved-thinking', key: 'anthropic-beta', value: 'interleaved-thinking-2025-05-14' },
    { label: 'context-1m', key: 'anthropic-beta', value: 'context-1m-2025-08-07' },
  ],
  'openai-chat': [
    { label: 'HTTP-Referer', key: 'HTTP-Referer', value: 'https://cursor.com' },
    { label: 'X-Title', key: 'X-Title', value: 'Cursor' },
  ],
  'openai-responses': [
    { label: 'OpenAI-Organization', key: 'OpenAI-Organization', value: '' },
  ],
  'gemini': [
    { label: 'x-goog-user-project', key: 'x-goog-user-project', value: '' },
  ],
}
