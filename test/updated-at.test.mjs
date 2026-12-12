// 条目 updated_at：五处写入 + 读取兜底。
//
// 守四件事：
// 1. 新建时 created_at === updated_at（不是「缺字段」，也不是空串）；
// 2. refs 累加（检索命中）**不**刷新 updated_at——否则每搜一次，所有命中条目
//    都变成「刚改过」，导出/合并时会误判谁更新；
// 3. 墓碑 updated_at === deleted_at；恢复算状态变更，刷新 updated_at 但不动 created_at；
// 4. 旧数据缺字段时按 created_at 兜底，读出去永远有可比较的时间戳。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)
const entriesFile = path.join(home, 'memories.jsonl')

const rows = () => fs.readFileSync(entriesFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
const latest = (id) => [...rows()].reverse().find((row) => row.id === id)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('新建条目 created_at 与 updated_at 同刻', async () => {
  const out = await host.call('memory_add', { text: '更新时间戳新建用例', scope: '杂项' })
  const row = latest(out.id)
  assert.ok(row.updated_at, '新建就要带 updated_at')
  assert.equal(row.updated_at, row.created_at)
  assert.match(row.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
})

test('检索累加 refs 不刷新 updated_at', async () => {
  const out = await host.call('memory_add', { text: 'ORION 项目代号用于跨窗口对齐', scope: '项目', kind: 'fact' })
  const before = latest(out.id)
  await sleep(5)
  const found = await host.call('memory_search', { query: 'ORION 项目代号' })
  assert.ok(found.results.some((r) => r.id === out.id), '应当命中刚写的条目')
  const after = latest(out.id)
  assert.ok((after.refs || 0) > (before.refs || 0), 'refs 应当累加')
  assert.equal(after.updated_at, before.updated_at, 'refs 累加不该刷 updated_at')
})

test('删除写墓碑：updated_at === deleted_at', async () => {
  const out = await host.call('memory_add', { text: '墓碑时间戳用例', scope: '杂项' })
  await sleep(5)
  await host.call('memory_forget', { id: out.id })
  const row = latest(out.id)
  assert.equal(row.deleted, true)
  assert.ok(row.deleted_at)
  assert.equal(row.updated_at, row.deleted_at)
})

test('恢复：刷新 updated_at，created_at 保持原始值', async () => {
  const out = await host.call('memory_add', { text: '恢复时间戳用例', scope: '杂项' })
  const created = latest(out.id).created_at
  await host.call('memory_forget', { id: out.id })
  await sleep(5)
  const res = await host.call('memory_restore', { id: out.id })
  assert.equal(res.restored, true)
  const row = latest(out.id)
  assert.equal(row.deleted, false)
  assert.equal(row.created_at, created, '恢复不该改创建时间')
  assert.notEqual(row.updated_at, created, '恢复算状态变更，要刷新 updated_at')
  assert.ok(row.updated_at > created)
})

test('旧数据缺 updated_at 时按 created_at 兜底', async () => {
  const id = 'mem_legacy_0001'
  const created = '2026-01-02T03:04:05.000Z'
  fs.appendFileSync(
    entriesFile,
    JSON.stringify({ id, text: '旧数据兜底用例 ORION', kind: 'fact', scope: '杂项', state: 'active', refs: 0, created_at: created }) + '\n',
    'utf8',
  )
  const found = await host.call('memory_search', { query: '旧数据兜底用例' })
  const hit = found.results.find((r) => r.id === id)
  assert.ok(hit, '旧条目应当能搜到')
  assert.equal(hit.updated_at, created, '缺字段要按 created_at 兜底')
})
