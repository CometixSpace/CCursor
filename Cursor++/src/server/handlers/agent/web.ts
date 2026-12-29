import { getFetchConfig, getSearchConfig } from '../../config/searchConfigStore'
import { loadSupermarkdown, supermarkdownUnavailableMessage } from './supermarkdown'
import { logger } from '../../logger'

const FETCH_TIMEOUT_MS = 30_000
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_MARKDOWN_CHARS = 100_000
const CACHE_TTL_MS = 5 * 60_000
const BINARY_TYPES = /^(image|video|audio|application\/pdf|application\/octet-stream|application\/zip)/
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Cursor/3.4 Chrome/131.0.0.0 Safari/537.36'

const EXCLUDE_SELECTORS = [
  'nav', 'header', 'footer', 'aside',
  '.sidebar', '.navigation', '.menu', '.nav',
  '.advertisement', '.ads', '#ads', '.ad-container',
  '.related-posts', '.comments', '.social-share',
  'script', 'style', 'noscript', 'iframe',
  '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
]

interface CacheEntry { markdown: string, url: string, expiresAt: number }
const fetchCache = new Map<string, CacheEntry>()

/** WebFetch 正文上限 (官方 web-fetch.js MAX_CONTENT_SIZE) */
export const WEB_FETCH_MAX_CONTENT_CHARS = 100_000
const WEB_FETCH_TRUNCATION_MARKER = /^\n\n\.\.\.\[[1-9]\d* lines? truncated\]$/

/** 官方 web-fetch.js truncateContent: 截断处不拆代理对, 末尾注明还剩多少行 */
export function truncateWebFetchContent(content: string, maxSize: number): string {
  if (content.length <= maxSize)
    return content
  const before = content.charCodeAt(maxSize - 1)
  const cut = before >= 0xD800 && before <= 0xDBFF ? maxSize - 1 : maxSize
  let linesTruncated = 1
  for (let i = content.indexOf('\n', cut); i !== -1; i = content.indexOf('\n', i + 1))
    linesTruncated += 1
  return `${content.substring(0, cut)}\n\n...[${linesTruncated} line${linesTruncated === 1 ? '' : 's'} truncated]`
}

/** 官方 isTruncatedAtLimit: 已按上限截断过 (超出部分正好是截断说明) 的不再截 */
export function isTruncatedAtLimit(content: string, maxSize: number): boolean {
  if (content.length <= maxSize)
    return false
  return WEB_FETCH_TRUNCATION_MARKER.test(content.slice(maxSize)) || WEB_FETCH_TRUNCATION_MARKER.test(content.slice(maxSize - 1))
}

function isValidUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
      return false
    const host = u.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0')
      return false
    if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(host))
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
    // 不在这里截断: performWebFetch 统一按上限截断并注明截掉的行数
    return md
  }
  catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    logger.error({ error: message }, '[WEB] supermarkdown convert failed')
    throw new Error(`Built-in Web Fetch failed while converting HTML with supermarkdown: ${message}`)
  }
}

function fallbackStripHtml(html: string, sourceUrl: string): string {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).trim() : sourceUrl
  const body = decodeHtmlEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim(),
  ).slice(0, MAX_MARKDOWN_CHARS)
  return `# ${title}\n\nSource: ${sourceUrl}\n\n${body}`
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/&nbsp;/g, ' ')
}

async function fetchBuiltin(url: string): Promise<{ url: string, markdown: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': USER_AGENT, 'accept': 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8' },
      redirect: 'follow',
      signal: controller.signal,
    })
    if (!response.ok)
      throw new Error(`HTTP ${response.status} ${response.statusText}`)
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
    if (contentType.includes('text/html') || /^<!doctype html/i.test(text) || /<html[\s>]/i.test(text))
      markdown = htmlToMarkdown(text, finalUrl)
    else if (contentType.includes('application/json')) {
      try { markdown = `# ${finalUrl}\n\n\`\`\`json\n${JSON.stringify(JSON.parse(text), null, 2)}\n\`\`\`` }
      catch { markdown = `# ${finalUrl}\n\n\`\`\`\n${text}\n\`\`\`` }
    }
    else { markdown = `# ${finalUrl}\n\n${text}` }
    return { url: finalUrl, markdown }
  }
  finally { clearTimeout(timer) }
}

async function fetchJina(url: string, apiKey: string): Promise<{ url: string, markdown: string }> {
  const headers: Record<string, string> = { 'Accept': 'application/json' }
  if (apiKey)
    headers.Authorization = `Bearer ${apiKey}`
  const response = await fetch(`https://r.jina.ai/${url}`, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok)
    throw new Error(`Jina reader failed: ${response.status}`)
  const json = await response.json() as any
  const data = json.data || json
  return {
    url: data.url || url,
    markdown: data.content || data.text || '',
  }
}

async function fetchFirecrawl(url: string, apiKey: string, baseUrl?: string): Promise<{ url: string, markdown: string }> {
  const endpoint = `${(baseUrl || 'https://api.firecrawl.dev').replace(/\/+$/, '')}/v1/scrape`
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, formats: ['markdown'] }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok)
    throw new Error(`Firecrawl scrape failed: ${response.status}`)
  const json = await response.json() as any
  const data = json.data || json
  return {
    url: data.metadata?.sourceURL || url,
    markdown: data.markdown || data.content || '',
  }
}

export async function performWebFetch(url: string): Promise<{ url: string, markdown: string }> {
  if (!isValidUrl(url))
    throw new Error(`invalid or blocked URL: ${url}`)

  const cached = fetchCache.get(url)
  if (cached && cached.expiresAt > Date.now())
    return { url: cached.url, markdown: cached.markdown }

  const cfg = getFetchConfig()
  let result: { url: string, markdown: string }

  switch (cfg.provider) {
    case 'jina':
      result = await fetchJina(url, cfg.jina?.apiKey || '')
      break
    case 'firecrawl':
      result = await fetchFirecrawl(url, cfg.firecrawl?.apiKey || '', cfg.firecrawl?.baseUrl)
      break
    default:
      result = await fetchBuiltin(url)
  }
  // 官方在执行阶段截断 (web-fetch.js execute): 结果里带着截断说明, 模型知道正文不完整
  result = { url: result.url, markdown: truncateWebFetchContent(result.markdown, WEB_FETCH_MAX_CONTENT_CHARS) }

  fetchCache.set(url, { markdown: result.markdown, url: result.url, expiresAt: Date.now() + CACHE_TTL_MS })
  logger.info({ url: result.url, mdLen: result.markdown.length, provider: cfg.provider }, '[WEB] fetch completed')
  return result
}

function stripTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim(),
  )
}

function decodeDuckDuckGoHref(href: string): string {
  try {
    const u = new URL(href, 'https://duckduckgo.com')
    // searchParams.get 已解码 uddg; 再 decodeURIComponent 会把目标 URL 自身的转义 (%26 / %2F) 二次解开
    const uddg = u.searchParams.get('uddg')
    return uddg || u.toString()
  }
  catch {
    return href
  }
}

const DDG_INTERNAL_HOST = /(?:^|\.)(?:duckduckgo\.com|duck\.com)$/i

/** DDG 站内链接 (导航 / 设置 / 广告跳转 y.js) 不是搜索结果; 解析不了的也不要 */
function isDuckDuckGoInternal(url: string): boolean {
  try {
    return DDG_INTERNAL_HOST.test(new URL(url).hostname)
  }
  catch {
    return true
  }
}

// ── Search: multi-provider dispatch ──

import type { FetchProviderConfig, SearchProviderEntry, WebToolsConfig } from '../../data/defaults'

export type SearchRef = { title: string, url: string, chunk: string }

async function searchDuckDuckGo(searchTerm: string, max: number): Promise<SearchRef[]> {
  const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(searchTerm)}`
  const response = await fetch(searchUrl, {
    headers: { 'user-agent': USER_AGENT, 'accept': 'text/html' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok)
    throw new Error(`DDG search failed: ${response.status}`)
  const html = await response.text()
  // 机器人验证页没有结果, 下面的兜底会把验证页上的链接当成结果 —— 直接报错
  if (/anomaly-modal|challenge-form/i.test(html))
    throw new Error('DDG search failed: challenge page')
  const refs: SearchRef[] = []
  const regex = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,1200}?(?:<a[^>]+class="result__snippet"[^>]*>|<div[^>]+class="result__snippet"[^>]*>)([\s\S]*?)(?:<\/a>|<\/div>)/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(html)) && refs.length < max) {
    const href = decodeDuckDuckGoHref(match[1])
    const title = stripTags(match[2])
    const chunk = stripTags(match[3]).slice(0, 400)
    // 广告结果同样用 result__a, 但跳转到站内 y.js
    if (title && href && !isDuckDuckGoInternal(href))
      refs.push({ title, url: href, chunk })
  }
  if (refs.length === 0) {
    const fallback = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
    while ((match = fallback.exec(html)) && refs.length < max) {
      const href = decodeDuckDuckGoHref(match[1])
      const title = stripTags(match[2])
      if (href.startsWith('http') && !isDuckDuckGoInternal(href) && title && title.length >= 3)
        refs.push({ title, url: href, chunk: '' })
    }
  }
  return refs
}

async function searchExa(apiKey: string, searchTerm: string, max: number): Promise<SearchRef[]> {
  const res = await fetch('https://api.exa.ai/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify({ query: searchTerm, numResults: max, contents: { highlights: true } }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok)
    throw new Error(`Exa search failed: ${res.status}`)
  const json = await res.json() as any
  return (json.results || []).map((r: any) => ({
    title: r.title || '',
    url: r.url || '',
    chunk: r.highlights?.join('\n') || r.summary || r.text?.slice(0, 1000) || '',
  })).filter((r: SearchRef) => r.title && r.url)
}

async function searchTavily(apiKey: string, searchTerm: string, max: number): Promise<SearchRef[]> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query: searchTerm, max_results: max }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok)
    throw new Error(`Tavily search failed: ${res.status}`)
  const json = await res.json() as any
  return (json.results || []).map((r: any) => ({
    title: r.title || '',
    url: r.url || '',
    chunk: (r.content || '').slice(0, 1000),
  })).filter((r: SearchRef) => r.title && r.url)
}

async function searchBrave(apiKey: string, searchTerm: string, max: number): Promise<SearchRef[]> {
  const params = new URLSearchParams({ q: searchTerm, count: String(max), extra_snippets: '1' })
  const res = await fetch(`https://api.search.brave.com/res/v1/web/search?${params}`, {
    headers: { 'Accept': 'application/json', 'X-Subscription-Token': apiKey },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok)
    throw new Error(`Brave search failed: ${res.status}`)
  const json = await res.json() as any
  return (json.web?.results || []).map((r: any) => ({
    title: r.title || '',
    url: r.url || '',
    chunk: [r.description, ...(r.extra_snippets || [])].filter(Boolean).join('\n').slice(0, 1000),
  })).filter((r: SearchRef) => r.title && r.url)
}

async function searchJina(apiKey: string, searchTerm: string, max: number): Promise<SearchRef[]> {
  const headers: Record<string, string> = {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
  }
  if (apiKey)
    headers.Authorization = `Bearer ${apiKey}`
  headers['X-Respond-With'] = 'no-content'

  const response = await fetch('https://s.jina.ai/', {
    method: 'POST',
    headers,
    body: JSON.stringify({ q: searchTerm, num: max }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok)
    throw new Error(`Jina search failed: ${response.status}`)
  const json = await response.json() as any
  return (json.data || []).map((r: any) => ({
    title: r.title || '',
    url: r.url || '',
    chunk: (r.description || r.content || '').slice(0, 1000),
  })).filter((r: SearchRef) => r.title && r.url)
}

async function searchFirecrawl(apiKey: string, searchTerm: string, max: number, baseUrl?: string): Promise<SearchRef[]> {
  const endpoint = `${(baseUrl || 'https://api.firecrawl.dev').replace(/\/+$/, '')}/v1/search`
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: searchTerm, limit: max }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok)
    throw new Error(`Firecrawl search failed: ${response.status}`)
  const json = await response.json() as any
  return (json.data || []).map((r: any) => ({
    title: r.title || r.metadata?.title || '',
    url: r.url || '',
    chunk: (r.markdown || r.content || r.description || '').slice(0, 1000),
  })).filter((r: SearchRef) => r.title && r.url)
}

async function searchSerper(apiKey: string, searchTerm: string, max: number): Promise<SearchRef[]> {
  const res = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-KEY': apiKey },
    body: JSON.stringify({ q: searchTerm, num: max }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok)
    throw new Error(`Serper search failed: ${res.status}`)
  const json = await res.json() as any
  return (json.organic || []).map((r: any) => ({
    title: r.title || '',
    url: r.link || '',
    chunk: (r.snippet || '').slice(0, 1000),
  })).filter((r: SearchRef) => r.title && r.url)
}

async function searchBocha(apiKey: string, searchTerm: string, max: number): Promise<SearchRef[]> {
  const res = await fetch('https://api.bochaai.com/v1/web-search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify({ query: searchTerm, count: max, summary: true }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok)
    throw new Error(`Bocha search failed: ${res.status}`)
  const json = await res.json() as any
  return (json.data?.webPages?.value || []).map((r: any) => ({
    title: r.name || '',
    url: r.url || '',
    chunk: (r.summary || r.snippet || '').slice(0, 1000),
  })).filter((r: SearchRef) => r.title && r.url)
}

async function searchSearxng(baseUrl: string, searchTerm: string, max: number, apiKey?: string): Promise<SearchRef[]> {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base))
    throw new Error('SearXNG baseUrl must start with http:// or https://')
  const headers: Record<string, string> = { 'Accept': 'application/json' }
  if (apiKey)
    headers.Authorization = `Bearer ${apiKey}`
  const params = new URLSearchParams({ format: 'json', q: searchTerm })
  const res = await fetch(`${base}/search?${params}`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok)
    throw new Error(`SearXNG search failed: ${res.status}`)
  const json = await res.json() as any
  return (json.results || []).map((r: any) => ({
    title: r.title || '',
    url: r.url || '',
    chunk: (r.content || '').slice(0, 1000),
  })).filter((r: SearchRef) => r.title && r.url).slice(0, max)
}

async function searchWithProvider(provider: SearchProviderEntry, searchTerm: string, max: number): Promise<SearchRef[]> {
  switch (provider.type) {
    case 'duckduckgo': return searchDuckDuckGo(searchTerm, max)
    case 'exa': return searchExa(provider.apiKey!, searchTerm, max)
    case 'tavily': return searchTavily(provider.apiKey!, searchTerm, max)
    case 'brave': return searchBrave(provider.apiKey!, searchTerm, max)
    case 'jina': return searchJina(provider.apiKey || '', searchTerm, max)
    case 'firecrawl': return searchFirecrawl(provider.apiKey!, searchTerm, max, provider.baseUrl)
    case 'serper': return searchSerper(provider.apiKey!, searchTerm, max)
    case 'bocha': return searchBocha(provider.apiKey!, searchTerm, max)
    case 'searxng': return searchSearxng(provider.baseUrl || '', searchTerm, max, provider.apiKey)
    default: throw new Error(`unknown search provider: ${provider.type}`)
  }
}

function deduplicateResults(results: SearchRef[], max: number): SearchRef[] {
  const seen = new Set<string>()
  const deduped: SearchRef[] = []
  for (const r of results) {
    try {
      const u = new URL(r.url)
      const key = `${u.hostname}${u.pathname}`
      if (seen.has(key))
        continue
      seen.add(key)
      deduped.push(r)
      if (deduped.length >= max)
        break
    }
    catch {
      deduped.push(r)
    }
  }
  return deduped
}

/**
 * 并行结果按名次轮流交错: 各引擎的第 1 条, 再各引擎的第 2 条……
 * 按引擎顺序直接拼接时, 去重截断到 maxResults 会让排在前面的引擎占满名额, 其余引擎的结果全部丢弃。
 */
function interleaveByRank(lists: SearchRef[][]): SearchRef[] {
  const out: SearchRef[] = []
  const longest = Math.max(0, ...lists.map(list => list.length))
  for (let rank = 0; rank < longest; rank++) {
    for (const list of lists) {
      if (rank < list.length)
        out.push(list[rank])
    }
  }
  return out
}

export interface SearchTestResult {
  diagnostics: Array<{
    provider: SearchProviderEntry['type']
    ok: boolean
    elapsedMs: number
    count: number
    topDomain?: string
    error?: string
  }>
  total: number
}

/** 只用面板草稿并行测试所有启用的引擎, 失败就地报告, 不回退到其他引擎。 */
export async function testWebSearchProviders(query: string, draftSearchConfig: WebToolsConfig['search']): Promise<SearchTestResult> {
  const { providers, maxResults } = draftSearchConfig
  const enabled = providers.filter(p => p.enabled)
  if (enabled.length === 0)
    enabled.push({ id: 'default-ddg', type: 'duckduckgo', enabled: true })

  const tests = await Promise.all(enabled.map(async (p) => {
    const start = Date.now()
    try {
      const results = await searchWithProvider(p, query, maxResults)
      const url = results[0]?.url
      const topDomain = url && URL.canParse(url) ? new URL(url).hostname : undefined
      return {
        results,
        diagnostic: { provider: p.type, ok: true, elapsedMs: Date.now() - start, count: results.length, topDomain },
      }
    }
    catch (e) {
      let error = e instanceof Error ? e.message : String(e)
      for (const { apiKey } of providers) {
        if (apiKey)
          error = error.replaceAll(apiKey, '[redacted]')
      }
      return {
        results: [],
        diagnostic: { provider: p.type, ok: false, elapsedMs: Date.now() - start, count: 0, error: error.slice(0, 200) },
      }
    }
  }))
  const merged = interleaveByRank(tests.map(t => t.results))
  return { diagnostics: tests.map(t => t.diagnostic), total: deduplicateResults(merged, maxResults).length }
}

/** 所有可用引擎都失败: 抛出汇总错误, 由工具结果如实告诉模型, 不能伪装成「没有搜到」 */
function allProvidersFailed(failures: string[]): Error {
  return new Error(`All search providers failed — ${failures.join('; ')}`)
}

/** 启用的引擎都失败后回退 DDG (未启用 DDG 时); DDG 也失败则抛汇总错误 */
async function fallbackToDuckDuckGo(enabled: SearchProviderEntry[], failures: string[], searchTerm: string, max: number): Promise<SearchRef[]> {
  if (enabled.some(p => p.type === 'duckduckgo'))
    throw allProvidersFailed(failures)
  logger.warn({ failures }, '[WEB] all enabled search providers failed, fallback to DDG')
  try {
    return await searchDuckDuckGo(searchTerm, max)
  }
  catch (e) {
    throw allProvidersFailed([...failures, `duckduckgo: ${(e as Error).message}`])
  }
}

export async function performWebSearch(searchTerm: string, config?: WebToolsConfig['search']): Promise<SearchRef[]> {
  const cfg = config ?? getSearchConfig()
  const enabled = cfg.providers.filter(p => p.enabled && (
    p.type === 'searxng' ? Boolean(p.baseUrl?.trim()) : p.type === 'duckduckgo' || p.apiKey
  ))
  if (enabled.length === 0) {
    return searchDuckDuckGo(searchTerm, cfg.maxResults)
  }

  const failures: string[] = []

  if (cfg.parallel && enabled.length > 1) {
    const settled = await Promise.allSettled(
      enabled.map(p => searchWithProvider(p, searchTerm, cfg.maxResults)),
    )
    const lists: SearchRef[][] = []
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        lists.push(r.value)
      }
      else {
        failures.push(`${enabled[i].type}: ${r.reason?.message}`)
        logger.warn({ provider: enabled[i].type, error: r.reason?.message }, '[WEB] parallel search provider failed')
      }
    })
    if (lists.length === 0)
      return fallbackToDuckDuckGo(enabled, failures, searchTerm, cfg.maxResults)
    const merged = interleaveByRank(lists)
    const deduped = deduplicateResults(merged, cfg.maxResults)
    logger.info({ searchTerm, providers: enabled.length, failed: failures.length, total: merged.length, deduped: deduped.length }, '[WEB] parallel search completed')
    return deduped
  }

  // 串行: 按配置顺序逐个尝试已启用的引擎, 前一个失败再试下一个
  for (const provider of enabled) {
    try {
      const results = await searchWithProvider(provider, searchTerm, cfg.maxResults)
      logger.info({ searchTerm, provider: provider.type, results: results.length }, '[WEB] search completed')
      return results
    }
    catch (e) {
      failures.push(`${provider.type}: ${(e as Error).message}`)
      logger.warn({ provider: provider.type, error: (e as Error).message }, '[WEB] search provider failed')
    }
  }
  return fallbackToDuckDuckGo(enabled, failures, searchTerm, cfg.maxResults)
}
