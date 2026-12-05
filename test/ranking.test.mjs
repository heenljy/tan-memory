// 检索打分：长问句不该被疑问成分和 2-gram 碎片稀释。
// 回归自 2026-11-26 的聚合诊断：问「检索准确率下降的原因是什么」时，
// 专题卡 topic_search-v2 覆盖率被算成 0.18，低于门槛 0.34，整张卡被丢掉。
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeStore, loadEngine, fakeHost } from './helpers.mjs'

const home = makeStore()
const E = await loadEngine(home)
const host = fakeHost(E, home)

test('摘要窗口在需要时扩展到完整命中段', () => {
  const body = '左'.repeat(100) + '首' + '中'.repeat(798) + '尾' + '右'.repeat(100)
  for (const size of [500, 600]) {
    for (const [start, end] of [[0, 801], [100, 900], [199, 1000], [100, 100 + size], [0, 1000]]) {
      const expected = (start ? '…' : '') + body.slice(start, end) + (end < body.length ? '…' : '')
      assert.deepEqual(E.windowAround(body, { start, end }, size), {
        text: expected, cut: start > 0 || end < body.length,
      })
    }
    const middle = 500
    assert.equal(E.windowAround(body, { start: middle, end: middle + 1 }, size).text,
      '…' + body.slice(middle - size / 2, middle + size / 2) + '…')
  }
})

test('疑问成分不进 token 列表', () => {
  const noisy = E.expandTokens('缓存迁移有什么问题吗')
  for (const word of ['什么', '问题', '吗']) {
    assert.equal(noisy.tokens.includes(word), false, word + ' 应被剔除')
  }
  assert.ok(noisy.tokens.includes('缓存'), '实义词要留下')
})

test('纯停用词查询返回空，不再退回原样', () => {
  // 原先这里断言「退回原样，分母不为空」——那正是被去掉的兜底：
  // 让虚词照常参与打分，「之前那个」能拿到比真实关键词更高的分数。
  for (const q of ['什么问题', '之前那个', '什么时候', '这样那样的东西']) {
    const exp = E.expandTokens(q)
    assert.equal(exp.empty, true, q + ' 应当短路')
    assert.equal(exp.tokens.length, 0, q + ' 不应产出检索词')
  }
})

test('长问句仍能命中专题卡', async () => {
  const result = await host.call('memory_search', { query: '缓存迁移里那个回滚的桥段遇到了什么问题', limit: 8 })
  const cards = result.results.filter((item) => item.type === 'topic')
  assert.ok(cards.length > 0, '至少命中一张卡，实际 ' + result.results.map((r) => r.type + ':' + r.id).join(','))
})

test('短查询与长问句命中同一张卡', async () => {
  const short = await host.call('memory_search', { query: '回滚', limit: 5 })
  const long = await host.call('memory_search', { query: '回滚那次是不是影响面最大的', limit: 5 })
  const shortIds = short.results.map((r) => r.id)
  const longIds = long.results.map((r) => r.id)
  assert.ok(shortIds.some((id) => longIds.includes(id)), '两次检索应有重叠')
})

test('无关查询不会因为过滤而暴涨', async () => {
  const result = await host.call('memory_search', { query: '量子计算与超导材料', limit: 5 })
  assert.ok(result.results.length <= 3)
})
