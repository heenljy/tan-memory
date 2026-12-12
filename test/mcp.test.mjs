// MCP 适配器：stdio + 换行分隔 JSON-RPC，端到端跑一遍。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ADAPTER = path.join(HERE, '..', 'adapters', 'mcp.js')

function runSession(messages) {
  return new Promise((resolve, reject) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-mcp-'))
    const child = spawn(process.execPath, [ADAPTER], {
      env: { ...process.env, TAN_MEMORY_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', () => {
      const lines = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line))
      resolve({ lines, stderr, home })
    })
    for (const message of messages) child.stdin.write(JSON.stringify(message) + '\n')
    child.stdin.end()
  })
}

test('initialize 返回协议版本与 serverInfo', async () => {
  const { lines } = await runSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
  ])
  const first = lines.find((line) => line.id === 1)
  assert.equal(first.result.protocolVersion, '2024-11-05')
  assert.equal(first.result.serverInfo.name, 'tan-memory')
  assert.ok(first.result.capabilities.tools)
})

test('tools/list 返回标准 JSON Schema', async () => {
  const { lines } = await runSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ])
  const listed = lines.find((line) => line.id === 2).result.tools
  assert.equal(listed.length, 16)
  const search = listed.find((tool) => tool.name === 'memory_search')
  assert.equal(search.inputSchema.type, 'object')
  assert.equal(search.inputSchema.properties.query.type, 'string')
  assert.deepEqual(search.inputSchema.required, ['query'])
})

test('tools/list 把数组元素的必填字段放在父对象上，并保留可选字段和对象约束', async () => {
  const { lines } = await runSession([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])
  const schemas = new Map(lines[0].result.tools.map(tool => [tool.name, tool.inputSchema]))
  const retag = schemas.get('memory_retag')
  assert.deepEqual(retag.required, ['items'])
  const item = retag.properties.items.items
  assert.deepEqual(item.required, ['id'])
  assert.deepEqual(item.properties.id, { type: 'string' })
  assert.deepEqual(item.properties.routes, { type: 'array', items: { type: 'string' } })
  assert.equal(item.additionalProperties, false)

  const journalEntry = schemas.get('journal_write').properties.entries.items
  assert.equal(journalEntry.additionalProperties, true)
  assert.equal(journalEntry.required, undefined)
})

test('tools/call 写入并检索到记忆', async () => {
  const { lines, home } = await runSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_add', arguments: { text: '用户住在示例城市', scope: '个人' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_search', arguments: { query: '示例城市' } } },
  ])
  const added = JSON.parse(lines.find((line) => line.id === 2).result.content[0].text)
  assert.equal(added.stored, true)
  const found = JSON.parse(lines.find((line) => line.id === 3).result.content[0].text)
  assert.ok(found.results.some((item) => item.text === '用户住在示例城市'))
  assert.ok(fs.existsSync(path.join(home, 'memories.jsonl')))
})

test('未知工具返回错误而不是崩溃', async () => {
  const { lines } = await runSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope', arguments: {} } },
  ])
  const failed = lines.find((line) => line.id === 2)
  assert.ok(failed.error)
  assert.match(failed.error.message, /unknown tool/)
})
