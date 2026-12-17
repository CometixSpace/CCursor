/**
 * Token 计数工具 — 基于 gpt-tokenizer (o200k_base)
 *
 * 用于 Context Window breakdown 估算。跨 provider 误差 ~10-15%，
 * 足以驱动 UI 进度条显示。不用于计费。
 */
import { encode } from 'gpt-tokenizer/encoding/o200k_base'

/**
 * 无断点长片段的切片长度。
 *
 * o200k 先按「字母 / 数字 / 标点 / 空白」预分词, 再对每个块做 BPE; 单块 BPE 耗时随块长平方增长。
 * 自然文本的块很短, 但一段不被空白或标点打断的长片段会成为一个巨块 —— 实测 4 万字符:
 * 'aaaa' 684ms、'abab' 772ms、'====' 1885ms、base64 零段 'AAAA' 2259ms、2 万个 '中' 2072ms、
 * 4 万空格 853ms (混合文本 15.9 万字符仅 44ms)。countTokens 每次 Run 都会对整段历史估算,
 * 这类内容 (base64、分隔线、生成数据) 进入工具结果即阻塞扩展宿主。
 *
 * 处理: 超过此长度的无空白片段 / 空白游程按此长度切片分别编码, 令单块有界;
 * 每个切口最多多计 1 token (≈0.25%), 不含长片段的文本走原快速路径, 结果不变。
 */
const MAX_UNBROKEN_RUN = 400
const LONG_RUN_SOURCE = `\\S{${MAX_UNBROKEN_RUN + 1},}|\\s{${MAX_UNBROKEN_RUN + 1},}`
// 检测用不带 g 的正则: 带 g 的 test() 会推进 lastIndex, 而 matchAll 复制正则时继承它, 会漏掉首个匹配
const HAS_LONG_RUN_RE = new RegExp(LONG_RUN_SOURCE)
const LONG_RUN_RE = new RegExp(LONG_RUN_SOURCE, 'g')

function encodeLength(text: string): number {
  return text ? encode(text, { allowedSpecial: 'all' }).length : 0
}

/** 按固定长度切片计数; 切点避开代理对中间, 不把一个字符拆成两半 */
function countTokensInSlices(run: string): number {
  let total = 0
  let start = 0
  while (start < run.length) {
    let end = Math.min(run.length, start + MAX_UNBROKEN_RUN)
    const code = run.charCodeAt(end - 1)
    if (end < run.length && code >= 0xD800 && code <= 0xDBFF)
      end += 1
    total += encodeLength(run.slice(start, end))
    start = end
  }
  return total
}

export function countTokens(text: string): number {
  if (!text) return 0
  if (!HAS_LONG_RUN_RE.test(text))
    return encodeLength(text)

  let total = 0
  let cursor = 0
  for (const match of text.matchAll(LONG_RUN_RE)) {
    total += encodeLength(text.slice(cursor, match.index))
    total += countTokensInSlices(match[0])
    cursor = match.index + match[0].length
  }
  return total + encodeLength(text.slice(cursor))
}

export type ContextCategory =
  | 'system_prompt'
  | 'tools'
  | 'rules'
  | 'skills'
  | 'mcp'
  | 'subagents'
  | 'conversation'
  | 'summarized_conversation'

const CATEGORY_LABELS: Record<ContextCategory, string> = {
  system_prompt: 'System prompt',
  tools: 'Tool definitions',
  rules: 'Rules',
  skills: 'Skills',
  mcp: 'MCP & dynamic tools',
  subagents: 'Subagent definitions',
  conversation: 'Conversation',
  summarized_conversation: 'Summarized conversation',
}

export class ContextTokenTracker {
  private counts = new Map<ContextCategory, number>()

  add(category: ContextCategory, tokens: number): void {
    this.counts.set(category, (this.counts.get(category) ?? 0) + tokens)
  }

  addText(category: ContextCategory, text: string): void {
    if (text) this.add(category, countTokens(text))
  }

  get(category: ContextCategory): number {
    return this.counts.get(category) ?? 0
  }

  get total(): number {
    let sum = 0
    for (const v of this.counts.values()) sum += v
    return sum
  }

  toBreakdownCategories(): Array<{ id: string, label: string, estimatedTokens: number }> {
    const out: Array<{ id: string, label: string, estimatedTokens: number }> = []
    for (const [id, tokens] of this.counts) {
      if (tokens > 0)
        out.push({ id, label: CATEGORY_LABELS[id] ?? id, estimatedTokens: tokens })
    }
    return out
  }
}
