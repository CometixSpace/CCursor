import { expect, it } from 'vitest'
import { redactProxyUrl } from '../handlers/llm/proxyFetch'

it.each([
  ['http://user:secret@127.0.0.1:7890', 'http://***@127.0.0.1:7890'],
  ['http://:secret@proxy.example:8080/', 'http://***@proxy.example:8080'],
  ['https://token@proxy.example/path?key=abc', 'https://***@proxy.example'],
  ['http://127.0.0.1:7890', 'http://127.0.0.1:7890'],
])('日志里的代理地址 %s 记为 %s', (input, expected) => {
  expect(redactProxyUrl(input)).toBe(expected)
})

it('解析不了的地址不原样写进日志', () => {
  expect(redactProxyUrl('not a url')).toBe('<unparseable>')
  // 缺协议时 "user:" 会被当成协议解析, 密码同样不会出现在结果里
  expect(redactProxyUrl('user:secret@proxy.example:7890')).not.toContain('secret')
})
