import { describe, expect, it } from 'vitest'
import { buildToolResultText } from '../handlers/agent/toolResults'

/**
 * WebSearch / WebFetch 发给模型的文本, 照官方格式 (3.34.23 agent/tools/core web-search.js resultToString、
 * web-fetch/web-fetch.js render)。此前是缩进 JSON 截到 12K, 后面的结果常被切在半截 (PR #64 指出)。
 */

interface ResultCase { case: string, value: Record<string, unknown> }
const search = (result: ResultCase) => buildToolResultText('webSearchToolCall', { result }, {})
const fetchText = (result: ResultCase) => buildToolResultText('webFetchToolCall', { result }, {})

describe('webSearch', () => {
  it('每条 Title / URL / Content, 以 --- 分隔; 没有 URL 的那条不写 URL 行', () => {
    const references = [
      { title: 'A', url: 'https://a.example', chunk: 'first' },
      { title: 'Web search results', url: '', chunk: 'answer' },
    ]
    expect(search({ case: 'success', value: { references } })).toBe(
      'Title: A\nURL: https://a.example\nContent: first\n---\n\nTitle: Web search results\nContent: answer\n---\n',
    )
  })

  it('单条内容最多 30000 个 UTF-16 码元, 后面的结果不受影响', () => {
    const references = [
      { title: 'Long', url: 'https://long.example', chunk: 'x'.repeat(40_000) },
      { title: 'Next', url: 'https://next.example', chunk: 'kept' },
    ]
    const text = search({ case: 'success', value: { references } })
    expect(text).toContain(`Content: ${'x'.repeat(30_000)}\n---\n`)
    expect(text).not.toContain('x'.repeat(30_001))
    expect(text).toContain('Title: Next\nURL: https://next.example\nContent: kept\n---\n')
  })

  it('出错与拒绝', () => {
    expect(search({ case: 'error', value: { error: 'All search providers failed' } })).toBe('Error: All search providers failed')
    expect(search({ case: 'rejected', value: { reason: 'not now' } })).toBe('Web search rejected: not now')
    expect(search({ case: 'rejected', value: {} })).toBe('The web search was rejected by the user.')
  })
})

describe('webFetch', () => {
  it('# Content from <url> 加正文', () => {
    expect(fetchText({ case: 'success', value: { url: 'https://doc.example', markdown: '# Title\n\nbody' } }))
      .toBe('# Content from https://doc.example\n\n# Title\n\nbody')
  })

  it('超过 100000 字符截断, 注明截掉了多少行, 不拆开代理对', () => {
    const markdown = `${'a'.repeat(99_999)}🌍\nline 2\nline 3`
    const text = fetchText({ case: 'success', value: { url: 'https://doc.example', markdown } })
    expect(text).toBe(`# Content from https://doc.example\n\n${'a'.repeat(99_999)}\n\n...[3 lines truncated]`)
  })

  it('已按上限截断过的内容不再截第二次', () => {
    const markdown = `${'a'.repeat(100_000)}\n\n...[12 lines truncated]`
    expect(fetchText({ case: 'success', value: { url: 'https://doc.example', markdown } })).toBe(`# Content from https://doc.example\n\n${markdown}`)
  })

  it('出错与拒绝', () => {
    expect(fetchText({ case: 'error', value: { url: 'https://doc.example', error: 'HTTP 404' } })).toBe('Error fetching URL https://doc.example: HTTP 404')
    expect(fetchText({ case: 'error', value: { error: 'timeout' } })).toBe('Error: timeout')
    expect(fetchText({ case: 'rejected', value: { reason: 'blocked' } })).toBe('Web fetch rejected: blocked')
    expect(fetchText({ case: 'rejected', value: {} })).toBe('The web fetch was rejected by the user.')
  })
})
