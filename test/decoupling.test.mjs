// 解耦守卫：核心不能 import 任何宿主包，适配器必须真的接着核心。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')

test('engine.js 只 import Node 内置模块', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'engine.js'), 'utf8')
  const specifiers = [...source.matchAll(/^import\s+.*?from\s+['"](.+?)['"]/gm)].map((m) => m[1])
  assert.ok(specifiers.length > 0)
  for (const specifier of specifiers) {
    assert.ok(specifier.startsWith('node:') || /^\.\/[a-z-]+\.js$/.test(specifier), '意外依赖：' + specifier)
  }
})

test('engine.js 不再出现 @deepseek-ai 字样', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'engine.js'), 'utf8')
  assert.equal(source.includes('@deepseek-ai'), false)
  assert.equal(source.includes('defineTool({'), true, '工具描述符应保留 defineTool 恒等包装')
})

test('DSH 适配器把 register 包成 dsh-tools 定义', () => {
  const source = fs.readFileSync(path.join(ROOT, 'adapters', 'dsh.js'), 'utf8')
  assert.match(source, /defineTool\(descriptor\)/)
  assert.match(source, /mount\(/)
})

test('MCP 传输层关掉了 HTTP 依赖，且两个适配器共用同一套工具注册', () => {
  // mount 的 http:false 在共享层，两个传输都不该自己再起管理页
  const shared = fs.readFileSync(path.join(ROOT, 'adapters', 'mcp-shared.js'), 'utf8')
  assert.match(shared, /http: false/)
  for (const name of ['mcp.js', 'mcp-http.js']) {
    const source = fs.readFileSync(path.join(ROOT, 'adapters', name), 'utf8')
    assert.match(source, /mcp-shared\.js/, name + ' 应当复用共享传输层')
  }
})

test('package.json 不声明任何依赖，也不声明 peer', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies, undefined)
  // peer 也不行：pnpm 的 auto-install-peers 默认开启，会顺着 peer 去解析整条依赖链，
  // 而 DSH 的公开包里有一条引用了未发布的 @deepseek-ai/dsh-type-meta，装不上。
  // 核心零依赖是承诺，不是巧合——DSH 适配器在运行时用 createRequire 自己找宿主。
  assert.equal(pkg.peerDependencies, undefined)
  assert.equal(pkg.peerDependenciesMeta, undefined)
})
