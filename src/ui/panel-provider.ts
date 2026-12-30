/**
 * Cursor++ 侧边栏面板 — Server 控制 + Provider 配置
 *
 * 渲染策略:
 *   - Hono JSX 生成带 Alpine 指令的静态 HTML (extension host 侧, 一次性)
 *   - dist/webview.js (Alpine.js + store) 内联注入, 接管所有交互
 *   - 通过 postMessage 与 extension host 双向通信
 *
 * Provider 机制:
 *   - 数据源: ~/.ccursor/providers.json (通过 providersStore)
 *   - Alpine store 管理 drafts / expanded / autocomplete 等 UI 状态
 *   - 所有表单交互由 Alpine 响应式处理, 无 innerHTML 重写
 */
import type { ProviderEntry, ProviderType } from '../server/data/defaults'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as vscode from 'vscode'
import { bumpRefreshSignal } from '../server'
import { matchCatalogEntry, searchCatalog } from '../server/config/catalogStore'
import { updateProviders } from '../server/config/providersStore'
import { resetProviderInstanceCache } from '../server/handlers/llm/providerRuntime'
import { renderHtml } from './components/layout'
import { getState, onStateChange, refreshState } from './state'

let webviewJsCache: string | null = null
const RE_TRAILING_SLASH = /\/+$/
const RE_GEMINI_MODELS_PREFIX = /^models\//

const DEFAULT_FETCH_BASE_URLS: Record<ProviderType, string> = {
  'anthropic': 'https://api.anthropic.com',
  'openai-chat': 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  'gemini': 'https://generativelanguage.googleapis.com',
}

function buildRemoteModelsUrl(type: ProviderType, rawBaseUrl: string): string {
  const effective = (rawBaseUrl || '').trim() || DEFAULT_FETCH_BASE_URLS[type] || ''
  const base = effective.replace(RE_TRAILING_SLASH, '')
  if (type === 'anthropic')
    return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
  if (type === 'gemini')
    return base.endsWith('/v1beta') ? `${base}/models` : `${base}/v1beta/models`
  return `${base}/models`
}

function getWebviewJs(extensionPath: string): string {
  if (!webviewJsCache) {
    const raw = readFileSync(join(extensionPath, 'dist', 'webview.js'), 'utf-8')
    // 内联 <script> 安全转义: </script> 和 <!-- 会被 HTML 解析器截断
    webviewJsCache = raw.replaceAll('</script>', '<\\/script>').replaceAll('<!--', '<\\!--')
  }
  return webviewJsCache
}

export class PanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'cursor2plus.panel'

  private view?: vscode.WebviewView
  private context: vscode.ExtensionContext
  private disposeStateListener?: vscode.Disposable

  constructor(context: vscode.ExtensionContext) {
    this.context = context
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView
    webviewView.webview.options = { enableScripts: true }

    const webviewJs = getWebviewJs(this.context.extensionPath)

    // codicon 字体 — 引用 Cursor.app 内置的 codicon.ttf
    const cursorAppPath = vscode.Uri.file(join(this.context.extensionPath, '..', '..', 'out', 'media', 'codicon.ttf'))
    const codiconUri = webviewView.webview.asWebviewUri(cursorAppPath).toString()

    webviewView.webview.html = renderHtml(webviewJs, codiconUri)

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case 'ready':
          await refreshState()
          this.postState()
          break
        // 幂等: 按钮按当前显示状态给出目标值, 重复触发结果不变
        case 'setByokMode':
          await vscode.commands.executeCommand('cursor2plus.setByokMode', msg.mode === 1 ? 1 : 0, 'panel')
          break
        // 兼容旧 webview 消息 (翻转语义, 有防抖)
        case 'toggleByok':
          await vscode.commands.executeCommand('cursor2plus.toggleByok')
          break
        case 'toggleServer':
          await vscode.commands.executeCommand('cursor2plus.serverToggle')
          break
        case 'editRoutes':
          await vscode.commands.executeCommand('cursor2plus.editRoutes')
          break
        case 'editProvidersJson':
          await vscode.commands.executeCommand('cursor2plus.editProviders')
          break
        case 'toggleFileLog':
          await vscode.commands.executeCommand('cursor2plus.toggleFileLog')
          break
        case 'openLogFile':
          await vscode.commands.executeCommand('cursor2plus.openLogFile')
          break
        case 'searchCatalog': {
          const query = typeof msg.query === 'string' ? msg.query : ''
          const providerType = typeof msg.providerType === 'string' ? msg.providerType as ProviderType : undefined
          const results = searchCatalog(query, 30, providerType)
          this.view?.webview.postMessage({
            type: 'catalogResults',
            requestId: msg.requestId,
            results,
          })
          break
        }
        case 'fetchRemoteModels': {
          const pid = msg.pid as string
          console.log('[FETCH_MODELS] received', pid)
          const providers = getState().providers || []
          const draft = msg.draft as any
          const p = draft || providers.find((x: any) => x.id === pid)
          if (!p?.auth?.value?.trim()) {
            this.view?.webview.postMessage({ type: 'remoteModelsResult', pid, error: 'Auth value not set' })
            break
          }
          const pType = (p.type || 'anthropic') as ProviderType
          const url = buildRemoteModelsUrl(pType, p.baseUrl || '')
          if (!url || url === '/models') {
            this.view?.webview.postMessage({ type: 'remoteModelsResult', pid, error: 'Base URL not set' })
            break
          }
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
              this.view?.webview.postMessage({ type: 'remoteModelsResult', pid, error: `${resp.status} ${resp.statusText}${body ? `: ${body.slice(0, 180)}` : ''}` })
              break
            }
            const json = await resp.json() as any
            const raw = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : []
            const seenIds = new Set<string>()
            const models = raw.map((m: any) => {
              // OpenAI: m.id; Anthropic: m.id; Gemini: m.name (e.g. "models/gemini-2.5-flash")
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
            }).filter((m: any) => {
              if (!m.id || seenIds.has(m.id))
                return false
              seenIds.add(m.id)
              return true
            })
            models.sort((a: any, b: any) => (b.created || 0) - (a.created || 0) || a.id.localeCompare(b.id))
            this.view?.webview.postMessage({ type: 'remoteModelsResult', pid, models })
          }
          catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err)
            this.view?.webview.postMessage({ type: 'remoteModelsResult', pid, error: errMsg })
          }
          break
        }
        case 'saveWebTools': {
          try {
            const { updateWebTools } = await import('../server/config/searchConfigStore')
            await updateWebTools((draft) => {
              Object.assign(draft, msg.config)
            })
            await refreshState()
            this.postState()
          }
          catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err)
            this.view?.webview.postMessage({ type: 'toast', text: `Save search config failed: ${errMsg}`, level: 'error', duration: 6000 })
          }
          break
        }
        case 'saveProviders': {
          const next = msg.providers as ProviderEntry[]
          const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined
          const targetIds = Array.isArray(msg.targetIds) ? msg.targetIds : undefined
          try {
            await updateProviders((draft) => {
              draft.providers = next
            })
            resetProviderInstanceCache()
            bumpRefreshSignal()
            const state = await refreshState()
            this.postState()
            if (requestId) {
              this.view?.webview.postMessage({
                type: 'saveProvidersResult',
                requestId,
                targetIds,
                ok: true,
                state,
              })
            }
            else {
              this.view?.webview.postMessage({ type: 'toast', text: 'Providers saved.', level: 'info' })
            }
          }
          catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err)
            if (requestId) {
              this.view?.webview.postMessage({
                type: 'saveProvidersResult',
                requestId,
                targetIds,
                ok: false,
                error: errMsg,
              })
            }
            else {
              this.view?.webview.postMessage({ type: 'toast', text: `Save failed: ${errMsg}`, level: 'error', duration: 6000 })
            }
          }
          break
        }
      }
    })

    this.disposeStateListener?.dispose()
    this.disposeStateListener = onStateChange(() => this.postState())
    webviewView.onDidDispose(() => {
      this.disposeStateListener?.dispose()
      this.disposeStateListener = undefined
      this.view = undefined
    })
  }

  private postState() {
    if (!this.view)
      return
    const s = getState()
    this.view.webview.postMessage({ type: 'state', state: s })
  }
}
