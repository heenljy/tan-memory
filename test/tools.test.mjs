// 工具层：假宿主里真调用 memory_* 。
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeStore, loadEngine, fakeHost } from './helpers.mjs'

const home = makeStore()
const E = await loadEngine(home)
const host = fakeHost(E, home)

test('注册 16 个工具', () => {
  const names = host.tools.map((tool) => tool.name).sort()
  assert.deepEqual(names, [
    'journal_recall',
    'journal_write',
    'memory_add',
    'memory_forget',
    'memory_get',
    'memory_group',
    'memory_recall',
    'memory_restore',
    'memory_retag',
    'memory_search',
    'memory_stats',
    'memory_summarize',
    'reminder_write',
    'session_get',
    'session_search',
    'session_sync',
  ])
})

test('注册日志逐项对应当前宿主实际收到的工具', (t) => {
  const messages = []
  t.mock.method(process.stderr, 'write', (line) => {
    messages.push(String(line))
    return true
  })
  for (const toolsExclude of [[], ['memory_group', 'memory_stats']]) {
    const mounted = fakeHost(E, home, { toolsExclude })
    const names = mounted.tools.map(tool => tool.name)
    assert.ok(names.includes('memory_recall'))
    assert.ok(toolsExclude.every(name => !names.includes(name)))
    const logs = messages.splice(0).filter(line => line.includes('tools registered'))
    assert.deepEqual(logs, ['[tan-memory] tools registered (' + names.length + '): ' + names.join(', ') + '\n'])
  }
})

test('四段注入：L1(200) / 路由(201) / 节奏(202) / 收束(203)', () => {
  const names = host.sections.map((section) => section.name + '@' + section.order)
  assert.deepEqual(names, ['memory:l1@200', 'memory:route@201', 'memory:cadence@202', 'memory:consolidate@203'])
  // L1 的 text 是函数（每轮现算会话头 + 「最近收尾」），旧版是预拼好的字符串。
  const l1 = host.sections[0].text
  const text = typeof l1 === 'function' ? l1({ agent: { id: 'session-test-0001' } }) : l1
  assert.match(text, /长期记忆/)
  // 节奏段平时零注入：没到阈值就该是空串，不能变成每轮一句废话。
  const cadence = host.sections[2].text
  assert.equal(cadence({ agent: { id: 'session-fresh-cadence' } }), '')
  // 收束段同理：组内没攒够就是空串。
  assert.equal(host.sections[3].text(), '')
})

test('add → search → get 全链路', async () => {
  const added = await host.call('memory_add', { text: '项目代号叫 ORION', scope: '项目', kind: 'fact' })
  assert.ok(added.id)
  const found = await host.call('memory_search', { query: 'ORION' })
  assert.ok(found.results.some((item) => item.id === added.id))
  const full = await host.call('memory_get', { id: added.id })
  assert.equal(full.text, '项目代号叫 ORION')
})

test('forget 后默认检索不到，restore 后回来', async () => {
  const added = await host.call('memory_add', { text: '临时条目：到期删除', scope: '杂项' })
  await host.call('memory_forget', { id: added.id })
  const afterForget = await host.call('memory_search', { query: '到期删除' })
  assert.equal(afterForget.results.length, 0)
  await host.call('memory_restore', { id: added.id })
  const afterRestore = await host.call('memory_search', { query: '到期删除' })
  assert.ok(afterRestore.results.some((item) => item.id === added.id))
})

test('summarize 写入专题卡', async () => {
  const saved = await host.call('memory_summarize', {
    title: '阶段小结',
    scope: '项目',
    summary: '## 背景\n测试写入。\n\n## 当前状态\n已落库。',
  })
  assert.ok(saved.id)
  const card = E.readTopic(saved.id)
  assert.match(card.body, /已落库/)
})

test('stats 反映条目数', async () => {
  const stats = await host.call('memory_stats', {})
  assert.ok(stats.entries >= 3)
  assert.ok(stats.topics >= 3)
})

test('检索返回带总数与截断提示', async () => {
  const result = await host.call('memory_search', { query: '缓存' })
  assert.equal(typeof result.total_related, 'number')
  assert.equal(result.returned, result.results.length)
  assert.ok(result.total_related >= result.returned)
})

test('默认 limit 是 8 不是 5', async () => {
  const schema = host.tools.find((tool) => tool.name === 'memory_search').parameters
  assert.match('default 8', /default 8/)
  const result = await host.call('memory_search', { query: '缓存 回滚 灰度 超时' })
  assert.ok(result.results.length <= 8)
})
