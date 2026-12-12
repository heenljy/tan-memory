// DSH 适配器：需要环境里有 @deepseek-ai/dsh-tools（DSH 安装目录或本地 node_modules）。
// 没有就跳过——干净 clone 上不应因为宿主包缺失而失败。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

let available = true
try {
  await import('@deepseek-ai/dsh-tools')
} catch {
  try { createRequire(path.join(process.env.DSH_INSTALL_DIR || '', 'package.json')).resolve('@deepseek-ai/dsh-tools') }
  catch { available = false }
}

test('DSH 适配器接线（缺宿主包时跳过）', { skip: !available }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-dsh-test-'))
  process.env.TAN_MEMORY_HOME = home

  let adapter = new URL('../adapters/dsh.js',import.meta.url)
  if (process.env.DSH_INSTALL_DIR) {
    const stage=fs.mkdtempSync(path.join(os.tmpdir(),'tan-adapter-'))
    const project=fileURLToPath(new URL('../',import.meta.url))
    for (const name of ['src','adapters','package.json']) fs.cpSync(path.join(project,name),path.join(stage,name),{recursive:true})
    const modules=path.resolve(process.env.DSH_INSTALL_DIR,'../..')
    fs.symlinkSync(modules,path.join(stage,'node_modules'),process.platform==='win32'?'junction':'dir')
    t.after(()=>{ fs.unlinkSync(path.join(stage,'node_modules')); fs.rmSync(stage,{recursive:true,force:true}) })
    adapter=pathToFileURL(path.join(stage,'adapters/dsh.js'))
  }
  const { apply, name } = await import(adapter)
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
  assert.ok(sections.some(s=>s.name==='memory:l1'))
  assert.ok(sections.some(s=>s.name==='memory:route'))
  assert.equal(tools.length, 17)
  assert.ok(tools.some(tool=>tool.name==='memory_consolidate'))
  // defineTool 已把简写参数编译成 JSON Schema
  const search = tools.find((tool) => tool.name === 'memory_search')
  assert.equal(search.parameters.type, 'object')
  assert.deepEqual(search.parameters.required, ['query'])
  assert.ok(listeners.has('agent/inbox/claimed'))
  assert.ok(listeners.has('system-prompt/assemble'))

  const added = await search.execute({ query: '不存在' })
  assert.ok(added.results)
})
