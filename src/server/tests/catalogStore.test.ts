import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  getCatalogMeta,
  refreshCatalogFromRemote,
  resetCatalogCacheForTests,
  searchCatalog,
} from '../config/catalogStore'
import { getModelsCatalogFilePath } from '../config/paths'

function makeSyntheticRawCatalog(providerCount: number, modelsPerProvider: number, prefix = 'model') {
  const raw: Record<string, any> = {}
  for (let p = 0; p < providerCount; p++) {
    const pKey = `provider-${p}`
    const models: Record<string, any> = {}
    for (let m = 0; m < modelsPerProvider; m++) {
      const id = `${prefix}-${p}-${m}`
      models[id] = {
        id,
        name: `Model ${prefix} ${p}-${m}`,
        reasoning: m % 2 === 0,
        tool_call: true,
        release_date: '2026-12-30',
        modalities: { input: ['text', 'image'], output: ['text'] },
        limit: { context: 200_000, output: 64_000 },
      }
    }
    raw[pKey] = { id: pKey, name: `Provider ${p}`, models }
  }
  return raw
}

function makeMockResponse(body: string, status = 200, statusText = 'OK') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    text: async () => body,
  } as unknown as Response
}

describe('catalogStore hot-reload & remote refresh', () => {
  afterEach(() => {
    resetCatalogCacheForTests()
    const path = getModelsCatalogFilePath()
    if (existsSync(path))
      rmSync(path, { force: true })
  })

  it('auto-reloads catalog when models-catalog.json appears or changes on disk', () => {
    const path = getModelsCatalogFilePath()
    if (existsSync(path))
      rmSync(path, { force: true })

    // 1. 初始缺失
    const missingMeta = getCatalogMeta()
    expect(missingMeta.available).toBe(false)
    expect(missingMeta.modelCount).toBe(0)
    expect(missingMeta.updatedAt).toBeNull()
    expect(searchCatalog('alpha')).toEqual([])

    // 2. 磁盘上新写入 catalog 文件 → 立即自动加载，无需重启
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(makeSyntheticRawCatalog(2, 3, 'alpha')), 'utf-8')
    const meta1 = getCatalogMeta()
    expect(meta1.available).toBe(true)
    expect(meta1.providerCount).toBe(2)
    expect(meta1.modelCount).toBe(6)
    expect(meta1.updatedAt).toBeTypeOf('number')
    expect(searchCatalog('alpha-0-0', 5)[0]?.id).toBe('alpha-0-0')

    // 3. 安装器或外部进程替换文件 → stat(mtimeMs:size) 变化立即热重载
    const nextJson = JSON.stringify(makeSyntheticRawCatalog(3, 4, 'beta-next'))
    writeFileSync(path, nextJson, 'utf-8')
    const future = new Date(Date.now() + 5000)
    utimesSync(path, future, future)

    const meta2 = getCatalogMeta()
    expect(meta2.providerCount).toBe(3)
    expect(meta2.modelCount).toBe(12)
    expect(searchCatalog('beta-next-2-3', 5)[0]?.id).toBe('beta-next-2-3')
    expect(searchCatalog('alpha-0-0', 5)).toEqual([])
  })

  it('refreshes catalog from remote, atomically writes to disk, and updates cache immediately', async () => {
    const path = getModelsCatalogFilePath()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(makeSyntheticRawCatalog(2, 5, 'old')), 'utf-8')
    expect(getCatalogMeta().modelCount).toBe(10)

    const remotePayload = JSON.stringify(makeSyntheticRawCatalog(6, 10, 'fresh'))
    const result = await refreshCatalogFromRemote({
      fetchImpl: async () => makeMockResponse(remotePayload, 200),
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.prevModelCount).toBe(10)
      expect(result.deltaModels).toBe(50)
      expect(result.meta.available).toBe(true)
      expect(result.meta.providerCount).toBe(6)
      expect(result.meta.modelCount).toBe(60)
    }

    // 磁盘已原子更新且内存立即可查
    expect(readFileSync(path, 'utf-8')).toBe(remotePayload)
    expect(searchCatalog('fresh-5-9', 5)[0]?.id).toBe('fresh-5-9')
  })

  it('refuses to overwrite existing catalog on HTTP error, invalid JSON, or tiny payload', async () => {
    const path = getModelsCatalogFilePath()
    mkdirSync(dirname(path), { recursive: true })
    const healthyJson = JSON.stringify(makeSyntheticRawCatalog(6, 10, 'healthy'))
    writeFileSync(path, healthyJson, 'utf-8')
    expect(getCatalogMeta().modelCount).toBe(60)

    // 1. HTTP 502
    const r502 = await refreshCatalogFromRemote({
      fetchImpl: async () => makeMockResponse('Bad Gateway', 502, 'Bad Gateway'),
    })
    expect(r502.ok).toBe(false)
    expect(readFileSync(path, 'utf-8')).toBe(healthyJson)

    // 2. HTML/非法 JSON (如代理劫持页)
    const rHtml = await refreshCatalogFromRemote({
      fetchImpl: async () => makeMockResponse('<html>blocked</html>', 200),
    })
    expect(rHtml.ok).toBe(false)
    expect(readFileSync(path, 'utf-8')).toBe(healthyJson)

    // 3. 空壳 JSON (条目数过少)
    const rTiny = await refreshCatalogFromRemote({
      fetchImpl: async () => makeMockResponse(JSON.stringify(makeSyntheticRawCatalog(1, 2, 'tiny')), 200),
    })
    expect(rTiny.ok).toBe(false)
    expect(readFileSync(path, 'utf-8')).toBe(healthyJson)
    expect(getCatalogMeta().modelCount).toBe(60)
  })
})
