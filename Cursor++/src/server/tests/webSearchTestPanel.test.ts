import type { WebToolsConfig } from '../data/defaults'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import * as paths from '../config/paths'
import { getWebTools } from '../config/searchConfigStore'
import { testWebSearchProviders } from '../handlers/agent/web'

// 只替换配置路径, 用真实的 store 检查内存和磁盘上的配置。
const dir = mkdtempSync(join(tmpdir(), 'web-search-test-'))
const file = join(dir, 'web-tools.json')
const saved: WebToolsConfig = {
  $schemaVersion: 1,
  search: { providers: [], parallel: true, maxResults: 15 },
  fetch: { provider: 'builtin' },
}
const request = vi.fn<typeof fetch>()

beforeAll(() => {
  vi.spyOn(paths, 'getWebToolsFilePath').mockReturnValue(file)
  writeFileSync(file, JSON.stringify(saved))
})

beforeEach(() => {
  vi.stubGlobal('fetch', request.mockReset())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

afterAll(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

it('串行草稿也并行测试所有启用的引擎, 分别计时, 合并后去重', async () => {
  vi.useFakeTimers()
  const shared = { title: 'Shared', url: 'https://shared.example/page' }
  const other = { title: 'Other', url: 'https://other.example:8443/path' }
  request.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => {
    resolve(Response.json({ results: [shared] }))
  }, 30)))
  request.mockResolvedValueOnce(Response.json({ data: [other, shared] }))
  request.mockRejectedValueOnce(new Error('Invalid key: bad.+key (bad.+key)'))

  const pending = testWebSearchProviders('Cursor IDE', {
    parallel: false,
    maxResults: 5,
    providers: [
      { id: 'exa', type: 'exa', enabled: true, apiKey: 'exa-key' },
      { id: 'ddg', type: 'duckduckgo', enabled: false },
      { id: 'fc', type: 'firecrawl', enabled: true, apiKey: 'fc-key', baseUrl: 'https://fc.example/' },
      { id: 'brave', type: 'brave', enabled: true, apiKey: 'bad.+key' },
    ],
  })
  expect(request).toHaveBeenCalledTimes(3)
  expect(request.mock.calls[1][0]).toBe('https://fc.example/v1/search')
  expect(request.mock.calls[1][1]?.body).toBe(JSON.stringify({ query: 'Cursor IDE', limit: 5 }))
  await vi.advanceTimersByTimeAsync(30)
  expect(await pending).toEqual({
    diagnostics: [
      { provider: 'exa', ok: true, elapsedMs: 30, count: 1, topDomain: 'shared.example' },
      { provider: 'firecrawl', ok: true, elapsedMs: 0, count: 2, topDomain: 'other.example' },
      { provider: 'brave', ok: false, elapsedMs: 0, count: 0, error: 'Invalid key: [redacted] ([redacted])' },
    ],
    total: 2,
  })
})

it('没有启用的引擎时只测 DDG, 零结果也算成功', async () => {
  request.mockResolvedValueOnce(new Response(''))
  const result = await testWebSearchProviders('q', {
    parallel: false,
    maxResults: 5,
    providers: [{ id: 'exa', type: 'exa', enabled: false }],
  })
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0][0]).toBe('https://html.duckduckgo.com/html/?q=q')
  expect(result).toMatchObject({ diagnostics: [{ provider: 'duckduckgo', ok: true, count: 0 }], total: 0 })
})

it('引擎失败不回退, 测试草稿不改 getWebTools() 和 web-tools.json', async () => {
  expect(getWebTools()).toEqual(saved)
  request.mockResolvedValueOnce(new Response('', { status: 401 }))
  const result = await testWebSearchProviders('q', {
    parallel: false,
    maxResults: 5,
    providers: [{ id: 'exa', type: 'exa', enabled: true, apiKey: 'draft-key' }],
  })
  expect(request).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({ diagnostics: [{ provider: 'exa', ok: false, error: 'Exa search failed: 401' }], total: 0 })
  expect(getWebTools()).toEqual(saved)
  expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(saved))
})
