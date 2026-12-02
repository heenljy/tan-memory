// hint 与 suggest 的一致性：多处拼装同一个输出时，不能互相矛盾、不能编造原因。
//
// 两类结构性缺陷在这里钉住：
// 1. 「没有结果」与「没去查」共用一个 0 → 汇总时误报。
// 2. 多种「没返回」的原因（去重 / 超预算 / 超 limit）混成一个数，再统一归因。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)
const archive = path.join(home, 'archive')

function resetArchive(entries) {
  fs.rmSync(archive, { recursive: true, force: true })
  fs.mkdirSync(archive, { recursive: true })
  const rows = []
  entries.forEach((text, i) => {
    const id = 'a' + String(i).padStart(7, '0') + '-0000-0000-0000-000000000000'
    fs.writeFileSync(path.join(archive, id + '.txt'), text, 'utf8')
    rows.push([id, 3, text.length, '2026-11-01', id].join('\t'))
  })
  fs.writeFileSync(path.join(archive, '_index.tsv'), rows.join('\n') + '\n', 'utf8')
  engine.rebuildUnigram(true)
}

test('suggest 不把「原文未查」说成「没有结构化命中」', async () => {
  // 每篇都含锚词 → 触发区分度门槛，原文组被主动跳过
  resetArchive(Array.from({ length: 6 }, (_, i) => '每篇都提到备份这回事 ' + i))
  const out = await host.call('memory_recall', { query: '备份' })
  assert.equal(out.counts.archive, 0)
  assert.equal(
    /没有结构化命中/.test(out.suggest),
    false,
    '原文只是没查，不能说成没有命中，实际 suggest=' + out.suggest,
  )
  assert.ok(/未查|session_search/.test(out.suggest), '应当指出去查原文的路径，实际 suggest=' + out.suggest)
})

test('suggest 真的没命中时保留「没有命中」的结论', async () => {
  resetArchive(['无关记录一', '无关记录二'])
  const out = await host.call('memory_recall', { query: '穿透' })
  assert.equal(out.counts.archive, 0)
  assert.equal(out.counts.cards, 0)
  assert.equal(out.counts.entries, 0)
  assert.ok(/没有结构化命中|都没命中|没命中/.test(out.suggest), '实际 suggest=' + out.suggest)
})

test('hint 里提到的工具名必须真实存在', async () => {
  const registered = new Set(host.tools.map((t) => t.name))
  const out = await host.call('memory_search', { query: '之前那个' })
  const hint = out.hint || ''
  const mentioned = hint.match(/\b(session_\w+|memory_\w+|journal_\w+|reminder_\w+)\b/g) || []
  for (const name of mentioned) {
    assert.ok(registered.has(name), 'hint 提到了不存在的工具 ' + name + '，hint=' + hint)
  }
})

test('memory_recall 的 hint 里提到的工具名也必须真实存在', async () => {
  resetArchive(Array.from({ length: 6 }, (_, i) => '每篇都提到备份 ' + i))
  const registered = new Set(host.tools.map((t) => t.name))
  const out = await host.call('memory_recall', { query: '备份' })
  const mentioned = (out.hint || '').match(/\b(session_\w+|memory_\w+|journal_\w+|reminder_\w+)\b/g) || []
  for (const name of mentioned) {
    assert.ok(registered.has(name), 'hint 提到了不存在的工具 ' + name + '，hint=' + out.hint)
  }
})

test('超预算与去重的原因分开说明，不统一归因给 limit', async () => {
  // 造一批内容很长的卡与重复条目，逼出「超预算」；断言 hint 不把原因说成 limit
  resetArchive([])
  for (let i = 0; i < 12; i += 1) {
    await host.call('memory_add', { text: '缓存迁移的排查要点第 ' + i + ' 条，内容尽量写长一些以占用预算' })
  }
  const out = await host.call('memory_search', { query: '缓存迁移', limit: 20 })
  const hint = out.hint || ''
  if (/未返回/.test(hint) || /超预算|字符预算/.test(hint) || /limit/.test(hint)) {
    // 只要提到了原因，就必须指向真实存在的原因描述，不能出现「未返回（limit=...）」这种混装句
    assert.equal(
      /条相关记录未返回（limit=/.test(hint),
      false,
      '不该再用混装句式，实际 hint=' + hint,
    )
  }
})

test('低置信提示只在真的给出候选时出现', async () => {
  resetArchive([])
  const out = await host.call('memory_search', { query: '完全不存在zzz' })
  const hint = out.hint || ''
  if (out.results.length === 0) {
    assert.equal(/以下是低置信候选/.test(hint), false, '没有候选就不能说「以下是」，实际 hint=' + hint)
  }
})
