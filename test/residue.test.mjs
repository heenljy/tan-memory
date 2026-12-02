// 写入前的「结构残留」校验。
//
// 这不是修 bug，是防呆：模型有时会把工具调用的结构边界写进参数值里
// （<parameter name="where">…</parameter>、<｜｜DSML｜｜ …、<invoke> …），
// 脏数据读起来像正常内容，只是被 XML 壳子裹了一圈。
// 这里守四件事：
// 1. 四个写入工具都拦得住，内存/索引零变化（拒写，不自动清洗）；
// 2. 批量写入整批拒，不半批写；
// 3. 闭合标签、大小写变体同样算命中；
// 4. 正常文本（含「parameter」这个词、尖括号）不被误伤。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

const home = makeStore()
const engine = await loadEngine(home)
const host = fakeHost(engine, home)

const DIRTY = '<parameter name="where">用户确认会更新适配</parameter>'
const DIRTY_DSML = '<｜｜DSML｜｜ parameter name="quote" string="true">原话</quote>'
const DIRTY_CLOSE = '这一条尾巴上带了 </where>'

const entriesFile = () => path.join(home, 'memories.jsonl')
const journalDir = () => path.join(home, 'journal')

test('memory_add 拒写结构残留，且库无变化', async () => {
  const before = fs.existsSync(entriesFile()) ? fs.readFileSync(entriesFile(), 'utf8') : ''
  for (const dirty of [DIRTY, DIRTY_DSML, DIRTY_CLOSE]) {
    await assert.rejects(
      () => host.call('memory_add', { text: dirty }),
      (err) => {
        assert.match(err.message, /^memory_add rejected: text contains structural marker /)
        return true
      },
    )
  }
  const after = fs.existsSync(entriesFile()) ? fs.readFileSync(entriesFile(), 'utf8') : ''
  assert.equal(after, before, '被拒的调用不能改库')
})

test('memory_summarize 拒写结构残留（title / summary）', async () => {
  await assert.rejects(() => host.call('memory_summarize', { title: DIRTY, summary: '正文' }), /memory_summarize rejected: title/)
  await assert.rejects(() => host.call('memory_summarize', { title: '正常标题', summary: DIRTY }), /memory_summarize rejected: summary/)
})

test('reminder_write 拒写结构残留（text / keywords），返回可读错误', async () => {
  // 这个工具不抛异常：输出 schema 自带 error 字段，拒绝原因要能直接交给模型
  const bad = await host.call('reminder_write', { text: DIRTY, keywords: ['催'] })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /reminder_write rejected: text/)

  const badKeywords = await host.call('reminder_write', { text: '催一下', keywords: ['正常', DIRTY] })
  assert.equal(badKeywords.ok, false)
  assert.match(badKeywords.error, /reminder_write rejected: keywords\[1\]/)
})

test('journal_write 八个字段逐个拦，全部整条拒（written=0）', async () => {
  const fields = ['summary', 'talked', 'where', 'quote', 'open', 'time', 'status', 'card']
  for (const field of fields) {
    const args = {
      summary: '正常收尾',
      window: 'residue1',
      date: '2026-12-01',
      time: '22:30',
      status: '已结',
      [field]: DIRTY,
    }
    const out = await host.call('journal_write', args)
    assert.equal(out.ok, false, field + ' 命中应当拒写')
    assert.equal(out.written, 0)
    assert.match(out.error, new RegExp('journal_write rejected: ' + field + ' contains structural marker'))
  }
  assert.equal(fs.existsSync(journalDir()) && fs.existsSync(path.join(journalDir(), 'index.md')), false, '整条拒写不该落索引')
})

test('journal_write 批量：任何一条命中就整批拒，不半批写', async () => {
  const out = await host.call('journal_write', {
    window: 'residue2',
    date: '2026-12-01',
    time: '22:40',
    entries: [
      { summary: '第一件事：干净' },
      { summary: '第二件事：脏', open: DIRTY },
      { summary: '第三件事：干净' },
    ],
  })
  assert.equal(out.ok, false)
  assert.equal(out.written, 0, '半批写进去比全拒更难收拾')
  assert.match(out.error, /journal_write rejected: entries\[1\]\.open contains structural marker/)
  assert.equal(fs.existsSync(path.join(journalDir(), 'index.md')), false)
})

test('闭合标签与大小写变体同样命中', async () => {
  for (const dirty of ['<PARAMETER NAME="x">值</PARAMETER>', '尾巴 </talked>', '<Invoke>', '<function_calls>', 'antml:parameter']) {
    await assert.rejects(
      () => host.call('memory_add', { text: dirty }),
      /memory_add rejected: text contains structural marker/,
    )
  }
})

test('正常文本不被误伤', async () => {
  const ok = [
    '把 parameter 改成 string，别用 any',
    '条件写 `a < b && b > c`',
    'routes 里挂 infra/部署流程',
    '他说「这条我认」',
  ]
  for (const text of ok) {
    const res = await host.call('memory_add', { text })
    assert.equal(typeof res.id, 'string', '正常文本应当写入：' + text)
  }
})
