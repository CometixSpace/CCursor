import type { SearchProviderEntry } from '../../data/defaults'
import type { SearchRef, SearchRequest } from './webSearch'
import { arr, obj, str } from './toolkit/shared'
import { allowedUrl, clipText } from './webSearch'

export type WebRequest = (url: string, init?: RequestInit) => Promise<Response>

export interface ProviderResults {
  references: SearchRef[]
  answer?: string
}

interface ProviderPage {
  title: string
  url: string
  chunk: string
  publishedDate?: string
  score?: unknown
}

const FRESHNESS = {
  day: { days: 1, brave: 'pd', tbs: 'qdr:d', bocha: 'oneDay' },
  week: { days: 7, brave: 'pw', tbs: 'qdr:w', bocha: 'oneWeek' },
  month: { days: 30, brave: 'pm', tbs: 'qdr:m', bocha: 'oneMonth' },
  year: { days: 365, brave: 'py', tbs: 'qdr:y', bocha: 'oneYear' },
}

export const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Cursor/3.4 Chrome/131.0.0.0 Safari/537.36'

function decodeHtml(text: string): string {
  return text.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', '\'').replaceAll('&nbsp;', ' ')
}

function stripTags(html: string): string {
  return decodeHtml(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function duckDuckGoUrl(href: string): string | undefined {
  try {
    const link = new URL(decodeHtml(href), 'https://duckduckgo.com')
    const internal = /(?:^|\.)(?:duckduckgo\.com|duck\.com)$/
    // URLSearchParams already unescapes uddg. Decoding twice corrupts escaped
    // delimiters in the destination's own query string.
    const target = internal.test(link.hostname) && /^\/l\/?$/.test(link.pathname)
      ? new URL(link.searchParams.get('uddg') ?? '')
      : link
    if (internal.test(target.hostname) || !/^https?:$/.test(target.protocol))
      return
    return target.href
  }
  catch {
    return undefined
  }
}

async function searchDuckDuckGo(request: WebRequest, query: string): Promise<ProviderPage[]> {
  const response = await request(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { 'user-agent': USER_AGENT, 'accept': 'text/html' },
  })
  const html = await response.text()
  if (/anomaly-modal|challenge-form/i.test(html))
    throw new Error('DuckDuckGo returned a challenge page')

  const pages: ProviderPage[] = []
  // Match result anchors in both HTML and Lite layouts, regardless of attribute
  // order. Do not fall back to collecting every link on the page.
  const anchors = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
  for (const match of html.matchAll(anchors)) {
    const attrs = match[1]
    const href = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1]
    if (!href || !/\bresult__a\b|\bresult-link\b|\/l\/?\?uddg=/i.test(attrs))
      continue
    if (/\b(?:ad|ads|sponsored|nav|result__url|result__snippet|result__icon-link)\b/i.test(attrs))
      continue
    const url = duckDuckGoUrl(href)
    const title = stripTags(match[2])
    if (!title || !url)
      continue
    const after = html.slice(match.index + match[0].length, match.index + match[0].length + 2400)
    const snippet = after.split(/<a\b[^>]+\bresult__a\b/i, 1)[0]
      .match(/<(?:a|div|td)\b[^>]+\b(?:result__snippet|result-snippet)\b[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i)
    pages.push({ title, url, chunk: stripTags(snippet?.[1] ?? '') })
  }
  return pages
}

function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value))
    throw new Error('Invalid response (missing result list)')
  return value.map(obj)
}

function joined(value: unknown): string {
  return arr(value).map(item => str(item)).filter(Boolean).join('\n')
}

function page(row: Record<string, unknown>, chunk: string, publishedDate?: string): ProviderPage {
  return { title: str(row.title), url: str(row.url), chunk, publishedDate, score: row.score }
}

// Engines without native domain-filter API fields need query-level site: hints
// so post-filtering does not discard an entire page of unfiltered results.
function scopedQuery(query: string, params: SearchRequest): string {
  const clauses = [query]
  if (params.includeDomains.length === 1)
    clauses.push(`site:${params.includeDomains[0]}`)
  else if (params.includeDomains.length > 1 && params.includeDomains.length <= 3)
    clauses.push(`(${params.includeDomains.map(d => `site:${d}`).join(' OR ')})`)
  for (const domain of params.excludeDomains.slice(0, 3))
    clauses.push(`-site:${domain}`)
  return clauses.join(' ')
}

export async function searchWithProvider(
  provider: SearchProviderEntry,
  query: string,
  params: SearchRequest,
  maxSnippetChars: number,
  request: WebRequest,
): Promise<ProviderResults> {
  const { type, options = {} } = provider
  const key = provider.apiKey?.trim() ?? ''
  if (!key && !['duckduckgo', 'jina', 'searxng'].includes(type))
    throw new Error('API key required')
  const auth: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {}
  const { maxResults: max, topic, timeRange, depth } = params
  const include = params.includeDomains.length ? params.includeDomains : undefined
  const exclude = params.excludeDomains.length ? params.excludeDomains : undefined
  const range = timeRange && FRESHNESS[timeRange]
  const filteredQuery = scopedQuery(query, params)

  async function json(url: string, headers: Record<string, string>, body?: Record<string, unknown>) {
    const response = await request(url, body
      ? { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { headers })
    return obj(await response.json())
  }

  let pages: ProviderPage[]
  let answer: string | undefined
  switch (type) {
    case 'duckduckgo':
      pages = await searchDuckDuckGo(request, filteredQuery)
      break
    case 'exa': {
      const recent = timeRange === 'day' || timeRange === 'week' || topic === 'news'
      const result = await json('https://api.exa.ai/search', { 'x-api-key': key }, {
        query,
        numResults: max,
        type: options.exaType ?? (depth === 'deep' ? 'deep' : 'auto'),
        contents: {
          highlights: { maxCharacters: maxSnippetChars, numSentences: 4 },
          livecrawl: options.exaLivecrawl ?? (recent ? 'preferred' : 'fallback'),
        },
        includeDomains: include,
        excludeDomains: exclude,
        startPublishedDate: range && new Date(Date.now() - range.days * 86_400_000).toISOString(),
      })
      pages = rows(result.results).map(r => page(r, joined(r.highlights) || str(r.summary) || str(r.text), str(r.publishedDate)))
      break
    }
    case 'tavily': {
      const includeAnswer = options.tavilyIncludeAnswer !== false
      const result = await json('https://api.tavily.com/search', auth, {
        query,
        max_results: Math.min(20, max),
        search_depth: depth === 'deep' ? 'advanced' : options.tavilyDepth ?? 'basic',
        include_answer: includeAnswer,
        topic,
        time_range: timeRange,
        include_domains: include,
        exclude_domains: exclude,
      })
      if (includeAnswer)
        answer = str(result.answer)
      pages = rows(result.results).map(r => page(r, str(r.content), str(r.published_date)))
      break
    }
    case 'brave': {
      const search = new URLSearchParams({ q: filteredQuery, count: String(Math.min(20, max)), extra_snippets: 'true' })
      if (range)
        search.set('freshness', range.brave)
      const result = await json(`https://api.search.brave.com/res/v1/web/search?${search}`, { 'Accept': 'application/json', 'X-Subscription-Token': key })
      pages = rows(obj(result.web).results).map(r => page(r, [str(r.description), joined(r.extra_snippets)].filter(Boolean).join('\n'), str(r.page_age)))
      break
    }
    case 'jina': {
      const headers: Record<string, string> = { Accept: 'application/json', ...auth }
      if (!options.jinaFullContent)
        headers['X-Respond-With'] = 'no-content'
      const result = await json('https://s.jina.ai/', headers, { q: filteredQuery, num: max })
      pages = rows(result.data).map(r => page(r, str(r.content) || str(r.description)))
      break
    }
    case 'firecrawl': {
      const base = (provider.baseUrl?.trim() || 'https://api.firecrawl.dev').replace(/\/+$/, '')
      const result = await json(`${base}/v1/search`, auth, { query: filteredQuery, limit: max, tbs: range?.tbs })
      pages = rows(result.data).map(r => ({
        title: str(r.title) || str(obj(r.metadata).title),
        url: str(r.url),
        chunk: str(r.markdown) || str(r.content) || str(r.description),
      }))
      break
    }
    case 'serper': {
      const news = topic === 'news'
      const result = await json(`https://google.serper.dev/${news ? 'news' : 'search'}`, { 'X-API-KEY': key }, {
        q: filteredQuery,
        num: max,
        gl: options.serperGl || undefined,
        hl: options.serperHl || undefined,
        tbs: range?.tbs,
      })
      const box = obj(result.answerBox)
      answer = str(box.answer) || str(box.snippet) || joined(box.snippetHighlighted) || str(obj(result.knowledgeGraph).description)
      pages = rows((news ? result.news : result.organic) ?? (answer ? [] : undefined))
        .map(r => page(r, str(r.snippet), str(r.date)))
      break
    }
    case 'bocha': {
      const result = await json('https://api.bochaai.com/v1/web-search', auth, {
        query: filteredQuery,
        count: max,
        summary: true,
        freshness: range?.bocha ?? 'noLimit',
      })
      pages = rows(obj(obj(result.data).webPages).value).map(r => ({
        title: str(r.name),
        url: str(r.url),
        chunk: str(r.summary) || str(r.snippet),
        publishedDate: str(r.datePublished),
      }))
      break
    }
    case 'searxng': {
      const base = provider.baseUrl?.trim().replace(/\/+$/, '')
      if (!base || !/^https?:\/\//i.test(base))
        throw new Error('SearXNG requires an HTTP(S) base URL')
      const search = new URLSearchParams({ format: 'json', q: filteredQuery, categories: topic })
      if (timeRange)
        search.set('time_range', timeRange)
      const engines = options.searxngEngines
      if (engines?.length)
        search.set('engines', Array.isArray(engines) ? engines.join(',') : engines)
      const result = await json(`${base}/search?${search}`, auth)
      pages = rows(result.results).map(r => page(r, str(r.content), str(r.publishedDate)))
      break
    }
    default:
      throw new Error(`Unknown search provider: ${type}`)
  }

  const references: SearchRef[] = []
  for (const item of pages) {
    if (!item.title.trim() || !allowedUrl(item.url, params))
      continue
    references.push({
      title: item.title.trim(),
      url: item.url,
      chunk: clipText(item.chunk.trim(), maxSnippetChars),
      sources: [type],
      query,
      ...(item.publishedDate ? { publishedDate: item.publishedDate } : {}),
      ...(typeof item.score === 'number' ? { score: item.score } : {}),
    })
  }
  return { references, answer: answer?.trim() || undefined }
}
