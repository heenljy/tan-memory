// journal 写入与结构化查询。
//
// 重点守两件事：
// 1. 写入只能落在 journal 目录内（路径守卫），否则对话模式的写入口就成了任意写。
// 2. 状态与卡号必须从 summary 里剥掉，否则会被当成正文内容（150 字预算被元信息吃掉）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)
const journalDir = path.join(home, 'journal')

test('journal_write 写出索引行与正文文件', async () => {
  const out = await host.call('journal_write', {
    summary: '把 syncSessions 的删除条件修好了',
    window: 'abcd1234',
    date: '2026-11-28',
    time: '14:30',
    status: '已结',
    talked: '讨论索引孤儿行',
    open: '还要补测试',
  })
  assert.equal(out.ok, true)
  assert.equal(out.written, 1)
  assert.ok(out.index_file.endsWith('index.md'))
  assert.ok(fs.existsSync(out.entry_file), '正文文件必须真的写出来')

  const index = fs.readFileSync(path.join(journalDir, 'index.md'), 'utf8')
  assert.ok(index.includes('abcd1234'), '索引行要带窗口 id')
  assert.ok(index.includes('已结'), '索引行要带状态')
  const body = fs.readFileSync(out.entry_file, 'utf8')
  assert.ok(body.includes('把 syncSessions 的删除条件修好了'), '正文要有一句话 summary')
  assert.ok(body.includes('还要补测试'), '未决项要落进正文')
  // 2026-12-01 起正文只留 summary + open：聊了什么 / 聊到哪 / 关键原话不再进正文
  assert.ok(!body.includes('聊了什么'), '正文不再写「聊了什么」')
  assert.ok(!body.includes('讨论索引孤儿行'), '废弃字段 talked 传了也不该写进正文')
})

test('journal_write 正文只有一句话与未决，废弃字段不静默丢弃', async () => {
  const out = await host.call('journal_write', {
    summary: '把 journal 正文从四样改成两样',
    window: 'slim0001',
    date: '2026-12-01',
    time: '22:25',
    status: '已结',
    talked: '聊了 journal 的定位',
    where: '改到一半',
    quote: '「journal 不写结论细节」',
    open: '旧数据要不要迁移',
  })
  assert.equal(out.ok, true)
  const body = fs.readFileSync(out.entry_file, 'utf8')
  for (const gone of ['聊了什么', '聊到哪', '关键原话']) {
    assert.ok(!body.includes(gone), '正文不该再有 ' + gone)
  }
  assert.ok(body.includes('- 未决：旧数据要不要迁移'))
  assert.ok(!body.includes('聊了 journal 的定位'), 'talked 的内容不该落进正文')
  assert.ok(!body.includes('改到一半'), 'where 的内容不该落进正文')
  assert.ok(!body.includes('journal 不写结论细节'), 'quote 的内容不该落进正文')
})

test('journal_write 重复写入被识别为 duplicate', async () => {
  const args = { summary: '重复检测用例', window: 'dup00001', date: '2026-11-28', time: '15:00' }
  const first = await host.call('journal_write', args)
  const second = await host.call('journal_write', args)
  assert.equal(first.duplicate, false)
  assert.equal(second.duplicate, true, '同一行重复写入应当标记为 duplicate')
  assert.equal(second.written, 1)
})

test('journal_write 多条模式：一个窗口几件事各写一条', async () => {
  const out = await host.call('journal_write', {
    window: 'multi001',
    date: '2026-11-28',
    time: '16:00',
    entries: [
      { summary: '第一件事：改检索', status: '已结' },
      { summary: '第二件事：补文档', status: '在做' },
      { summary: '第三件事：等确认', status: '未决' },
    ],
  })
  assert.equal(out.ok, true)
  assert.equal(out.written, 3)
  assert.equal(out.items.length, 3)
  assert.ok(out.items.every((i) => i.ok))
})

test('journal_write 路径守卫：不允许写 journal 目录之外', async () => {
  // 工具把单条失败收进 items 与 error（这样批量写入不会因为一条坏数据全丢），不抛异常
  for (const bad of ['../escape', '/etc/passwd', 'a/b', '..\\win']) {
    const out = await host.call('journal_write', { summary: '越界测试', window: bad })
    assert.equal(out.ok, false, 'window=' + JSON.stringify(bad) + ' 应当被拒绝')
    assert.ok(out.error && out.error.length > 0, '要给出拒绝原因')
    assert.equal(out.written, 0)
  }
})

test('journal_write 拒绝空 summary 与超长 summary', async () => {
  const empty = await host.call('journal_write', { summary: '', window: 'guard001' })
  assert.equal(empty.ok, false)
  const tooLong = await host.call('journal_write', { summary: 'x'.repeat(200), window: 'guard002' })
  assert.equal(tooLong.ok, false)
  assert.ok(tooLong.error.includes('60'), '错误要说明上限')
})

test('journal_recall 按状态过滤，并剥掉状态字段', async () => {
  const out = await host.call('journal_recall', { status: '已结', limit: 10 })
  assert.ok(out.total >= 1)
  assert.ok(out.text.includes('已结'))
  assert.ok(!out.text.includes('卡：'), '状态/卡号不该混进 summary 展示')
})

test('journal_recall 按关键词过滤', async () => {
  const hit = await host.call('journal_recall', { keyword: 'syncSessions' })
  assert.ok(hit.total >= 1, '应当命中刚写的条目')
  const miss = await host.call('journal_recall', { keyword: '完全不存在的词xyz' })
  assert.equal(miss.total, 0)
  assert.ok(miss.text.includes('没有符合条件'))
})

test('journal_recall 校验日期格式与区间', async () => {
  let threw = 0
  try { await host.call('journal_recall', { date_from: '2026/11/28' }) } catch { threw += 1 }
  try { await host.call('journal_recall', { date_from: '2026-12-01', date_to: '2026-11-01' }) } catch { threw += 1 }
  assert.equal(threw, 2)
})

test('journal_recall 按窗口前缀过滤', async () => {
  const out = await host.call('journal_recall', { window: 'multi' })
  assert.ok(out.total >= 3, 'multi001 的三条都该命中')
})
