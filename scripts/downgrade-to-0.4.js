#!/usr/bin/env node
/**
 * 把 0.5.0 的库投影成 0.4.x 能正确理解的形态，供回退使用。
 *
 *   node scripts/downgrade-to-0.4.js --from <0.5.0库> --to <输出目录> [--dry]
 *
 * 它只读源库，写到新目录，不改原库。做的事：
 *
 *   1. 解除所有归并：卡片去掉 sources / source_history / revision，
 *      被吸收的事实清掉指向卡片的 superseded_by 投影，重新独立可见。
 *      指向另一条事实的 superseded_by 保留 —— 0.4.x 懂这个语义。
 *   2. 状态投影：status=review 的卡改成 active（归并已解除，它变回普通卡）。
 *   3. 删除 0.5.0 的存储协议文件（.store-format / .store-generation /
 *      .store-redo / .store-init / .consolidation-ops），让 0.4.x 只看到
 *      memories.jsonl + topics + l1.md。
 *
 * 结果是有损的：归并关系、复核历史、操作回执都会丢失，事实本身与卡片正文完整保留。
 * 需要保留这些，就在升级前备份，而不是靠这个脚本。
 */
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
const readFlag = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : ''
}
const FROM = readFlag('--from')
const TO = readFlag('--to')
const DRY = argv.includes('--dry')

if (!FROM || !TO) {
  console.error('用法: node scripts/downgrade-to-0.4.js --from <0.5.0库> --to <输出目录> [--dry]')
  process.exit(2)
}
if (!fs.existsSync(FROM)) {
  console.error('源库不存在:', FROM)
  process.exit(2)
}
if (path.resolve(FROM) === path.resolve(TO)) {
  console.error('输出目录不能与源库相同')
  process.exit(2)
}

const PROTOCOL_FILES = ['.store-format', '.store-generation', '.store-redo', '.store-init', '.consolidation-ops']
const TOPIC_HEADER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

function readEntries(file) {
  if (!fs.existsSync(file)) return []
  const byId = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line)
      if (e && typeof e.id === 'string') byId.set(e.id, e)
    } catch { /* 保留原样由写入侧决定 */ }
  }
  return [...byId.values()]
}

function splitFrontMatter(raw) {
  const m = TOPIC_HEADER.exec(raw)
  if (!m) return { meta: [], body: raw, hasHeader: false }
  const lines = m[1].split(/\r?\n/)
  return { meta: lines, body: raw.slice(m[0].length), hasHeader: true }
}

function keyOf(line) {
  const i = line.indexOf(':')
  return i > 0 ? line.slice(0, i).trim() : ''
}

const report = { cards: 0, clearedSources: 0, releasedEntries: 0, keptFactSupersede: 0, removedProtocol: [], reviewToActive: 0 }

// ---- 先读，再决定，最后写（--dry 时只读） ----
const entriesFile = path.join(FROM, 'memories.jsonl')
const entries = readEntries(entriesFile)
const entryIds = new Set(entries.map(e => e.id))

const topicsDir = path.join(FROM, 'topics')
const cardFiles = fs.existsSync(topicsDir)
  ? fs.readdirSync(topicsDir).filter(n => n.endsWith('.md'))
  : []

const rewritten = new Map()
const absorbedByCard = new Map() // entryId -> cardId
for (const name of cardFiles) {
  const file = path.join(topicsDir, name)
  const raw = fs.readFileSync(file, 'utf8')
  const { meta, body, hasHeader } = splitFrontMatter(raw)
  if (!hasHeader) continue
  const cardId = name.slice(0, -3)
  let sources = []
  const kept = []
  for (const line of meta) {
    const key = keyOf(line)
    if (key === 'sources') {
      try {
        const parsed = JSON.parse(line.slice(line.indexOf(':') + 1).trim())
        if (Array.isArray(parsed)) sources = parsed
      } catch { /* 坏字段直接丢弃 */ }
      continue
    }
    if (key === 'source_history' || key === 'revision') continue
    if (key === 'status' && /review/i.test(line)) { report.reviewToActive++; kept.push('status: active'); continue }
    kept.push(line)
  }
  if (sources.length) {
    report.cards++
    report.clearedSources += sources.length
    for (const ref of sources) if (ref && typeof ref.id === 'string') absorbedByCard.set(ref.id, cardId)
  }
  rewritten.set(name, '---\n' + kept.join('\n') + '\n---\n' + body)
}

// 条目里指向卡片的投影要清掉；指向另一条事实的保留（0.4.x 认识这个语义）
const nextLines = entries.map(e => {
  if (!e.superseded_by) return e
  if (entryIds.has(e.superseded_by)) { report.keptFactSupersede++; return e }
  report.releasedEntries++
  const next = { ...e }
  delete next.superseded_by
  return next
})

if (DRY) {
  console.log(JSON.stringify({ ...report, dryRun: true, wouldWriteTo: TO }, null, 2))
  process.exit(0)
}

// ---- 写 ----
fs.mkdirSync(TO, { recursive: true })
function copyTree(src, dest) {
  if (!fs.existsSync(src)) return
  const st = fs.statSync(src)
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true })
    for (const name of fs.readdirSync(src)) {
      if (PROTOCOL_FILES.includes(name)) continue
      copyTree(path.join(src, name), path.join(dest, name))
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(src, dest)
  }
}
for (const name of fs.readdirSync(FROM)) {
  if (PROTOCOL_FILES.includes(name)) { report.removedProtocol.push(name); continue }
  if (name === 'topics' || name === 'memories.jsonl') continue
  copyTree(path.join(FROM, name), path.join(TO, name))
}
for (const [name, text] of rewritten) {
  fs.mkdirSync(path.join(TO, 'topics'), { recursive: true })
  fs.writeFileSync(path.join(TO, 'topics', name), text, 'utf8')
}
fs.writeFileSync(path.join(TO, 'memories.jsonl'), nextLines.map(e => JSON.stringify(e)).join('\n') + (nextLines.length ? '\n' : ''), 'utf8')

console.log(JSON.stringify({ ...report, from: FROM, to: TO }, null, 2))
console.log('\n完成。用 0.4.x 打开输出目录前先确认它没有旧进程在写同一个库。')
