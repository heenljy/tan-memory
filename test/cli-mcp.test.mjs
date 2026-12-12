// CLI / MCP 入口守卫：~ 展开、mcp 子命令、server.json 一致性。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const BIN = path.join(ROOT, 'bin', 'tan-memory.js')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

const engine = await import(pathToFileURL(path.join(ROOT, 'src', 'engine.js')).href)

test('setHome 展开开头的 ~', () => {
  const before = engine.storePaths().dir
  engine.setHome('~/tan-memory-home-test')
  const dir = engine.storePaths().dir
  engine.setHome(before) // 还原，别影响后续用例
  assert.equal(dir, path.join(os.homedir(), 'tan-memory-home-test'))
  assert.equal(dir.includes('~'), false, '不能留下字面的 ~')
})

test('setHome 的绝对路径原样保留', () => {
  const before = engine.storePaths().dir
  const abs = path.join(os.tmpdir(), 'tm-abs-test')
  engine.setHome(abs)
  const dir = engine.storePaths().dir
  engine.setHome(before)
  assert.equal(dir, abs)
})

test('TAN_MEMORY_HOME 里的 ~ 也展开', async () => {
  const out = await runCli(['paths'], { TAN_MEMORY_HOME: '~/tm-env-test' })
  const parsed = JSON.parse(out)
  assert.equal(parsed.dir, path.join(os.homedir(), 'tm-env-test'))
})

test('CLI 用法里列出 mcp', async () => {
  const out = await runCli([], {})
  assert.match(out, /mcp/)
})

test('mcp 子命令能完成 stdio 握手', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-mcp-'))
  const reply = await handshake(home)
  assert.equal(reply.serverInfo.name, 'tan-memory')
  assert.equal(reply.serverInfo.version, pkg.version)
})

test('server.json 与 package.json 对齐', () => {
  const server = JSON.parse(fs.readFileSync(path.join(ROOT, 'server.json'), 'utf8'))
  assert.equal(server.name, pkg.mcpName, 'server.json 的 name 必须与 mcpName 逐字相同')
  assert.equal(server.version, pkg.version)
  assert.ok(server.description.length <= 100, 'description 受 schema 限制，最多 100 字')
  const p0 = server.packages[0]
  assert.equal(p0.registryType, 'npm')
  assert.equal(p0.identifier, pkg.name)
  assert.equal(p0.transport.type, 'stdio')
  assert.equal(p0.version, pkg.version)
})

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: os.tmpdir(),
      env: { ...process.env, ...env },
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('error', reject)
    child.on('close', () => resolve(out))
  })
}

function handshake(home) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'mcp'], {
      cwd: os.tmpdir(),
      env: { ...process.env, TAN_MEMORY_HOME: home },
    })
    let buf = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('mcp 握手超时'))
    }, 15000)

    child.stdout.on('data', (d) => {
      buf += d
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.id === 1 && msg.result?.serverInfo) {
          clearTimeout(timer)
          child.stdin.end()
          child.kill()
          resolve(msg.result)
        }
      }
    })
    child.on('error', reject)
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    }) + '\n')
  })
}
