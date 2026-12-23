// reminder_write 崩溃安全：写入走 atomicWrite（临时文件 + rename）。
// 子进程在 rename 覆盖 reminders.md 之前被杀，旧提醒必须原样保留。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

test('reminder_write 在 rename 前崩溃时不会清空旧提醒', async () => {
  const home = makeStore()
  const engine = await loadEngine(home)
  const host = fakeHost(engine, home)
  const first = await host.call('reminder_write', { text: 'older', keywords: ['bob'] })
  assert.equal(first.ok, true)

  const file = path.join(home, 'reminders.md')
  const before = fs.readFileSync(file, 'utf8')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-memory-atomic-'))
  const kill = path.join(tmp, 'kill.cjs')
  const child = path.join(tmp, 'child.mjs')
  fs.writeFileSync(
    kill,
    [
      "const fs = require('fs')",
      'const originalRename = fs.renameSync',
      'fs.renameSync = (from, to) => {',
      "  if (String(to).endsWith('reminders.md')) process.kill(process.pid, 'SIGKILL')",
      '  return originalRename(from, to)',
      '}',
      "require('module').syncBuiltinESMExports()",
    ].join('\n'),
    'utf8',
  )
  const helpersUrl = pathToFileURL(path.join(HERE, 'helpers.mjs')).href
  fs.writeFileSync(
    child,
    [
      `import { fakeHost, loadEngine } from ${JSON.stringify(helpersUrl)}`,
      'const home = process.argv[2]',
      'const engine = await loadEngine(home)',
      'const host = fakeHost(engine, home)',
      "await host.call('reminder_write', { text: 'call', keywords: ['ann'] })",
    ].join('\n'),
    'utf8',
  )

  const run = spawnSync(process.execPath, ['--require', kill, child, home], {
    encoding: 'utf8',
    env: process.env,
  })
  assert.notEqual(run.status, 0, 'child 应在 rename 前被杀：' + (run.stderr || ''))

  const afterCrash = fs.readFileSync(file, 'utf8')
  assert.equal(afterCrash, before, '崩溃后旧 reminders.md 必须保持完整')
  assert.match(afterCrash, /older/)

  const retry = await host.call('reminder_write', { text: 'call', keywords: ['ann'] })
  assert.equal(retry.ok, true)
  assert.equal(retry.total, 2)
  const afterRetry = fs.readFileSync(file, 'utf8')
  assert.match(afterRetry, /older/)
  assert.match(afterRetry, /call/)
})
