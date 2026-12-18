import type { WebToolsConfig } from '../data/defaults'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { updateWebTools } from '../config/searchConfigStore'
import { performWebFetch, performWebSearch } from '../handlers/agent/web'

// 只在临时目录读写 web-tools.json, 不碰 ~/.ccursor。
let tmpDir: string
vi.mock('../config/paths', () => ({
  getWebToolsFilePath: () => join(tmpDir, 'web-tools.json'),
}))

const search: WebToolsConfig['search'] = {
  providers: [{ id: 'exa', type: 'exa', enabled: true, apiKey: 'k' }],
  parallel: false,
  maxResults: 4,
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json({ results: [{ title: url, url }] })))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('相同搜索 5 分钟内复用结果, 命中不续期', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const refs = await performWebSearch('  web   tools ', search)
  vi.advanceTimersByTime(5 * 60_000 - 1)
  expect(await performWebSearch('web tools', { ...search })).toEqual(refs)
  expect(fetch).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1)
  await performWebSearch('web tools', search)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('搜索词、条数或同一引擎的 API Key 不同, 不共用结果', async () => {
  await performWebSearch('a', search)
  await performWebSearch('b', search)
  await performWebSearch('a', { ...search, maxResults: 1 })
  await performWebSearch('a', { ...search, providers: [{ ...search.providers[0], apiKey: 'other' }] })
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('最多保留 100 条, 先写入的先淘汰, 命中不改变顺序', async () => {
  for (let i = 0; i < 100; i++)
    await performWebSearch(String(i), search)
  await performWebSearch('0', search)
  expect(fetch).toHaveBeenCalledTimes(100)
  await performWebSearch('100', search)
  await performWebSearch('1', search)
  expect(fetch).toHaveBeenCalledTimes(101)
  await performWebSearch('0', search)
  expect(fetch).toHaveBeenCalledTimes(102)
})

it.each([true, false])('部分引擎失败不缓存, 下次重试失败的引擎 (parallel=%s)', async (parallel) => {
  const cfg: WebToolsConfig['search'] = {
    ...search,
    parallel,
    providers: [...search.providers, { id: 'tavily', type: 'tavily', enabled: true, apiKey: 'k' }],
  }
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }))
  const partial = await performWebSearch('q', cfg)
  expect(partial.map(r => r.url)).toEqual(['https://api.tavily.com/search'])
  const recovered = await performWebSearch('q', cfg)
  expect(recovered[0].url).toBe('https://api.exa.ai/search')
})

it('修改 web-tools.json 同时清空搜索和抓取缓存', async ({ onTestFinished }) => {
  tmpDir = mkdtempSync(join(tmpdir(), 'ccursor-web-'))
  onTestFinished(() => rmSync(tmpDir, { recursive: true, force: true }))
  await updateWebTools((draft) => {
    draft.search = search
  })
  const url = 'https://example.com/'
  for (let i = 0; i < 2; i++) {
    await performWebSearch('q')
    await performWebFetch(url)
  }
  expect(fetch).toHaveBeenCalledTimes(2)

  // 只改抓取配置, 搜索的缓存键不变。
  await updateWebTools((draft) => {
    draft.fetch.provider = 'jina'
  })
  await performWebSearch('q')
  await performWebFetch(url)
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(vi.mocked(fetch).mock.lastCall?.[0]).toBe(`https://r.jina.ai/${url}`)
})
