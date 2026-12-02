// MCP over Streamable HTTP：鉴权、Origin、initialize 会话、工具列表。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ADAPTER = path.join(HERE, '..', 'adapters', 'mcp-http.js')
const TOKEN = 'test-token-0123456789abcdef'

function startServer(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-mcp-http-'))
    const child = spawn(process.execPath, [ADAPTER], {
      env: {
        ...process.env,
        TAN_MEMORY_HOME: home,
        MCP_HTTP_TOKEN: TOKEN,
        MCP_HTTP_PORT: '0',
        MCP_HTTP_HOST: '127.0.0.1',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    const cleanup = () => {
      try {
        child.kill()
      } catch {
        /* 已退出 */
      }
    }
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      const m = stderr.match(/listening on [^:]+:(\d+)/)
      if (m) resolve({ child, port: Number(m[1]), home, cleanup, getStderr: () => stderr })
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (!/listening on/.test(stderr)) reject(new Error('server exited ' + code + '\n' + stderr))
    })
  })
}

const rpc = (body, init = {}) => ({
  ...init,
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: 'Bearer ' + TOKEN,
    ...(init.headers || {}),
  },
  body: JSON.stringify(body),
})

test('没有令牌拒绝启动', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-mcp-http-'))
  const child = spawn(process.execPath, [ADAPTER], {
    env: { ...process.env, TAN_MEMORY_HOME: home, MCP_HTTP_TOKEN: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const code = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(code, 1, '未设置 MCP_HTTP_TOKEN 必须拒绝启动')
})

test('initialize 返回 serverInfo 并下发会话 id', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, rpc({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    }))
    assert.equal(res.status, 200)
    assert.ok(res.headers.get('mcp-session-id'), '应当下发 Mcp-Session-Id')
    const body = await res.json()
    assert.equal(body.result.serverInfo.name, 'tan-memory')
    assert.ok(body.result.capabilities.tools)
  } finally {
    s.cleanup()
  }
})

test('tools/list 返回 16 个工具', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))
    const body = await res.json()
    assert.equal(body.result.tools.length, 16)
    assert.ok(body.result.tools.some((t) => t.name === 'memory_search'))
  } finally {
    s.cleanup()
  }
})

test('tools/call 能写入并检索', async () => {
  const s = await startServer()
  try {
    const add = await fetch(`http://127.0.0.1:${s.port}/mcp`, rpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'memory_add', arguments: { text: '用户住在示例城市', scope: '个人' } },
    }))
    assert.equal(JSON.parse((await add.json()).result.content[0].text).stored, true)

    const search = await fetch(`http://127.0.0.1:${s.port}/mcp`, rpc({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'memory_search', arguments: { query: '示例城市' } },
    }))
    const found = JSON.parse((await search.json()).result.content[0].text)
    assert.ok(found.results.some((item) => item.text === '用户住在示例城市'))
  } finally {
    s.cleanup()
  }
})

test('通知回 202 且无 body', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    assert.equal(res.status, 202)
    assert.equal((await res.text()).length, 0)
  } finally {
    s.cleanup()
  }
})

test('令牌错误回 401', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, rpc(
      { jsonrpc: '2.0', id: 9, method: 'tools/list' },
      { headers: { authorization: 'Bearer wrong-token' } },
    ))
    assert.equal(res.status, 401)
  } finally {
    s.cleanup()
  }
})

test('没有 Authorization 头回 401', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(res.status, 401)
  } finally {
    s.cleanup()
  }
})

test('Origin 不在白名单回 403（防 DNS rebinding）', async () => {
  const s = await startServer({ MCP_HTTP_ALLOW_ORIGINS: 'https://ok.example' })
  try {
    const bad = await fetch(`http://127.0.0.1:${s.port}/mcp`, rpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { headers: { origin: 'https://evil.example' } },
    ))
    assert.equal(bad.status, 403)

    const ok = await fetch(`http://127.0.0.1:${s.port}/mcp`, rpc(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { headers: { origin: 'https://ok.example' } },
    ))
    assert.equal(ok.status, 200)
  } finally {
    s.cleanup()
  }
})

test('GET 端点回 405（不提供服务端推送）', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, {
      headers: { authorization: 'Bearer ' + TOKEN },
    })
    assert.equal(res.status, 405)
  } finally {
    s.cleanup()
  }
})

test('未知路径回 404', async () => {
  const s = await startServer()
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/nope`, rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    assert.equal(res.status, 404)
  } finally {
    s.cleanup()
  }
})
