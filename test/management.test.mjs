import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { loadEngine, makeStore } from './helpers.mjs'

function mountManagement(engine, web, opts) {
  let dispose
  const lookups = []
  engine.mount({
    systemPrompt: { section: () => () => {} },
    tools: { register() {} },
    on() {},
    get(name) { lookups.push(name); return web },
    inject(names) { lookups.push(...names) },
    effect(fn) { dispose = fn() },
  }, opts)
  return { dispose, lookups }
}

test('管理页总开关同时关闭宿主路由与回环监听，混合挂载时各实例独立释放', async t => {
  const old = process.env.DSH_MEMORY_HTTP
  t.after(() => {
    if (old === undefined) delete process.env.DSH_MEMORY_HTTP
    else process.env.DSH_MEMORY_HTTP = old
  })
  process.env.DSH_MEMORY_HTTP = '0'
  const engine = await loadEngine(makeStore())
  const routes = new Set()
  const web = { register(route) { routes.add(route.path); return () => routes.delete(route.path) } }
  const timeouts = t.mock.method(globalThis, 'setTimeout')
  const disabled = mountManagement(engine, web)
  assert.deepEqual(disabled.lookups, [])
  assert.equal(routes.size, 0)
  const withoutWeb = mountManagement(engine, undefined)
  assert.deepEqual(withoutWeb.lookups, [])
  withoutWeb.dispose()
  disabled.dispose()

  process.env.DSH_MEMORY_HTTP = '1'
  const enabled = mountManagement(engine, web)
  const toolsOnly = mountManagement(engine, web, { http: false })
  assert.deepEqual([...routes].sort(), ['/memory', '/memory/api'])
  assert.deepEqual(toolsOnly.lookups, [])
  enabled.dispose()
  assert.equal(routes.size, 0)
  toolsOnly.dispose()
  assert.ok(!timeouts.mock.calls.some(call => call.arguments[1] === 15000), '关闭的实例不应启动备用服务器')
})

test('管理页下载完整附件的原始内容，Android 落盘响应继续展示保存路径', async () => {
  const html = fs.readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const elements = new Map()
  const links = []
  const blobs = []
  const cleanup = []
  let revoked, copied, response
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { value: '', style: {}, addEventListener() {} })
      return elements.get(id)
    },
    querySelectorAll: () => [],
    createElement(tag) {
      assert.equal(tag, 'a')
      return { click() { this.clicked = true }, remove() { this.removed = true } }
    },
    body: { appendChild(link) { links.push(link) } },
  }
  const context = vm.createContext({
    document, window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async text => { copied = text } } },
    URL: {
      createObjectURL(blob) { blobs.push(blob); return 'blob:export' },
      revokeObjectURL(url) { revoked = url },
    },
    setTimeout(fn) { cleanup.push(fn) }, clearTimeout() {},
    async fetch(url) {
      if (url === '/memory/api/state') return new Response('{"l1":"","entries":[]}')
      if (url === '/memory/api/topics') return new Response('{"topics":[]}')
      assert.equal(url, '/memory/api/export?save=1&scope=full&dir=Download')
      return response
    },
  })
  vm.runInContext(script, context)
  context.pickExportScope('full')
  const payload = '{"scope":"full","l1":"非 ASCII 记忆"}\n'
  response = new Response(payload, { headers: { 'Content-Disposition': 'attachment; filename="backup.json"' } })
  await context.doExport('Download')
  assert.equal(links.length, 1)
  assert.equal(links[0].clicked, true)
  assert.equal(links[0].href, 'blob:export')
  assert.match(links[0].download, /\.json$/)
  assert.equal(await blobs[0].text(), payload)
  assert.equal(links[0].removed, true)
  cleanup.forEach(fn => fn())
  assert.equal(revoked, 'blob:export')

  const saved = '/storage/emulated/0/Download/backup.json'
  response = new Response(JSON.stringify({ ok: true, path: saved, bytes: 256 }))
  await context.doExport('Download')
  assert.equal(links.length, 1)
  assert.equal(copied, saved)
  assert.ok(elements.get('dmsg').innerHTML.includes(saved))
})
