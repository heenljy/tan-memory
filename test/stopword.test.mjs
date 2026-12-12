// P1 检索质量：虚词过滤、空查询短路、summary 查重。
//
// 背景：虚词表只有 30 条时，「之前那个」能拿到 6.83 分，比真实关键词「缓存」（5.14）
// 还高，并把文学卡从项目查询里拉出来。这些用例锁住修复后的行为。
import test from 'node:test'
import assert from 'node:assert/strict'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)

test('停用词表覆盖时间虚词与指代', () => {
  const words = engine.QUERY_STOPWORDS ?? null
  // 引擎未导出该常量时，用行为断言代替
  for (const q of ['之前', '那个', '时候', '后来', '这样', '多少', '还是', '关于']) {
    const exp = engine.expandTokens(q)
    assert.equal(exp.empty, true, '「' + q + '」应当被当作虚词短路')
  }
})

test('虚词混在真实关键词里不吞掉关键词', () => {
  const exp = engine.expandTokens('之前那个缓存迁移怎么做')
  assert.equal(exp.empty, false)
  const joined = exp.tokens.join('|')
  assert.ok(joined.includes('缓存') || joined.includes('迁'), '真实关键词必须保留，实际 ' + joined)
  assert.ok(!exp.tokens.includes('之前'), '虚词不该进检索词')
})

test('空查询与纯空白返回空结果而不是全库', async () => {
  for (const q of ['', '   ', '什么', '之前那个']) {
    const out = await host.call('memory_search', { query: q })
    assert.equal(out.results.length, 0, JSON.stringify(q) + ' 应当没有结果')
    assert.ok(typeof out.hint === 'string' && out.hint.length > 0, '空查询要给出 hint')
  }
})

test('虚词查询不再把文学卡拉进项目查询', async () => {
  const out = await host.call('memory_search', { query: '之前那个', limit: 8 })
  assert.equal(out.results.length, 0, '纯虚词查询不该命中任何卡片')
})

test('memory_summarize 报出与条目重叠的数量', async () => {
  const sentence = '这个项目统一使用 pnpm 管理依赖'
  await host.call('memory_add', { text: sentence })
  const out = await host.call('memory_summarize', {
    title: '依赖管理约定',
    summary: '背景\n\n' + sentence + '\n\n当前状态：已生效。',
  })
  assert.equal(out.duplicates, 1, '应当报出 1 条重叠')
  assert.equal(out.duplicate_ids.length, 1)
})

test('memory_summarize 无重叠时 duplicate_ids 是空数组', async () => {
  const out = await host.call('memory_summarize', {
    title: '完全无关的卡',
    summary: '背景\n\n这一段与任何已记条目都不重叠，长度也够。',
  })
  assert.equal(out.duplicates, 0)
  // 这个字段在输出 schema 里是 required，恒为数组（没有重复就是 []）。
  // 旧契约是「没有重复就不带这个键」，于是 out.duplicate_ids 取到 undefined——
  // 正是工具层 lossless JSON 会拒收的那种字段。
  assert.deepEqual(out.duplicate_ids, [])
})
