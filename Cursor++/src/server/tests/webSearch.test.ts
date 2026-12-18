import type { SearchProviderEntry, WebToolsConfig } from '../data/defaults'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { performWebSearch } from '../handlers/agent/web'

/**
 * performWebSearch — 多引擎调度 (PR #50 指出的问题):
 *   - 并行结果按名次轮流交错, 排在前面的引擎不再占满 maxResults
 *   - 引擎全部失败时抛汇总错误, 不再静默返回 [] (模型会以为「没有搜到」)
 *   - 串行按顺序逐个尝试已启用的引擎, 而不是第一个失败就直接回退 DDG
 *   - DDG: 验证页报错; 广告 / 站内链接不算结果; uddg 不二次解码
 *
 * fetch 全部 mock, 配置经参数注入, 不读 ~/.ccursor。
 */

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>
let routes: Record<string, Route>
const calls: Array<{ url: string, init?: RequestInit }> = []

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function braveResults(prefix: string, n: number) {
  return { web: { results: Array.from({ length: n }, (_, i) => ({ title: `${prefix}${i + 1}`, url: `https://${prefix}.example/${i + 1}`, description: '' })) } }
}

function tavilyResults(prefix: string, n: number) {
  return { results: Array.from({ length: n }, (_, i) => ({ title: `${prefix}${i + 1}`, url: `https://${prefix}.example/${i + 1}`, content: '' })) }
}

function provider(type: SearchProviderEntry['type'], extra: Partial<SearchProviderEntry> = {}): SearchProviderEntry {
  return { id: type, type, enabled: true, apiKey: type === 'duckduckgo' ? undefined : 'k', ...extra }
}

function config(providers: SearchProviderEntry[], parallel: boolean, maxResults = 4): WebToolsConfig['search'] {
  return { providers, parallel, maxResults }
}

const DDG_HTML = `
<div class="result">
  <a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example&amp;u3=x">Sponsored</a>
  <a class="result__snippet" href="https://duckduckgo.com/y.js?ad_domain=ads.example">ad snippet</a>
</div>
<div class="result">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fsearch%3Fq%3Da%2526b&amp;rut=x">Example</a>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com">real snippet</a>
</div>`

beforeEach(() => {
  calls.length = 0
  routes = {}
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const key = Object.keys(routes).find(k => url.startsWith(k))
    if (!key)
      throw new Error(`unexpected fetch ${url}`)
    return routes[key](url, init)
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const BRAVE = 'https://api.search.brave.com/'
const TAVILY = 'https://api.tavily.com/'
const DDG = 'https://html.duckduckgo.com/'

describe('并行', () => {
  it('结果按名次轮流交错, 第二个引擎不会被挤掉', async () => {
    routes[BRAVE] = () => json(braveResults('b', 5))
    routes[TAVILY] = () => json(tavilyResults('t', 5))
    const refs = await performWebSearch('q', config([provider('brave'), provider('tavily')], true, 4))
    expect(refs.map(r => r.title)).toEqual(['b1', 't1', 'b2', 't2'])
  })

  it('部分失败时保留其余引擎的结果', async () => {
    routes[BRAVE] = () => json({}, 500)
    routes[TAVILY] = () => json(tavilyResults('t', 2))
    const refs = await performWebSearch('q', config([provider('brave'), provider('tavily')], true))
    expect(refs.map(r => r.title)).toEqual(['t1', 't2'])
  })

  it('全部失败: 回退 DDG, DDG 也失败则抛汇总错误', async () => {
    routes[BRAVE] = () => json({}, 500)
    routes[TAVILY] = () => json({}, 401)
    routes[DDG] = () => new Response('', { status: 503 })
    const search = performWebSearch('q', config([provider('brave'), provider('tavily')], true))
    await expect(search).rejects.toThrow(/All search providers failed — brave: .*500.*; tavily: .*401.*; duckduckgo: .*503/)
  })
})

describe('串行', () => {
  it('第一个引擎失败时尝试下一个已启用的引擎', async () => {
    routes[BRAVE] = () => json({}, 500)
    routes[TAVILY] = () => json(tavilyResults('t', 1))
    const refs = await performWebSearch('q', config([provider('brave'), provider('tavily')], false))
    expect(refs.map(r => r.title)).toEqual(['t1'])
    expect(calls.some(c => c.url.startsWith(DDG))).toBe(false)
  })

  it('已启用 DDG 且全部失败时不再重复回退 DDG', async () => {
    routes[BRAVE] = () => json({}, 500)
    routes[DDG] = () => new Response('', { status: 503 })
    const search = performWebSearch('q', config([provider('brave'), provider('duckduckgo')], false))
    await expect(search).rejects.toThrow(/All search providers failed — brave: .*; duckduckgo: .*503/)
    expect(calls.filter(c => c.url.startsWith(DDG))).toHaveLength(1)
  })

  it('引擎成功但没有结果不算失败', async () => {
    routes[BRAVE] = () => json(braveResults('b', 0))
    await expect(performWebSearch('q', config([provider('brave')], false))).resolves.toEqual([])
  })
})

it('请求 Exa 时限制 highlights 长度和句数, 返回超长时按拼接后的长度截断', async () => {
  const prefix = 'x'.repeat(1_493)
  routes['https://api.exa.ai/'] = () => json({
    results: [
      { title: 'A', url: 'https://a.example/', highlights: ['first', 'a'.repeat(2_000)] },
      { title: 'B', url: 'https://b.example/', highlights: ['first', `${prefix}🌍more`] },
    ],
  })
  const refs = await performWebSearch('q', config([provider('exa')], false))
  expect(JSON.parse(String(calls[0].init?.body)).contents).toEqual({ highlights: { maxCharacters: 1500, numSentences: 4 } })
  expect(refs[0].chunk).toBe(`first\n${'a'.repeat(1_494)}`)
  expect(refs[1].chunk).toBe(`first\n${prefix}`)
})

describe('firecrawl', () => {
  const firecrawlData = { data: [{ title: 'F', url: 'https://f.example/1', description: '' }] }

  it('搜索使用条目上的自托管 baseUrl (去掉末尾斜杠)', async () => {
    routes['https://fc.internal:3002/'] = () => json(firecrawlData)
    await performWebSearch('q', config([provider('firecrawl', { baseUrl: 'https://fc.internal:3002/' })], false))
    expect(calls[0].url).toBe('https://fc.internal:3002/v1/search')
  })

  it('未配置 baseUrl 时使用官方地址', async () => {
    routes['https://api.firecrawl.dev/'] = () => json(firecrawlData)
    await performWebSearch('q', config([provider('firecrawl', { baseUrl: '' })], false))
    expect(calls[0].url).toBe('https://api.firecrawl.dev/v1/search')
  })
})

describe('duckduckgo', () => {
  const ddgOnly = config([], false)

  it('跳过广告跳转链接, uddg 只解码一次', async () => {
    routes[DDG] = () => new Response(DDG_HTML, { status: 200 })
    const refs = await performWebSearch('q', ddgOnly)
    expect(refs).toEqual([{ title: 'Example', url: 'https://example.com/search?q=a%26b', chunk: 'real snippet' }])
  })

  it('验证页直接报错, 不把页面链接当成结果', async () => {
    routes[DDG] = () => new Response('<form id="challenge-form" action="//duckduckgo.com/anomaly.js"><a href="https://duckduckgo.com/about">About DuckDuckGo</a></form>', { status: 200 })
    await expect(performWebSearch('q', ddgOnly)).rejects.toThrow(/challenge page/)
  })

  it('兜底解析不收站内链接', async () => {
    routes[DDG] = () => new Response('<a href="https://duckduckgo.com/settings">Settings page</a><a href="https://other.example/x">Other result</a>', { status: 200 })
    const refs = await performWebSearch('q', ddgOnly)
    expect(refs.map(r => r.url)).toEqual(['https://other.example/x'])
  })

  it('请求带超时', async () => {
    routes[DDG] = () => new Response('', { status: 200 })
    await performWebSearch('q', ddgOnly)
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal)
  })
})
