import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const index = home + '/topics.index.md'
fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace(', demo-core2', ''))
const file = home + '/topics/demo-core1.md'
const original = fs.readFileSync(file, 'utf8').split('## 背景')[0]
const q = '缓存迁移的灰度额度是多少？'
const v1 = '灰度额度为 128.75 万元。'
const v2 = '灰度额度为 256.50 万元。'
function card(value = v1, revision = 1, meta = '') {
  fs.writeFileSync(file, original.replace('confidence: quote\n', '').replace('---\n', '---\nrevision: ' + revision + '\n' + meta) +
    '## 摘要\n' + '无关说明。'.repeat(44) + '\n## 灰度\n' + value + '\n')
}
card()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)
const route = host.sections.find(s => s.name === 'memory:route')
const assemble = host.handlers.get('system-prompt/assemble')[0]
async function ask(id, turn, text = q, rest = 6000, { change, sessionId, repeat } = {}) {
  const ctx = { agent: { id }, turn, sessionId }
  if (!repeat) {
    for (const cb of host.handlers.get('agent/inbox/claimed')) {
      await cb({ ...ctx, message: { role: 'user', content: [{ type: 'text', text }] } })
    }
  }
  const raw = route.text(ctx)
  change?.()
  // Both history policies must work with just the newly assembled section.
  const draft = { sections: [{ name: 'base', text: '字'.repeat(rest) }, { name: route.name, text: raw }] }
  const result = (await assemble(draft, ctx, async () => draft)).sections[1].text
  assert.ok([...result].length <= Math.min(800, Math.round(rest * 0.15)))
  return result
}

test('sticky: repeated question keeps the hit section in the new prompt and expires on time', async () => {
  assert.ok((await ask('normal', 1)).includes(v1))
  const held = await ask('normal', 2)
  assert.ok(held.includes(v1))
  assert.ok([...held].length <= 200)
  assert.ok((await ask('normal', 3, '继续')).includes(v1))
  assert.equal(await ask('normal', 4, '继续'), '')
})

test('sticky: 52 characters keeps evidence before decorations, zero budget never seeds a hold', async () => {
  for (const turn of [1, 2]) assert.ok((await ask('tight', turn, q, 347)).includes(v1))
  await ask('mixed', 1)
  assert.ok((await ask('mixed', 2, q, 347)).includes(v1))
  assert.equal(await ask('mixed', 3, q, 7), '')
  assert.equal(await ask('zero', 1, q, 0), '')
  assert.equal(await ask('zero', 2, '继续'), '')
  assert.ok((await ask('zero', 3)).includes(v1))
})

test('sticky: keep only delivered evidence, including a value late in a long summary', async () => {
  fs.writeFileSync(file, original + '## 摘要\n' + '开场🙂。'.repeat(40) + v1 + '\n## 备注\n缓存迁移其他内容。')
  try {
    const delivered = await ask('summary', 1, q, 133) // 20 字，仅够一条事实
    assert.equal(delivered, v1)
    const held = await ask('summary', 2)
    assert.ok(held.includes(v1))
    assert.doesNotMatch(held, /开场|其他内容/)
  } finally { card() }
})

test('sticky: a correction wins during cooldown, even between rendering and assembly', async () => {
  for (const mode of ['follow', 'direct', 'between', 'manual']) {
    card()
    assert.ok((await ask(mode, 1)).includes(v1))
    const change = () => card(v2, mode === 'manual' ? 1 : 2)
    if (mode !== 'between') change()
    const result = await ask(mode, 2, mode === 'direct' ? q : '现在是多少？', 6000,
      { change: mode === 'between' ? change : undefined })
    assert.ok(result.includes(v2), mode)
    assert.ok(!result.includes(v1))
    assert.ok((await ask(mode, 3, '那现在呢？')).includes(v2))
  }
  card()
})

test('sticky: withdrawn or inferred evidence is never replayed', async () => {
  for (const key of ['status: archived', 'status: review', 'searchable: false', 'confidence: inferred', 'superseded_by: other']) {
    card()
    await ask(key, 1)
    assert.equal(await ask(key, 2, q, 6000, { change: () => card(v2, 2, key + '\n') }), '')
    assert.equal(await ask(key, 3, '继续'), '')
  }
  card()
})

test('sticky: topic switch, negation, window and turn reset release prior evidence', async () => {
  for (const text of ['周末去哪玩', '那明天去哪里旅行？', '天气']) {
    await ask(text, 1)
    assert.equal(await ask(text, 2, text), '')
    assert.equal(await ask(text, 3, '继续'), '')
  }
  await ask('agent|nested', 1)
  assert.equal(await ask('agent', 2, '继续'), '')
  await ask('reused', 1, q, 6000, { sessionId: 'a' })
  assert.equal(await ask('reused', 2, '继续', 6000, { sessionId: 'b' }), '')
  await ask('reset', 8)
  assert.equal(await ask('reset', 1, '现在是多少'), '')
})

test('sticky: same-turn reassembly cannot revive a disabled or stale hit', async () => {
  await ask('repeat', 1)
  card(v2, 2, 'confidence: inferred\n')
  try { assert.equal(await ask('repeat', 1, q, 6000, { repeat: true }), '') }
  finally { card() }
})

test('sticky: every budget respects Unicode length and never returns a partial amount', async () => {
  for (const rest of [0, 7, 67, 100, 107, 120, 347, 1327, 1333, 5400]) {
    const id = 'limit-' + rest
    await ask(id, 1)
    const answer = await ask(id, 2, q, rest)
    if (Math.round(rest * 0.15) >= [...v1].length) assert.ok(answer.includes(v1))
    else assert.equal(answer, '')
  }
})

test('sticky: a same-card correction through memory_summarize takes precedence', async () => {
  card()
  assert.ok((await ask('update', 1)).includes(v1))
  await host.call('memory_summarize', { id: 'demo-core1', summary: '## 摘要\n' + v2 })
  const response = await ask('update', 2, '現在是多少？', 347)
  assert.ok(response.includes(v2))
  assert.ok(!response.includes(v1))
  card()
})

test('sticky: disabled holding does not bypass cooldown, missing assembly uses the capped draft', async () => {
  const cfg = home + '/retrieval.json'
  const saved = fs.readFileSync(cfg, 'utf8')
  try {
    fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(saved), routeSticky: 0 }))
    assert.ok((await ask('off', 1)).includes(v1))
    assert.equal(await ask('off', 2), '')
    assert.equal(await ask('off', 3, '继续'), '')
  } finally { fs.writeFileSync(cfg, saved) }
  const ctx = { agent: { id: 'draft' }, turn: 1 }
  for (const cb of host.handlers.get('agent/inbox/claimed')) {
    await cb({ ...ctx, message: { role: 'user', content: [{ type: 'text', text: q }] } })
  }
  assert.ok(route.text(ctx).includes(v1))
  assert.ok((await ask('draft', 2, '那段呢？')).includes(v1))
})
