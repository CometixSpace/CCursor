import { arr, num, str } from './toolkit/shared'

export const TIME_RANGES = ['day', 'week', 'month', 'year'] as const
export const MAX_QUERIES = 4

export interface SearchRequest {
  queries: string[]
  maxResults: number
  timeRange?: typeof TIME_RANGES[number]
  includeDomains: string[]
  excludeDomains: string[]
  topic: 'news' | 'general'
  depth: 'deep' | 'fast'
}

export interface SearchRef {
  title: string
  url: string
  chunk: string
  sources: string[]
  publishedDate?: string
  score?: number
  query?: string
}

function strings(value: unknown): string[] {
  return arr(value).map(item => str(item).trim()).filter(Boolean)
}

export function searchQueries(input: Record<string, unknown>): string[] {
  const term = str(input.search_term).trim() || str(input.searchTerm).trim()
  const queries = [term, ...strings(input.queries)].filter(Boolean)
  return [...new Set(queries)].slice(0, MAX_QUERIES)
}

function domains(value: unknown): string[] {
  return strings(value).map((item) => {
    const host = item.toLowerCase().replace(/^\*\./, '').replace(/\.$/, '')
    if (!host || /[/?#@:\s]/.test(host))
      throw new Error(`Expected a domain name, received "${item}"`)
    return new URL(`https://${host}`).hostname
  })
}

export function parseSearchRequest(input: string | Record<string, unknown>, maxResults: number): SearchRequest {
  const args = typeof input === 'string' ? { search_term: input } : input
  const queries = searchQueries(args)
  if (!queries.length)
    throw new Error('WebSearch requires search_term or at least one non-empty query in queries')
  return {
    queries,
    maxResults: Math.max(1, Math.min(25, Math.floor(num(args.max_results, maxResults)))),
    timeRange: TIME_RANGES.find(range => range === args.time_range),
    includeDomains: domains(args.include_domains),
    excludeDomains: domains(args.exclude_domains),
    topic: args.topic === 'news' ? 'news' : 'general',
    depth: args.depth === 'deep' ? 'deep' : 'fast',
  }
}

export function allowedUrl(url: string, request: SearchRequest): boolean {
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol))
      return false
    const host = parsed.hostname.replace(/\.$/, '')
    const matches = (domain: string) => host === domain || host.endsWith(`.${domain}`)
    return (!request.includeDomains.length || request.includeDomains.some(matches))
      && !request.excludeDomains.some(matches)
  }
  catch {
    return false
  }
}

const TRACKING_PARAM = /^(?:utm_.*|fbclid|gclid|spm|ref|mc_cid|mc_eid)$/i

// Normalize only the comparison key. Keep the provider's working URL for citations.
export function canonicalUrl(url: string): string {
  const parsed = new URL(url)
  parsed.hostname = parsed.hostname.replace(/^www\./, '')
  parsed.hash = ''
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/'
  for (const name of [...parsed.searchParams.keys()]) {
    if (TRACKING_PARAM.test(name))
      parsed.searchParams.delete(name)
  }
  parsed.searchParams.sort()
  return parsed.href
}

// Each ranked list contributes once per URL. Stable sort preserves the input
// order on ties, independently of request completion time.
export function fuseSearchResults(lists: SearchRef[][], maxResults = Infinity): SearchRef[] {
  const ranked = new Map<string, { ref: SearchRef, weight: number }>()
  for (const list of lists) {
    const seen = new Set<string>()
    for (const ref of list) {
      const key = canonicalUrl(ref.url)
      if (seen.has(key))
        continue
      seen.add(key)
      const weight = 1 / (20 + seen.size)
      const prior = ranked.get(key)
      if (!prior) {
        ranked.set(key, { ref: { ...ref }, weight })
        continue
      }
      prior.weight += weight
      prior.ref.sources = [...new Set([...prior.ref.sources, ...ref.sources])]
      prior.ref.publishedDate ??= ref.publishedDate
      prior.ref.score ??= ref.score
      if (ref.chunk.length > prior.ref.chunk.length)
        prior.ref.chunk = ref.chunk
    }
  }
  return [...ranked.values()]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, maxResults)
    .map(entry => entry.ref)
}

// Keep the ellipsis inside the budget and avoid splitting UTF-16 surrogate pairs.
export function clipText(text: string, limit: number): string {
  if (limit <= 0)
    return ''
  if (text.length <= limit)
    return text
  const end = limit - 1
  const prefix = text.slice(0, end).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
  const boundary = Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf(' '))
  return `${boundary > end * 0.9 ? prefix.slice(0, boundary) : prefix}…`
}
