import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

test('Docker 的 MCP 入口只使用构建上下文，握手报告本次构建的版本', t => {
  const recipe = fs.readFileSync(path.join(root, 'docker/Dockerfile'), 'utf8')
  assert.doesNotMatch(recipe, /^\s*(?:ARG VERSION|RUN .*npm install .*\btan-memory@)/m)
  assert.match(recipe, /^ENTRYPOINT \["tan-memory", "mcp"\]$/m)
  assert.match(recipe, /ln -s \/opt\/tan-memory\/bin\/tan-memory\.js \/usr\/local\/bin\/tan-memory/)

  const image = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-image-'))
  t.after(() => fs.rmSync(image, { recursive: true, force: true }))
  // Stage only what COPY puts in the image; importing files from the checkout
  // directly would hide a missing bin, adapter, or engine.
  for (const [, sources, destination] of recipe.matchAll(/^COPY (.+) (\.\/\S*)$/gm)) {
    for (const source of sources.split(/\s+/)) {
      const from = path.join(root, source)
      const to = path.join(image, destination)
      fs.cpSync(from, fs.statSync(from).isDirectory() ? to : path.join(to, path.basename(from)), { recursive: true })
    }
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const handshake = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }
  const reply = execFileSync(process.execPath, [path.join(image, manifest.bin['tan-memory']), 'mcp'], {
    cwd: image, env: { ...process.env, TAN_MEMORY_HOME: path.join(image, 'data') },
    input: JSON.stringify(handshake) + '\n', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  })
  assert.equal(JSON.parse(reply).result.serverInfo.version, manifest.version)
})

test('打包默认取源码提交时间，显式 epoch 优先，无 Git 源码使用固定回退值', t => {
  const bash = process.env.BASH || 'bash'
  if (spawnSync(bash, ['-c', 'test -n "$BASH_VERSION"']).status !== 0) {
    return t.skip('requires Bash to run the plugin packaging helper')
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-pack-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const source = path.join(tmp, 'working tree')
  const stage = path.join(tmp, 'staging')
  fs.mkdirSync(path.join(source, 'scripts'), { recursive: true })
  fs.mkdirSync(stage)
  const helper = path.join(source, 'scripts', 'reproducible-pack.sh')
  fs.copyFileSync(path.join(root, 'scripts', 'reproducible-pack.sh'), helper)
  const epoch = '1712345678'
  const env = { ...process.env, GIT_AUTHOR_DATE: epoch + ' +0000', GIT_COMMITTER_DATE: epoch + ' +0000' }
  delete env.SOURCE_DATE_EPOCH
  const git = args => execFileSync('git', ['-C', source, ...args], { env, stdio: 'pipe' })
  git(['init', '-q'])
  git(['add', 'scripts/reproducible-pack.sh'])
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'packaging fixture'])
  function readEpoch(script, extraEnv = {}) {
    const filename = script.split(path.sep).join('/')
    return execFileSync(bash, ['-c', '. "$1"; repro_epoch', 'pack-test', filename],
      { cwd: stage, env: { ...env, ...extraEnv }, encoding: 'utf8' }).trim()
  }
  assert.equal(readEpoch(helper), epoch)
  assert.equal(readEpoch(helper, { SOURCE_DATE_EPOCH: '123456789' }), '123456789')
  const unpacked = path.join(stage, 'reproducible-pack.sh')
  fs.copyFileSync(helper, unpacked)
  assert.equal(readEpoch(unpacked), '1767225600')
})
