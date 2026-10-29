import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import { expect, it } from 'vitest'
import { countTokens } from '../handlers/agent/tokenCounter'

/**
 * countTokens 在「无断点长片段」上的退化防护。
 *
 * o200k 单个预分词块的 BPE 耗时随块长平方增长; 不被空白 / 标点打断的长片段 (同字符游程、
 * 双字符交替、base64 零段、无空格 CJK、超长空白) 会成为巨块。切片计数令单块有界。
 */
const exact = (text: string) => encode(text, { allowedSpecial: 'all' }).length

it('leaves ordinary text on the exact fast path', () => {
  const text = 'The quick brown fox jumps over the lazy dog. 敏捷的棕色狐狸跳过了懒狗。\n'.repeat(2000)
  expect(countTokens(text)).toBe(exact(text))
  expect(countTokens('')).toBe(0)
})

// 每个切口最多改变 ±1 token ('=' / 空格游程会合并成很长的 token, 精确值本身很小, 故按绝对误差约束)
const cuts = (runLength: number) => Math.ceil(runLength / 400) - 1

it('stays within one token per slice cut on degenerate runs', () => {
  for (const text of ['a'.repeat(6000), 'ab'.repeat(3000), '='.repeat(6000), 'A'.repeat(6000), '中'.repeat(3000), ' '.repeat(6000)])
    expect(Math.abs(countTokens(text) - exact(text))).toBeLessThanOrEqual(cuts(text.length))
})

it('counts every long run in mixed text (none skipped)', () => {
  const text = `head ${'a'.repeat(1500)} middle text ${'b'.repeat(1500)} tail ${'='.repeat(900)} end`
  // 漏算任何一段都会差出数百 token; 三段切口合计至多 3 + 3 + 2
  expect(Math.abs(countTokens(text) - exact(text))).toBeLessThanOrEqual(cuts(1500) * 2 + cuts(900))
})

it('does not split a surrogate pair at a slice boundary', () => {
  const text = '😀'.repeat(1000)
  expect(Math.abs(countTokens(text) - exact(text))).toBeLessThanOrEqual(cuts(text.length))
})

it('bounds the cost on large degenerate input (exact encode takes seconds)', () => {
  const text = 'ab'.repeat(100_000)
  const started = Date.now()
  countTokens(text)
  expect(Date.now() - started).toBeLessThan(1500)
})
