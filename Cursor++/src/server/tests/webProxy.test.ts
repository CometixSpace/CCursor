import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_WEB_TOOLS } from '../data/defaults'

// 每个用例独立加载配置和连接池, 不读写 ~/.ccursor
let dir: string
vi.mock('../config/paths', () => ({ getWebToolsFilePath: () => join(dir, 'web-tools.json') }))

const proxied = vi.fn<typeof fetch>(async () => new Response('{}'))
const createProxiedFetch = vi.fn(() => {
  const request: typeof fetch = (input, init) => proxied(input, init)
  return Object.assign(request, { close: vi.fn(async () => {}) })
})
vi.mock('../handlers/llm/proxyFetch', () => ({ createProxiedFetch }))

const PROXY = 'http://127.0.0.1:7890'

async function loadWeb() {
  const { getWebTools } = await import('../config/searchConfigStore')
  const { performWebFetch, performWebSearch } = await import('../handlers/agent/web')
  return { cfg: getWebTools(), performWebFetch, performWebSearch }
}

beforeEach(() => {
  vi.resetModules()
  dir = mkdtempSync(join(tmpdir(), 'web-proxy-'))
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('web-tools.json', () => {
  it('旧配置缺少 proxyUrl 时直连, 读写均去掉首尾空白', async () => {
    const path = join(dir, 'web-tools.json')
    const { loadWebTools, updateWebTools } = await import('../config/searchConfigStore')
    writeFileSync(path, JSON.stringify({ search: { maxResults: 5 } }))
    expect(loadWebTools()).toMatchObject({ proxyUrl: '', search: { maxResults: 5 } })

    await updateWebTools((draft) => {
      draft.proxyUrl = `  ${PROXY}  `
    })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ proxyUrl: PROXY, search: { maxResults: 5 } })
    writeFileSync(path, JSON.stringify({ proxyUrl: `  ${PROXY}  ` }))
    await updateWebTools((draft) => {
      expect(draft.proxyUrl).toBe(PROXY)
      draft.proxyUrl = '  '
    })
    expect(loadWebTools().proxyUrl).toBe('')
  })

  it('与 installer 默认值一致', async () => {
    const installer = await import(new URL('../../../../installer/src/defaults.js', import.meta.url).href)
    expect(installer.DEFAULT_WEB_TOOLS).toEqual(DEFAULT_WEB_TOOLS)
  })
})

describe('共用代理', () => {
  it('六个搜索引擎和三种抓取方式共用同一代理连接池', async () => {
    const { cfg, performWebFetch, performWebSearch } = await loadWeb()
    cfg.proxyUrl = PROXY
    cfg.search.parallel = true
    cfg.search.providers = cfg.search.providers.map(p => ({ ...p, enabled: true, apiKey: 'k' }))
    await performWebSearch('q')
    for (const provider of ['builtin', 'jina', 'firecrawl'] as const) {
      cfg.fetch.provider = provider
      await performWebFetch(`https://example.com/${provider}`)
    }

    expect(createProxiedFetch).toHaveBeenCalledExactlyOnceWith(PROXY)
    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(proxied.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
      'html.duckduckgo.com',
      'api.exa.ai',
      'api.tavily.com',
      'api.search.brave.com',
      's.jina.ai',
      'api.firecrawl.dev',
      'example.com',
      'r.jina.ai',
      'api.firecrawl.dev',
    ])
  })

  it('搜索失败回退 DDG 仍走原代理', async () => {
    const { cfg, performWebSearch } = await loadWeb()
    cfg.proxyUrl = 'https://proxy.example'
    cfg.search.providers = [{ id: 'exa', type: 'exa', enabled: true, apiKey: 'k' }]
    proxied.mockResolvedValueOnce(new Response('', { status: 503 }))
    await performWebSearch('q')
    expect(createProxiedFetch).toHaveBeenCalledExactlyOnceWith(cfg.proxyUrl)
    expect(proxied.mock.calls[1][0]).toBe('https://html.duckduckgo.com/html/?q=q')
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('切换到第 5 个代理时关闭最早的连接池', async () => {
    const { cfg, performWebSearch } = await loadWeb()
    cfg.search.providers = []
    for (let i = 0; i < 5; i++) {
      cfg.proxyUrl = `http://proxy${i}.example`
      await performWebSearch('q')
    }
    expect(createProxiedFetch).toHaveBeenCalledTimes(5)
    expect(createProxiedFetch.mock.results[0].value.close).toHaveBeenCalledOnce()
    expect(createProxiedFetch.mock.results[1].value.close).not.toHaveBeenCalled()
  })

  it.each(['socks5://user:secret@proxy.example', 'http://', '127.0.0.1:7890'])('无效代理 %s 报错, 不回退直连', async (proxyUrl) => {
    const { cfg, performWebFetch, performWebSearch } = await loadWeb()
    cfg.proxyUrl = proxyUrl
    const message = 'Invalid Web Tools proxyUrl: expected an http:// or https:// URL'
    await expect(performWebSearch('q')).rejects.toThrow(new Error(message))
    await expect(performWebFetch('https://example.com/')).rejects.toThrow(new Error(message))
    expect(createProxiedFetch).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('留空时搜索和抓取都用全局 fetch', async () => {
    const { performWebFetch, performWebSearch } = await loadWeb()
    await performWebSearch('q')
    await performWebFetch('https://example.com/')
    expect(globalThis.fetch).toHaveBeenCalledTimes(2)
    expect(createProxiedFetch).not.toHaveBeenCalled()
  })
})
