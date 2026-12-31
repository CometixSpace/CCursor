import type { FastifyInstance } from 'fastify'
import cors from '@fastify/cors'
import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetCatalogCacheForTests, setCatalogForTests } from '../config/catalogStore'
import { registerPanelRoutes } from '../panel-routes'

describe('embedded panel HTTP routes & security isolation', () => {
  let server: FastifyInstance | null = null

  afterEach(async () => {
    resetCatalogCacheForTests()
    if (server) {
      await server.close()
      server = null
    }
  })

  async function createTestServer() {
    server = Fastify({ logger: false })
    // 复刻生产环境全局 CORS 注册，验证 /byok/panel* 是否彻底剥离 CORS 头
    await server.register(cors, { origin: true, maxAge: 600 })
    const applyByokMode = vi.fn(async (mode: 0 | 1) => ({ byokMode: mode, changed: true }))
    const bumpRefreshSignal = vi.fn()
    const pushPanelStateUpdate = vi.fn()
    const { panelToken } = registerPanelRoutes(server, {
      host: '127.0.0.1',
      port: 39831,
      applyByokMode,
      bumpRefreshSignal,
      pushPanelStateUpdate,
    })
    await server.ready()
    return { server, panelToken, applyByokMode, bumpRefreshSignal, pushPanelStateUpdate }
  }

  it('serves /byok/panel with frame-ancestors CSP and strips CORS headers', async () => {
    const { server: srv } = await createTestServer()
    const res = await srv.inject({
      method: 'GET',
      url: '/byok/panel',
      headers: { origin: 'https://evil.example' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/html')
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
    expect(res.headers['content-security-policy']).toContain('frame-ancestors')
    expect(res.headers['content-security-policy']).toContain('cursor-file:')
    expect(res.body).toContain('embed-settings')
    expect(res.body).toContain('__BYOK_PANEL_BOOT__')
  })

  it('rejects unauthenticated, wrong-token, and cross-site API requests with 403', async () => {
    const { server: srv, panelToken } = await createTestServer()

    const noToken = await srv.inject({ method: 'GET', url: '/byok/panel/api/state' })
    expect(noToken.statusCode).toBe(403)
    expect(noToken.headers['access-control-allow-origin']).toBeUndefined()

    const badToken = await srv.inject({
      method: 'GET',
      url: '/byok/panel/api/state',
      headers: { 'x-byok-panel-token': '0'.repeat(64) },
    })
    expect(badToken.statusCode).toBe(403)

    const crossSite = await srv.inject({
      method: 'GET',
      url: '/byok/panel/api/state',
      headers: {
        'x-byok-panel-token': panelToken,
        'sec-fetch-site': 'cross-site',
      },
    })
    expect(crossSite.statusCode).toBe(403)

    const badOrigin = await srv.inject({
      method: 'GET',
      url: '/byok/panel/api/state',
      headers: {
        'x-byok-panel-token': panelToken,
        'origin': 'https://evil.example',
      },
    })
    expect(badOrigin.statusCode).toBe(403)
  })

  it('handles authenticated same-origin state, catalog, and mode endpoints', async () => {
    setCatalogForTests([
      {
        providerKey: 'anthropic',
        providerName: 'Anthropic',
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        contextLimit: 200_000,
        outputLimit: 64_000,
        reasoning: true,
        toolCall: true,
        hasImages: true,
        releaseDate: '2025-09-29',
      },
    ])

    const { server: srv, panelToken, applyByokMode, pushPanelStateUpdate } = await createTestServer()

    const stateRes = await srv.inject({
      method: 'GET',
      url: '/byok/panel/api/state',
      headers: {
        'x-byok-panel-token': panelToken,
        'sec-fetch-site': 'same-origin',
        'origin': 'http://127.0.0.1:39831',
      },
    })
    expect(stateRes.statusCode).toBe(200)
    expect(stateRes.headers['access-control-allow-origin']).toBeUndefined()
    const stateBody = stateRes.json()
    expect(stateBody.ok).toBe(true)
    expect(Array.isArray(stateBody.state.providers)).toBe(true)
    expect(stateBody.state.providersFilePath).toBeTruthy()
    expect(stateBody.state.catalog).toMatchObject({
      available: true,
      providerCount: 1,
      modelCount: 1,
    })

    const unauthRefresh = await srv.inject({
      method: 'POST',
      url: '/byok/panel/api/catalog/refresh',
    })
    expect(unauthRefresh.statusCode).toBe(403)
    expect(unauthRefresh.headers['access-control-allow-origin']).toBeUndefined()

    const crossSiteRefresh = await srv.inject({
      method: 'POST',
      url: '/byok/panel/api/catalog/refresh',
      headers: {
        'x-byok-panel-token': panelToken,
        'sec-fetch-site': 'cross-site',
      },
    })
    expect(crossSiteRefresh.statusCode).toBe(403)

    const catRes = await srv.inject({
      method: 'GET',
      url: '/byok/panel/api/catalog?q=claude&providerType=anthropic',
      headers: { 'x-byok-panel-token': panelToken, 'sec-fetch-site': 'same-origin' },
    })
    expect(catRes.statusCode).toBe(200)
    expect(catRes.json().results[0]?.id).toBe('claude-sonnet-4-5')

    const modeRes = await srv.inject({
      method: 'POST',
      url: '/byok/panel/api/mode',
      headers: { 'x-byok-panel-token': panelToken, 'sec-fetch-site': 'same-origin' },
      payload: { mode: 0 },
    })
    expect(modeRes.statusCode).toBe(200)
    expect(applyByokMode).toHaveBeenCalledWith(0, 'panel:settings')
    expect(pushPanelStateUpdate).toHaveBeenCalled()
  })
})
