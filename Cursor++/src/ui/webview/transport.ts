/**
 * Webview 通信适配器 — 同时支持两种宿主环境:
 *   1. Editor Window 侧边栏 (VS Code Webview): 走原生 acquireVsCodeApi().postMessage
 *   2. Agent Window 设置页 (同源 iframe /byok/panel): 走 /byok/panel/api/* + /byok/events SSE
 *
 * 两种模式对 app.ts 暴露完全一致的 post(type, payload) / onMessage 语义，
 * 并统一监听来自 Agent Window 宿主的 byok-theme 变量同步消息。
 */

declare function acquireVsCodeApi(): { postMessage: (msg: any) => void, getState: () => any, setState: (s: any) => void }

interface PanelBootConfig {
  embed?: boolean
  token?: string
}

export interface PanelTransport {
  isEmbedded: boolean
  post: (type: string, payload?: Record<string, any>) => void
}

function applyThemeVars(vars: Record<string, string> | undefined): void {
  if (!vars || typeof vars !== 'object')
    return
  const rootStyle = document.documentElement?.style
  if (!rootStyle)
    return
  for (const [key, value] of Object.entries(vars)) {
    if (key.startsWith('--') && typeof value === 'string' && value.trim())
      rootStyle.setProperty(key, value)
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  }
  catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  }
  catch {
    return false
  }
}

export function createPanelTransport(onMessage: (msg: any) => void): PanelTransport {
  const hasVscodeApi = typeof acquireVsCodeApi === 'function'
  if (hasVscodeApi) {
    const vscode = acquireVsCodeApi()
    window.addEventListener('message', (ev: MessageEvent) => {
      onMessage(ev.data)
    })
    return {
      isEmbedded: false,
      post(type: string, payload?: Record<string, any>) {
        // 统一深脱壳 Alpine Proxy，确保 MessagePort structuredClone 永不抛出 DataCloneError
        const msg = payload ? JSON.parse(JSON.stringify({ type, ...payload })) : { type }
        vscode.postMessage(msg)
      },
    }
  }

  // ── Embedded HTTP Mode (Agent Window Settings iframe) ──
  const boot = ((globalThis as any).__BYOK_PANEL_BOOT__ || {}) as PanelBootConfig
  const token = typeof boot.token === 'string' ? boot.token : ''
  let latestState: any = null
  let sseRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let lastReportedHeight = 0
  let heightRaf = 0

  const reportHeight = () => {
    if (heightRaf)
      return
    heightRaf = requestAnimationFrame(() => {
      heightRaf = 0
      const root = document.querySelector('.panel-root') as HTMLElement | null
      if (!root)
        return
      const cs = getComputedStyle(document.body)
      const padY = (Number.parseFloat(cs.paddingTop) || 0) + (Number.parseFloat(cs.paddingBottom) || 0)
      const h = Math.ceil(root.getBoundingClientRect().height + padY)
      if (h > 0 && Math.abs(h - lastReportedHeight) >= 2) {
        lastReportedHeight = h
        try {
          window.parent?.postMessage({ type: 'byok-panel-height', height: h }, '*')
        }
        catch { /* noop */ }
      }
    })
  }

  const startHeightObserver = () => {
    const root = document.querySelector('.panel-root') as HTMLElement | null
    if (!root)
      return
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => reportHeight())
      ro.observe(root)
    }
    if (typeof MutationObserver === 'function') {
      const mo = new MutationObserver(() => reportHeight())
      mo.observe(root, { childList: true, subtree: true, attributes: true })
    }
    reportHeight()
  }

  if (document.readyState === 'loading')
    window.addEventListener('DOMContentLoaded', startHeightObserver, { once: true })
  else
    queueMicrotask(startHeightObserver)

  const apiFetch = async (url: string, init?: RequestInit) => {
    const headers: Record<string, string> = {
      'x-byok-panel-token': token,
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
    }
    const resp = await fetch(url, { ...init, headers, credentials: 'same-origin' })
    const data = await resp.json().catch(() => ({}))
    if (!resp.ok)
      throw new Error(data?.error || `HTTP ${resp.status}`)
    return data
  }

  const refreshState = async () => {
    try {
      const data = await apiFetch('/byok/panel/api/state')
      if (data?.state) {
        latestState = data.state
        onMessage({ type: 'state', state: data.state })
      }
    }
    catch (err) {
      onMessage({
        type: 'toast',
        text: `Failed to load state: ${err instanceof Error ? err.message : String(err)}`,
        level: 'error',
        duration: 5000,
      })
    }
  }

  const scheduleStateRefresh = () => {
    if (sseRefreshTimer)
      clearTimeout(sseRefreshTimer)
    sseRefreshTimer = setTimeout(() => {
      sseRefreshTimer = null
      void refreshState()
    }, 120)
  }

  // 订阅同源 SSE，确保 Editor 侧边栏或外部编辑 JSON 后设置页实时刷新
  if (typeof EventSource === 'function') {
    try {
      const es = new EventSource('/byok/events')
      es.addEventListener('panel-state', scheduleStateRefresh)
      es.addEventListener('routes', scheduleStateRefresh)
    }
    catch { /* noop */ }
  }

  // 接收来自宿主窗口 (Molten / Glass) 的主题变量与可视视口位置同步
  window.addEventListener('message', (ev: MessageEvent) => {
    const data = ev.data
    if (data?.type === 'byok-theme') {
      applyThemeVars(data.vars)
    }
    else if (data?.type === 'byok-viewport') {
      const rootStyle = document.documentElement?.style
      if (!rootStyle)
        return
      if (typeof data.top === 'number' && Number.isFinite(data.top))
        rootStyle.setProperty('--byok-vp-top', `${Math.max(0, Math.round(data.top))}px`)
      if (typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0)
        rootStyle.setProperty('--byok-vp-height', `${Math.round(data.height)}px`)
    }
  })
  try {
    window.parent?.postMessage({ type: 'byok-panel-ready' }, '*')
  }
  catch { /* noop */ }

  return {
    isEmbedded: true,
    post(type: string, payload?: Record<string, any>) {
      switch (type) {
        case 'ready':
          void refreshState()
          break

        case 'setByokMode':
          void apiFetch('/byok/panel/api/mode', {
            method: 'POST',
            body: JSON.stringify({ mode: payload?.mode === 1 ? 1 : 0 }),
          }).then((data) => {
            if (data?.state) {
              latestState = data.state
              onMessage({ type: 'state', state: data.state })
            }
          }).catch((err) => {
            onMessage({ type: 'toast', text: `Switch mode failed: ${err instanceof Error ? err.message : String(err)}`, level: 'error' })
          })
          break

        case 'saveProviders':
          void apiFetch('/byok/panel/api/providers', {
            method: 'POST',
            body: JSON.stringify({
              providers: payload?.providers,
              requestId: payload?.requestId,
              targetIds: payload?.targetIds,
            }),
          }).then((data) => {
            if (data?.state)
              latestState = data.state
            if (payload?.requestId) {
              onMessage({
                type: 'saveProvidersResult',
                requestId: payload.requestId,
                targetIds: payload.targetIds,
                ok: !!data?.ok,
                error: data?.error,
                state: data?.state,
              })
            }
            else if (data?.state) {
              onMessage({ type: 'state', state: data.state })
              onMessage({ type: 'toast', text: 'Providers saved', level: 'info', duration: 2500 })
            }
          }).catch((err) => {
            const msg = err instanceof Error ? err.message : String(err)
            if (payload?.requestId) {
              onMessage({
                type: 'saveProvidersResult',
                requestId: payload.requestId,
                targetIds: payload.targetIds,
                ok: false,
                error: msg,
              })
            }
            else {
              onMessage({ type: 'toast', text: `Save failed: ${msg}`, level: 'error', duration: 6000 })
            }
          })
          break

        case 'saveWebTools':
          void apiFetch('/byok/panel/api/web-tools', {
            method: 'POST',
            body: JSON.stringify({ config: payload?.config }),
          }).then((data) => {
            if (data?.state) {
              latestState = data.state
              onMessage({ type: 'state', state: data.state })
            }
          }).catch((err) => {
            onMessage({ type: 'toast', text: `Save search config failed: ${err instanceof Error ? err.message : String(err)}`, level: 'error', duration: 6000 })
          })
          break

        case 'searchCatalog': {
          const qs = new URLSearchParams()
          if (typeof payload?.query === 'string')
            qs.set('q', payload.query)
          if (typeof payload?.providerType === 'string')
            qs.set('providerType', payload.providerType)
          void apiFetch(`/byok/panel/api/catalog?${qs.toString()}`).then((data) => {
            onMessage({
              type: 'catalogResults',
              requestId: payload?.requestId,
              results: data?.results || [],
            })
          }).catch(() => {
            onMessage({ type: 'catalogResults', requestId: payload?.requestId, results: [] })
          })
          break
        }

        case 'refreshCatalog':
          void apiFetch('/byok/panel/api/catalog/refresh', {
            method: 'POST',
          }).then((data) => {
            if (data?.state)
              latestState = data.state
            onMessage({
              type: 'refreshCatalogResult',
              ...data,
            })
          }).catch((err) => {
            onMessage({
              type: 'refreshCatalogResult',
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          })
          break

        case 'fetchRemoteModels':
          void apiFetch('/byok/panel/api/remote-models', {
            method: 'POST',
            body: JSON.stringify({ pid: payload?.pid, draft: payload?.draft }),
          }).then((data) => {
            onMessage({
              type: 'remoteModelsResult',
              pid: payload?.pid,
              models: data?.models,
              error: data?.error,
            })
          }).catch((err) => {
            onMessage({
              type: 'remoteModelsResult',
              pid: payload?.pid,
              error: err instanceof Error ? err.message : String(err),
            })
          })
          break

        case 'editRoutes':
        case 'editProvidersJson': {
          const path = type === 'editRoutes'
            ? (latestState?.routesFilePath || '~/.ccursor/routes.json')
            : (latestState?.providersFilePath || '~/.ccursor/providers.json')
          void copyText(path).then((copied) => {
            onMessage({
              type: 'toast',
              text: copied ? `Copied path: ${path}` : `Config file: ${path}`,
              level: 'info',
              duration: 3500,
            })
          })
          break
        }
      }
    },
  }
}
