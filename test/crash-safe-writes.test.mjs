// 崩溃安全：这三处覆盖写都走 atomicWrite（临时文件 + fsync + rename）。
// 子进程在 rename 覆盖目标之前被杀，旧内容必须原样保留；重试后新内容完整。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HELPERS_URL = pathToFileURL(path.join(HERE, 'helpers.mjs')).href

/** kill.cjs：rename 的目标路径以 suffix 结尾时，在 rename 执行前 SIGKILL。 */
function makeKiller(suffix) {
  return [
    "const fs = require('fs')",
    "const path = require('path')",
    'const originalRename = fs.renameSync',
    'fs.renameSync = (from, to) => {',
    "  const norm = String(to).split(path.sep).join('/')",
    `  if (norm.endsWith(${JSON.stringify(suffix)})) process.kill(process.pid, 'SIGKILL')`,
    '  return originalRename(from, to)',
    '}',
    "require('module').syncBuiltinESMExports()",
  ].join('\n')
}

function runChildWithKill(childSource, args, suffix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-crash-'))
  const kill = path.join(tmp, 'kill.cjs')
  const child = path.join(tmp, 'child.mjs')
  fs.writeFileSync(kill, makeKiller(suffix), 'utf8')
  fs.writeFileSync(child, childSource, 'utf8')
  return spawnSync(process.execPath, ['--require', kill, child, ...args], {
    encoding: 'utf8',
    env: process.env,
  })
}

test('workspace_write 覆盖写在 rename 前崩溃时保留旧文件', async () => {
  const home = makeStore()
  const engine = await loadEngine(home)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-ws-crash-'))
  engine.setWorkspace(root)
  const host = fakeHost(engine, home)
  const file = path.join(root, 'a.txt')
  const first = await host.call('workspace_write', { path: file, content: 'old' })
  assert.equal(first.ok, true)
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600)

  const childSource = [
    `import { fakeHost, loadEngine } from ${JSON.stringify(HELPERS_URL)}`,
    'const [home, root, file] = process.argv.slice(2)',
    'const engine = await loadEngine(home)',
    'engine.setWorkspace(root)',
    'const host = fakeHost(engine, home)',
    "await host.call('workspace_write', { path: file, content: 'new' })",
  ].join('\n')
  const run = runChildWithKill(childSource, [home, root, file], '/a.txt')
  assert.notEqual(run.status, 0, 'child 应在 rename 前被杀：' + (run.stderr || ''))
  assert.equal(fs.readFileSync(file, 'utf8'), 'old', '崩溃后旧文件必须保持完整')

  const retry = await host.call('workspace_write', { path: file, content: 'new' })
  assert.equal(retry.ok, true)
  assert.equal(fs.readFileSync(file, 'utf8'), 'new')
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, '覆盖写应保留旧文件权限')
  }

  const appended = await host.call('workspace_write', { path: file, content: '!', mode: 'append' })
  assert.equal(appended.ok, true)
  assert.equal(fs.readFileSync(file, 'utf8'), 'new!', 'append 模式仍应是追加')
})

test('journal 归档重写 index.md 崩溃时保留旧索引', async () => {
  const home = makeStore()
  const engine = await loadEngine(home)
  const journalDir = path.join(home, 'journal')
  fs.mkdirSync(journalDir, { recursive: true })
  const indexPath = path.join(journalDir, 'index.md')
  const pad = (n) => String(n).padStart(2, '0')
  const now = new Date()
  const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
  const before = [
    '# Journal 索引',
    '',
    '- 2020-01-01 10:00 · oldwin · 老条目 · 已结 · 卡：—',
    `- ${today} 10:00 · newwin · 新条目 · 已结 · 卡：—`,
    '',
  ].join('\n')
  fs.writeFileSync(indexPath, before, 'utf8')
  if (process.platform !== 'win32') fs.chmodSync(indexPath, 0o600)

  const childSource = [
    `import { loadEngine } from ${JSON.stringify(HELPERS_URL)}`,
    'const home = process.argv[2]',
    'const engine = await loadEngine(home)',
    'engine.archiveOldJournal(60)',
  ].join('\n')
  const run = runChildWithKill(childSource, [home], '/journal/index.md')
  assert.notEqual(run.status, 0, 'child 应在 rename 前被杀：' + (run.stderr || ''))
  assert.equal(fs.readFileSync(indexPath, 'utf8'), before, '崩溃后旧索引必须保持完整')

  const result = engine.archiveOldJournal(60)
  assert.equal(result.archived, 1)
  const after = fs.readFileSync(indexPath, 'utf8')
  assert.ok(!after.includes('老条目'), '归档后旧条目应移出主索引')
  assert.ok(after.includes('新条目'), '新条目应留在主索引')
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(indexPath).mode & 0o777, 0o600, '重写后应保留旧索引权限')
  }
})

test('session_sync 覆盖归档正文崩溃时保留旧归档', async (t) => {
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('当前 Node 没有 zstd 支持')
    return
  }
  const home = makeStore()
  const id = 'aaaaaaaa-1111-2222-3333-444444444444'
  const sessionsDir = path.join(home, 'sessions')
  fs.mkdirSync(path.join(sessionsDir, 'session-' + id), { recursive: true })
  const src = path.join(sessionsDir, 'session-' + id, 'session.v4.jsonl.zstd')
  const events = JSON.stringify({
    type: 'user/message',
    time: 1766000000000,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello old archive' }] },
  })
  fs.writeFileSync(src, zlib.zstdCompressSync(Buffer.from(events)))

  const archive = path.join(home, 'archive')
  fs.mkdirSync(archive, { recursive: true })
  const target = path.join(archive, id + '.txt')
  fs.writeFileSync(target, 'old archive', 'utf8')
  if (process.platform !== 'win32') fs.chmodSync(target, 0o600)
  const manifest = {
    [id]: { file: src, mtime: 1, updated: '2020-01-01', messages: 1, chars: 1, title: 'old' },
  }
  fs.writeFileSync(path.join(archive, 'sync-manifest.json'), JSON.stringify(manifest), 'utf8')

  const engine = await loadEngine(home)
  engine.setHome(home, { sessionsDir })

  const childSource = [
    `import { loadEngine } from ${JSON.stringify(HELPERS_URL)}`,
    'const [home, sessionsDir] = process.argv.slice(2)',
    'const engine = await loadEngine(home)',
    'engine.setHome(home, { sessionsDir })',
    'engine.syncSessions(true)',
  ].join('\n')
  const run = runChildWithKill(childSource, [home, sessionsDir], '/' + id + '.txt')
  assert.notEqual(run.status, 0, 'child 应在 rename 前被杀：' + (run.stderr || ''))
  assert.equal(fs.readFileSync(target, 'utf8'), 'old archive', '崩溃后旧归档必须保持完整')

  const result = engine.syncSessions(true)
  assert.ok(result.synced >= 1)
  assert.ok(fs.readFileSync(target, 'utf8').includes('hello old archive'), '重试后归档应更新')
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(target).mode & 0o777, 0o600, '重写后应保留旧归档权限')
  }
})
