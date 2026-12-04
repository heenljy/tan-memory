// syncSessions 的安全边界：删除推断、空源保护、空会话索引。
//
// 这三条都来自真实事故：手机端曾因 SESSIONS_DIR 指错，一次同步删掉数十个归档文件
// 和大批索引。这类「根据缺失推断删除」的逻辑必须能证明自己不会误删。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import zlib from 'node:zlib'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

/** 造一个有会话源文件的 sessions 目录（内容不合法 → sessionToText 返回 null）。 */
function makeSessions(ids) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-sessions-'))
  for (const id of ids) {
    const sub = path.join(dir, 'session-' + id)
    fs.mkdirSync(sub, { recursive: true })
    fs.writeFileSync(path.join(sub, 'session.v4.jsonl.zstd'), '', 'utf8')
  }
  return dir
}

/** 写入一条索引行 + 一条 manifest 记录，模拟「上次同步过」。 */
function seedArchived(home, ids, options = {}) {
  const archive = path.join(home, 'archive')
  fs.mkdirSync(archive, { recursive: true })
  const index = ids.map((id) => [id, 3, 120, '2026-01-01', '会话 ' + id].join('\t')).join('\n') + '\n'
  fs.writeFileSync(path.join(archive, '_index.tsv'), index, 'utf8')
  const manifest = {}
  for (const id of ids) {
    if (!options.withoutBody) fs.writeFileSync(path.join(archive, id + '.txt'), '正文 ' + id, 'utf8')
    const file = path.join(options.sessionsDir || path.join(home, 'sessions'), 'session-' + id, 'session.v4.jsonl.zstd')
    manifest[id] = { file, mtime: 1, updated: '2026-01-01', messages: 3, chars: 120, title: '会话 ' + id }
  }
  fs.writeFileSync(path.join(archive, 'sync-manifest.json'), JSON.stringify(manifest), 'utf8')
  return archive
}

function indexIds(archive) {
  const text = fs.readFileSync(path.join(archive, '_index.tsv'), 'utf8')
  return text.split('\n').filter(Boolean).map((line) => line.split('\t')[0])
}

async function sync(home, sessionsDir) {
  const engine = await loadEngine(home)
  const host = fakeHost(engine, home)
  engine.setHome(home, { sessionsDir })
  return host.call('session_sync', { force: true })
}

test('空源保护：sessions 目录指错时不清空 archive', async () => {
  const home = makeStore()
  const archive = seedArchived(home, ['aaaaaaaa-1111-2222-3333-444444444444'])
  const missing = path.join(os.tmpdir(), 'tan-no-such-sessions-' + Date.now())

  const result = await sync(home, missing)

  assert.equal(result.aborted, true, '应当中止而不是按「全部已删除」处理')
  assert.equal(result.removed, 0, '不应删除任何条目')
  assert.ok(
    fs.existsSync(path.join(archive, 'aaaaaaaa-1111-2222-3333-444444444444.txt')),
    '归档正文必须保留',
  )
  assert.deepEqual(indexIds(archive), ['aaaaaaaa-1111-2222-3333-444444444444'], '索引必须原样保留')
})

test('已删除会话：源文件消失后索引行也要删掉', async () => {
  const home = makeStore()
  const live = 'bbbbbbbb-1111-2222-3333-444444444444'
  const gone = 'deadbeef-1111-2222-3333-444444444444'
  const sessions = makeSessions([live]) // 只保留 live，gone 已被用户删除
  const archive = seedArchived(home, [live, gone], { sessionsDir: sessions })

  const result = await sync(home, sessions)

  if (!zlib.zstdDecompressSync) {
    assert.equal(result.aborted, true)
    assert.deepEqual(indexIds(archive), [live, gone])
    assert.ok(fs.existsSync(path.join(archive, gone + '.txt')))
    return
  }
  assert.equal(result.aborted, undefined, '有源文件时不应中止')
  assert.ok(!fs.existsSync(path.join(archive, gone + '.txt')), '已删会话的归档正文应被清理')
  const ids = indexIds(archive)
  assert.ok(!ids.includes(gone), '已删会话不能留下孤儿索引行')
})

test('升级前迁入的外部清单不授权本机删除归档', async () => {
  const home = makeStore()
  const old = 'aaaaaaaa-1111-2222-3333-444444444444'
  const archive = seedArchived(home, [old])
  const result = await sync(home, makeSessions(['bbbbbbbb-1111-2222-3333-444444444444']))
  assert.equal(result.removed, 0)
  assert.ok(fs.existsSync(path.join(archive, old + '.txt')))
  assert.deepEqual(indexIds(archive), [old])
})

test('空会话：不进索引，也不留空归档文件', async () => {
  const home = makeStore()
  const live = 'cccccccc-1111-2222-3333-444444444444'
  // 索引里有历史行，但没有对应正文文件（等同「上次留下、这次应清理」）
  const archive = seedArchived(home, [live], { withoutBody: true })
  const sessions = makeSessions([live]) // 内容为空 → sessionToText 返回 null

  const result = await sync(home, sessions)
  if (!zlib.zstdDecompressSync) {
    assert.equal(result.aborted, true)
    assert.deepEqual(indexIds(archive), [live])
    return
  }

  assert.equal(fs.existsSync(path.join(archive, live + '.txt')), false, '空会话不该写出空文件')
  assert.ok(!indexIds(archive).includes(live), '空会话不该留在索引里')
})
