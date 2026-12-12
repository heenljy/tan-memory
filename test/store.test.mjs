// 存储层：条目读写、L1、专题卡与索引解析。不经过任何宿主。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeStore, loadEngine } from './helpers.mjs'

const home = makeStore()
const E = await loadEngine(home)

test('L1 原样读回', () => {
  assert.match(E.readL1(), /测试用户/)
})

test('storePaths 指向沙盒', () => {
  const paths = E.storePaths()
  assert.equal(paths.dir, home)
  assert.equal(paths.l1, path.join(home, 'l1.md'))
})

test('条目追加后可读回', () => {
  E.appendEntry({
    id: 'mem_test_1',
    text: '用户住在示例城市',
    kind: 'fact',
    scope: '个人',
    importance: 'P2',
    created_at: new Date().toISOString(),
  })
  const entries = E.readEntries()
  assert.equal(entries.length, 4)
  assert.ok(entries.some((entry) => entry.id === 'mem_test_1'))
})

test('专题卡可列表、可读全文', () => {
  const topics = E.listTopics()
  assert.equal(topics.length, 3)
  const card = E.readTopic('demo-core1')
  assert.equal(card.title, '缓存迁移（第一轮）')
  assert.match(card.body, /迁移/)
})

test('写入专题卡后能读回，created_at 不漂移', () => {
  const id = E.writeTopic({ title: '临时卡', scope: '杂项', body: '## 正文\n测试。' })
  const first = E.readTopic(id)
  const updatedId = E.writeTopic({ id, title: '临时卡改', scope: '杂项', body: '## 正文\n改过。' })
  const second = E.readTopic(updatedId)
  assert.equal(first.created_at, second.created_at)
  assert.match(second.body, /改过/)
})

test('非法 id 被拒绝', () => {
  assert.throws(() => E.writeTopic({ id: '../escape', title: 'x', scope: '杂项', body: 'x' }))
})

test('索引文件存在时能解析出域', () => {
  const raw = fs.readFileSync(path.join(home, 'topics.index.md'), 'utf8')
  const parsed = E.parseTopicIndex(raw)
  assert.equal(parsed.domains.length, 1)
  assert.equal(parsed.domains[0].topics.length, 2)
})
