// 单字位图索引：零假阴性是硬要求。
//
// 位图的作用是把「读全部归档」缩成「只读可能命中的那几篇」。
// 它一旦有假阴性（漏掉真正含该词的文档），检索就会静默丢结果——
// 这种错误在线上极难发现，所以必须在这里钉死。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)
const archive = path.join(home, 'archive')

const DOCS = {
  'aaaa1111-1111-1111-1111-111111111111': '讨论分片与压缩对写入速度的影响',
  'bbbb2222-2222-2222-2222-222222222222': '缓存迁移回滚的原因分析',
  'cccc3333-3333-3333-3333-333333333333': '无关内容，只提到天气',
  // 填充文档：聚合检索有「锚词候选 > 全库 30% 就放弃查原文」的区分度门槛，
  // 语料太小时这个比例必然超标，反而测不出位图本身是否正确。
  'ffff0001-0000-0000-0000-000000000001': '日常记录第一条，关于吃饭',
  'ffff0002-0000-0000-0000-000000000002': '日常记录第二条，关于睡觉',
  'ffff0003-0000-0000-0000-000000000003': '日常记录第三条，关于散步',
  'ffff0004-0000-0000-0000-000000000004': '日常记录第四条，关于读书',
  'ffff0005-0000-0000-0000-000000000005': '日常记录第五条，关于写字',
  'ffff0006-0000-0000-0000-000000000006': '日常记录第六条，关于看剧',
}

function seedArchive() {
  fs.mkdirSync(archive, { recursive: true })
  const rows = []
  for (const [id, text] of Object.entries(DOCS)) {
    fs.writeFileSync(path.join(archive, id + '.txt'), text, 'utf8')
    rows.push([id, 3, text.length, '2026-11-01', id].join('\t'))
  }
  fs.writeFileSync(path.join(archive, '_index.tsv'), rows.join('\n') + '\n', 'utf8')
}

test('rebuildUnigram 建立位图并落盘', () => {
  seedArchive()
  const out = engine.rebuildUnigram(true)
  assert.equal(out.rebuilt, true)
  assert.equal(out.docs, 9)
  assert.ok(out.chars >= 10, '应当收录足够多的字形，实际 ' + out.chars)
  assert.ok(fs.existsSync(path.join(archive, '_unigram.json')), '位图应当写盘')
})

test('零假阴性：含该词的文档必然被选中', () => {
  for (const word of ['分片', '缓存', '回滚', '天气', '压缩']) {
    const ids = engine.unigramMatch(word)
    assert.ok(Array.isArray(ids), word + ' 应当能查（有索引时不该返回 null）')
    const expect = Object.entries(DOCS)
      .filter(([, text]) => text.includes(word))
      .map(([id]) => id)
    for (const id of expect) {
      assert.ok(ids.includes(id), '位图漏掉了含「' + word + '」的文档 ' + id)
    }
  }
})

test('整词不存在时返回空，不返回假阳性之外的任何东西', () => {
  const ids = engine.unigramMatch('锿锿锿')
  assert.deepEqual(ids, [], '库里没有的字应当直接判定为空')
})

test('指纹未变时不重复重建', () => {
  engine.rebuildUnigram(true)
  const again = engine.rebuildUnigram(false)
  assert.equal(again.rebuilt, false, '内容未变不该重写位图')
})

test('内容变化后指纹改变并重建', () => {
  const id = 'dddd4444-4444-4444-4444-444444444444'
  fs.writeFileSync(path.join(archive, id + '.txt'), '新增的文档里提到分片器', 'utf8')
  const rows = fs.readFileSync(path.join(archive, '_index.tsv'), 'utf8')
  fs.writeFileSync(path.join(archive, '_index.tsv'), rows + [id, 2, 11, '2026-11-02', id].join('\t') + '\n', 'utf8')
  const out = engine.rebuildUnigram(false)
  assert.equal(out.rebuilt, true, '文档集合变化应当触发重建')
  assert.ok(engine.unigramMatch('分片器').includes(id))
})

test('memory_recall 借助位图仍能找回原文', async () => {
  const out = await host.call('memory_recall', { query: '分片' })
  const ids = out.archive.map((a) => a.id)
  assert.ok(ids.length >= 1, '应当命中含「分片」的原文')
  assert.ok(ids.includes('aaaa1111-1111-1111-1111-111111111111'))
  assert.ok(!ids.includes('cccc3333-3333-3333-3333-333333333333'), '不含该词的文档不该被选中')
})
