import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

test('concurrent add, reference updates and compaction preserve every committed row', async () => {
  const home = makeStore()
  const engine = await loadEngine(home)
  const count = 80
  function writer(role) {
    const worker = spawn(process.execPath, ['--input-type=module', '-e', workerCode, role, home, String(count)],
      { cwd: root, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    let stderr = ''
    worker.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    const ready = new Promise((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', () => reject(new Error('worker exited before ready: ' + stderr)))
    })
    const done = new Promise((resolve, reject) => {
      worker.once('error', reject)
      worker.once('close', code => code === 0 ? resolve() : reject(new Error(stderr)))
    })
    return { worker, ready, done }
  }
  const workerCode = [
    "import * as engine from './src/engine.js'",
    "import fs from 'node:fs'",
    "const [role, home, count] = process.argv.slice(1)",
    "engine.setHome(home)",
    "const sleep = new Int32Array(new SharedArrayBuffer(4))",
    "const rename = fs.renameSync",
    "fs.renameSync = (...args) => { Atomics.wait(sleep, 0, 0, 3); return rename(...args) }",
    "process.once('message', () => {",
    "  for (let i = 0; i < Number(count); i++) {",
    "    if (role === 'add') {",
    "      engine.appendEntry({ id: 'new_' + i, text: 'fixture' })",
    "      Atomics.wait(sleep, 0, 0, 2)",
    "    } else {",
    "      engine.updateEntries([{ id: 'mem_fixture_pet', refs: i + 1 }])",
    "      engine.compactEntries()",
    "    }",
    "  }",
    "  process.disconnect()",
    "})",
    "process.send('ready')",
  ].join('\n')
  const writers = ['add', 'refs'].map(writer)
  const completed = Promise.all(writers.map(w => w.done))
  try {
    await Promise.race([Promise.all(writers.map(w => w.ready)), completed])
    for (const { worker } of writers) worker.send('start')
    await completed
  } finally {
    for (const { worker } of writers) if (worker.exitCode === null) worker.kill()
  }
  const entries = new Map(engine.readEntries().map(row => [row.id, row]))
  assert.equal(entries.get('mem_fixture_pet').refs, count)
  for (let i = 0; i < count; i++) assert.equal(entries.get('new_' + i)?.text, 'fixture')
})

test('adding trigger words retains every legacy card assignment; explicit moves still win', async () => {
  const home = makeStore()
  const engine = await loadEngine(home)
  const host = fakeHost(engine, home)
  const assignments = () => engine.readRouteIndex().domains.flatMap(d =>
    d.topics.flatMap(t => t.cards.map(id => [d.label.split('·')[0].trim(), t.title, id].join('/')))).sort()
  const before = assignments()
  await host.call('memory_summarize', { id: 'demo-core1', strong_words: ['新词'] })
  assert.deepEqual(assignments(), before)
  assert.equal(engine.readTopic('demo-core1').scope, '项目')
  await host.call('memory_summarize', { id: 'demo-core1', routes: ['demo/工具链'] })
  assert.deepEqual(assignments(), before.map(s => s.endsWith('/demo-core1') ? 'demo/工具链/demo-core1' : s).sort())
})

test('workspace follows an internal directory link and checks the resolved parent and leaf', async t => {
  const home = makeStore()
  const engine = await loadEngine(home)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-workspace-'))
  const physical = path.join(dir, 'physical')
  fs.mkdirSync(physical)
  fs.symlinkSync(physical, path.join(dir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  engine.setWorkspace(dir)
  try {
    engine.workspaceWrite({ path: 'alias/nested/note.txt', content: 'one' })
    engine.workspaceWrite({ path: 'alias/nested/note.txt', mode: 'append', content: ' two' })
    assert.equal(fs.readFileSync(path.join(physical, 'nested', 'note.txt'), 'utf8'), 'one two')
    const realpath = fs.realpathSync
    for (const component of ['alias', 'note.txt']) {
      const mock = t.mock.method(fs, 'realpathSync', file =>
        path.basename(file) === component ? os.tmpdir() : realpath(file))
      try { assert.throws(() => engine.workspaceResolve('alias/nested/note.txt'), /工作区/) }
      finally { mock.mock.restore() }
    }
  } finally { engine.setWorkspace('') }
})

test('core loads without zstd and sync reports the missing capability without altering existing archives', () => {
  const home = makeStore()
  const sessions = path.join(home, 'sessions', 'session-bbbb2222')
  fs.mkdirSync(sessions, { recursive: true })
  fs.writeFileSync(path.join(sessions, 'session.v4.jsonl.zstd'), '')
  const archive = path.join(home, 'archive')
  fs.mkdirSync(archive)
  fs.writeFileSync(path.join(archive, 'sync-manifest.json'), '{"aaaa1111":{"messages":1}}')
  fs.writeFileSync(path.join(archive, 'aaaa1111.txt'), 'prior')
  const code = [
    "import zlib from 'node:zlib'",
    "delete zlib.zstdDecompressSync",
    "const engine = await import('./src/engine.js')",
    "engine.setHome(process.argv[1])",
    "engine.ensureStore()",
    "console.log(JSON.stringify({ entries: engine.readEntries().length, sync: engine.syncSessions(true) }))",
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, home], { cwd: root, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  const { entries, sync } = JSON.parse(child.stdout)
  assert.ok(entries > 0)
  assert.equal(sync.aborted, true)
  assert.match(sync.reason, /zstd/i)
  assert.equal(fs.readFileSync(path.join(archive, 'aaaa1111.txt'), 'utf8'), 'prior')
  assert.equal(fs.readFileSync(path.join(archive, 'sync-manifest.json'), 'utf8'), '{"aaaa1111":{"messages":1}}')
})
