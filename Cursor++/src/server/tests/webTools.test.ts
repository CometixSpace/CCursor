import type { SearchProviderEntry, SearchProviderType, WebToolsConfig } from '../data/defaults'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as atomic from '../config/atomic'
import { getWebTools, normalizeWebTools, updateWebTools } from '../config/searchConfigStore'
import { DEFAULT_WEB_TOOLS } from '../data/defaults'
import { getCursorAgentTools } from '../handlers/agent/cursorTools'
import { buildToolArgs } from '../handlers/agent/toolBuilders'
import { performWebFetch, performWebSearch, testWebSearchProviders } from '../handlers/agent/web'
import { canonicalUrl, fuseSearchResults, parseSearchRequest } from '../handlers/agent/webSearch'
import { encodeGeminiTools } from '../handlers/llm/conversationCodec'
import { createProxiedFetch } from '../handlers/llm/proxyFetch'

vi.mock('../handlers/llm/proxyFetch', () => ({ createProxiedFetch: vi.fn() }))

const network = vi.fn<typeof fetch>()

function provider(type: SearchProviderType, fields: Partial<SearchProviderEntry> = {}): SearchProviderEntry {
  return { type, id: type, enabled: true, apiKey: 'fixture', ...fields }
}

function config(...providers: SearchProviderEntry[]): WebToolsConfig {
  return normalizeWebTools({ search: { providers, parallel: true, cacheTtlSec: 0 } })
}

function page(title: string, url = `https://example.org/${title}`) {
  return { title, url, content: title }
}

function body(index: number) {
  return JSON.parse(String(network.mock.calls[index][1]?.body)) as Record<string, unknown>
}

function endpoint(index: number) {
  return new URL(String(network.mock.calls[index][0]))
}

function headers(index: number) {
  return new Headers(network.mock.calls[index][1]?.headers)
}

beforeEach(() => {
  vi.stubGlobal('fetch', network)
  network.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('web Tools config and schema', () => {
  it('keeps installer and extension defaults aligned and merges old provider arrays by type', async () => {
    const installer = await import(pathToFileURL(resolve('../installer/src/defaults.js')).href)
    expect(installer.DEFAULT_WEB_TOOLS).toEqual(DEFAULT_WEB_TOOLS)
    const original = [
      provider('firecrawl', { id: 'private', baseUrl: 'https://crawl.test' }),
      provider('exa', { enabled: false, options: { exaType: 'fast' } }),
    ]
    const migrated = normalizeWebTools({ search: { providers: original, maxResults: 5 } })
    expect(migrated.search.providers).toHaveLength(9)
    expect(migrated.search.providers.slice(0, 2)).toEqual(original)
    expect(migrated.search.providers.slice(2).every(p => !p.enabled)).toBe(true)
    expect(migrated.search).toMatchObject({ maxResults: 5, maxSnippetChars: 1500, maxOutputChars: 28000, cacheTtlSec: 300, fallbackToDdg: false })
    expect(migrated.fetch).toEqual({ provider: 'builtin', timeoutMs: 30000, maxOutputChars: 32000 })
    expect(normalizeWebTools(migrated)).toEqual(migrated)
    expect(DEFAULT_WEB_TOOLS.search.providers[0].enabled).toBe(true)
  })

  it.each(['anthropic', 'openai-chat', 'openai-responses', 'gemini'] as const)('builds a dated %s tool on each catalog lookup', (family) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2031, 0, 2, 12))
    const tool = () => getCursorAgentTools(family).find(item => item.name === 'WebSearch')!
    const string = family === 'gemini' ? 'STRING' : 'string'
    expect(tool().description).toContain('2031-01-02')
    expect(tool().inputSchema).toMatchObject({
      type: family === 'gemini' ? 'OBJECT' : 'object',
      properties: {
        search_term: { type: string },
        queries: { type: family === 'gemini' ? 'ARRAY' : 'array', items: { type: string }, minItems: 1, maxItems: 4 },
        time_range: { enum: ['day', 'week', 'month', 'year'] },
        include_domains: { items: { type: string } },
        exclude_domains: { items: { type: string } },
        depth: { enum: ['fast', 'deep'] },
        topic: { enum: ['general', 'news'] },
        max_results: { minimum: 1, maximum: 25 },
      },
    })
    expect(tool().inputSchema.required ?? []).not.toContain('search_term')
    if (family === 'gemini') {
      const declaration = encodeGeminiTools([tool()])?.[0].functionDeclarations?.[0]
      expect(declaration?.parameters).toEqual(tool().inputSchema)
    }
    vi.setSystemTime(new Date(2031, 0, 3, 12))
    expect(tool().description).toContain('2031-01-03')
  })

  it('uses the same readable query list for approval and execution', () => {
    const input = { queries: [' first ', 'second', '', 'first'] }
    expect(buildToolArgs('WebSearch', input, 'id')).toEqual({ searchTerm: 'first | second', toolCallId: 'id' })
    expect(parseSearchRequest({ ...input, max_results: 0 }, 5)).toMatchObject({ queries: ['first', 'second'], maxResults: 1 })
    expect(parseSearchRequest({ searchTerm: 'old', max_results: 90 }, 10)).toMatchObject({ queries: ['old'], maxResults: 25 })
    expect(parseSearchRequest({ queries: ['a', 'b', 'c', 'd', 'e'] }, 5).queries).toHaveLength(4)
    expect(() => parseSearchRequest({ queries: [' '] }, 10)).toThrow(/search_term/)
  })
})

describe('fusion, routing and filtering', () => {
  it('canonicalizes only tracking and presentation differences', () => {
    expect(canonicalUrl('https://WWW.Example.com/path/?v=42&utm_source=x&fbclid=1&gclid=1&spm=x&ref=x&mc_cid=1&mc_eid=1&id=3#fragment'))
      .toBe('https://example.com/path?id=3&v=42')
    expect(canonicalUrl('https://example.com/?UTM_ANY=x')).toBe('https://example.com/')
    expect(canonicalUrl('https://example.com/?v=1')).not.toBe(canonicalUrl('https://example.com/?v=2'))
    expect(canonicalUrl('https://example.com/?id=1')).not.toBe(canonicalUrl('https://example.com/?id=2'))
  })

  it('ranks consensus first, allows one vote per list, and breaks ties by provider order', async () => {
    network.mockResolvedValueOnce(Response.json({ results: [
      page('a'),
      page('a-copy', 'https://example.org/a?ref=copy'),
      page('same'),
      page('a2'),
    ] }))
    network.mockResolvedValueOnce(Response.json({ data: [
      page('b'),
      page('other', 'https://www.example.org/same/?utm_campaign=b'),
      page('b2'),
    ] }))
    const result = await performWebSearch({ search_term: 'demo', max_results: 3 }, config(provider('tavily'), provider('jina')))
    expect(result.references.map(r => r.title)).toEqual(['same', 'a', 'b'])
    expect(result.references[0]).toMatchObject({ sources: ['tavily', 'jina'], query: 'demo' })
  })

  it('uses k = 20 and one-based ranks in reciprocal rank fusion', () => {
    const ranked = (source: string) => Array.from({ length: 23 }, (_, i) => {
      const title = i >= 20 ? `shared-${i}` : `${source}-${i}`
      return { ...page(title), chunk: title, sources: [source] }
    })
    // 2/41 > 1/21 = 2/42 > 2/43. Equal weights retain provider priority.
    const fused = fuseSearchResults([ranked('a'), ranked('b')], 5)
    expect(fused.map(ref => ref.title)).toEqual(['shared-20', 'a-0', 'shared-21', 'b-0', 'shared-22'])
  })

  it('gives each engine its own ranking across query variants before the final cutoff', async () => {
    network.mockResolvedValueOnce(Response.json({ data: [page('one')] }))
      .mockResolvedValueOnce(Response.json({ results: [page('two')] }))
      .mockResolvedValueOnce(Response.json({ data: [page('three')] }))
      .mockResolvedValueOnce(Response.json({ results: [page('four')] }))
    const result = await performWebSearch({ queries: ['first', 'second'], max_results: 2 }, config(provider('jina'), provider('exa')))
    expect(result.references.map(ref => ref.title)).toEqual(['one', 'two'])
  })

  it('launches queries concurrently even in serial mode and filters subdomains before ranking', async () => {
    const settings = config(provider('jina', { apiKey: undefined }))
    settings.search.parallel = false
    let resolveFirst!: (response: Response) => void
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve
    })
    network.mockReturnValueOnce(first).mockResolvedValueOnce(Response.json({ data: [page('b'), page('both')] }))
    const pending = performWebSearch({
      queries: ['one', 'two'],
      include_domains: ['EXAMPLE.org'],
      exclude_domains: ['skip.example.org'],
    }, settings)
    expect(network).toHaveBeenCalledTimes(2)
    resolveFirst(Response.json({ data: [
      page('lookalike', 'https://badexample.org/'),
      page('excluded', 'https://sub.skip.example.org/'),
      page('bad', 'file:///tmp'),
      page('a', 'https://docs.example.org/a'),
      page('both'),
    ] }))
    const result = await pending
    expect(result.references.map(r => r.title)).toEqual(['both', 'a', 'b'])
    expect(result.references[2].query).toBe('two')
    expect(body(0)).toMatchObject({ q: 'one site:example.org -site:skip.example.org' })
    expect(body(1)).toMatchObject({ q: 'two site:example.org -site:skip.example.org' })
    expect(headers(0).has('Authorization')).toBe(false)
  })

  it('aggregates failed providers and retains partial failures without an implicit DDG request', async () => {
    const settings = config(provider('exa'), provider('brave'))
    network.mockResolvedValueOnce(new Response(null, { status: 429 })).mockRejectedValueOnce(new Error('offline'))
    await expect(performWebSearch('all fail', settings)).rejects.toThrow(/exa: HTTP 429.*brave: offline/)
    expect(network).toHaveBeenCalledTimes(2)
    network.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(Response.json({ web: { results: [page('working')] } }))
    const result = await performWebSearch('partial', settings)
    expect(result.references[0].title).toBe('working')
    expect(result.warnings).toEqual(['exa: unavailable'])
  })

  it('tries serial providers in order, skips disabled ones and only uses DDG on opt-in', async () => {
    const settings = config(provider('exa', { apiKey: '' }), provider('bocha', { enabled: false }), provider('jina'))
    settings.search.parallel = false
    network.mockResolvedValueOnce(Response.json({ data: [page('ok')] }))
    const result = await performWebSearch('serial', settings)
    expect(result.providers).toEqual(['exa', 'jina'])
    expect(result.warnings).toEqual(['exa: API key required'])
    expect(endpoint(0).hostname).toBe('s.jina.ai')
    network.mockRejectedValueOnce(new Error('unavailable'))
    await expect(performWebSearch('failed', settings)).rejects.toThrow(/jina: unavailable/)
    expect(network).toHaveBeenCalledTimes(2)
    settings.search.fallbackToDdg = true
    network.mockResolvedValueOnce(Response.json({ data: [] })).mockResolvedValueOnce(new Response('<a class="result-link" href="https://ok.test/">Result</a>'))
    expect((await performWebSearch('empty', settings)).references[0].sources).toEqual(['duckduckgo'])
    expect(endpoint(3).hostname).toBe('html.duckduckgo.com')
  })

  it('uses DDG with a timeout when nothing is enabled and ignores ads and navigation', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const settings = config()
    settings.search.timeoutMs = 1234
    network.mockResolvedValueOnce(new Response(`
      <a href="https://other.test/">Help</a>
      <a href="/about" class="result__a">About</a>
      <a class="result__a" href="//duckduckgo.com/y.js?ad=1">Ad</a>
      <a class="result-link sponsored" href="https://ads.example.net">Paid</a>
      <a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsite.test%2F%3Fv%3Da%2526b&amp;rut=x" class="result__a">A &amp; B</a>
      <div class="result__snippet">A <b>snippet</b></div>`))
    const result = await performWebSearch('ddg', settings)
    expect(timeout).toHaveBeenCalledWith(1234)
    expect(network.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
    expect(result.references).toMatchObject([{ title: 'A & B', url: 'https://site.test/?v=a%26b', chunk: 'A snippet' }])
  })
})

describe('provider APIs', () => {
  it('passes native filters and research options, retains dates, scores and answers, and caps excerpts', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2031-01-08T12:00:00Z'))
    network.mockResolvedValueOnce(Response.json({ results: [
      { ...page('exa'), highlights: ['longer than limit'], score: 0.8, publishedDate: '2031-01-06' },
      page('unrelated', 'https://unrelated.test/'),
    ] }))
    network.mockResolvedValueOnce(Response.json({ answer: 'Summary', results: [
      { ...page('tavily'), score: 0.7, published_date: '2031-01-05' },
    ] }))
    const settings = config(provider('exa'), provider('tavily'))
    settings.search.maxSnippetChars = 8
    const result = await performWebSearch({
      search_term: 'new releases',
      topic: 'news',
      time_range: 'week',
      include_domains: ['example.org'],
      exclude_domains: ['skip.example.org'],
      depth: 'deep',
    }, settings)
    expect(body(0)).toMatchObject({
      query: 'new releases',
      type: 'deep',
      contents: { highlights: { maxCharacters: 8, numSentences: 4 }, livecrawl: 'preferred' },
      startPublishedDate: '2031-01-01T12:00:00.000Z',
      includeDomains: ['example.org'],
      excludeDomains: ['skip.example.org'],
    })
    expect(body(1)).toMatchObject({
      search_depth: 'advanced',
      include_answer: true,
      topic: 'news',
      time_range: 'week',
      include_domains: ['example.org'],
      exclude_domains: ['skip.example.org'],
    })
    expect(result.answer).toBe('Summary')
    expect(result.references).toMatchObject([
      { publishedDate: '2031-01-06', score: 0.8, chunk: 'longer…' },
      { publishedDate: '2031-01-05', score: 0.7 },
    ])
  })

  it('honors explicit Exa, Tavily and Jina settings and uses the custom Firecrawl URL', async () => {
    network.mockResolvedValueOnce(Response.json({ results: [] }))
      .mockResolvedValueOnce(Response.json({ results: [], answer: 'disabled' }))
      .mockResolvedValueOnce(Response.json({ data: [page('jina')] }))
      .mockResolvedValueOnce(Response.json({ data: [page('firecrawl')] }))
    const settings = config(
      provider('exa', { options: { exaType: 'fast', exaLivecrawl: 'never' } }),
      provider('tavily', { options: { tavilyIncludeAnswer: false, tavilyDepth: 'advanced' } }),
      provider('jina', { options: { jinaFullContent: true } }),
      provider('firecrawl', { baseUrl: 'https://crawl.test/api/' }),
    )
    const result = await performWebSearch({ search_term: 'x', time_range: 'day' }, settings)
    expect(body(0)).toMatchObject({ type: 'fast', contents: { livecrawl: 'never' } })
    expect(body(1)).toMatchObject({ include_answer: false, search_depth: 'advanced' })
    expect(result.answer).toBeUndefined()
    expect(headers(2).has('X-Respond-With')).toBe(false)
    expect(endpoint(3).href).toBe('https://crawl.test/api/v1/search')
    expect(body(3)).toMatchObject({ tbs: 'qdr:d' })
    expect(result.references).toHaveLength(2)
  })

  it('maps Serper, Bocha, SearXNG and Brave news, freshness and response fields', async () => {
    const settings = config(
      provider('serper', { options: { serperGl: 'us', serperHl: 'en' } }),
      provider('bocha'),
      provider('searxng', { baseUrl: 'https://search.test/', options: { searxngEngines: ['one', 'two'] } }),
      provider('brave'),
    )
    network.mockResolvedValueOnce(Response.json({ news: [{ ...page('serper'), snippet: 'news' }], answerBox: { answer: 'top' } }))
      .mockResolvedValueOnce(Response.json({ data: { webPages: { value: [{ name: 'bocha', url: 'https://bocha.test/', summary: 'summary', snippet: 'short', datePublished: 'yesterday' }] } } }))
      .mockResolvedValueOnce(Response.json({ results: [page('searxng')] }))
      .mockResolvedValueOnce(Response.json({ web: { results: [{ ...page('brave'), description: 'text', extra_snippets: ['extra'], page_age: 'today' }] } }))
    const result = await performWebSearch({ search_term: 'C++', time_range: 'month', topic: 'news' }, settings)
    expect(endpoint(0).href).toBe('https://google.serper.dev/news')
    expect(headers(0).get('X-API-KEY')).toBe('fixture')
    expect(body(0)).toMatchObject({ q: 'C++', num: 10, gl: 'us', hl: 'en', tbs: 'qdr:m' })
    expect(endpoint(1).href).toBe('https://api.bochaai.com/v1/web-search')
    expect(headers(1).get('Authorization')).toBe('Bearer fixture')
    expect(body(1)).toMatchObject({ query: 'C++', count: 10, freshness: 'oneMonth', summary: true })
    expect(endpoint(2).pathname).toBe('/search')
    expect(Object.fromEntries(endpoint(2).searchParams)).toMatchObject({ format: 'json', q: 'C++', categories: 'news', engines: 'one,two', time_range: 'month' })
    expect(headers(2).get('Authorization')).toBe('Bearer fixture')
    expect(endpoint(3).searchParams.get('freshness')).toBe('pm')
    expect(result).toMatchObject({
      answer: 'top',
      references: [
        { title: 'serper', chunk: 'news' },
        { title: 'bocha', chunk: 'summary', publishedDate: 'yesterday' },
        { title: 'searxng', chunk: 'searxng' },
        { title: 'brave', chunk: 'text\nextra', publishedDate: 'today' },
      ],
    })
  })

  it('handles organic results, knowledge graphs, keyless SearXNG and default Jina headers', async () => {
    network.mockResolvedValueOnce(Response.json({ organic: [page('one')], knowledgeGraph: { description: 'definition' } }))
      .mockResolvedValueOnce(Response.json({ results: [] }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
    const settings = config(provider('serper'), provider('searxng', { baseUrl: 'http://search.test', apiKey: '' }), provider('jina'))
    const result = await performWebSearch('general', settings)
    expect(endpoint(0).pathname).toBe('/search')
    expect(result.answer).toBe('definition')
    expect(result.references[0].title).toBe('one')
    expect(headers(1).has('Authorization')).toBe(false)
    expect(headers(2).get('X-Respond-With')).toBe('no-content')
  })
})

describe('web transport and caching', () => {
  it('evicts older queries and retries after partial failures', async () => {
    const settings = config(provider('jina'))
    settings.search.cacheTtlSec = 300
    network.mockImplementation(async () => Response.json({ data: [page('match')] }))
    for (let i = 0; i <= 100; i++)
      await performWebSearch(`bounded-${i}`, settings)
    await performWebSearch('bounded-100', settings)
    expect(network).toHaveBeenCalledTimes(101)
    await performWebSearch('bounded-0', settings)
    expect(network).toHaveBeenCalledTimes(102)
    settings.search.providers = [provider('jina'), provider('exa')]
    network.mockResolvedValueOnce(Response.json({ data: [page('match')] }))
      .mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
    expect((await performWebSearch('retry', settings)).warnings).toEqual(['exa: Timed out after 15000 ms'])
    network.mockResolvedValueOnce(Response.json({ data: [page('match')] }))
      .mockResolvedValueOnce(Response.json({ results: [page('recovered')] }))
    expect((await performWebSearch('retry', settings)).warnings).toEqual([])
  })

  it('expires, bypasses and invalidates the search cache and isolates filters', async () => {
    vi.useFakeTimers()
    const settings = config(provider('jina'))
    settings.search.cacheTtlSec = 1
    network.mockImplementation(async () => Response.json({ data: [page('fresh')] }))
    await performWebSearch('cache', settings)
    await performWebSearch('cache', settings)
    expect(network).toHaveBeenCalledTimes(1)
    await performWebSearch({ search_term: 'cache', topic: 'news' }, settings)
    vi.advanceTimersByTime(1001)
    await performWebSearch('cache', settings)
    expect(network).toHaveBeenCalledTimes(3)
    vi.spyOn(atomic, 'readJsonOrNull').mockReturnValue(null)
    vi.spyOn(atomic, 'writeJsonAtomic').mockImplementation(() => {})
    await updateWebTools((draft) => {
      draft.search.maxResults = 15
    })
    await performWebSearch('cache', settings)
    expect(network).toHaveBeenCalledTimes(4)
    settings.search.cacheTtlSec = 0
    await performWebSearch('cache', settings)
    await performWebSearch('cache', settings)
    expect(network).toHaveBeenCalledTimes(6)
  })

  it('shares proxy dispatchers across search and all fetch modes and respects timeouts', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const proxy = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(new Response('plain'))
      .mockResolvedValueOnce(Response.json({ data: { text: 'read' } }))
      .mockResolvedValueOnce(Response.json({ data: { markdown: 'scraped' } }))
    vi.mocked(createProxiedFetch).mockReturnValue(proxy)
    const settings = config(provider('jina'))
    settings.proxyUrl = 'http://proxy.test'
    settings.fetch.timeoutMs = 4567
    const url = 'https://example.net/page'
    await performWebSearch('proxy', settings)
    expect((await performWebFetch(url, settings)).markdown).toContain('plain')
    settings.fetch.provider = 'jina'
    expect((await performWebFetch(url, settings)).markdown).toBe('read')
    settings.fetch.provider = 'firecrawl'
    settings.fetch.firecrawl = { apiKey: 'fixture', baseUrl: 'https://crawl.test' }
    expect((await performWebFetch(url, settings)).markdown).toBe('scraped')
    expect(proxy.mock.calls[3][0]).toBe('https://crawl.test/v1/scrape')
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([15000, 4567, 4567, 4567])
    expect(createProxiedFetch).toHaveBeenCalledExactlyOnceWith(settings.proxyUrl)
    expect(network).not.toHaveBeenCalled()
  })

  it('tests every draft provider including configuration errors without saving or using cached responses', async () => {
    const saved = getWebTools()
    const settings = config(provider('exa'), provider('jina'), provider('searxng'))
    settings.search.parallel = false
    settings.search.cacheTtlSec = 300
    network.mockResolvedValueOnce(Response.json({ results: [page('one')] }))
      .mockResolvedValueOnce(Response.json({ results: [page('one')] }))
      .mockResolvedValueOnce(Response.json({ data: [page('one'), page('two')] }))
    await performWebSearch('diagnostics', settings)
    const result = await testWebSearchProviders('diagnostics', settings)
    expect(network).toHaveBeenCalledTimes(3)
    expect(result.total).toBe(2)
    expect(result.diagnostics).toMatchObject([
      { provider: 'exa', ok: true, count: 1, topDomain: 'example.org' },
      { provider: 'jina', ok: true, count: 2 },
      { provider: 'searxng', ok: false, count: 0, error: expect.stringContaining('base URL') },
    ])
    expect(result.diagnostics.every(d => d.elapsedMs >= 0)).toBe(true)
    expect(getWebTools()).toBe(saved)
  })
})
