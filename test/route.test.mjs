// 专题硬路由：命中、否定、别名、零注入。
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeStore, loadEngine } from './helpers.mjs'

const home = makeStore()
const E = await loadEngine(home)

test('关键词命中对应专题卡', () => {
  const hit = E.routeMatch('缓存迁移')
  assert.ok(hit, '应当命中')
  assert.ok(hit.card.id.startsWith('demo-core'), '命中 demo-core 系列，实际 ' + hit.card.id)
})

test('别名也能命中', () => {
  const hit = E.routeMatch('延迟超时')
  assert.ok(hit, '别名应当命中')
})

test('无关闲聊零注入', () => {
  assert.equal(E.routeMatch('今天天气不错'), null)
})

test('命中后注入文本非空且带标题', () => {
  const hit = E.routeMatch('灰度')
  assert.ok(hit)
  const text = E.routeCompose(hit)
  assert.ok(text.length > 0)
  assert.match(text, /缓存|灰度|拉扯/)
})

test('超长注入被截断到预算内', () => {
  const hit = E.routeMatch('灰度')
  const text = E.routeCompose(hit, 120)
  assert.ok([...text].length <= 120, '实际长度 ' + [...text].length)
})

