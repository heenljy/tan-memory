// workspace_write 的根目录解析：显式 config > DSH_MEMORY_WORKSPACE > 未设置。
//
// 守三件事：
// 1. 都没给时不注册 workspace_write（桌面/服务器没有共享存储，不该凭空多一个工具）；
// 2. 显式 config 压过环境变量，且越界报错要说清「根来自哪」——否则换端的人不知道 X 是哪来的；
// 3. 只给环境变量时也能用，报错里来源写 env。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-ws-a-'))
const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-ws-b-'))

test('都没设置时不注册 workspace_write', () => {
  delete process.env.DSH_MEMORY_WORKSPACE
  engine.setWorkspace('')
  const host = fakeHost(engine, home)
  assert.equal(host.tools.some((tool) => tool.name === 'workspace_write'), false)
})

test('显式 config 优先于环境变量，越界报错带来源', async () => {
  process.env.DSH_MEMORY_WORKSPACE = rootA
  engine.setWorkspace(rootB)
  const host = fakeHost(engine, home)
  assert.ok(host.tools.some((tool) => tool.name === 'workspace_write'), '设了根就该注册')
  // 桌面/无工作区是 16 个工具；设了工作区就多一个 workspace_write，共 17 个。
  assert.equal(host.tools.length, 17)

  const ok = await host.call('workspace_write', { path: path.join(rootB, 'a.txt'), content: 'hi' })
  assert.equal(ok.ok, true)
  assert.equal(fs.readFileSync(path.join(rootB, 'a.txt'), 'utf8'), 'hi')

  // 越界不抛异常：工具把拒绝原因收进 { ok:false, error }，让模型能读懂并换路径。
  const deniedConfig = await host.call('workspace_write', { path: path.join(rootA, 'b.txt'), content: 'hi' })
  assert.equal(deniedConfig.ok, false)
  assert.match(deniedConfig.error, /只能写 .* 之内/)
  assert.match(deniedConfig.error, /工作区根来源：config/)
})

test('只给环境变量时兜底生效，来源写 env', async () => {
  process.env.DSH_MEMORY_WORKSPACE = rootA
  engine.setWorkspace('')
  const host = fakeHost(engine, home)

  const ok = await host.call('workspace_write', { path: path.join(rootA, 'c.txt'), content: 'x' })
  assert.equal(ok.ok, true)
  assert.equal(fs.readFileSync(path.join(rootA, 'c.txt'), 'utf8'), 'x')

  const deniedEnv = await host.call('workspace_write', { path: path.join(rootB, 'd.txt'), content: 'x' })
  assert.equal(deniedEnv.ok, false)
  assert.match(deniedEnv.error, /工作区根来源：env/)
  delete process.env.DSH_MEMORY_WORKSPACE
})

test('调用方声明来源时按声明标记：内置兜底不冒充 config', async () => {
  // 适配层会把平台默认值当显式参数传进来。如果引擎只按「有没有传值」判断，
  // 这个默认值会被标成 config——排查时看不出到底有没有人配过。
  delete process.env.DSH_MEMORY_WORKSPACE
  engine.setWorkspace(rootA, { source: 'android-default' })
  const host = fakeHost(engine, home)

  const denied = await host.call('workspace_write', { path: path.join(rootB, 'e.txt'), content: 'x' })
  assert.equal(denied.ok, false)
  assert.match(denied.error, /工作区根来源：android-default/)
  assert.doesNotMatch(denied.error, /工作区根来源：config/)
})
