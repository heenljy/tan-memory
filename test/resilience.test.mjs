// 0.5.1 的两处容错改动：
//   1. relationView 遇到"一个来源被两张卡认领"不清空整个库，而是跳过并记录。
//   2. 回退脚本能把归并投影还原成 0.4.x 能理解的形态。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { relationView } from '../src/relations.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

function entry(id, extra = {}) {
  return { id, text: 'fact ' + id, kind: 'fact', scope: '个人', state: 'active', ...extra }
}
function card(id, sources, extra = {}) {
  return { id, title: id, scope: '个人', status: 'active', searchable: true, revision: 1, source_history: [], sources, ...extra }
}

test('一个来源被两张卡认领时跳过后来者并记录，不清空整个库', () => {
  const entries = [entry('a'), entry('b')]
  const cards = [
    card('c1', [{ id: 'a', fingerprint: 'x' }]),
    card('c2', [{ id: 'a', fingerprint: 'x' }]),
  ]
  const view = relationView(entries, cards)
  assert.equal(view.conflicts.length, 1, '应记录一条冲突')
  assert.deepEqual(view.conflicts[0], { source: 'a', kept: 'c1', dropped: 'c2' })
  // 先到者保留归属，条目仍在 allEntries 里可追溯
  assert.equal(view.owners.get('a').id, 'c1')
  assert.equal(view.allEntries.length, 2)
  // 被吸收的来源不进入默认可见集合，但没有抛错
  assert.equal(view.entries.some(e => e.id === 'a'), false)
})

test('没有冲突时 conflicts 为空数组，且默认可见集合不变', () => {
  const entries = [entry('a'), entry('b')]
  const cards = [card('c1', [{ id: 'a', fingerprint: 'x' }])]
  const view = relationView(entries, cards)
  assert.deepEqual(view.conflicts, [])
  assert.deepEqual(view.entries.map(e => e.id), ['b'])
  assert.deepEqual(view.topics.map(t => t.id), ['c1'])
})

test('review 状态的卡不进入默认可见专题集合', () => {
  const entries = [entry('a')]
  const cards = [card('c1', [{ id: 'a', fingerprint: 'x' }], { status: 'review' })]
  const view = relationView(entries, cards)
  assert.equal(view.topics.length, 0, 'review 卡不应参与默认检索')
  assert.equal(view.entries.some(e => e.id === 'a'), true, '复核期间来源应恢复可见')
})

test('降级脚本解除归并投影并移除 0.5.0 协议文件', () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-downgrade-src-'))
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tan-downgrade-out-')), 'converted')
  try {
    fs.mkdirSync(path.join(src, 'topics'), { recursive: true })
    // 一条被卡片吸收的事实，一条指向另一条事实的取代关系（0.4.x 认识，应保留）
    fs.writeFileSync(path.join(src, 'memories.jsonl'), [
      JSON.stringify(entry('a', { superseded_by: 'c1' })),
      JSON.stringify(entry('b')),
      JSON.stringify(entry('d', { superseded_by: 'b' })),
    ].join('\n') + '\n', 'utf8')
    fs.writeFileSync(path.join(src, 'topics', 'c1.md'), [
      '---',
      'title: c1',
      'status: review',
      'revision: 3',
      `sources: ${JSON.stringify([{ id: 'a', fingerprint: 'deadbeef', text: 'fact a' }])}`,
      `source_history: ${JSON.stringify([{ id: 'z', reason: 'edited' }])}`,
      '---',
      '',
      '合并后的正文',
    ].join('\n'), 'utf8')
    for (const name of ['.store-format', '.store-generation', '.consolidation-ops']) {
      fs.writeFileSync(path.join(src, name), name === '.store-format' ? '0.5\n' : '0', 'utf8')
    }

    execFileSync(process.execPath, [path.join(ROOT, 'scripts/downgrade-to-0.4.js'), '--from', src, '--to', out], { stdio: 'pipe' })

    // 卡片：sources / source_history / revision 消失，review 变 active，正文保留
    const text = fs.readFileSync(path.join(out, 'topics', 'c1.md'), 'utf8')
    assert.doesNotMatch(text, /^sources:/m)
    assert.doesNotMatch(text, /^source_history:/m)
    assert.doesNotMatch(text, /^revision:/m)
    assert.match(text, /^status: active$/m)
    assert.match(text, /合并后的正文/)

    // 条目：指向卡片的投影清掉，指向事实的取代关系保留
    const rows = fs.readFileSync(path.join(out, 'memories.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    const byId = new Map(rows.map(r => [r.id, r]))
    assert.equal(byId.get('a').superseded_by, undefined, '指向卡片的投影应解除')
    assert.equal(byId.get('d').superseded_by, 'b', '指向事实的取代关系应保留')

    // 协议文件不带过去
    assert.equal(fs.existsSync(path.join(out, '.store-format')), false)
    assert.equal(fs.existsSync(path.join(out, '.store-generation')), false)
    assert.equal(fs.existsSync(path.join(out, '.consolidation-ops')), false)
  } finally {
    fs.rmSync(src, { recursive: true, force: true })
    fs.rmSync(path.dirname(out), { recursive: true, force: true })
  }
})
