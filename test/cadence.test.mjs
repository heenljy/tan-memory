// journal 节奏提醒：连续 N 条消息没写 journal 就在系统提示里提醒一句。
//
// 守四件事：
// 1. 阈值以下零注入（不能变成每轮一句废话）；
// 2. 到阈值出文案，且条数是真的数出来的；
// 3. 写一次 journal 就清零，警告消失；
// 4. 会话之间互不影响（别的窗口的计数不能压到我这）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)

const SESSION = 'session-cadence-0001'
const OTHER = 'session-cadence-0002'
const cadenceFile = () => path.join(home, '.journal-cadence.json')
const readCadenceFile = () => JSON.parse(fs.readFileSync(cadenceFile(), 'utf8'))
const cadenceSection = () => host.sections.find((s) => s && s.name === 'memory:cadence')
const textFor = (id) => cadenceSection().text({ agent: { id } })

let turnSeq = 0
function say(id, text, turn) {
  // 同一 turn 只计一次（续轮不算新消息），所以每条都得给不同的 turn
  const t = turn === undefined ? ++turnSeq : turn
  for (const handler of host.handlers.get('agent/inbox/claimed') || []) {
    handler({ agent: { id }, message: { role: 'user', content: [{ type: 'text', text }] }, turn: t })
  }
}

test('cadence 段已挂上，且阈值以下零注入', () => {
  assert.ok(cadenceSection(), '应当发布 memory:cadence 段')
  assert.equal(textFor(SESSION), '')
  say(SESSION, '第一条')
  assert.equal(textFor(SESSION), '', '1 条远不到阈值')
  assert.equal(readCadenceFile()[SESSION].count, 1, '计数要真的落在文件里')
})

test('到 25 条才出警告，文案带真实条数', () => {
  for (let i = 2; i < 25; i += 1) say(SESSION, '第 ' + i + ' 条')
  assert.equal(readCadenceFile()[SESSION].count, 24)
  assert.equal(textFor(SESSION), '', '24 条还不该提醒')

  say(SESSION, '第 25 条')
  assert.equal(readCadenceFile()[SESSION].count, 25)
  const text = textFor(SESSION)
  assert.match(text, /已经连续 25 条消息没写 journal/)
  assert.match(text, /写完这个计数会清零/)
})

test('写一次 journal 就清零，警告消失', async () => {
  const journalWrite = host.tools.find((t) => t.name === 'journal_write')
  const out = await journalWrite.execute(
    { summary: '节奏提醒落地验证', window: 'cad00001', date: '2026-12-02', time: '00:20' },
    { agent: { id: SESSION } },
  )
  assert.equal(out.ok, true)
  assert.equal(textFor(SESSION), '', '清零后不该再提醒')
  assert.equal(Object.prototype.hasOwnProperty.call(readCadenceFile(), SESSION), false, '当前会话的记录要删掉')
})

test('写 journal 失败不清零', async () => {
  say(SESSION, '再来一条')
  for (let i = 0; i < 30; i += 1) say(SESSION, '填到阈值 ' + i)
  assert.ok(textFor(SESSION))
  const journalWrite = host.tools.find((t) => t.name === 'journal_write')
  const bad = await journalWrite.execute({ summary: '越界', window: '../escape' }, { agent: { id: SESSION } })
  assert.equal(bad.ok, false)
  assert.ok(textFor(SESSION), '没写进去就不该清零')
})

test('会话之间互不影响', () => {
  say(OTHER, '别的窗口一条')
  assert.equal(textFor(OTHER), '')
  assert.ok(textFor(SESSION), '别的窗口的活动不该清掉我的计数')
  assert.equal(readCadenceFile()[OTHER].count, 1)
})
