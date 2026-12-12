import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'
import { makeStore, loadEngine } from './helpers.mjs'

const oldId = 'aaaa1111-1111-1111-1111-111111111111'
const localId = 'bbbb2222-2222-2222-2222-222222222222'
const transcript = '# Orion\n\n## 【用戶】 #1 2026-01-01T00:00:00.000Z\nOrion migration\n'
const index = [oldId, 1, transcript.length, '2026-01-01', 'Orion'].join('\t') + '\n'

async function setup(t) {
  const home = makeStore()
  const engine = await loadEngine(home)
  const tools = new Map()
  let handler
  engine.mount({
    systemPrompt: { section: () => () => {} },
    tools: { register: tool => tools.set(tool.name, tool) },
    on() {},
    get: () => ({ register(route) { if (route.path === '/memory/api') handler = route.handler } }),
    effect: fn => t.after(fn()),
  })
  async function request(method, url, body) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, url, headers: {} })
    let status, data
    await handler(req, {
      writeHead(code) { status = code },
      end(value) { data = JSON.parse(value) },
    })
    return { status, data }
  }
  const dump = async () => {
    const result = await request('GET', '/memory/api/export?scope=full')
    assert.equal(result.status, 200)
    return result.data
  }
  const restore = bundle => request('POST', '/memory/api/import', bundle)
  const search = () => tools.get('session_search').execute({ query: 'Orion' })
  return { home, engine, dump, restore, search }
}

function seedArchive(home) {
  const archive = path.join(home, 'archive')
  fs.mkdirSync(archive, { recursive: true })
  fs.writeFileSync(path.join(archive, oldId + '.txt'), transcript)
  fs.writeFileSync(path.join(archive, '_index.tsv'), index)
  fs.writeFileSync(path.join(archive, 'sync-manifest.json'), JSON.stringify({
    [oldId]: { title: 'Orion', updated: '2026-01-01', messages: 1, chars: transcript.length },
  }))
}

test('full backup restores empty journal and archive over existing content', async t => {
  const { home, dump, restore } = await setup(t)
  const bundle = await dump()
  seedArchive(home)
  fs.mkdirSync(path.join(home, 'journal'), { recursive: true })
  fs.writeFileSync(path.join(home, 'journal', 'index.md'), 'prior')
  const result = await restore(bundle)
  assert.equal(result.status, 200)
  for (const folder of ['archive', 'journal']) assert.deepEqual(fs.readdirSync(path.join(home, folder)), [])
  assert.equal(fs.readFileSync(path.join(result.data.backup, 'journal', 'index.md'), 'utf8'), 'prior')
})

test('full export restores an immediately searchable archive, including older backups without TSV', async t => {
  const { home, engine, dump, restore, search } = await setup(t)
  seedArchive(home)
  const bundle = await dump()
  assert.equal(bundle.archive.files.find(f => f.name === '_index.tsv')?.content, index)
  for (const legacy of [false, true]) {
    if (legacy) bundle.archive.files = bundle.archive.files.filter(f => f.name !== '_index.tsv')
    fs.writeFileSync(path.join(home, 'archive', oldId + '.txt'), 'before import')
    engine.setHome(home)
    assert.equal(engine.readArchiveText(oldId), 'before import')
    assert.equal((await restore(bundle)).status, 200)
    assert.equal(engine.readArchiveText(oldId), transcript)
    assert.equal((await search()).results[0]?.id, oldId)
  }
})

test('first local sync preserves imported transcripts and establishes local deletion authority',
  { skip: typeof zlib.zstdCompressSync !== 'function' && 'requires native zstd' }, async t => {
  const { home, engine, dump, restore, search } = await setup(t)
  seedArchive(home)
  const bundle = await dump()
  assert.ok(bundle.archive.files.some(f => f.name === 'sync-manifest.json'))
  assert.equal((await restore(bundle)).status, 200)
  const local = path.join(home, 'sessions', 'session-' + localId)
  fs.mkdirSync(local, { recursive: true })
  const event = { type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'local' }] } }
  fs.writeFileSync(path.join(local, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(JSON.stringify(event)))
  assert.equal(engine.syncSessions(false).synced, 1)
  assert.equal(engine.syncSessions(false).removed, 0)
  assert.equal((await search()).results[0]?.id, oldId)
  assert.equal(fs.readFileSync(path.join(home, 'archive', oldId + '.txt'), 'utf8'), transcript)
  const localManifest = JSON.parse(fs.readFileSync(path.join(home, 'archive', 'sync-manifest.json'), 'utf8'))
  assert.deepEqual(Object.keys(localManifest), [localId])
})

test('backup paths are portable and invalid names fail before replacing the store', async t => {
  const { dump, restore, engine } = await setup(t)
  const bundle = await dump()
  const before = engine.readL1()
  bundle.l1 = 'replacement'
  for (const name of ['notes\\daily.md', 'notes/./daily.md', 'C:daily.md', 'aux.txt', 'notes/ending.']) {
    bundle.journal.files = [{ name, content: 'fixture' }]
    assert.equal((await restore(bundle)).status, 400, name)
    assert.equal(engine.readL1(), before)
  }
  bundle.journal.files = [{ name: 'archive/正常.md', content: 'fixture' }]
  assert.equal((await restore(bundle)).status, 200)
})
