import type { SearchProviderEntry } from '../data/defaults'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_WEB_TOOLS } from '../data/defaults'
import { performWebSearch } from '../handlers/agent/web'

const query = 'C++ & 搜索'
const url = 'https://example.com/1'
const longText = 'x'.repeat(1001)

function search(type: SearchProviderEntry['type'], options: Pick<SearchProviderEntry, 'apiKey' | 'baseUrl'>) {
  return performWebSearch(query, {
    providers: [{ id: type, type, enabled: true, ...options }],
    parallel: false,
    maxResults: 2,
  })
}

describe('搜索引擎', () => {
  const request = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubGlobal('fetch', request.mockReset())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('从 Serper 的 organic 取 link 和 snippet', async () => {
    request.mockResolvedValue(Response.json({ organic: [{ title: 'S', link: url, snippet: longText }, { title: 'no link' }] }))
    const refs = await search('serper', { apiKey: 'key' })
    expect(request).toHaveBeenCalledWith('https://google.serper.dev/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-KEY': 'key' },
      body: JSON.stringify({ q: query, num: 2 }),
      signal: expect.any(AbortSignal),
    })
    expect(refs).toEqual([{ title: 'S', url, chunk: longText.slice(0, 1000) }])
  })

  it('从 Bocha 优先取 summary, 缺省回退 snippet', async () => {
    const value = [
      { name: 'B', url, summary: longText, snippet: 'ignored' },
      { name: 'B2', url: 'https://example.com/2', snippet: 'fallback' },
    ]
    request.mockResolvedValue(Response.json({ data: { webPages: { value } } }))
    const refs = await search('bocha', { apiKey: 'key' })
    expect(request).toHaveBeenCalledWith('https://api.bochaai.com/v1/web-search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer key' },
      body: JSON.stringify({ query, count: 2, summary: true }),
      signal: expect.any(AbortSignal),
    })
    expect(refs).toEqual([
      { title: 'B', url, chunk: longText.slice(0, 1000) },
      { title: 'B2', url: value[1].url, chunk: 'fallback' },
    ])
  })

  it.each(['serper', 'bocha'] as const)('缺少 API Key 时跳过 %s', async (type) => {
    request.mockResolvedValue(new Response(''))
    await expect(search(type, {})).resolves.toEqual([])
    expect(String(request.mock.calls[0][0])).toContain('https://html.duckduckgo.com/')
  })

  it.each([undefined, 'key'])('请求自托管 SearXNG 并限制结果数 (apiKey=%s)', async (apiKey) => {
    const results = [{ title: 'S', url, content: longText }, { title: 'S2', url: 'https://example.com/2' }, { title: 'S3', url }]
    request.mockResolvedValue(Response.json({ results }))
    const refs = await search('searxng', { baseUrl: ' https://search.example/sub/ ', apiKey })
    const [input, init] = request.mock.calls[0]
    expect(String(input)).toBe(`https://search.example/sub/search?${new URLSearchParams({ format: 'json', q: query })}`)
    expect(init?.method ?? 'GET').toBe('GET')
    expect(new Headers(init?.headers).get('Authorization')).toBe(apiKey ? 'Bearer key' : null)
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(refs).toEqual([
      { title: 'S', url, chunk: longText.slice(0, 1000) },
      { title: 'S2', url: results[1].url, chunk: '' },
    ])
  })

  it('拒绝非 HTTP(S) 的 SearXNG 地址, 回退 DDG 也失败时报告原因', async () => {
    request.mockResolvedValue(new Response('', { status: 503 }))
    await expect(search('searxng', { baseUrl: 'ftp://search.example' })).rejects.toThrow(/searxng: .*baseUrl.*duckduckgo: .*503/)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, '   '])('缺少 baseUrl 时即使有 key 也跳过 SearXNG (%s)', async (baseUrl) => {
    request.mockResolvedValue(new Response('', { status: 503 }))
    await expect(search('searxng', { baseUrl, apiKey: 'key' })).rejects.toThrow(/^DDG search failed: 503$/)
    expect(String(request.mock.calls[0][0])).toContain('https://html.duckduckgo.com/')
  })
})

describe('web-tools.json', () => {
  let dir: string

  async function loadSearch(providers: SearchProviderEntry[]) {
    vi.resetModules()
    dir = mkdtempSync(join(tmpdir(), 'ccursor-web-'))
    const file = join(dir, 'web-tools.json')
    writeFileSync(file, JSON.stringify({ search: { providers, parallel: true, maxResults: 5 } }))
    const paths = await import('../config/paths')
    vi.spyOn(paths, 'getWebToolsFilePath').mockReturnValue(file)
    const { loadWebTools } = await import('../config/searchConfigStore')
    return loadWebTools().search
  }

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  it('保留旧配置的顺序、开关和密钥, 仅在末尾补齐关闭的新引擎', async () => {
    const providers: SearchProviderEntry[] = [
      { id: 'my-exa', type: 'exa', enabled: true, apiKey: 'exa-key' },
      { id: 'fc', type: 'firecrawl', enabled: false, apiKey: 'fc-key', baseUrl: 'http://fc:3002' },
      { id: 'ddg', type: 'duckduckgo', enabled: false },
      { id: 'jina', type: 'jina', enabled: false },
      { id: 'brave', type: 'brave', enabled: true, apiKey: 'brave-key' },
      { id: 'tavily', type: 'tavily', enabled: false },
    ]
    expect(await loadSearch(providers)).toEqual({
      providers: [
        ...providers,
        { id: 'default-serper', type: 'serper', enabled: false },
        { id: 'default-bocha', type: 'bocha', enabled: false },
        { id: 'default-searxng', type: 'searxng', enabled: false },
      ],
      parallel: true,
      maxResults: 5,
    })
  })

  it('已配置的引擎不重复添加, 补回的 DDG 也不自动启用', async () => {
    const saved: SearchProviderEntry = { id: 'custom', type: 'searxng', enabled: true, baseUrl: 'http://search' }
    const search = await loadSearch([saved])
    expect(search.providers).toHaveLength(9)
    expect(search.providers.filter(p => p.enabled)).toEqual([saved])
  })
})

it('installer 与 server 的 Web Tools 默认配置一致', async () => {
  const installer = await import(new URL('../../../../installer/src/defaults.js', import.meta.url).href)
  expect(installer.DEFAULT_WEB_TOOLS).toEqual(DEFAULT_WEB_TOOLS)
})
