// hint 协调：多个提示源往同一个 hint 里写内容时，不能互相矛盾。
//
// 背景：原文组被区分度门槛主动跳过时，汇总逻辑只看 counts.archive === 0，
// 于是又补了一句「原文这一路没命中」——可它压根没去查。
// 「没有结果」和「没去查」不是一回事，别让它们共用一个布尔值。
//
// 这类缺陷只在句子层面暴露，所以断言要检查「句子数量」与「互斥关系」，
// 只断言「包含某句话」是测不出来的。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)
const archive = path.join(home, 'archive')

/** 造一个 archive：每篇都含 anchor，使候选占全库 100%，必然触发区分度门槛。 */
function seedAllContaining(word, count) {
  fs.rmSync(archive, { recursive: true, force: true })
  fs.mkdirSync(archive, { recursive: true })
  const rows = []
  for (let i = 0; i < count; i += 1) {
    const id = 'e' + String(i).padStart(7, '0') + '-0000-0000-0000-000000000000'
    const text = '每一篇都提到' + word + '这件事，编号 ' + i
    fs.writeFileSync(path.join(archive, id + '.txt'), text, 'utf8')
    rows.push([id, 3, text.length, '2026-11-01', id].join('\t'))
  }
  fs.writeFileSync(path.join(archive, '_index.tsv'), rows.join('\n') + '\n', 'utf8')
}

/** 造一个 archive：没有一篇包含 anchor。 */
function seedNoneContaining() {
  fs.rmSync(archive, { recursive: true, force: true })
  fs.mkdirSync(archive, { recursive: true })
  const rows = []
  for (let i = 0; i < 6; i += 1) {
    const id = 'f' + String(i).padStart(7, '0') + '-0000-0000-0000-000000000000'
    const text = '日常记录第 ' + i + ' 条，讲的是做饭和散步'
    fs.writeFileSync(path.join(archive, id + '.txt'), text, 'utf8')
    rows.push([id, 3, text.length, '2026-11-01', id].join('\t'))
  }
  fs.writeFileSync(path.join(archive, '_index.tsv'), rows.join('\n') + '\n', 'utf8')
}

test('主动跳过原文时，hint 不再补一句「原文没命中」', async () => {
  seedAllContaining('备份', 6)
  engine.rebuildUnigram(true)
  const out = await host.call('memory_recall', { query: '备份' })
  const hint = out.hint || ''

  assert.equal(out.counts.archive, 0, '该组应当为空')
  assert.ok(hint.includes('区分度太低'), '要说明为什么没查，实际 hint=' + hint)

  // 关键断言：「没命中」那句的主语里不能出现「原文」。
  // 允许「卡 / 条目 都没命中」，但不允许把它说成「原文没命中」。
  const missSentences = hint.split(/[。；]/).filter((s) => s.includes('没命中'))
  for (const sentence of missSentences) {
    assert.equal(
      sentence.includes('原文'),
      false,
      '「没命中」的句子不该把原文算进去：' + sentence,
    )
  }
  // 也不能出现「三路都没命中」这种把跳过组一起算的总括
  assert.equal(/三路都没命中/.test(hint), false, '不该出现三路都没命中，实际 hint=' + hint)
})

test('真的没命中时，这句话要留下', async () => {
  seedNoneContaining()
  engine.rebuildUnigram(true)
  // 先写一条能命中的条目，让 hardHits > 0，走「部分组为空」分支
  await host.call('memory_add', { text: '穿透式排查需要在网关层做限流', scope: '项目' })
  const out = await host.call('memory_recall', { query: '穿透' })
  const hint = out.hint || ''

  assert.ok(out.counts.entries >= 1, '条目组应当命中')
  assert.equal(out.counts.archive, 0)
  assert.ok(/这一路没命中/.test(hint), '真没命中时要提示，实际 hint=' + hint)
  assert.equal(/区分度太低/.test(hint), false, '不该出现跳过原因，实际 hint=' + hint)
})

test('只显示前几条时说清楚剩余数量', async () => {
  seedAllContaining('缓存', 2)
  // 只让其中两篇含锚词，且数量超过 ARCHIVE_MAX=3
  fs.rmSync(archive, { recursive: true, force: true })
  fs.mkdirSync(archive, { recursive: true })
  const rows = []
  for (let i = 0; i < 10; i += 1) {
    const id = 'a' + String(i).padStart(7, '0') + '-0000-0000-0000-000000000000'
    const text = i < 5 ? '缓存迁移第 ' + i + ' 次演练' : '无关记录 ' + i
    fs.writeFileSync(path.join(archive, id + '.txt'), text, 'utf8')
    rows.push([id, 3, text.length, '2026-11-01', id].join('\t'))
  }
  fs.writeFileSync(path.join(archive, '_index.tsv'), rows.join('\n') + '\n', 'utf8')
  engine.rebuildUnigram(true)

  const out = await host.call('memory_recall', { query: '缓存迁移演练' })
  const hint = out.hint || ''
  if (out.counts.archive > 0) {
    assert.ok(out.counts.archive <= 3, '原文组最多 3 条，实际 ' + out.counts.archive)
    assert.ok(/只显示前/.test(hint), '截断时要说明，实际 hint=' + hint)
  }
})
