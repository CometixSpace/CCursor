import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_WEB_TOOLS } from '../data/defaults'

/**
 * performWebFetch 的正文截断, 照官方在执行阶段做 (web-fetch.js execute → truncateContent):
 * 此前各抓取源静默 slice 到 10 万字符, 模型看不出正文不完整。
 * 配置指向临时文件, fetch 全部 mock, 不读 ~/.ccursor。
 */

let dir = ''

async function loadWeb(body: string, contentType = 'text/plain') {
  vi.resetModules()
  dir = mkdtempSync(join(tmpdir(), 'ccursor-web-fetch-'))
  const file = join(dir, 'web-tools.json')
  writeFileSync(file, JSON.stringify(DEFAULT_WEB_TOOLS))
  const paths = await import('../config/paths')
  vi.spyOn(paths, 'getWebToolsFilePath').mockReturnValue(file)
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const response = new Response(body, { headers: { 'content-type': contentType } })
    Object.defineProperty(response, 'url', { value: String(input) })
    return response
  }))
  return import('../handlers/agent/web')
}

beforeEach(() => {
  dir = ''
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (dir)
    rmSync(dir, { recursive: true, force: true })
})

it('超过上限的正文截断后注明截掉了多少行', async () => {
  const web = await loadWeb(`${'a'.repeat(120_000)}\nline 2\nline 3`)
  const { markdown } = await web.performWebFetch('https://doc.example/long')

  const header = '# https://doc.example/long\n\n'
  expect(markdown).toBe(`${header}${'a'.repeat(100_000 - header.length)}\n\n...[3 lines truncated]`)
  expect(web.isTruncatedAtLimit(markdown, web.WEB_FETCH_MAX_CONTENT_CHARS)).toBe(true)
})

it('上限以内的正文原样返回', async () => {
  const web = await loadWeb('short body')
  expect((await web.performWebFetch('https://doc.example/short')).markdown).toBe('# https://doc.example/short\n\nshort body')
})
