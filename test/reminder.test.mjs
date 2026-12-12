// 催办清单与聚合检索。
//
// 催办的设计前提：只有用户明确说「提醒我」才写，且必须带触发词——
// 没有触发词的催办永远不会被注入，等于写了个看不见的东西。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)

test('reminder_write 新增一条，带触发词与子项', async () => {
  const out = await host.call('reminder_write', {
    text: '跟进备份缺失问题',
    keywords: ['备份', '镜像'],
    items: ['确认归档目录', '补一份离线副本'],
  })
  assert.equal(out.ok, true)
  assert.equal(out.action, 'add')
  assert.equal(out.total, 1)
  assert.ok(fs.existsSync(out.file), 'reminders.md 应当被创建')
})

test('reminder_write 没有触发词时拒绝写入', async () => {
  const out = await host.call('reminder_write', { text: '没有触发词的催办', keywords: [] })
  assert.equal(out.ok, false)
  assert.ok(out.error.includes('keywords'), '错误要指出缺 keywords')
})

test('reminder_write 同文本不重复添加', async () => {
  const out = await host.call('reminder_write', { text: '跟进备份缺失问题', keywords: ['备份'] })
  assert.equal(out.ok, true)
  assert.equal(out.action, 'exists')
  assert.equal(out.total, 1)
})

test('reminderHits 只在用户提到触发词时命中', () => {
  assert.equal(engine.reminderHits('这个备份还要再确认一下').length, 1)
  assert.equal(engine.reminderHits('今天天气不错').length, 0)
})

test('reminderCompose 生成注入文本并带出处', () => {
  const hits = engine.reminderHits('备份的事')
  const text = engine.reminderCompose(hits)
  assert.ok(text.includes('你让我催的事'))
  assert.ok(text.includes('跟进备份缺失问题'))
  assert.ok(text.includes('起'), '要标出从哪天开始')
})

test('reminder_write 删除后不再命中', async () => {
  const out = await host.call('reminder_write', { remove: '备份' })
  assert.equal(out.ok, true)
  assert.equal(out.action, 'remove')
  assert.equal(out.total, 0)
  assert.equal(engine.reminderHits('备份').length, 0)
})

test('reminder_write 删除不存在的条目返回错误而不是崩溃', async () => {
  const out = await host.call('reminder_write', { remove: 'never-existed' })
  assert.equal(out.ok, false)
  assert.ok(out.error.includes('没找到'))
})

test('memory_recall 分组返回四个源', async () => {
  await host.call('journal_write', { summary: '聚合检索测试用的收尾', window: 'recall01', status: '已结' })
  const out = await host.call('memory_recall', { query: '宠物' })
  assert.equal(typeof out.suggest, 'string')
  assert.ok(Array.isArray(out.cards))
  assert.ok(Array.isArray(out.entries))
  assert.ok(Array.isArray(out.archive))
  assert.equal(typeof out.journal, 'string')
  assert.ok(out.counts && typeof out.counts.cards === 'number')
  assert.ok(out.entries.length >= 1, 'fixture 里的「宠物」条目应当命中')
})

test('memory_recall 空查询与纯虚词给出提示而不是全库', async () => {
  for (const q of ['', '之前那个']) {
    const out = await host.call('memory_recall', { query: q })
    assert.equal(out.cards.length, 0)
    assert.equal(out.entries.length, 0)
    assert.ok(typeof out.hint === 'string' && out.hint.length > 0)
  }
})
