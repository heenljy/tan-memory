// Claude Code UserPromptSubmit 钩子：命中注入、无关零注入、坏输入不阻塞。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeStore } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOOK = path.join(HERE, '..', 'adapters', 'claude-hook.js')

function runHook(home, stdin) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], {
      env: { ...process.env, TAN_MEMORY_HOME: home },
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    child.stderr.on('data', (d) => {
      err += d
    })
    child.on('close', (code) => resolve({ code, out, err }))
    child.stdin.end(stdin)
  })
}

const payload = (prompt) => JSON.stringify({ prompt, session_id: 'test', cwd: os.tmpdir() })

test('命中专题卡时输出 additionalContext', async () => {
  const home = makeStore()
  const { code, out } = await runHook(home, payload('缓存迁移'))
  assert.equal(code, 0, 'exit 0 是硬要求（exit 2 会清空用户输入）')
  const msg = JSON.parse(out)
  assert.equal(msg.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(msg.hookSpecificOutput.additionalContext, /缓存|回滚|灰度/)
})

test('无关闲聊不注入任何东西', async () => {
  const home = makeStore()
  const { code, out } = await runHook(home, payload('今天天气不错'))
  assert.equal(code, 0)
  assert.equal(out.trim(), '', '不该有 stdout 输出')
})

test('stdin 不是合法 JSON 时静默退出', async () => {
  const home = makeStore()
  const { code, out } = await runHook(home, 'not json at all')
  assert.equal(code, 0)
  assert.equal(out.trim(), '')
})

test('stdin 为空时静默退出', async () => {
  const home = makeStore()
  const { code, out } = await runHook(home, '')
  assert.equal(code, 0)
  assert.equal(out.trim(), '')
})

test('记忆库不存在也不会崩（fail-open）', async () => {
  const missing = path.join(os.tmpdir(), 'tan-memory-hook-missing-' + Date.now())
  const { code } = await runHook(missing, payload('缓存迁移'))
  assert.equal(code, 0)
})

test('注入内容不超过预算', async () => {
  const home = makeStore()
  const { out } = await runHook(home, payload('缓存迁移 灰度 延迟超时 回滚'))
  if (!out.trim()) return
  const ctx = JSON.parse(out).hookSpecificOutput.additionalContext
  assert.ok([...ctx].length < 1200, '实际长度 ' + [...ctx].length)
})
