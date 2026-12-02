// DSH 适配器：需要环境里有 @deepseek-ai/dsh-tools（DSH 安装目录或本地 node_modules）。
// 没有就跳过——干净 clone 上不应因为宿主包缺失而失败。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let available = true
try {
  await import('@deepseek-ai/dsh-tools')
} catch {
  available = false
}

test('DSH 适配器接线（缺宿主包时跳过）', { skip: !available }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-dsh-test-'))
  process.env.TAN_MEMORY_HOME = home

  const { apply, name } = await import('../adapters/dsh.js')
  const sections = []
  const tools = []
  const listeners = new Map()
  apply({
    systemPrompt: { section: (opts) => { sections.push(opts); return () => {} } },
    tools: { register: (tool) => tools.push(tool) },
    on: (event, handler) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
    },
    get: () => undefined,
    inject: () => {},
    effect: () => {},
  }, { http: false })

  assert.equal(name, 'dsh-memory')
  assert.equal(sections.length, 2)
  assert.equal(tools.length, 10)
  // defineTool 已把简写参数编译成 JSON Schema
  const search = tools.find((tool) => tool.name === 'memory_search')
  assert.equal(search.parameters.type, 'object')
  assert.deepEqual(search.parameters.required, ['query'])
  assert.ok(listeners.has('agent/inbox/claimed'))
  assert.ok(listeners.has('system-prompt/assemble'))

  const added = await search.execute({ query: '不存在' })
  assert.ok(added.results)
})
