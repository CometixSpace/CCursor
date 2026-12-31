/**
 * Alpine.js store — webview 客户端交互中枢
 *
 * 职责:
 *   - Provider / Model 草稿与脏状态管理 (含 touched/submitted 柔和校验)
 *   - Key-Value / Raw JSON 双模式 Headers 编辑
 *   - 远程模型拉取筛选、多选批量导入与 Catalog 自动补全
 *   - 内联二次确认防误删、⌘S 快捷保存、校验失败自动展开聚焦
 *   - Web Tools 弹窗草稿隔离 (Cancel 干净回滚)
 */
import type { Alpine as AlpineType } from 'alpinejs'
import type {
  AutocompleteState,
  CatalogItem,
  HeaderRow,
  ModelDraft,
  ProviderDraft,
  ProviderType,
  RemoteModelItem,
  RemoteModelsState,
  ThinkingLevel,
  ToastItem,
  ValidationResult,
} from './types'
import {
  deriveSemanticModelId,
  isLegacyRandomModelId,
  normalizeAliases,
} from '../../server/handlers/models/modelId'
import {
  clone,
  deriveDisplayName,
  formatTokenShort,
  headersToRows,
  modelKey,
  parseTokenInput,
  providersEqual,
  rowsToHeaders,
  stripProviderUiFields,
  uid,
} from './canonical'
import { createPanelTransport } from './transport'
import { HEADER_PRESETS, PROVIDER_META } from './types'
import { validateProvider } from './validation'

let acTimer: ReturnType<typeof setTimeout> | null = null
const confirmTimers: Record<string, ReturnType<typeof setTimeout>> = {}

function qsLevelsForType(pType: ProviderType): ThinkingLevel[] {
  return [...(PROVIDER_META[pType]?.thinkingLevels || PROVIDER_META.anthropic.thinkingLevels)]
}

function defaultThinkingLevelForType(pType: ProviderType): ThinkingLevel {
  return pType === 'anthropic' ? 'high' : 'medium'
}

/** 为来自磁盘/服务端的 providers 绑定稳定内存态 `_rowKey` 与 `_savedId`，跨保存保留展开态和输入焦点 */
function hydrateProvidersList(
  incoming: ProviderDraft[] | undefined,
  prevProviders: ProviderDraft[] | undefined,
  drafts?: Record<string, ProviderDraft>,
): ProviderDraft[] {
  if (!Array.isArray(incoming))
    return []
  const prevById = new Map((prevProviders || []).map(p => [p.id, p]))
  return incoming.map((p) => {
    const prevProvider = drafts?.[p.id] ?? prevById.get(p.id)
    const prevModels = prevProvider?.models || []
    const claimed = new Set<number>()
    const nextModels = (p.models || []).map((m) => {
      let matchIdx = prevModels.findIndex((pm, i) => !claimed.has(i) && pm.id === m.id)
      if (matchIdx < 0 && Array.isArray(m.aliases) && m.aliases.length > 0) {
        matchIdx = prevModels.findIndex((pm, i) => !claimed.has(i) && (m.aliases!.includes(pm.id) || (pm._savedId && m.aliases!.includes(pm._savedId))))
      }
      if (matchIdx < 0) {
        matchIdx = prevModels.findIndex((pm, i) => !claimed.has(i) && pm._savedId === m.id)
      }
      const matched = matchIdx >= 0 ? prevModels[matchIdx] : undefined
      if (matchIdx >= 0)
        claimed.add(matchIdx)
      return {
        ...m,
        _rowKey: matched?._rowKey || m._rowKey || uid('row'),
        _savedId: m.id,
        _autoId: false,
      }
    })
    return { ...p, models: nextModels }
  })
}

export function initApp(Alpine: AlpineType) {
  const handleMessage = (msg: any) => {
    const s = Alpine.store('app') as any
    if (!s)
      return

    if (msg?.type === 'state') {
      const prevProviders = s.state?.providers || []
      s.state = {
        ...msg.state,
        providers: hydrateProvidersList(msg.state?.providers, prevProviders, s.drafts),
      }
      if (!s.webToolsOpen && msg.state?.webTools)
        s.webTools = clone(msg.state.webTools)
      for (const pid of Object.keys(s.drafts)) {
        const base = (s.state?.providers || []).find((p: ProviderDraft) => p.id === pid)
        if (base && providersEqual(base, s.drafts[pid])) {
          delete s.drafts[pid]
          delete s.headerRows[pid]
          delete s.submitted[pid]
        }
      }
    }
    else if (msg?.type === 'saveProvidersResult') {
      if (msg.state) {
        const prevProviders = s.state?.providers || []
        s.state = {
          ...msg.state,
          providers: hydrateProvidersList(msg.state?.providers, prevProviders, s.drafts),
        }
        if (!s.webToolsOpen && msg.state?.webTools)
          s.webTools = clone(msg.state.webTools)
      }
      const requestId = msg.requestId as string
      const pending = requestId ? s.saveSnapshots[requestId] : null
      const targetIds: string[] = pending?.targetIds || msg.targetIds || []
      for (const pid of targetIds)
        delete s.savingProviders[pid]
      if (!msg.ok) {
        s.toast(`Save failed: ${msg.error || 'unknown error'}`, 'error', 6000)
      }
      else {
        for (const pid of targetIds) {
          const sent = pending?.snapshots?.[pid]
          const current = s.drafts[pid]
          const base = (s.state?.providers || []).find((p: ProviderDraft) => p.id === pid)
          const clean = (sent && current && providersEqual(current, sent))
            || (sent && !current && base && providersEqual(base, sent))
            || (!sent && base && current && providersEqual(base, current))
          if (clean) {
            delete s.drafts[pid]
            delete s.headerRows[pid]
            delete s.submitted[pid]
            delete s.touched[pid]
          }
        }
        s.toast('Provider saved', 'info', 2500)
      }
      if (requestId)
        delete s.saveSnapshots[requestId]
    }
    else if (msg?.type === 'remoteModelsResult') {
      const pid = msg.pid as string
      if (msg.error) {
        s.remoteModels = {
          ...s.remoteModels,
          [pid]: { loading: false, error: msg.error, query: '', selected: {} },
        }
      }
      else {
        const models: RemoteModelItem[] = msg.models || []
        s.remoteModels = {
          ...s.remoteModels,
          [pid]: { loading: false, models, query: '', selected: {} },
        }
        if (models.length === 0)
          s.toast('Remote endpoint returned 0 models', 'warn', 3500)
      }
    }
    else if (msg?.type === 'catalogResults') {
      if (!s.ac || msg.requestId !== s.ac.reqId)
        return
      s.ac.loading = false
      s.ac.results = msg.results || []
      s.ac.selected = 0
    }
    else if (msg?.type === 'refreshCatalogResult') {
      s.catalogRefreshing = false
      if (msg.state) {
        const prevProviders = s.state?.providers || []
        s.state = {
          ...msg.state,
          providers: hydrateProvidersList(msg.state?.providers, prevProviders, s.drafts),
        }
      }
      else if (msg.meta && s.state) {
        s.state = { ...s.state, catalog: msg.meta }
      }
      if (!msg.ok) {
        s.toast(`Catalog update failed: ${msg.error || 'unknown error'}`, 'error', 6000)
      }
      else {
        const count = Number(msg.meta?.modelCount || 0).toLocaleString()
        const providers = Number(msg.meta?.providerCount || 0)
        const delta = Number(msg.deltaModels || 0)
        const deltaLabel = delta > 0 ? ` (+${delta})` : delta < 0 ? ` (${delta})` : ''
        s.toast(`Catalog updated: ${count} models · ${providers} providers${deltaLabel}`, 'info', 3500)
        // 若自动补全浮层正展开，立即用新模型库重搜当前关键字
        if (s.ac) {
          const { pid, mid, query } = s.ac
          const providerType = s.getDraft(pid)?.type
          const reqId = ++s.acReqId
          s.ac = { pid, mid, query: query ?? '', loading: true, results: [], selected: 0, reqId }
          s.post('searchCatalog', { query: query ?? '', providerType, requestId: reqId })
        }
      }
    }
    else if (msg?.type === 'toast') {
      s.toast(msg.text, msg.level || 'info', msg.duration ?? 4000)
    }
  }

  const transport = createPanelTransport(handleMessage)

  const store: any = {
    // ── 运行模式 (Editor 侧边栏 vs Agent Window 设置页) ──
    isEmbedded: transport.isEmbedded,

    // ── Extension host 推送状态 ──
    state: null as any,

    // ── Provider / Model 本地编辑态 ──
    drafts: {} as Record<string, ProviderDraft>,
    expanded: {} as Record<string, boolean>,
    modelExpanded: {} as Record<string, Record<string, boolean>>,
    advancedOpen: {} as Record<string, boolean>,
    modelMoreOpen: {} as Record<string, Record<string, boolean>>,

    // ── 校验展示控制 (未触碰的新建空项不主动爆红) ──
    touched: {} as Record<string, Record<string, boolean>>,
    submitted: {} as Record<string, boolean>,

    // ── Headers 编辑态 (KV / JSON 双模式) ──
    headersMode: {} as Record<string, 'kv' | 'json'>,
    headerRows: {} as Record<string, HeaderRow[]>,
    headersInvalid: {} as Record<string, boolean>,

    // ── 远程模型拉取态 ──
    remoteModels: {} as Record<string, RemoteModelsState>,

    // ── 保存并发追踪 ──
    saveSnapshots: {} as Record<string, { targetIds: string[], snapshots: Record<string, ProviderDraft> }>,
    savingProviders: {} as Record<string, boolean>,

    // ── 二次确认态 (3s 自动复位) ──
    confirming: {} as Record<string, boolean>,

    // ── Web Tools 弹窗草稿 (与 state.webTools 隔离) ──
    webToolsOpen: false,
    webToolsTab: 'search' as 'search' | 'fetch',
    webTools: null as any,

    // ── Toast ──
    toasts: [] as ToastItem[],
    _toastId: 0,

    // ── Catalog Autocomplete & Refresh ──
    ac: null as AutocompleteState | null,
    acReqId: 0,
    catalogRefreshing: false,

    // ── 派生视图 ──
    get providers(): ProviderDraft[] {
      if (!this.state)
        return []
      const base: ProviderDraft[] = this.state.providers || []
      const seen = new Set<string>()
      const out: ProviderDraft[] = []
      for (const p of base) {
        seen.add(p.id)
        out.push(this.drafts[p.id] ?? p)
      }
      for (const [id, draft] of Object.entries(this.drafts) as [string, ProviderDraft][]) {
        if (!seen.has(id))
          out.push(draft)
      }
      return out
    },

    get serverLabel(): string {
      const s = this.state
      if (!s)
        return ''
      if (s.server === 'local')
        return `Running · :${s.port}`
      if (s.server === 'remote')
        return `External · :${s.port}`
      if (s.serverIssue === 'port_occupied')
        return `Port :${s.port} occupied`
      return 'Server offline'
    },

    get catalogSummary(): string {
      const cat = this.state?.catalog
      if (!cat || !cat.available || !cat.modelCount)
        return 'Not loaded'
      const count = `${Number(cat.modelCount).toLocaleString()} models`
      if (!cat.updatedAt)
        return count
      const d = new Date(cat.updatedAt)
      if (Number.isNaN(d.getTime()))
        return count
      const now = new Date()
      const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
      const dateStr = sameDay
        ? 'Today'
        : `${d.getMonth() + 1}/${d.getDate()}`
      return `${count} · ${dateStr}`
    },

    get catalogTooltip(): string {
      const cat = this.state?.catalog
      if (!cat || !cat.available)
        return 'Model catalog (models-catalog.json) is not loaded yet. Click Update to fetch from models.dev.'
      const updated = cat.updatedAt ? new Date(cat.updatedAt).toLocaleString() : 'unknown'
      return `${cat.modelCount.toLocaleString()} models across ${cat.providerCount} providers\nUpdated: ${updated}\nSource: models.dev\nFile: ${cat.filePath}`
    },

    get serverStatusKind(): 'online' | 'warn' | 'offline' {
      const s = this.state
      if (!s)
        return 'offline'
      if (s.server === 'local' || s.server === 'remote')
        return 'online'
      if (s.serverIssue === 'port_occupied')
        return 'warn'
      return 'offline'
    },

    get webToolsActiveCount(): number {
      const wt = this.state?.webTools
      if (!wt)
        return 0
      const enabledSearch = (wt.search?.providers || []).filter((p: any) => p.enabled).length
      const customFetch = wt.fetch?.provider && wt.fetch.provider !== 'builtin' ? 1 : 0
      return enabledSearch + customFetch
    },

    // ── 元数据辅助 ──
    providerMeta(type: string) {
      return PROVIDER_META[type as ProviderType] || PROVIDER_META.anthropic
    },

    headerPresets(type: string) {
      return HEADER_PRESETS[type as ProviderType] || []
    },

    // ── Toast ──
    toast(text: string, level: 'error' | 'warn' | 'info' = 'info', durationMs = 4000) {
      const id = ++this._toastId
      // 最多同时保留 3 条，避免堆满侧边栏底部
      const next = [...this.toasts, { id, text, level }].slice(-3)
      this.toasts = next
      if (durationMs > 0)
        setTimeout(() => this.dismissToast(id), durationMs)
    },

    dismissToast(id: number) {
      this.toasts = this.toasts.filter((t: ToastItem) => t.id !== id)
    },

    // ── 二次确认 ──
    isConfirming(key: string): boolean {
      return !!this.confirming[key]
    },

    clearConfirm(key: string) {
      if (confirmTimers[key]) {
        clearTimeout(confirmTimers[key])
        delete confirmTimers[key]
      }
      if (this.confirming[key])
        delete this.confirming[key]
    },

    armOrRun(key: string, action: () => void) {
      if (this.confirming[key]) {
        this.clearConfirm(key)
        action()
        return
      }
      this.confirming[key] = true
      if (confirmTimers[key])
        clearTimeout(confirmTimers[key])
      confirmTimers[key] = setTimeout(() => {
        delete this.confirming[key]
        delete confirmTimers[key]
      }, 3000)
    },

    // ── Draft 管理 ──
    baseProvider(pid: string): ProviderDraft | undefined {
      return (this.state?.providers || []).find((p: ProviderDraft) => p.id === pid)
    },

    getProviderView(pid: string): ProviderDraft {
      return this.drafts[pid] || this.baseProvider(pid) || ({} as ProviderDraft)
    },

    getDraft(pid: string): ProviderDraft {
      return this.getProviderView(pid)
    },

    getDraftOrOriginal(pid: string): ProviderDraft {
      return this.getProviderView(pid)
    },

    ensureDraft(pid: string): ProviderDraft {
      if (!this.drafts[pid]) {
        const base = this.baseProvider(pid)
        if (base) {
          const cloned = clone(base)
          for (const m of cloned.models || []) {
            if (!m._rowKey)
              m._rowKey = uid('row')
            if (m._savedId === undefined && m.id)
              m._savedId = m.id
          }
          this.drafts[pid] = cloned
        }
        else {
          return {} as ProviderDraft
        }
      }
      return this.drafts[pid]
    },

    _findModel(d: ProviderDraft | undefined, key: string): ModelDraft | undefined {
      return (d?.models || []).find((x: ModelDraft) => x._rowKey === key || x.id === key)
    },

    _collectUsedModelIds(pid: string, excludeKey?: string): { usedIds: Set<string>, otherProviderIds: Set<string> } {
      const usedIds = new Set<string>()
      const otherProviderIds = new Set<string>()
      for (const provider of this.providers as ProviderDraft[]) {
        for (const m of provider.models || []) {
          if (provider.id === pid && excludeKey && (m._rowKey === excludeKey || m.id === excludeKey))
            continue
          const trimmed = (m.id || '').trim()
          if (!trimmed)
            continue
          usedIds.add(trimmed)
          if (provider.id !== pid)
            otherProviderIds.add(trimmed)
        }
      }
      return { usedIds, otherProviderIds }
    },

    isLegacyModelId(id: string | undefined | null): boolean {
      return isLegacyRandomModelId(id)
    },

    hasLegacyModelIds(pid: string): boolean {
      const models = this.getDraft(pid).models || []
      return models.some((m: ModelDraft) => isLegacyRandomModelId(m.id))
    },

    isDirty(pid: string): boolean {
      const draft = this.drafts[pid]
      if (!draft)
        return false
      const base = this.baseProvider(pid)
      if (!base)
        return true
      return !providersEqual(base, draft)
    },

    isNewProvider(pid: string): boolean {
      return !this.baseProvider(pid)
    },

    // ── 校验 & Touched 控制 ──
    touch(pid: string, key: string) {
      if (!this.touched[pid])
        this.touched[pid] = {}
      this.touched[pid][key] = true
    },

    isTouched(pid: string, key: string): boolean {
      return !!this.submitted[pid] || !!this.touched[pid]?.[key]
    },

    validate(pid: string): ValidationResult {
      return validateProvider(this.getDraft(pid), this.providers, !!this.headersInvalid[pid])
    },

    fieldError(pid: string, field: string): string {
      if (!this.isTouched(pid, field))
        return ''
      return this.validate(pid).errors[field] || ''
    },

    modelError(pid: string, mid: string, field: string): string {
      if (!this.isTouched(pid, `m:${mid}:${field}`))
        return ''
      return this.validate(pid).modelErrors[mid]?.[field] || ''
    },

    modelHasVisibleError(pid: string, mid: string): boolean {
      const me = this.validate(pid).modelErrors[mid]
      if (!me)
        return false
      if (this.submitted[pid])
        return true
      return Object.keys(me).some(f => !!this.touched[pid]?.[`m:${mid}:${f}`])
    },

    // ── 折叠与展开 ──
    toggleExpand(pid: string) {
      this.expanded[pid] = !this.expanded[pid]
    },

    toggleModelExpand(pid: string, mid: string) {
      if (!this.modelExpanded[pid])
        this.modelExpanded[pid] = {}
      this.modelExpanded[pid][mid] = !this.modelExpanded[pid][mid]
    },

    toggleAdvanced(pid: string) {
      this.advancedOpen[pid] = !this.advancedOpen[pid]
    },

    toggleModelMore(pid: string, mid: string) {
      if (!this.modelMoreOpen[pid])
        this.modelMoreOpen[pid] = {}
      this.modelMoreOpen[pid][mid] = !this.modelMoreOpen[pid][mid]
    },

    advancedSummary(pid: string): string {
      const d = this.getDraft(pid)
      const parts: string[] = []
      if (d.type !== 'gemini' && d.proxyUrl?.trim())
        parts.push('Proxy')
      const headerCount = d.headers ? Object.keys(d.headers).length : 0
      if (headerCount > 0)
        parts.push(`${headerCount} ${headerCount === 1 ? 'header' : 'headers'}`)
      return parts.join(' · ')
    },

    modelMoreSummary(m: ModelDraft): string {
      const parts: string[] = []
      if (isLegacyRandomModelId(m.id))
        parts.push('Legacy ID')
      else if (m.id?.trim())
        parts.push(m.id.trim().length > 26 ? `${m.id.trim().slice(0, 25)}…` : m.id.trim())
      if (m.tooltipMarkdown?.trim())
        parts.push('Tooltip')
      const qsCount = this.countQuickSwitch(m)
      if (qsCount > 0)
        parts.push(`${qsCount} QuickSwitch`)
      return parts.join(' · ')
    },

    countQuickSwitch(m: ModelDraft): number {
      const params = m.parameters
      if (!params)
        return 0
      let count = 0
      if (params.thinking === true)
        count++
      if (Array.isArray(params.effort) && params.effort.length > 0)
        count++
      if (Array.isArray(params.reasoning) && params.reasoning.length > 0)
        count++
      if (Array.isArray(params.context) && params.context.length > 0)
        count++
      if (params.fast === true)
        count++
      return count
    },

    // ── Provider 字段更新 ──
    updateField(pid: string, field: string, value: any) {
      const d = this.ensureDraft(pid)
      if (field === 'auth.kind') {
        d.auth = { ...(d.auth || { value: '' }), kind: value }
      }
      else if (field === 'auth.value') {
        d.auth = { ...(d.auth || { kind: 'apiKey' }), value }
      }
      else if (field === 'proxyUrl') {
        if (typeof value === 'string' && !value.trim())
          delete d.proxyUrl
        else
          d.proxyUrl = value
      }
      else {
        d[field] = value
      }
    },

    changeProviderType(pid: string, nextType: ProviderType) {
      const d = this.ensureDraft(pid)
      if (d.type === nextType)
        return
      d.type = nextType
      if (nextType !== 'anthropic')
        d.auth = { ...(d.auth || { value: '' }), kind: 'apiKey' }
      if (nextType === 'gemini')
        delete d.proxyUrl

      // 清理并适配该 Provider 下已有模型不兼容的 Thinking / QuickSwitch 字段
      const validLevels = qsLevelsForType(nextType)
      const isOpenAI = nextType === 'openai-chat' || nextType === 'openai-responses'
      for (const m of d.models || []) {
        if (m.thinking) {
          if (isOpenAI) {
            delete m.thinkingBudgetTokens
            if (!m.thinkingLevel || !validLevels.includes(m.thinkingLevel))
              m.thinkingLevel = defaultThinkingLevelForType(nextType)
          }
          else if (m.thinkingLevel && !validLevels.includes(m.thinkingLevel)) {
            m.thinkingLevel = validLevels[validLevels.length - 1]
          }
        }
        if (m.parameters) {
          if (isOpenAI) {
            const hadEffort = Array.isArray(m.parameters.effort)
            delete m.parameters.thinking
            delete m.parameters.effort
            if (hadEffort && !Array.isArray(m.parameters.reasoning))
              m.parameters.reasoning = [...validLevels]
          }
          else {
            const hadReasoning = Array.isArray(m.parameters.reasoning)
            delete m.parameters.reasoning
            if (hadReasoning) {
              m.parameters.thinking = true
              m.parameters.effort = [...validLevels]
            }
            else if (Array.isArray(m.parameters.effort)) {
              m.parameters.effort = m.parameters.effort.filter((lv: ThinkingLevel) => validLevels.includes(lv))
            }
          }
          if (Object.keys(m.parameters).length === 0)
            delete m.parameters
        }
      }
    },

    // ── Headers KV + JSON 编辑器 ──
    getHeadersMode(pid: string): 'kv' | 'json' {
      return this.headersMode[pid] || 'kv'
    },

    getHeaderRows(pid: string): HeaderRow[] {
      if (!this.headerRows[pid])
        this.headerRows[pid] = headersToRows(this.getDraft(pid).headers)
      return this.headerRows[pid]
    },

    _commitHeaderRows(pid: string) {
      const d = this.ensureDraft(pid)
      const next = rowsToHeaders(this.headerRows[pid] || [])
      if (next)
        d.headers = next
      else
        delete d.headers
      this.headersInvalid[pid] = false
    },

    addHeaderRow(pid: string, key = '', value = '') {
      const rows = [...this.getHeaderRows(pid)]
      // 若预设 key 已存在且完全一致则跳过，避免重复添加
      if (key && rows.some(r => r.key.trim().toLowerCase() === key.toLowerCase() && r.value === value))
        return
      rows.push({ id: uid('hdr'), key, value })
      this.headerRows[pid] = rows
      if (key.trim())
        this._commitHeaderRows(pid)
    },

    updateHeaderRow(pid: string, rowId: string, part: 'key' | 'value', val: string) {
      const rows = this.getHeaderRows(pid)
      const target = rows.find((r: HeaderRow) => r.id === rowId)
      if (!target)
        return
      target[part] = val
      this._commitHeaderRows(pid)
    },

    removeHeaderRow(pid: string, rowId: string) {
      this.headerRows[pid] = this.getHeaderRows(pid).filter((r: HeaderRow) => r.id !== rowId)
      this._commitHeaderRows(pid)
    },

    switchHeadersMode(pid: string, mode: 'kv' | 'json') {
      if (this.getHeadersMode(pid) === mode)
        return
      if (mode === 'kv' && this.headersInvalid[pid]) {
        this.toast('Fix invalid JSON before switching to Key-Value mode', 'warn')
        return
      }
      if (mode === 'kv')
        this.headerRows[pid] = headersToRows(this.getDraft(pid).headers)
      this.headersMode[pid] = mode
    },

    formatHeadersJson(pid: string): string {
      const h = this.getDraft(pid).headers
      if (!h || typeof h !== 'object' || Object.keys(h).length === 0)
        return ''
      return JSON.stringify(h, null, 2)
    },

    updateHeadersJson(pid: string, raw: string) {
      const d = this.ensureDraft(pid)
      const trimmed = raw.trim()
      if (!trimmed) {
        this.headersInvalid[pid] = false
        delete d.headers
        this.headerRows[pid] = []
        return
      }
      try {
        const parsed = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          this.headersInvalid[pid] = true
          return
        }
        const normalized: Record<string, string> = {}
        for (const [k, v] of Object.entries(parsed)) {
          if (k.trim())
            normalized[k.trim()] = typeof v === 'string' ? v : String(v ?? '')
        }
        this.headersInvalid[pid] = false
        if (Object.keys(normalized).length > 0)
          d.headers = normalized
        else
          delete d.headers
        this.headerRows[pid] = headersToRows(d.headers)
      }
      catch {
        this.headersInvalid[pid] = true
      }
    },

    // ── Model 字段更新 ──
    updateModelField(pid: string, mid: string, field: string, value: any) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m)
        return

      if (field === 'thinkingLevel') {
        if (!value)
          delete m.thinkingLevel
        else m.thinkingLevel = value
      }
      else if (field === 'thinking') {
        m.thinking = !!value
        if (!value) {
          delete m.thinkingLevel
          delete m.thinkingBudgetTokens
        }
        else if (!m.thinkingLevel && m.thinkingBudgetTokens === undefined) {
          m.thinkingLevel = defaultThinkingLevelForType(d.type)
        }
      }
      else {
        m[field] = value
      }

      if (field === 'apiModel' && m._autoId === true) {
        const mKey = modelKey(m)
        m.id = deriveSemanticModelId(String(value || ''), d, this._collectUsedModelIds(pid, mKey))
      }

      if (field === 'thinking' || field === 'thinkingLevel')
        this._syncQsFromDefaults(pid, modelKey(m))
    },

    updateModelId(pid: string, mid: string, raw: string) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m)
        return
      m._autoId = false
      m.id = raw
    },

    normalizeModelId(pid: string, mid: string): boolean {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m)
        return false
      const source = (m.apiModel || '').trim()
      if (!source) {
        this.toast('Enter API Model first to derive a semantic ID', 'warn', 3000)
        return false
      }
      const prevId = (m.id || '').trim()
      const mKey = modelKey(m)
      const nextId = deriveSemanticModelId(source, d, this._collectUsedModelIds(pid, mKey))
      if (!nextId || nextId === prevId)
        return false
      if (prevId) {
        const nextAliases = normalizeAliases([...(m.aliases || []), prevId], nextId)
        if (nextAliases)
          m.aliases = nextAliases
        else
          delete m.aliases
      }
      m.id = nextId
      m._autoId = false
      return true
    },

    normalizeProviderModelIds(pid: string) {
      const d = this.ensureDraft(pid)
      let count = 0
      for (const m of d.models || []) {
        if (!isLegacyRandomModelId(m.id) || !m.apiModel?.trim())
          continue
        if (this.normalizeModelId(pid, modelKey(m)))
          count++
      }
      if (count > 0)
        this.toast(`Normalized ${count} model ${count === 1 ? 'ID' : 'IDs'} (old IDs kept as aliases) — Save to apply`, 'info', 4000)
      else
        this.toast('No legacy random model IDs to normalize', 'info', 2500)
    },

    removeModelAlias(pid: string, mid: string, alias: string) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m || !Array.isArray(m.aliases))
        return
      const next = m.aliases.filter((a: string) => a !== alias)
      if (next.length > 0)
        m.aliases = next
      else
        delete m.aliases
    },

    setThinkingMode(pid: string, mid: string, mode: 'level' | 'budget') {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m)
        return
      if (mode === 'level') {
        delete m.thinkingBudgetTokens
        if (!m.thinkingLevel)
          m.thinkingLevel = defaultThinkingLevelForType(d.type)
      }
      else {
        delete m.thinkingLevel
        if (m.thinkingBudgetTokens === undefined)
          m.thinkingBudgetTokens = d.type === 'gemini' ? -1 : 10000
      }
      this._syncQsFromDefaults(pid, modelKey(m))
    },

    /** 支持直接输入 200k / 1m / 128,000 或纯数字 */
    updateModelToken(pid: string, mid: string, field: 'contextTokenLimit' | 'maxOutputTokens' | 'thinkingBudgetTokens', raw: string) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m)
        return

      const parsed = parseTokenInput(raw)
      if (parsed === undefined) {
        delete m[field]
        if (field === 'contextTokenLimit')
          delete m.contextTokenLimitForMaxMode
      }
      else if (Number.isNaN(parsed)) {
        // 保留非法原始值供 validate 报错提示
        m[field] = raw.trim()
      }
      else {
        m[field] = parsed
        if (field === 'contextTokenLimit')
          m.contextTokenLimitForMaxMode = parsed
      }

      if (field === 'thinkingBudgetTokens')
        this._syncQsFromDefaults(pid, modelKey(m))
    },

    /** blur / Enter 时把 "200k" 规范化回显为标准整数 "200000" */
    normalizeTokenInputEl(pid: string, mid: string, field: 'contextTokenLimit' | 'maxOutputTokens' | 'thinkingBudgetTokens', el: HTMLInputElement | null) {
      this.touch(pid, `m:${mid}:${field}`)
      if (!el)
        return
      const parsed = parseTokenInput(el.value)
      if (parsed !== undefined && !Number.isNaN(parsed))
        el.value = String(parsed)
    },

    applyTokenPreset(pid: string, mid: string, field: 'contextTokenLimit' | 'maxOutputTokens', value: number) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m)
        return
      m[field] = value
      if (field === 'contextTokenLimit')
        m.contextTokenLimitForMaxMode = value
      if (field === 'maxOutputTokens' && m.noMaxTokens)
        m.noMaxTokens = false
      this.touch(pid, `m:${modelKey(m)}:${field}`)
    },

    // ── Provider / Model 增删改序与复制 ──
    addProvider() {
      const existingNames = new Set(this.providers.map((x: ProviderDraft) => (x.name || '').trim().toLowerCase()))
      let name = 'New Provider'
      let suffix = 2
      while (existingNames.has(name.toLowerCase())) {
        name = `New Provider ${suffix++}`
      }
      const p: ProviderDraft = {
        id: uid('provider'),
        name,
        type: 'anthropic',
        baseUrl: '',
        auth: { kind: 'apiKey', value: '' },
        models: [],
      }
      this.drafts[p.id] = p
      this.expanded[p.id] = true
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-field-key="p:${p.id}:name"]`) as HTMLInputElement | null
        el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        el?.focus()
        el?.select()
      })
    },

    duplicateProvider(pid: string) {
      const src = this.getDraft(pid)
      if (!src?.id)
        return
      const existingNames = new Set(this.providers.map((x: ProviderDraft) => (x.name || '').trim().toLowerCase()))
      const baseName = `${src.name || 'Provider'} Copy`
      let name = baseName
      let suffix = 2
      while (existingNames.has(name.toLowerCase())) {
        name = `${baseName} ${suffix++}`
      }
      const copy: ProviderDraft = clone(src)
      copy.id = uid('provider')
      copy.name = name
      const { usedIds, otherProviderIds } = this._collectUsedModelIds(copy.id)
      copy.models = (copy.models || []).map((m) => {
        const nextId = deriveSemanticModelId(m.apiModel || m.id, copy, { usedIds, otherProviderIds })
        if (nextId)
          usedIds.add(nextId)
        const nextModel: ModelDraft = {
          ...m,
          id: nextId,
          _rowKey: uid('row'),
          _autoId: false,
        }
        delete nextModel.aliases
        delete nextModel._savedId
        return nextModel
      })
      this.drafts[copy.id] = copy
      this.expanded[copy.id] = true
      this.toast(`Duplicated "${src.name || 'Provider'}" — edit and save when ready`, 'info')
    },

    addModel(pid: string, initial?: Partial<ModelDraft>, expand = true): ModelDraft {
      const d = this.ensureDraft(pid)
      const rowKey = uid('row')
      const initApiModel = (initial?.apiModel || '').trim()
      const initId = (initial?.id || '').trim()
      const derivedId = initId || (initApiModel ? deriveSemanticModelId(initApiModel, d, this._collectUsedModelIds(pid)) : '')
      const m: ModelDraft = {
        id: derivedId,
        apiModel: '',
        displayName: '',
        thinking: false,
        defaultOn: true,
        ...initial,
        ...(initId ? {} : { id: derivedId }),
        _rowKey: rowKey,
        _autoId: !initId,
      }
      if (!d.models)
        d.models = []
      d.models.push(m)
      if (expand) {
        if (!this.modelExpanded[pid])
          this.modelExpanded[pid] = {}
        this.modelExpanded[pid][rowKey] = true
      }
      return m
    },

    duplicateModel(pid: string, mid: string) {
      const d = this.ensureDraft(pid)
      const list = d.models || []
      const idx = list.findIndex((x: ModelDraft) => x._rowKey === mid || x.id === mid)
      if (idx < 0)
        return
      const copy = clone(list[idx])
      const rowKey = uid('row')
      copy._rowKey = rowKey
      copy._autoId = false
      delete copy._savedId
      delete copy.aliases
      copy.id = deriveSemanticModelId(copy.apiModel || copy.id, d, this._collectUsedModelIds(pid))
      copy.displayName = copy.displayName ? `${copy.displayName} (Copy)` : ''
      list.splice(idx + 1, 0, copy)
      if (!this.modelExpanded[pid])
        this.modelExpanded[pid] = {}
      this.modelExpanded[pid][rowKey] = true
    },

    moveModel(pid: string, mid: string, dir: number) {
      const d = this.ensureDraft(pid)
      const list = d.models || []
      const idx = list.findIndex((x: ModelDraft) => x._rowKey === mid || x.id === mid)
      const target = idx + dir
      if (idx < 0 || target < 0 || target >= list.length)
        return
      const tmp = list[idx]
      list[idx] = list[target]
      list[target] = tmp
    },

    toggleAllModels(pid: string) {
      const d = this.ensureDraft(pid)
      const list = d.models || []
      if (list.length === 0)
        return
      const anyOff = list.some((m: ModelDraft) => m.defaultOn !== true)
      for (const m of list)
        m.defaultOn = anyOff
    },

    allModelsEnabled(pid: string): boolean {
      const list = this.getDraft(pid).models || []
      return list.length > 0 && list.every((m: ModelDraft) => m.defaultOn === true)
    },

    deleteModel(pid: string, mid: string) {
      const d = this.ensureDraft(pid)
      const target = this._findModel(d, mid)
      const mKey = target ? modelKey(target) : mid
      d.models = (d.models || []).filter((x: ModelDraft) => x._rowKey !== mKey && x.id !== mid)
      if (this.modelExpanded[pid])
        delete this.modelExpanded[pid][mKey]
      if (this.modelMoreOpen[pid])
        delete this.modelMoreOpen[pid][mKey]
    },

    // ── QuickSwitch 联动与编辑 ──
    _syncQsFromDefaults(pid: string, mid: string) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m)
        return
      const pType = d.type
      const isOpenAI = pType === 'openai-chat' || pType === 'openai-responses'

      if (m.thinking && m.thinkingLevel) {
        if (!m.parameters)
          m.parameters = {}
        if (isOpenAI) {
          if (!Array.isArray(m.parameters.reasoning))
            m.parameters.reasoning = qsLevelsForType(pType)
        }
        else {
          if (m.parameters.thinking !== true)
            m.parameters.thinking = true
          if (!Array.isArray(m.parameters.effort))
            m.parameters.effort = qsLevelsForType(pType)
        }
      }
      else if (m.thinking && m.thinkingBudgetTokens !== undefined && m.thinkingBudgetTokens !== '' && !isOpenAI) {
        if (!m.parameters)
          m.parameters = {}
        if (m.parameters.thinking !== true)
          m.parameters.thinking = true
      }
    },

    setEditParam(pid: string, mid: string, key: string, value: any) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m)
        return
      if (!m.parameters)
        m.parameters = {}
      if (value === undefined || value === false)
        delete (m.parameters as any)[key]
      else
        (m.parameters as any)[key] = value
      if (Object.keys(m.parameters).length === 0)
        delete m.parameters
    },

    toggleEditParamArrayItem(pid: string, mid: string, key: string, item: string, checked: boolean) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m?.parameters)
        return
      const arr: string[] = (m.parameters as any)[key]
      if (!Array.isArray(arr))
        return
      if (checked && !arr.includes(item))
        arr.push(item)
      else if (!checked)
        (m.parameters as any)[key] = arr.filter((v: string) => v !== item)
    },

    removeEditParamArrayIndex(pid: string, mid: string, key: string, index: number) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m?.parameters)
        return
      const arr: any[] = (m.parameters as any)[key]
      if (!Array.isArray(arr))
        return
      arr.splice(index, 1)
    },

    addEditParamContextValue(pid: string, mid: string, raw: string) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m?.parameters || !Array.isArray(m.parameters.context))
        return
      const value = parseTokenInput(raw)
      if (!value || !Number.isFinite(value) || value <= 0)
        return
      if (!m.parameters.context.includes(value)) {
        m.parameters.context.push(value)
        m.parameters.context.sort((a: number, b: number) => a - b)
      }
    },

    // ── Provider 生命周期 (Reset / Move / Delete / Save) ──
    resetProvider(pid: string) {
      delete this.drafts[pid]
      delete this.headerRows[pid]
      delete this.headersInvalid[pid]
      delete this.touched[pid]
      delete this.submitted[pid]
      const base = this.baseProvider(pid)
      if (!base) {
        delete this.expanded[pid]
        delete this.modelExpanded[pid]
        delete this.advancedOpen[pid]
      }
    },

    moveProvider(pid: string, direction: number) {
      const list = [...(this.state?.providers || [])]
      const idx = list.findIndex((p: ProviderDraft) => p.id === pid)
      if (idx < 0)
        return
      const target = idx + direction
      if (target < 0 || target >= list.length)
        return
      const tmp = list[idx]
      list[idx] = list[target]
      list[target] = tmp
      this.post('saveProviders', { providers: list.map(p => stripProviderUiFields(p)) })
    },

    deleteProvider(pid: string) {
      const wasSaved = !!this.baseProvider(pid)
      delete this.drafts[pid]
      delete this.expanded[pid]
      delete this.modelExpanded[pid]
      delete this.advancedOpen[pid]
      delete this.headerRows[pid]
      delete this.headersInvalid[pid]
      delete this.touched[pid]
      delete this.submitted[pid]
      if (!wasSaved)
        return
      const remaining = (this.state?.providers || []).filter((p: ProviderDraft) => p.id !== pid)
      this.post('saveProviders', { providers: remaining.map((p: ProviderDraft) => stripProviderUiFields(p)) })
    },

    saveProvider(pid: string) {
      if (this.savingProviders[pid])
        return
      try {
        this.submitted[pid] = true
        const p = this.getProviderView(pid)
        // 兜底: 若存在已填 apiModel 但 id 为空的模型，先自动派生语义 ID
        for (const m of p.models || []) {
          if (!m.id?.trim() && m.apiModel?.trim()) {
            const d = this.ensureDraft(pid)
            const target = this._findModel(d, modelKey(m))
            if (target)
              target.id = deriveSemanticModelId(target.apiModel, d, this._collectUsedModelIds(pid, modelKey(target)))
          }
        }
        const latest = this.getProviderView(pid)
        const v = this.validate(pid)
        if (!v.ok) {
          const providerName = latest.name || 'Provider'
          const first = v.orderedErrors[0]
          const count = v.orderedErrors.length
          this.toast(
            count === 1
              ? `${providerName}: ${first.label} — ${first.message}`
              : `${providerName}: ${count} fields need attention (${first.label}: ${first.message})`,
            'error',
            5000,
          )
          // 展开包含错误的区域并平滑聚焦到首个错误输入框
          this.expanded[pid] = true
          if (first.scope === 'provider' && (first.field === 'proxyUrl' || first.field === 'headers'))
            this.advancedOpen[pid] = true
          for (const [mKey, me] of Object.entries(v.modelErrors) as [string, Record<string, string>][]) {
            if (!this.modelExpanded[pid])
              this.modelExpanded[pid] = {}
            this.modelExpanded[pid][mKey] = true
            if (me.id) {
              if (!this.modelMoreOpen[pid])
                this.modelMoreOpen[pid] = {}
              this.modelMoreOpen[pid][mKey] = true
            }
          }
          requestAnimationFrame(() => {
            const target = document.querySelector(`[data-field-key="${CSS.escape(first.domKey)}"]`) as HTMLElement | null
            if (target) {
              target.scrollIntoView({ behavior: 'smooth', block: 'center' })
              if ('focus' in target && typeof target.focus === 'function')
                target.focus()
            }
          })
          return
        }

        const prepared = clone(latest)
        // 若用户改了已保存模型的 id，自动把旧 id 收入 aliases 保障历史会话不断链
        for (const m of prepared.models || []) {
          const nextId = (m.id || '').trim()
          m.id = nextId
          if (m._savedId && m._savedId !== nextId) {
            const nextAliases = normalizeAliases([...(m.aliases || []), m._savedId], nextId)
            if (nextAliases)
              m.aliases = nextAliases
          }
        }
        const cleanSnapshot = stripProviderUiFields(prepared) as unknown as ProviderDraft
        const baseProviders: ProviderDraft[] = [...(this.state?.providers || [])]
        const idx = baseProviders.findIndex(x => x.id === pid)
        const nextProviders = idx >= 0
          ? baseProviders.map(x => x.id === pid ? cleanSnapshot : stripProviderUiFields(x))
          : [...baseProviders.map(x => stripProviderUiFields(x)), cleanSnapshot]
        const requestId = uid('save')
        this.saveSnapshots[requestId] = { targetIds: [pid], snapshots: { [pid]: cleanSnapshot } }
        this.savingProviders[pid] = true
        this.post('saveProviders', {
          requestId,
          targetIds: [pid],
          providers: nextProviders,
        })
      }
      catch (e) {
        this.toast(`Save error: ${e instanceof Error ? e.message : String(e)}`, 'error')
      }
    },

    saveActiveProvider() {
      if (this.webToolsOpen) {
        this.saveWebTools()
        return
      }
      // 优先保存当前焦点所在的 Provider
      const active = document.activeElement as HTMLElement | null
      const holder = active?.closest?.('[data-provider-id]') as HTMLElement | null
      const focusedPid = holder?.getAttribute('data-provider-id')
      if (focusedPid && this.isDirty(focusedPid)) {
        this.saveProvider(focusedPid)
        return
      }
      // 否则找唯一展开且有改动的 Provider
      const dirtyExpanded = this.providers
        .map((p: ProviderDraft) => p.id)
        .filter((id: string) => this.expanded[id] && this.isDirty(id))
      if (dirtyExpanded.length === 1) {
        this.saveProvider(dirtyExpanded[0])
        return
      }
      const anyDirty = this.providers.map((p: ProviderDraft) => p.id).filter((id: string) => this.isDirty(id))
      if (anyDirty.length === 1)
        this.saveProvider(anyDirty[0])
    },

    // ── Catalog Autocomplete & Refresh ──
    refreshCatalog() {
      if (this.catalogRefreshing)
        return
      this.catalogRefreshing = true
      this.post('refreshCatalog')
    },

    searchCatalog(pid: string, mid: string, query: string) {
      if (acTimer)
        clearTimeout(acTimer)
      const q = query.trim()
      if (q.length < 2 && !this.ac)
        return
      const providerType = this.getDraft(pid).type
      acTimer = setTimeout(() => {
        const reqId = ++this.acReqId
        const effectiveQuery = q.length >= 2 ? q : ''
        this.ac = { pid, mid, query: effectiveQuery, loading: true, results: [], selected: 0, reqId }
        this.post('searchCatalog', { query: effectiveQuery, providerType, requestId: reqId })
      }, 120)
    },

    toggleCatalog(pid: string, mid: string, inputEl: HTMLInputElement | null) {
      if (this.ac?.pid === pid && this.ac?.mid === mid) {
        this.ac = null
        return
      }
      const q = (inputEl?.value ?? '').trim()
      const providerType = this.getDraft(pid).type
      const reqId = ++this.acReqId
      this.ac = { pid, mid, query: q, loading: true, results: [], selected: 0, reqId }
      this.post('searchCatalog', { query: q, providerType, requestId: reqId })
      inputEl?.focus()
    },

    _applyCatalogToModel(d: ProviderDraft, m: ModelDraft, entry: CatalogItem, overwriteEmptyOnly = true) {
      if (!overwriteEmptyOnly || !m.displayName?.trim())
        m.displayName = entry.name
      if (!overwriteEmptyOnly || m.contextTokenLimit === undefined || m.contextTokenLimit === null || m.contextTokenLimit === '') {
        m.contextTokenLimit = entry.contextLimit
        m.contextTokenLimitForMaxMode = entry.contextLimit
      }
      if ((!overwriteEmptyOnly || m.maxOutputTokens === undefined || m.maxOutputTokens === null || m.maxOutputTokens === '') && entry.outputLimit)
        m.maxOutputTokens = entry.outputLimit
      if (!m.thinking && entry.reasoning) {
        m.thinking = true
        if (!m.thinkingLevel && m.thinkingBudgetTokens === undefined)
          m.thinkingLevel = defaultThinkingLevelForType(d.type)
      }
      if (m.supportsAgent === undefined)
        m.supportsAgent = entry.toolCall
      if (m.supportsImages === undefined)
        m.supportsImages = entry.hasImages
    },

    applyCatalogEntry(pid: string, mid: string, entry: CatalogItem) {
      const d = this.ensureDraft(pid)
      const m = this._findModel(d, mid)
      if (!m)
        return

      const mKey = modelKey(m)
      m.apiModel = entry.id
      if (m._autoId === true)
        m.id = deriveSemanticModelId(entry.id, d, this._collectUsedModelIds(pid, mKey))
      this._applyCatalogToModel(d, m, entry, true)
      this._syncQsFromDefaults(pid, mKey)
      this.ac = null

      // 直接精准同步该模型 API Model 输入框的值，不再依赖 document.activeElement
      const inputEl = document.querySelector(`[data-field-key="${CSS.escape(`m:${pid}:${mKey}:apiModel`)}"]`) as HTMLInputElement | null
      if (inputEl) {
        inputEl.value = m.apiModel
        inputEl.blur()
      }
    },

    acNavigate(dir: number) {
      if (!this.ac || !this.ac.results.length)
        return
      const next = Math.max(0, Math.min(this.ac.selected + dir, this.ac.results.length - 1))
      this.ac.selected = next
      requestAnimationFrame(() => {
        const active = document.querySelector('.autocomplete-list .autocomplete-item.selected') as HTMLElement | null
        active?.scrollIntoView({ block: 'nearest' })
      })
    },

    acSelect(pid: string, mid: string) {
      if (!this.ac || !this.ac.results.length)
        return
      const entry = this.ac.results[this.ac.selected]
      if (entry)
        this.applyCatalogEntry(pid, mid, entry)
    },

    acClose() {
      this.ac = null
    },

    // ── Remote Models (GET /v1/models): 筛选 + 多选批量导入 + Catalog 自动补全 ──
    fetchRemoteModels(pid: string) {
      if (this.remoteModels[pid]?.loading)
        return
      const draft = this.getDraft(pid)
      if (!draft.auth?.value?.trim()) {
        this.touch(pid, 'authValue')
        this.toast('Enter Auth Value first to fetch remote models', 'warn')
        const el = document.querySelector(`[data-field-key="${CSS.escape(`p:${pid}:authValue`)}"]`) as HTMLElement | null
        el?.focus()
        return
      }
      this.remoteModels = {
        ...this.remoteModels,
        [pid]: { loading: true, query: '', selected: {} },
      }
      this.post('fetchRemoteModels', { pid, draft: JSON.parse(JSON.stringify(draft)) })
    },

    dismissRemoteModels(pid: string) {
      const { [pid]: _, ...rest } = this.remoteModels
      this.remoteModels = rest
    },

    setRemoteQuery(pid: string, query: string) {
      if (!this.remoteModels[pid])
        return
      this.remoteModels[pid].query = query
    },

    filteredRemoteModels(pid: string): RemoteModelItem[] {
      const rm = this.remoteModels[pid]
      const list = rm?.models || []
      const q = (rm?.query || '').trim().toLowerCase()
      if (!q)
        return list
      return list.filter((item: RemoteModelItem) =>
        item.id.toLowerCase().includes(q)
        || (item.displayName || '').toLowerCase().includes(q)
        || (item.catalog?.name || '').toLowerCase().includes(q),
      )
    },

    isModelAlreadyAdded(pid: string, modelId: string): boolean {
      const models = this.getDraft(pid).models || []
      const lower = modelId.trim().toLowerCase()
      return models.some((m: ModelDraft) => (m.apiModel || '').trim().toLowerCase() === lower)
    },

    toggleRemoteSelect(pid: string, modelId: string) {
      const rm = this.remoteModels[pid]
      if (!rm || this.isModelAlreadyAdded(pid, modelId))
        return
      rm.selected = { ...rm.selected, [modelId]: !rm.selected[modelId] }
    },

    selectedRemoteCount(pid: string): number {
      const rm = this.remoteModels[pid]
      if (!rm?.selected)
        return 0
      return Object.entries(rm.selected).filter(([id, checked]) => checked && !this.isModelAlreadyAdded(pid, id)).length
    },

    selectAllVisibleRemote(pid: string) {
      const rm = this.remoteModels[pid]
      if (!rm)
        return
      const visible = this.filteredRemoteModels(pid).filter((item: RemoteModelItem) => !this.isModelAlreadyAdded(pid, item.id))
      if (visible.length === 0)
        return
      const allSelected = visible.every((item: RemoteModelItem) => !!rm.selected[item.id])
      const next = { ...rm.selected }
      for (const item of visible)
        next[item.id] = !allSelected
      rm.selected = next
    },

    _createModelFromRemote(pid: string, item: RemoteModelItem, expand: boolean): ModelDraft {
      const d = this.ensureDraft(pid)
      const m = this.addModel(pid, {
        apiModel: item.id,
        displayName: deriveDisplayName(item.id, item.displayName),
      }, expand)
      if (item.catalog) {
        this._applyCatalogToModel(d, m, item.catalog, false)
        this._syncQsFromDefaults(pid, modelKey(m))
      }
      return m
    },

    importRemoteModel(pid: string, item: RemoteModelItem) {
      if (this.isModelAlreadyAdded(pid, item.id)) {
        this.toast(`"${item.id}" is already in this provider`, 'info', 2500)
        return
      }
      const m = this._createModelFromRemote(pid, item, true)
      if (this.remoteModels[pid]?.selected?.[item.id])
        delete this.remoteModels[pid].selected[item.id]
      if (item.catalog) {
        this.toast(`Added ${m.displayName} (auto-filled from catalog)`, 'info', 2500)
      }
      else {
        // 未命中目录时自动聚焦到上下文限制，引导补全必填项
        requestAnimationFrame(() => {
          const el = document.querySelector(`[data-field-key="${CSS.escape(`m:${pid}:${modelKey(m)}:contextTokenLimit`)}"]`) as HTMLElement | null
          el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          el?.focus()
        })
      }
    },

    importSelectedRemoteModels(pid: string) {
      const rm = this.remoteModels[pid]
      if (!rm?.models)
        return
      const toImport = rm.models.filter((item: RemoteModelItem) => rm.selected[item.id] && !this.isModelAlreadyAdded(pid, item.id))
      if (toImport.length === 0)
        return
      let autoFilled = 0
      let needsLimits = 0
      const expandEach = toImport.length === 1
      for (const item of toImport) {
        const expand = expandEach || !item.catalog
        this._createModelFromRemote(pid, item, expand)
        if (item.catalog)
          autoFilled++
        else
          needsLimits++
      }
      rm.selected = {}
      const detail = needsLimits > 0
        ? `${autoFilled} auto-filled, ${needsLimits} need token limits`
        : `${autoFilled} auto-filled from catalog`
      this.toast(`Imported ${toImport.length} ${toImport.length === 1 ? 'model' : 'models'} (${detail})`, 'info', 4000)
    },

    // ── Web Tools 弹窗草稿隔离 ──
    openWebTools() {
      this.webTools = this.state?.webTools ? clone(this.state.webTools) : null
      this.webToolsOpen = true
    },

    closeWebTools() {
      this.webToolsOpen = false
      // 丢弃未保存草稿，防止下次打开残留脏值
      this.webTools = this.state?.webTools ? clone(this.state.webTools) : null
    },

    isSearchProviderEnabled(type: string): boolean {
      return this.webTools?.search?.providers?.find((p: any) => p.type === type)?.enabled ?? false
    },
    getSearchProviderKey(type: string): string {
      return this.webTools?.search?.providers?.find((p: any) => p.type === type)?.apiKey ?? ''
    },
    toggleSearchProvider(type: string, enabled: boolean) {
      if (!this.webTools?.search)
        return
      const p = this.webTools.search.providers.find((x: any) => x.type === type)
      if (p)
        p.enabled = enabled
    },
    setSearchProviderKey(type: string, key: string) {
      if (!this.webTools?.search)
        return
      const p = this.webTools.search.providers.find((x: any) => x.type === type)
      if (p)
        p.apiKey = key
    },
    getSearchProviderBaseUrl(type: string): string {
      return this.webTools?.search?.providers?.find((p: any) => p.type === type)?.baseUrl ?? ''
    },
    setSearchProviderBaseUrl(type: string, baseUrl: string) {
      if (!this.webTools?.search)
        return
      const p = this.webTools.search.providers.find((x: any) => x.type === type)
      if (p)
        p.baseUrl = baseUrl
    },
    setSearchOption(key: string, value: any) {
      if (this.webTools?.search)
        (this.webTools.search as any)[key] = value
    },
    setFetchProvider(provider: string) {
      if (this.webTools)
        this.webTools.fetch.provider = provider
    },
    setFetchKey(provider: string, key: string, value: string) {
      if (!this.webTools)
        return
      if (!this.webTools.fetch[provider])
        this.webTools.fetch[provider] = {}
      this.webTools.fetch[provider][key] = value
    },
    saveWebTools() {
      if (!this.webTools)
        return
      this.post('saveWebTools', { config: JSON.parse(JSON.stringify(this.webTools)) })
      this.webToolsOpen = false
      this.toast('Web tools config saved', 'info')
    },

    // ── 计数 & 格式化 ──
    modelCountLabel(pid: string): string {
      const models = this.getProviderView(pid).models || []
      const on = models.filter((m: ModelDraft) => m.defaultOn === true).length
      return `${on}/${models.length}`
    },

    fmtCtx(n: unknown): string {
      return formatTokenShort(n)
    },

    // ── 通信 ──
    post(type: string, payload?: any) {
      transport.post(type, payload)
    },
  }

  Alpine.store('app', store)

  // ── 全局快捷键: Cmd/Ctrl + S 保存，Escape 关闭弹窗 ──
  window.addEventListener('keydown', (ev: KeyboardEvent) => {
    const s = Alpine.store('app') as any
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault()
      s.saveActiveProvider()
    }
    else if (ev.key === 'Escape' && s.webToolsOpen) {
      ev.preventDefault()
      s.closeWebTools()
    }
  })

  transport.post('ready')
}
