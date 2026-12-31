/**
 * Embedded Panel HTTP Routes — 为 Agent Window (Molten / Glass) 设置页提供与
 * Editor 侧边栏 100% 一致的配置 UI 与本地配置 API。
 *
 * 安全隔离 (防止本机其他网页通过全局 CORS 窃取明文 API Key 或篡改 providers.json):
 *   1. /byok/panel 及 /byok/panel/* 响应强制剥离 Access-Control-Allow-Origin, 阻断跨域读取;
 *   2. GET /byok/panel 返回 Content-Security-Policy: frame-ancestors cursor-file: vscode-file:
 *      http://127.0.0.1:* http://localhost:*, 禁止外部网页 iframe 嵌套;
 *   3. 每次 server 启动生成 32 字节随机 panelToken, 仅内联写入 /byok/panel HTML,
 *      所有 /byok/panel/api/* 必须携带匹配请求头 x-byok-panel-token 且拒绝 cross-site 请求。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ByokMode, ProviderEntry, ProviderType } from './data/defaults'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { version as EXTENSION_VERSION } from '../../package.json'
import { renderHtml } from '../ui/components/layout'
import { fetchRemoteModelsForProvider } from '../ui/remote-models'
import { getCatalogMeta, refreshCatalogFromRemote, searchCatalog } from './config/catalogStore'
import { getProvidersFilePath } from './config/paths'
import { loadProviders, mergeProvidersByTargetIds, updateProviders } from './config/providersStore'
import { getByokMode } from './config/routesStore'
import { getWebTools, updateWebTools } from './config/searchConfigStore'
import { resetProviderInstanceCache } from './handlers/llm/providerRuntime'
import { getRoutesFilePath } from './routes'

export interface PanelRouteDeps {
  host: string
  port: number
  extensionPath?: string
  applyByokMode: (mode: ByokMode, source: string) => Promise<{ byokMode: ByokMode, changed: boolean }>
  bumpRefreshSignal: () => void
  pushPanelStateUpdate: () => void
}

let cachedWebviewJs: string | null = null

function loadWebviewJs(extensionPath?: string): string | null {
  if (cachedWebviewJs)
    return cachedWebviewJs
  const candidates = [
    extensionPath ? join(extensionPath, 'dist', 'webview.js') : '',
    join(__dirname, 'webview.js'),
    join(__dirname, '..', 'dist', 'webview.js'),
    join(__dirname, '..', '..', 'dist', 'webview.js'),
  ].filter(Boolean)

  for (const p of candidates) {
    if (existsSync(p)) {
      const raw = readFileSync(p, 'utf-8')
      cachedWebviewJs = raw.replaceAll('</script>', '<\\/script>').replaceAll('<!--', '<\\!--')
      return cachedWebviewJs
    }
  }
  return null
}

function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length)
    return false
  return timingSafeEqual(ba, bb)
}

function buildPanelState(host: string, port: number) {
  return {
    server: 'local' as const,
    serverIssue: null,
    serverIssueDetail: '',
    host,
    port,
    byokMode: getByokMode(),
    providers: loadProviders().providers,
    webTools: getWebTools(),
    catalog: getCatalogMeta(),
    version: EXTENSION_VERSION,
    fileLogEnabled: false,
    logFilePath: '',
    routesFilePath: getRoutesFilePath(),
    providersFilePath: getProvidersFilePath(),
  }
}

export function registerPanelRoutes(server: FastifyInstance<any, any, any, any>, deps: PanelRouteDeps): { panelToken: string } {
  const panelToken = randomBytes(32).toString('hex')
  const allowedOrigins = new Set([
    `http://${deps.host}:${deps.port}`,
    `http://127.0.0.1:${deps.port}`,
    `http://localhost:${deps.port}`,
  ])

  // 剥离全局 @fastify/cors 注入的 CORS 响应头, 确保外部网页不可跨域读取 /byok/panel*
  server.addHook('onSend', (req, reply, payload, done) => {
    if (req.url === '/byok/panel' || req.url.startsWith('/byok/panel?') || req.url.startsWith('/byok/panel/')) {
      reply.removeHeader('access-control-allow-origin')
      reply.removeHeader('access-control-allow-credentials')
      reply.removeHeader('access-control-allow-headers')
      reply.removeHeader('access-control-allow-methods')
    }
    done(null, payload)
  })

  const verifyPanelApi = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase()
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      reply.code(403).send({ error: 'Cross-site request forbidden' })
      return false
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : ''
    if (origin && !allowedOrigins.has(origin)) {
      reply.code(403).send({ error: 'Origin not allowed' })
      return false
    }
    const token = typeof req.headers['x-byok-panel-token'] === 'string' ? req.headers['x-byok-panel-token'] : ''
    if (!token || !tokensEqual(token, panelToken)) {
      reply.code(403).send({ error: 'Invalid panel token' })
      return false
    }
    return true
  }

  // ── 托管同源配置页面 HTML ──
  server.get('/byok/panel', async (_req, reply) => {
    const webviewJs = loadWebviewJs(deps.extensionPath)
    if (!webviewJs) {
      reply.code(503).type('text/plain; charset=utf-8').send('Cursor++ webview bundle unavailable')
      return
    }
    const html = renderHtml(webviewJs, undefined, {
      embedMode: 'settings',
      panelToken,
    })
    reply
      .code(200)
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', 'frame-ancestors cursor-file: vscode-file: http://127.0.0.1:* http://localhost:*')
      .type('text/html; charset=utf-8')
      .send(html)
  })

  // ── Panel JSON APIs (仅允许同源 + token) ──
  server.get('/byok/panel/api/state', async (req, reply) => {
    if (!verifyPanelApi(req, reply))
      return
    return { ok: true, state: buildPanelState(deps.host, deps.port) }
  })

  server.post('/byok/panel/api/mode', async (req, reply) => {
    if (!verifyPanelApi(req, reply))
      return
    const body = (req.body ?? {}) as { mode?: unknown }
    const target: ByokMode = body.mode === 1 ? 1 : 0
    await deps.applyByokMode(target, 'panel:settings')
    deps.pushPanelStateUpdate()
    return { ok: true, state: buildPanelState(deps.host, deps.port) }
  })

  server.post('/byok/panel/api/providers', async (req, reply) => {
    if (!verifyPanelApi(req, reply))
      return
    const body = (req.body ?? {}) as { providers?: ProviderEntry[], requestId?: string, targetIds?: string[] }
    if (!Array.isArray(body.providers)) {
      reply.code(400)
      return { ok: false, error: 'providers array is required' }
    }
    try {
      await updateProviders((draft) => {
        draft.providers = mergeProvidersByTargetIds(draft.providers, body.providers!, body.targetIds)
      })
      resetProviderInstanceCache()
      deps.bumpRefreshSignal()
      deps.pushPanelStateUpdate()
      return {
        ok: true,
        requestId: body.requestId,
        targetIds: body.targetIds,
        state: buildPanelState(deps.host, deps.port),
      }
    }
    catch (err) {
      return {
        ok: false,
        requestId: body.requestId,
        targetIds: body.targetIds,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  })

  server.post('/byok/panel/api/web-tools', async (req, reply) => {
    if (!verifyPanelApi(req, reply))
      return
    const body = (req.body ?? {}) as { config?: Record<string, unknown> }
    if (!body.config || typeof body.config !== 'object') {
      reply.code(400)
      return { ok: false, error: 'config object is required' }
    }
    try {
      await updateWebTools((draft) => {
        Object.assign(draft, body.config)
      })
      deps.pushPanelStateUpdate()
      return { ok: true, state: buildPanelState(deps.host, deps.port) }
    }
    catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  server.get('/byok/panel/api/catalog', async (req, reply) => {
    if (!verifyPanelApi(req, reply))
      return
    const q = req.query as { q?: string, providerType?: string }
    const query = typeof q?.q === 'string' ? q.q : ''
    const providerType = typeof q?.providerType === 'string' ? q.providerType as ProviderType : undefined
    return { results: searchCatalog(query, 30, providerType) }
  })

  server.post('/byok/panel/api/catalog/refresh', async (req, reply) => {
    if (!verifyPanelApi(req, reply))
      return
    const outcome = await refreshCatalogFromRemote()
    if (outcome.ok)
      deps.pushPanelStateUpdate()
    return {
      ...outcome,
      state: buildPanelState(deps.host, deps.port),
    }
  })

  server.post('/byok/panel/api/remote-models', async (req, reply) => {
    if (!verifyPanelApi(req, reply))
      return
    const body = (req.body ?? {}) as { pid?: string, draft?: any }
    const pid = typeof body.pid === 'string' ? body.pid : ''
    const p = body.draft || loadProviders().providers.find(x => x.id === pid)
    const outcome = await fetchRemoteModelsForProvider(p)
    if (!outcome.ok)
      return { pid, error: outcome.error }
    return { pid, models: outcome.models }
  })

  return { panelToken }
}
