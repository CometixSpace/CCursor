import type { SearchProviderEntry, WebToolsConfig } from '../../data/defaults'
import type { ProviderResults, WebRequest } from './webProviders'
import type { SearchRef, SearchRequest } from './webSearch'
import { createHash } from 'node:crypto'
import { getWebTools, normalizeWebTools, onWebToolsChange } from '../../config/searchConfigStore'
import { logger } from '../../logger'
import { createProxiedFetch } from '../llm/proxyFetch'
import { loadSupermarkdown, supermarkdownUnavailableMessage } from './supermarkdown'
import { obj, str } from './toolkit/shared'
import { searchWithProvider, USER_AGENT } from './webProviders'
import { fuseSearchResults, parseSearchRequest } from './webSearch'

export type { SearchRef } from './webSearch'

const proxyFetches = new Map<string, ReturnType<typeof createProxiedFetch>>()

function webFetch(proxyUrl?: string): typeof globalThis.fetch {
  if (!proxyUrl)
    return globalThis.fetch
  const cached = proxyFetches.get(proxyUrl)
  if (cached)
    return cached
  if (!/^https?:\/\//i.test(proxyUrl))
    throw new Error('Expected an HTTP(S) proxy URL')
  const request = createProxiedFetch(proxyUrl)
  // Draft tests can use different proxies without ever saving a configuration.
  if (proxyFetches.size >= 4) {
    const [oldest, previous] = proxyFetches.entries().next().value!
    proxyFetches.delete(oldest)
    void previous.close?.().catch(() => logger.warn('[WEB] Could not close proxy'))
  }
  proxyFetches.set(proxyUrl, request)
  return request
}

function webRequest(proxyUrl: string | undefined, timeoutMs: number): WebRequest {
  return async (url, init) => {
    const signal = AbortSignal.timeout(timeoutMs)
    const response = await webFetch(proxyUrl)(url, { ...init, signal })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim())
    }
    return response
  }
}

interface FetchResult {
  url: string
  markdown: string
}

export interface SearchResult {
  query: string
  references: SearchRef[]
  providers: string[]
  warnings: string[]
  answer?: string
}

interface CacheEntry<T> { value: T, expiresAt: number }
const fetchCache = new Map<string, CacheEntry<FetchResult>>()
const searchCache = new Map<string, CacheEntry<SearchResult>>()

onWebToolsChange(() => {
  searchCache.clear()
  fetchCache.clear()
})

// Include the complete request and settings, without retaining credentials in keys.
// A request finishing after a reload cannot populate the new configuration's key.
function cacheKey(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function readCache<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = cache.get(key)
  if (entry && entry.expiresAt > Date.now())
    return entry.value
  cache.delete(key)
}

function writeCache<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, ttlMs: number) {
  if (cache.size >= 100)
    cache.delete(cache.keys().next().value!)
  cache.set(key, { value, expiresAt: Date.now() + ttlMs })
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_MARKDOWN_CHARS = 100_000
const FETCH_CACHE_TTL_MS = 5 * 60_000
const BINARY_TYPES = /^(?:image|video|audio|application\/pdf|application\/octet-stream|application\/zip)/

const EXCLUDE_SELECTORS = [
  'nav',
  'header',
  'footer',
  'aside',
  '.sidebar',
  '.navigation',
  '.menu',
  '.nav',
  '.advertisement',
  '.ads',
  '#ads',
  '.ad-container',
  '.related-posts',
  '.comments',
  '.social-share',
  'script',
  'style',
  'noscript',
  'iframe',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
]

function isValidUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
      return false
    const host = u.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '0.0.0.0')
      return false
    if (/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(host))
      return false
    return true
  }
  catch {
    return false
  }
}

function htmlToMarkdown(html: string, sourceUrl: string): string {
  const loaded = loadSupermarkdown()
  if (!loaded.ok) {
    logger.error({ error: loaded.error.message }, '[WEB] supermarkdown native module unavailable')
    throw new Error(supermarkdownUnavailableMessage(loaded.error))
  }

  try {
    const md = loaded.convert(html, {
      excludeSelectors: EXCLUDE_SELECTORS,
      baseUrl: sourceUrl,
      headingStyle: 'atx',
      linkStyle: 'referenced',
    })
    return md.slice(0, MAX_MARKDOWN_CHARS)
  }
  catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    logger.error({ error: message }, '[WEB] supermarkdown convert failed')
    throw new Error(`Built-in Web Fetch failed while converting HTML with supermarkdown: ${message}`)
  }
}

async function fetchBuiltin(url: string, request: WebRequest): Promise<FetchResult> {
  const response = await request(url, {
    headers: { 'user-agent': USER_AGENT, 'accept': 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8' },
    redirect: 'follow',
  })
  const contentType = response.headers.get('content-type') ?? ''
  if (BINARY_TYPES.test(contentType))
    throw new Error(`binary content type not supported: ${contentType}`)
  const contentLength = response.headers.get('content-length')
  if (contentLength && Number(contentLength) > MAX_RESPONSE_BYTES)
    throw new Error(`response too large: ${contentLength} bytes`)
  const text = await response.text()
  if (text.length > MAX_RESPONSE_BYTES)
    throw new Error(`response body too large: ${text.length} bytes`)
  const finalUrl = response.url || url
  let markdown: string
  if (contentType.includes('text/html') || /^<!doctype html/i.test(text) || /<html[\s>]/i.test(text)) {
    markdown = htmlToMarkdown(text, finalUrl)
  }
  else if (contentType.includes('application/json')) {
    try {
      markdown = `# ${finalUrl}\n\n\`\`\`json\n${JSON.stringify(JSON.parse(text), null, 2).slice(0, MAX_MARKDOWN_CHARS)}\n\`\`\``
    }
    catch {
      markdown = `# ${finalUrl}\n\n\`\`\`\n${text.slice(0, MAX_MARKDOWN_CHARS)}\n\`\`\``
    }
  }
  else {
    markdown = `# ${finalUrl}\n\n${text.slice(0, MAX_MARKDOWN_CHARS)}`
  }
  return { url: finalUrl, markdown }
}

async function fetchReader(url: string, cfg: WebToolsConfig['fetch'], request: WebRequest): Promise<FetchResult> {
  const jina = cfg.provider === 'jina'
  const key = (jina ? cfg.jina : cfg.firecrawl)?.apiKey?.trim()
  const auth: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {}
  const base = (cfg.firecrawl?.baseUrl?.trim() || 'https://api.firecrawl.dev').replace(/\/+$/, '')
  const response = jina
    ? await request(`https://r.jina.ai/${url}`, { headers: { Accept: 'application/json', ...auth } })
    : await request(`${base}/v1/scrape`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, formats: ['markdown'] }),
      })
  const json = obj(await response.json())
  const data = obj(json.data ?? json)
  const content = jina ? str(data.content) || str(data.text) : str(data.markdown) || str(data.content)
  if (!content)
    throw new Error(`${cfg.provider} returned no page content`)
  return {
    url: (jina ? str(data.url) : str(obj(data.metadata).sourceURL)) || url,
    markdown: content.slice(0, MAX_MARKDOWN_CHARS),
  }
}

export async function performWebFetch(url: string, config = getWebTools()): Promise<FetchResult> {
  if (!isValidUrl(url))
    throw new Error(`invalid or blocked URL: ${url}`)
  const { fetch: cfg, proxyUrl } = config
  const key = cacheKey(url, cfg, proxyUrl)
  const cached = readCache(fetchCache, key)
  if (cached)
    return cached
  const request = webRequest(proxyUrl, cfg.timeoutMs)
  const result = cfg.provider === 'builtin' ? await fetchBuiltin(url, request) : await fetchReader(url, cfg, request)
  writeCache(fetchCache, key, result, FETCH_CACHE_TTL_MS)
  return result
}

export interface SearchDiagnostic {
  provider: string
  ok: boolean
  elapsedMs: number
  count: number
  topDomain?: string
  error?: string
}

export interface SearchTestResult {
  diagnostics: SearchDiagnostic[]
  total: number
}

interface SearchAttempt extends ProviderResults {
  diagnostic: SearchDiagnostic
  query: string
  priority: number
}

const DDG: SearchProviderEntry = { id: 'fallback-ddg', type: 'duckduckgo', enabled: true }

function enabledProviders(config: WebToolsConfig): SearchProviderEntry[] {
  const enabled = config.search.providers.filter(provider => provider.enabled)
  return enabled.length ? enabled : [DDG]
}

async function runProvider(
  provider: SearchProviderEntry,
  priority: number,
  query: string,
  params: SearchRequest,
  config: WebToolsConfig,
): Promise<SearchAttempt> {
  const started = performance.now()
  const { timeoutMs, maxSnippetChars } = config.search
  let results: ProviderResults = { references: [] }
  let error: string | undefined
  try {
    results = await searchWithProvider(provider, query, params, maxSnippetChars, webRequest(config.proxyUrl, timeoutMs))
  }
  catch (err) {
    error = err instanceof Error && err.name === 'TimeoutError'
      ? `Timed out after ${timeoutMs} ms`
      : (err instanceof Error ? err.message : String(err)) || 'Search failed'
    for (const secret of [provider.apiKey, config.proxyUrl]) {
      if (secret)
        error = error.replaceAll(secret, '[redacted]')
    }
  }
  const first = results.references[0]
  return {
    ...results,
    priority,
    query,
    diagnostic: {
      provider: provider.type,
      ok: !error,
      elapsedMs: Math.round(performance.now() - started),
      count: results.references.length,
      topDomain: first && new URL(first.url).hostname,
      error,
    },
  }
}

async function searchQuery(query: string, params: SearchRequest, config: WebToolsConfig): Promise<SearchAttempt[]> {
  const providers = enabledProviders(config)
  const run = (provider: SearchProviderEntry, index: number) => runProvider(provider, index, query, params, config)
  if (config.search.parallel)
    return Promise.all(providers.map(run))

  if (config.search.fallbackToDdg && !providers.some(p => p.type === 'duckduckgo'))
    providers.push(DDG)
  const attempts: SearchAttempt[] = []
  for (const [index, provider] of providers.entries()) {
    const attempt = await run(provider, index)
    attempts.push(attempt)
    if (attempt.references.length || attempt.answer)
      break
  }
  return attempts
}

export async function performWebSearch(
  input: string | Record<string, unknown>,
  config: WebToolsConfig | WebToolsConfig['search'] = getWebTools(),
): Promise<SearchResult> {
  const settings = 'search' in config ? config : normalizeWebTools({ search: config })
  const { search, proxyUrl } = settings
  const params = parseSearchRequest(input, search.maxResults)
  const key = cacheKey(params, search, proxyUrl)
  if (search.cacheTtlSec > 0) {
    const cached = readCache(searchCache, key)
    if (cached)
      return cached
  }

  const batches = await Promise.all(params.queries.map(query => searchQuery(query, params, settings)))
  const attempts = batches.flat().sort((a, b) => a.priority - b.priority)
  const byProvider = new Map<number, SearchRef[][]>()
  const warnings: string[] = []
  for (const { diagnostic, query, priority, references } of attempts) {
    if (!diagnostic.ok) {
      const context = params.queries.length > 1 ? ` (${query})` : ''
      warnings.push(`${diagnostic.provider}${context}: ${diagnostic.error}`)
      continue
    }
    const lists = byProvider.get(priority) ?? []
    lists.push(references)
    byProvider.set(priority, lists)
  }
  if (!byProvider.size)
    throw new Error(`All web search providers failed: ${warnings.join('; ')}`)

  // Fuse queries within each engine first. Multiple variants of a query should
  // not give one engine extra votes or crowd other engines out of the top slots.
  const rankings = [...byProvider.values()].map(lists =>
    lists.length === 1 ? lists[0] : fuseSearchResults(lists))
  const result: SearchResult = {
    query: params.queries.join(' | '),
    references: fuseSearchResults(rankings, params.maxResults),
    providers: [...new Set(attempts.map(a => a.diagnostic.provider))],
    warnings,
    answer: attempts.find(a => a.answer)?.answer,
  }
  if (search.cacheTtlSec > 0 && !warnings.length)
    writeCache(searchCache, key, result, search.cacheTtlSec * 1000)
  return result
}

// Always test every enabled provider directly, even for a serial draft. Do not
// read or populate the agent's cache, or persist any of the draft's settings.
export async function testWebSearchProviders(query: string, draft: WebToolsConfig): Promise<SearchTestResult> {
  const config = normalizeWebTools(draft)
  const params = parseSearchRequest(query, config.search.maxResults)
  const attempts = await Promise.all(enabledProviders(config).map((provider, index) =>
    runProvider(provider, index, params.queries[0], params, config)))
  return {
    diagnostics: attempts.map(a => a.diagnostic),
    total: fuseSearchResults(attempts.map(a => a.references), params.maxResults).length,
  }
}
