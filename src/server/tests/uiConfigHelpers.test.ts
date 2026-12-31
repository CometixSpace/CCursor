import type { ProviderDraft } from '../../ui/webview/types'
import * as acorn from 'acorn'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHtml } from '../../ui/components/layout'
import {
  deriveDisplayName,
  formatTokenShort,
  headersToRows,
  parseTokenInput,
  providersEqual,
  rowsToHeaders,
  stripProviderUiFields,
} from '../../ui/webview/canonical'
import { validateProvider } from '../../ui/webview/validation'
import { matchCatalogEntry, resetCatalogCacheForTests, searchCatalog, setCatalogForTests } from '../config/catalogStore'

function baseProvider(overrides: Partial<ProviderDraft> = {}): ProviderDraft {
  return {
    id: 'provider-1',
    name: 'Anthropic',
    type: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    auth: { kind: 'apiKey', value: 'sk-ant-test' },
    models: [
      {
        id: 'model-1',
        apiModel: 'claude-sonnet-4-5',
        displayName: 'Claude Sonnet 4.5',
        thinking: true,
        thinkingLevel: 'high',
        contextTokenLimit: 200_000,
        maxOutputTokens: 16_384,
        defaultOn: true,
      },
    ],
    ...overrides,
  }
}

describe('ui canonical & token helpers', () => {
  it('parses shorthand token inputs and integers accurately', () => {
    expect(parseTokenInput('')).toBeUndefined()
    expect(parseTokenInput('   ')).toBeUndefined()
    expect(parseTokenInput('200k')).toBe(200_000)
    expect(parseTokenInput('200K')).toBe(200_000)
    expect(parseTokenInput('1m')).toBe(1_000_000)
    expect(parseTokenInput('1.5M')).toBe(1_500_000)
    expect(parseTokenInput('128,000')).toBe(128_000)
    expect(parseTokenInput('-1')).toBe(-1)
    expect(parseTokenInput('0')).toBe(0)
    expect(Number.isNaN(parseTokenInput('abc') as number)).toBe(true)
  })

  it('formats token counts into compact labels', () => {
    expect(formatTokenShort(200_000)).toBe('200K')
    expect(formatTokenShort(1_000_000)).toBe('1M')
    expect(formatTokenShort(1_500_000)).toBe('1.5M')
    expect(formatTokenShort(8_192)).toBe('8K')
    expect(formatTokenShort(0)).toBe('')
    expect(formatTokenShort(undefined)).toBe('')
  })

  it('round-trips headers between KV rows and object', () => {
    const rows = headersToRows({ 'anthropic-beta': 'interleaved-thinking-2025-05-14', 'X-Custom': '1' })
    expect(rows).toHaveLength(2)
    rows.push({ id: 'empty', key: '   ', value: 'ignored' })
    expect(rowsToHeaders(rows)).toEqual({
      'anthropic-beta': 'interleaved-thinking-2025-05-14',
      'X-Custom': '1',
    })
    expect(rowsToHeaders([])).toBeUndefined()
  })

  it('derives readable display names, checks provider equality, and strips Proxy wrappers for postMessage', () => {
    expect(deriveDisplayName('anthropic/claude-sonnet-4-5')).toBe('claude-sonnet-4-5')
    expect(deriveDisplayName('gemini-2.5-pro', 'Gemini 2.5 Pro')).toBe('Gemini 2.5 Pro')
    const p1 = baseProvider()
    const p2 = baseProvider()
    expect(providersEqual(p1, p2)).toBe(true)

    // 模拟 Alpine.js 嵌套响应式 Proxy，确保 stripProviderUiFields 结果可通过 structuredClone (MessagePort.postMessage)
    const wrapProxy = <T extends object>(obj: T): T => new Proxy(obj, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver)
        return val && typeof val === 'object' ? wrapProxy(val) : val
      },
    })
    const proxied = wrapProxy({
      ...baseProvider(),
      models: [{ ...baseProvider().models[0], _rowKey: 'row-1', _autoId: false, _savedId: 'model-1', aliases: ['model-4vauvz'] }],
    })
    const stripped = stripProviderUiFields(proxied)
    expect(() => structuredClone(stripped)).not.toThrow()
    expect((stripped.models as any[])[0]._rowKey).toBeUndefined()
    expect((stripped.models as any[])[0].aliases).toEqual(['model-4vauvz'])
  })
})

describe('ui provider validation', () => {
  it('accepts valid Gemini thinking budgets including -1 (auto) and 0 (off)', () => {
    const geminiAuto = baseProvider({
      type: 'gemini',
      models: [{
        id: 'm-g1',
        apiModel: 'gemini-2.5-flash',
        displayName: 'Gemini 2.5 Flash',
        thinking: true,
        thinkingBudgetTokens: -1,
        contextTokenLimit: 1_000_000,
        maxOutputTokens: 65_536,
        defaultOn: true,
      }],
    })
    expect(validateProvider(geminiAuto, [geminiAuto]).ok).toBe(true)

    const geminiOff = baseProvider({
      type: 'gemini',
      models: [{
        id: 'm-g2',
        apiModel: 'gemini-2.5-flash',
        displayName: 'Gemini 2.5 Flash',
        thinking: true,
        thinkingBudgetTokens: 0,
        contextTokenLimit: 1_000_000,
        maxOutputTokens: 65_536,
        defaultOn: true,
      }],
    })
    expect(validateProvider(geminiOff, [geminiOff]).ok).toBe(true)

    const geminiNeg = baseProvider({
      type: 'gemini',
      models: [{
        id: 'm-g3',
        apiModel: 'gemini-2.5-flash',
        displayName: 'Gemini 2.5 Flash',
        thinking: true,
        thinkingBudgetTokens: -2,
        contextTokenLimit: 1_000_000,
        maxOutputTokens: 65_536,
        defaultOn: true,
      }],
    })
    const res = validateProvider(geminiNeg, [geminiNeg])
    expect(res.ok).toBe(false)
    expect(res.modelErrors['m-g3']?.thinkingBudgetTokens).toContain('-1')
  })

  it('enforces Anthropic thinking budget >= 1024 and < maxOutputTokens', () => {
    const p = baseProvider({
      models: [{
        id: 'm-a1',
        apiModel: 'claude-sonnet-4',
        displayName: 'Claude Sonnet 4',
        thinking: true,
        thinkingBudgetTokens: 20_000,
        contextTokenLimit: 200_000,
        maxOutputTokens: 16_384,
        defaultOn: true,
      }],
    })
    const res = validateProvider(p, [p])
    expect(res.ok).toBe(false)
    expect(res.modelErrors['m-a1']?.thinkingBudgetTokens).toContain('16384')
    expect(res.orderedErrors[0]?.domKey).toBe('m:provider-1:m-a1:thinkingBudgetTokens')
  })

  it('flags invalid JSON headers, invalid URLs, and duplicate names', () => {
    const p1 = baseProvider({ id: 'p1', name: 'Prod', baseUrl: 'not-a-url', proxyUrl: 'ftp://bad' })
    const p2 = baseProvider({ id: 'p2', name: 'prod' })
    const res = validateProvider(p1, [p1, p2], true)
    expect(res.ok).toBe(false)
    expect(res.errors.name).toBeTruthy()
    expect(res.errors.baseUrl).toBeTruthy()
    expect(res.errors.proxyUrl).toBeTruthy()
    expect(res.errors.headers).toBeTruthy()
  })
})

describe('catalog matching and providerType boosting', () => {
  afterEach(() => {
    resetCatalogCacheForTests()
  })

  it('boosts preferred upstream entries and matches normalized remote model IDs', () => {
    setCatalogForTests([
      {
        providerKey: 'openrouter',
        providerName: 'OpenRouter',
        id: 'anthropic/claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5 (OR)',
        contextLimit: 200_000,
        outputLimit: 64_000,
        reasoning: true,
        toolCall: true,
        hasImages: true,
        releaseDate: '2025-10-01',
      },
      {
        providerKey: 'anthropic',
        providerName: 'Anthropic',
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        contextLimit: 200_000,
        outputLimit: 64_000,
        reasoning: true,
        toolCall: true,
        hasImages: true,
        releaseDate: '2025-09-29',
      },
      {
        providerKey: 'google',
        providerName: 'Google',
        id: 'gemini-2.5-pro',
        name: 'Gemini 2.5 Pro',
        contextLimit: 1_048_576,
        outputLimit: 65_536,
        reasoning: true,
        toolCall: true,
        hasImages: true,
        releaseDate: '2025-06-01',
      },
    ])

    const searched = searchCatalog('claude-sonnet', 10, 'anthropic')
    expect(searched[0]?.providerKey).toBe('anthropic')

    expect(matchCatalogEntry('claude-sonnet-4-5', 'anthropic')?.providerKey).toBe('anthropic')
    expect(matchCatalogEntry('claude-sonnet-4-5-20250929', 'anthropic')?.id).toBe('claude-sonnet-4-5')
    expect(matchCatalogEntry('models/gemini-2.5-pro', 'gemini')?.id).toBe('gemini-2.5-pro')
    expect(matchCatalogEntry('unknown-local-model-99', 'openai-chat')).toBeNull()
  })
})

describe('rendered sidebar HTML & Alpine directive syntax', () => {
  it('renders complete HTML with syntactically valid Alpine expressions', () => {
    const html = renderHtml('/* stub */', 'vscode-webview://codicon.ttf')
    expect(html).toContain('class="status-card"')
    expect(html).toContain('class="remote-models-panel"')
    expect(html).toContain('class="cap-pills"')
    expect(html).toContain('class="thinking-panel"')
    expect(html).toContain('class="kv-editor"')
    expect(html).toContain('class="modal-dialog"')

    const decodeEntities = (s: string) => s
      .replaceAll('&amp;', '&')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', '\'')
      .replaceAll('&#x27;', '\'')

    const attrRe = /\b(x-(?:show|if|text|effect|data|bind:[a-z0-9-]+|on:[a-z0-9.-]+))="([^"]*)"/gi
    let checked = 0
    for (const match of html.matchAll(attrRe)) {
      const attrName = match[1]
      const expr = decodeEntities(match[2]).trim()
      if (!expr)
        continue
      // x-on:* / x-effect 为语句，其余为表达式
      const code = attrName.startsWith('x-on:') || attrName === 'x-effect'
        ? `async function _t() { ${expr} }`
        : `(${expr})`
      expect(() => acorn.parse(code, { ecmaVersion: 2022 }), `${attrName}="${expr}"`).not.toThrow()
      // Alpine 对含 "." 的 x-bind:<boolean-attr> 若求值为 undefined 会先转 "" 再误设为真属性
      if (/^x-bind:(?:disabled|checked|selected|readonly|required|open)$/i.test(attrName)) {
        const isStrictBool = /^(?:!!|!|Array\.isArray\(|\$store\.app\.(?:is|all|has|modelHas))/.test(expr)
          || /===|!==|&&|\|\|/.test(expr)
        expect(isStrictBool, `Boolean attr ${attrName}="${expr}" must evaluate to strict boolean`).toBe(true)
      }
      checked++
    }
    expect(checked).toBeGreaterThan(80)
  })

  it('binds every $store.app.* reference in HTML to a real store property/method and verifies interactive flows', async () => {
    const posted: any[] = []
    const listeners: Record<string, Array<(ev: any) => void>> = {}
    const origAcquire = (globalThis as any).acquireVsCodeApi
    const origWindow = (globalThis as any).window
    const origDoc = (globalThis as any).document
    const origRaf = (globalThis as any).requestAnimationFrame

    ;(globalThis as any).acquireVsCodeApi = () => ({
      postMessage: (m: any) => posted.push(m),
      getState: () => ({}),
      setState: () => {},
    })
    ;(globalThis as any).window = {
      addEventListener: (type: string, fn: (ev: any) => void) => {
        if (!listeners[type])
          listeners[type] = []
        listeners[type].push(fn)
      },
    }
    ;(globalThis as any).document = {
      activeElement: null,
      querySelector: () => null,
    }
    ;(globalThis as any).requestAnimationFrame = (cb: () => void) => cb()

    try {
      vi.resetModules()
      const { initApp } = await import('../../ui/webview/app')
      let registeredStore: any = null
      const fakeAlpine = {
        store: (_name: string, obj?: any) => {
          if (obj)
            registeredStore = obj
          return registeredStore
        },
      } as any
      initApp(fakeAlpine)
      expect(registeredStore).toBeTruthy()
      expect(posted).toContainEqual({ type: 'ready' })

      // 1. 静态模板中所有 $store.app.<prop> 必须真实存在于 store 上
      const html = renderHtml('/* stub */', '')
      const refs = new Set<string>()
      for (const m of html.matchAll(/\$store\.app\.([a-z_$][\w$]*)/gi))
        refs.add(m[1])
      expect(refs.size).toBeGreaterThan(40)
      for (const prop of refs)
        expect(prop in registeredStore, `Missing $store.app.${prop}`).toBe(true)

      // 2. 注入初始 state 并验证核心交互流
      const initialState = {
        server: 'local',
        serverIssue: null,
        port: 39831,
        byokMode: 1,
        version: '0.0.20',
        providers: [baseProvider()],
        webTools: {
          $schemaVersion: 1,
          search: { providers: [{ id: 'ddg', type: 'duckduckgo', enabled: true }], parallel: false, maxResults: 10 },
          fetch: { provider: 'builtin' },
        },
      }
      for (const fn of listeners.message || [])
        fn({ data: { type: 'state', state: initialState } })

      expect(registeredStore.providers).toHaveLength(1)
      expect(registeredStore.webToolsActiveCount).toBe(1)

      // 3. Headers KV <-> JSON 互转
      registeredStore.addHeaderRow('provider-1', 'anthropic-beta', 'interleaved-thinking-2025-05-14')
      expect(registeredStore.getDraft('provider-1').headers).toEqual({
        'anthropic-beta': 'interleaved-thinking-2025-05-14',
      })
      registeredStore.switchHeadersMode('provider-1', 'json')
      expect(registeredStore.getHeadersMode('provider-1')).toBe('json')
      registeredStore.updateHeadersJson('provider-1', '{bad json')
      expect(registeredStore.headersInvalid['provider-1']).toBe(true)
      expect(registeredStore.validate('provider-1').ok).toBe(false)
      registeredStore.updateHeadersJson('provider-1', '{"X-Test":"1"}')
      expect(registeredStore.headersInvalid['provider-1']).toBe(false)
      expect(registeredStore.getDraft('provider-1').headers).toEqual({ 'X-Test': '1' })

      // 4. 切换 Provider Type 自动规范 auth.kind 与 model thinkingLevel
      registeredStore.updateModelField('provider-1', 'model-1', 'thinkingLevel', 'max')
      registeredStore.changeProviderType('provider-1', 'gemini')
      expect(registeredStore.getDraft('provider-1').auth.kind).toBe('apiKey')
      expect(registeredStore.getDraft('provider-1').models[0].thinkingLevel).toBe('high')

      // 5. 远程模型多选批量导入 + Catalog 自动补全 + 去重
      for (const fn of listeners.message || []) {
        fn({
          data: {
            type: 'remoteModelsResult',
            pid: 'provider-1',
            models: [
              { id: 'claude-sonnet-4-5', catalog: null }, // 已存在，应跳过
              {
                id: 'gemini-2.5-pro',
                catalog: {
                  id: 'gemini-2.5-pro',
                  name: 'Gemini 2.5 Pro',
                  providerName: 'Google',
                  contextLimit: 1_048_576,
                  outputLimit: 65_536,
                  reasoning: true,
                  toolCall: true,
                  hasImages: true,
                },
              },
            ],
          },
        })
      }
      expect(registeredStore.isModelAlreadyAdded('provider-1', 'claude-sonnet-4-5')).toBe(true)
      registeredStore.toggleRemoteSelect('provider-1', 'gemini-2.5-pro')
      expect(registeredStore.selectedRemoteCount('provider-1')).toBe(1)
      registeredStore.importSelectedRemoteModels('provider-1')
      const imported = registeredStore.getDraft('provider-1').models.find((m: any) => m.apiModel === 'gemini-2.5-pro')
      expect(imported).toBeTruthy()
      expect(imported.id).toBe('gemini-2.5-pro')
      expect(imported.displayName).toBe('Gemini 2.5 Pro')
      expect(imported.contextTokenLimit).toBe(1_048_576)
      expect(imported.maxOutputTokens).toBe(65_536)
      expect(imported.thinking).toBe(true)
      expect(imported.parameters?.thinking).toBe(true)

      // 5b. 语义化模型 ID 自动派生、同供应商复制去重、手动改名不丢 _rowKey 且保存自动记入 aliases
      const manual = registeredStore.addModel('provider-1')
      const manualKey = manual._rowKey
      expect(manualKey).toBeTruthy()
      registeredStore.updateModelField('provider-1', manualKey, 'apiModel', 'gpt-5.4')
      expect(manual.id).toBe('gpt-5.4')
      registeredStore.updateModelField('provider-1', manualKey, 'displayName', 'GPT-5.4')
      registeredStore.updateModelToken('provider-1', manualKey, 'contextTokenLimit', '200k')
      registeredStore.updateModelToken('provider-1', manualKey, 'maxOutputTokens', '16k')
      registeredStore.duplicateModel('provider-1', manualKey)
      const dup = registeredStore.getDraft('provider-1').models.find((m: any) => m.id === 'gpt-5.4-2')
      expect(dup).toBeTruthy()
      expect(dup._rowKey).not.toBe(manualKey)

      // 旧随机 model-xxxxxx 一键规范化并保留旧 ID 到 aliases
      const legacy = registeredStore.addModel('provider-1', {
        id: 'model-4vauvz',
        apiModel: 'claude-opus-4-6',
        displayName: 'Claude Opus 4.6',
        contextTokenLimit: 200_000,
        maxOutputTokens: 16_384,
      })
      expect(registeredStore.hasLegacyModelIds('provider-1')).toBe(true)
      registeredStore.normalizeProviderModelIds('provider-1')
      expect(legacy.id).toBe('claude-opus-4-6')
      expect(legacy.aliases).toEqual(['model-4vauvz'])
      expect(registeredStore.hasLegacyModelIds('provider-1')).toBe(false)

      // 5c. 跨供应商 Model ID 冲突校验
      const p2 = baseProvider({ id: 'provider-2', name: 'Backup' })
      p2.models[0].id = 'model-1'
      expect(validateProvider(p2, [baseProvider(), p2]).ok).toBe(false)

      // 6. 二次确认防误操作
      let executed = 0
      registeredStore.armOrRun('test-confirm', () => {
        executed++
      })
      expect(executed).toBe(0)
      expect(registeredStore.isConfirming('test-confirm')).toBe(true)
      registeredStore.armOrRun('test-confirm', () => {
        executed++
      })
      expect(executed).toBe(1)
      expect(registeredStore.isConfirming('test-confirm')).toBe(false)

      // 7. Web Tools 弹窗 Cancel 干净丢弃未保存修改
      registeredStore.openWebTools()
      registeredStore.toggleSearchProvider('duckduckgo', false)
      expect(registeredStore.isSearchProviderEnabled('duckduckgo')).toBe(false)
      registeredStore.closeWebTools()
      expect(registeredStore.isSearchProviderEnabled('duckduckgo')).toBe(true)
    }
    finally {
      ;(globalThis as any).acquireVsCodeApi = origAcquire
      ;(globalThis as any).window = origWindow
      ;(globalThis as any).document = origDoc
      ;(globalThis as any).requestAnimationFrame = origRaf
    }
  })
})
