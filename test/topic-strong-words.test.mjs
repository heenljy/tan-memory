// memory_summarize 的 strong_words 与「补词不用重发正文」。
//
// 守四件事：
// 1. 新建卡时顺手给的触发词要落进 frontmatter；
// 2. 只传 id + strong_words 能补词，标题和正文原样保住；
// 3. 补词是合并不是覆盖（旧词不能丢）；
// 4. 新建缺 title/summary 要报错，找不到 id 也要报错——不能静默写半张卡。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)
const cardFile = (id) => path.join(home, 'topics', id + '.md')
const strongOf = (id) => {
  const raw = fs.readFileSync(cardFile(id), 'utf8')
  const m = raw.match(/^strong_words:\s*(.+)$/m)
  if (!m) return []
  return m[1].replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean)
}

test('新建卡可顺手给触发词', async () => {
  const out = await host.call('memory_summarize', {
    title: '触发词落盘用例',
    summary: '这是一张用来验证 strong_words 的卡。',
    strong_words: ['甲', '乙词', '发布', '上线'],
  })
  assert.ok(out.id)
  assert.deepEqual(strongOf(out.id), ['甲', '乙词', '发布', '上线'])
})

test('只传 id + strong_words：标题正文保住，词合并', async () => {
  const created = await host.call('memory_summarize', {
    title: '补词用例',
    summary: '正文里有一句必须保住的原话：这句话不能因为补词而消失。',
    strong_words: ['旧词一', '旧词二'],
  })
  const before = fs.readFileSync(cardFile(created.id), 'utf8')
  const bodyBefore = before.split('---').slice(2).join('---')

  const patched = await host.call('memory_summarize', { id: created.id, strong_words: ['新词', '另一个'] })
  assert.equal(patched.updated, true)
  assert.equal(patched.title, '补词用例', '标题要保住')
  assert.deepEqual(strongOf(created.id), ['旧词一', '旧词二', '新词', '另一个'], '旧词不能丢')

  const after = fs.readFileSync(cardFile(created.id), 'utf8')
  const bodyAfter = after.split('---').slice(2).join('---')
  assert.equal(bodyAfter, bodyBefore, '正文必须逐字不变')
  assert.ok(after.includes('这句话不能因为补词而消失'))
})

test('补触发词沿用原分域，显式改分域后继续沿用新值', async () => {
  const { id } = await host.call('memory_summarize', { title: '分域用例', summary: '正文', scope: '工作' })
  await host.call('memory_summarize', { id, strong_words: ['交付'] })
  assert.equal(engine.readTopic(id).scope, '工作')
  await host.call('memory_summarize', { id, scope: '项目' })
  await host.call('memory_summarize', { id, strong_words: ['排期'] })
  assert.equal(engine.readTopic(id).scope, '项目')
})

test('新建缺 summary 报错', async () => {
  await assert.rejects(
    () => host.call('memory_summarize', { title: '只有标题' }),
    /新建卡必须同时给 title 和 summary/,
  )
})

test('id 找不到报错', async () => {
  await assert.rejects(
    () => host.call('memory_summarize', { id: 'topic_不存在', strong_words: ['x'] }),
    /找不到卡/,
  )
})

test('重复补同一个词不会写两遍', async () => {
  const created = await host.call('memory_summarize', {
    title: '去重用例',
    summary: '去重检查。',
    strong_words: ['同词'],
  })
  await host.call('memory_summarize', { id: created.id, strong_words: ['同词', '新词'] })
  assert.deepEqual(strongOf(created.id), ['同词', '新词'])
})
