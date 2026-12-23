import fs from 'node:fs'
import { checkForUpdate } from './update-check.js'
import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

/**
 * tan-memory —— 可移植的长期记忆引擎
 *
 * 职责：
 *   1. 把 L1 常驻摘要与专题卡注入宿主系统提示词（宿主提供 systemPrompt.section）
 *   2. 导出 memory_* / session_* 工具描述符（宿主负责注册，见 adapters/）
 *   3. 管理页与 HTTP 接口：有 webServer 就同源挂载，没有就自起一个回环端口
 *   4. 数据落在 $TAN_MEMORY_HOME（DSH 宿主下为 $DSH_HOME/memory），纯文件，可直接编辑
 *
 * 本文件不依赖任何宿主包；与宿主的接触面只有 mount(host) 里的那几处调用。
 * 注意：stdout 属于 JSON-RPC 通道，本模块只往 stderr 写日志。
 */

/** DSH 宿主里沿用的插件名；换宿主时由适配器决定对外叫什么。 */
import { Worker } from 'node:worker_threads'
import { scanPairs } from './maintenance.js'
import { digest, sameContext, fingerprint, createRelations, relationView, activeCard } from './relations.js'
import { bestMerge, isCorrection, decisionText, sourceClaims, subject, contextKey, bucketBy, temporary, editedClaims, editEvidence } from './auto-consolidate.js'
import { createStore, conflict, atomicWrite } from './store.js'

export const PLUGIN_NAME = 'dsh-memory'
/** cordis 风格的注入声明；非 cordis 宿主可忽略。 */
export const inject = ['tools', 'systemPrompt']

/** 工具描述符：只做恒等包装，真正的 schema 转换由宿主适配器负责。 */
const defineTool = (options) => options

const log = (...a) => process.stderr.write('[tan-memory] ' + a.join(' ') + '\n')

/**
 * 环境变量里的路径不经过 shell 展开（MCP 客户端是直接 spawn 进程的），所以
 * `TAN_MEMORY_HOME=~/xxx` 到这里是字面值。不展开就会相对 cwd 建出一个名叫 `~`
 * 的目录，换个客户端（cwd 不同）又读到另一份空记忆——症状是「装了没生效」，
 * 而且看起来像存储坏了。这里统一展开开头的 `~`。
 */
function expandHome(input) {
  const raw = String(input == null ? '' : input)
  if (raw === '~') return os.homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2))
  return raw
}

/**
 * 存储根解析顺序：
 *   1. TAN_MEMORY_HOME —— 显式指定，这个目录本身就是存储根
 *   2. $DSH_HOME/memory —— DSH 宿主下的既有布局
 *   3. ~/.dsh/memory —— 都未设置时的兜底
 */
let EXPLICIT_HOME = expandHome(process.env.TAN_MEMORY_HOME)
const BASE_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
let HOME = EXPLICIT_HOME || BASE_HOME
let DIR, L1_PATH, ENTRIES_PATH, TOPICS_DIR, SERVER_INFO_PATH, JOURNAL_DIR, JOURNAL_INDEX, REMINDERS_PATH
let ALIAS_PATH, ARCHIVE_DIR, SESSIONS_DIR, SYNC_MANIFEST, CADENCE_PATH
let IMPORT_JOURNAL, ENTITIES_PATH, RETRIEVAL_PATH, ROUTE_INDEX_PATH

function resolveStorePaths() {
  DIR = EXPLICIT_HOME || path.join(HOME, 'memory')
  L1_PATH = path.join(DIR, 'l1.md')
  ENTRIES_PATH = path.join(DIR, 'memories.jsonl')
  TOPICS_DIR = path.join(DIR, 'topics')
  SERVER_INFO_PATH = path.join(DIR, 'server.json')
  JOURNAL_DIR = path.join(DIR, 'journal')
  JOURNAL_INDEX = path.join(JOURNAL_DIR, 'index.md')
  REMINDERS_PATH = path.join(DIR, 'reminders.md')
  ALIAS_PATH = path.join(DIR, 'aliases.json')
  ARCHIVE_DIR = path.join(DIR, 'archive')
  SESSIONS_DIR = path.join(HOME, 'sessions')
  SYNC_MANIFEST = path.join(ARCHIVE_DIR, 'sync-manifest.json')
  IMPORT_JOURNAL = path.join(DIR, '.import-transaction.json')
  CADENCE_PATH = path.join(DIR, '.journal-cadence.json')
  ENTITIES_PATH = path.join(DIR, 'entities.json')
  RETRIEVAL_PATH = path.join(DIR, 'retrieval.json')
  ROUTE_INDEX_PATH = path.join(DIR, 'topics.index.md')
}
resolveStorePaths()

/**
 * 换存储根：CLI、MCP、测试与多实例宿主用。
 * 必须在 mount() 之前调用；之后注册的工具都跟着换根。
 */
export function setHome(nextHome, opts = {}) {
  EXPLICIT_HOME = expandHome(nextHome)
  if (HOME !== (EXPLICIT_HOME || BASE_HOME)) {
    routePending.clear()
    routeStickyMap.clear()
    routeCooldownMap.clear()
  }
  HOME = EXPLICIT_HOME || BASE_HOME
  resolveStorePaths()
  if (opts.sessionsDir) SESSIONS_DIR = String(opts.sessionsDir)
  DOC_CACHE.clear()
  UNIGRAM = null
  DF_CACHE.df.clear()
  DF_CACHE.at = 0
}

/** 条目正文上限：工具、管理接口、提示词三处必须一致，只认这一个常量。 */
const MAX_ENTRY_CHARS = 200

/** 检索结果里专题卡默认返回的正文长度；完整正文用 memory_get 按 id 读取。 */
const TOPIC_SNIPPET_CHARS = 600
/** 别名命中的权重：同义表述算命中，但不如原词硬。 */
const ALIAS_WEIGHT = 0.65

/** sdk / acp 组合下没有 webServer 服务，管理页改由插件自带的小 HTTP 服务提供。 */
const FALLBACK_PORT = Number(process.env.DSH_MEMORY_PORT) || 37346

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))

/**
 * 管理页查找顺序：
 *   1. $DSH_HOME/memory/ui.html —— 部署后可直接改，刷新即生效
 *   2. 插件包内的 ui.html      —— 随 plugin add 一起装进环境
 *   3. 开发布局的 ../ui.html   —— 兼容旧的 src/ui.html
 *   4. 内置兜底页              —— 以上都不存在时
 */
const uiCandidates = () => [
  path.join(DIR, 'ui.html'),
  path.join(PLUGIN_DIR, 'ui.html'),
  path.join(PLUGIN_DIR, '..', 'ui.html'),
]

/**
 * 管理页「导出记忆」落盘位置：只认共享存储目录。
 * WebView 里的 <a download> 不会真的下载（App 壳没接 DownloadListener），
 * 所以 Android 上导出改为由这里直接写文件，页面把绝对路径告诉用户。
 *
 * 没有共享存储时返回 null（桌面 / 服务器），调用方据此回退成 attachment 下载。
 * 为什么不靠 catch 兜底：Windows 上 mkdirSync 对 `C:\storage\emulated\0\...` 是
 * **成功**的，回退分支根本不会触发，只会悄悄在一个假目录里留下导出文件。
 * 所以判据必须是「根是否真的存在」，不是「写是否抛错」。
 */
function exportTargetDir(spec) {
  const root = process.env.DSH_MEMORY_EXPORT_DIR || '/storage/emulated/0'
  if (!fs.existsSync(root)) return null
  const map = {
    DSH: path.join(root, 'DSH', '记忆导出'),
    Download: path.join(root, 'Download'),
    Documents: path.join(root, 'Documents'),
  }
  return map[spec] || map.DSH
}

/** 递归读取目录下的文本文件，返回 [{name, content}]；供完整版导出使用。 */
function readDirBundle(dir, includeArchiveIndex = false) {
  const files = []
  if (!dir || !fs.existsSync(dir)) return files
  const allowed = /\.(md|txt|json|log|jsonl)$/i
  const walk = (base) => {
    const abs = base ? path.join(dir, base) : dir
    let entries
    try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const rel = base ? base + '/' + ent.name : ent.name
      if (ent.isDirectory()) { walk(rel); continue }
      if (!ent.isFile() || !(allowed.test(ent.name) || (includeArchiveIndex && rel === '_index.tsv'))) continue
      try { files.push({ name: rel, content: fs.readFileSync(path.join(dir, rel), 'utf8') }) } catch { /* 跳过不可读文件 */ }
    }
  }
  walk('')
  return files
}

/** 读 JSON 配置；不存在或损坏时返回 null（完整版导出用，不抛错）。 */
function readJsonFileSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}


const L1_TEMPLATE = `# 核心记忆

（空。偏好与原则会在对话中逐渐累积。）
`

function backupLegacyStore() {
  recoverImport()
  if (![L1_PATH, ENTRIES_PATH, TOPICS_DIR].some(p => fs.existsSync(p))) return
  const dest = path.join(DIR,'backups','before-0.5-' + crypto.randomUUID())
  fs.mkdirSync(dest,{recursive:true})
  for (const name of ALL_IMPORT_TARGETS) {
    const src = path.join(DIR,name)
    if (fs.existsSync(src)) fs.cpSync(src,path.join(dest,name),{recursive:true})
  }
}
function ensureStore() {
  fs.mkdirSync(DIR, { recursive: true })
  withEntriesLock(() => {
    recoverImport()
    fs.mkdirSync(TOPICS_DIR, { recursive: true })
    if (!fs.existsSync(L1_PATH)) atomicWrite(L1_PATH, L1_TEMPLATE)
    fs.closeSync(fs.openSync(ENTRIES_PATH, 'a'))
  })
}

function validId(id) {
  return typeof id === 'string' && /^[\p{L}\p{N}_-]{1,128}$/u.test(id)
}

function topicPath(id) {
  if (!validId(id)) throw new Error('invalid topic id')
  return path.join(TOPICS_DIR, id + '.md')
}

const TOPIC_LAYER_SECTIONS = new Set(['别名', '事件'])
const TOPIC_HEADER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/








function parseTopicSections(body, id = '') {
  const lines = String(body ?? '').split('\n')
  const main = []
  const aliasLines = []
  const eventLines = []
  let current = ''
  for (const line of lines) {
    const h = line.match(/^##\s+(.+?)\s*$/)
    if (h) {
      current = h[1].trim()
      if (!TOPIC_LAYER_SECTIONS.has(current)) main.push(line)
      continue
    }
    if (current === '别名') {
      if (line.trim()) aliasLines.push(line.trim())
      continue
    }
    if (current === '事件') {
      if (!line.trim()) continue
      const parts = line.split(/[｜|]/).map((x) => x.trim()).filter(Boolean)
      if (parts.length < 2) {
        log('[topic] ' + (id || '?') + ' 事件行格式跳过（需要 事件名｜发生了什么｜结果）：' + line.trim().slice(0, 60))
        continue
      }
      eventLines.push(parts.join('｜'))
      continue
    }
    main.push(line)
  }
  const aliasTerms = []
  for (const line of aliasLines) {
    for (const part of line.split(/[\/／]/)) {
      const term = part.trim().replace(/^[「『“"']+|[」』”"']+$/g, '').trim()
      if (term) aliasTerms.push(term)
    }
  }
  return {
    mainBody: main.join('\n').trim(),
    aliasLines,
    eventLines,
    aliasTerms: [...new Set(aliasTerms)],
    aliasText: aliasLines.join(' '),
    eventText: eventLines.join(' '),
    idxVersion: '2',
  }
}

function listTopics(includeMetadata = false) {
  return store.snapshot(()=>{
    const cards=topicRows(includeMetadata)
    if (includeMetadata || !cards.some(c=>c.sources.length)) return cards
    const {drifted}=relationView(readRows(),cards)
    return cards.map(c=>drifted.has(c.id) ? {...c,status:'review'} : c)
  })
}
function topicRows(includeMetadata) {
  let names = []
  try {
    names = store.names(TOPICS_DIR).filter((n) => n.endsWith('.md'))
  } catch {
    return []
  }
  return names
    .map((n) => {
      const id = n.slice(0, -3)
      const raw = store.read(path.join(TOPICS_DIR, n))
      const m = TOPIC_HEADER.exec(raw)
      const meta = Object.create(null)
      if (m) {
        for (const line of m[1].split('\n')) {
          const i = line.indexOf(':')
          if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim()
        }
      }
      const body = m ? raw.slice(m[0].length) : raw
      const sections = parseTopicSections(body, id)
      let sourceError
      function refs(key) {
        try {
          const items=JSON.parse(meta[key] || '[]')
          if (!Array.isArray(items) || items.some(ref=>!ref || typeof ref.id!=='string')) throw Error('Invalid references')
          return items
        } catch { sourceError='Invalid '+key+' for '+id; return [] }
      }
      const sources=refs('sources'), history=refs('source_history')
      const damaged=sourceError && !['archived','deleted'].includes(meta.status) && !meta.superseded_by
      if (damaged) meta.auto_refresh_pending='true'
      return {
        id,
        ...(includeMetadata ? { metadata: meta } : {}),
        revision: Number(meta.revision || 0),
        sources,source_history:history,...(sourceError && {source_error:sourceError}),
        project: meta.project || '',
        title: meta.title || id,
        scope: meta.scope || '',
        searchable: meta.searchable !== 'false',
        canon: meta.canon || '',
        confidence: meta.confidence || '',
        basis: meta.basis || '',
        superseded_by: meta.superseded_by || '',
        superseded_at: meta.superseded_at || '',
        merged_from: meta.merged_from || '',
        conflict: meta.conflict || '',
        volatility: meta.volatility || '',
        status: damaged ? 'review' : meta.status || '',
        created_at: meta.created_at || '',
        updated_at: meta.updated_at || '',
        routes: parseRoutes(meta.routes),
        body,
        main_body: sections.mainBody,
        strong_words: splitRouteList(String(meta.strong_words || '').replace(/^\[|\]$/g, '')),
        weak_words: splitRouteList(String(meta.weak_words || '').replace(/^\[|\]$/g, '')),
        alias_terms: sections.aliasTerms,
        event_terms: sections.eventLines,
        alias_text: sections.aliasText,
        event_text: sections.eventText,
        idx_version: sections.idxVersion,
      }
    })
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
}

function readTopic(id) {
  return listTopics().find((t) => t.id === id) || null
}

/** 解析 frontmatter 里的行内数组（routes / strong_words 同一格式）。 */
function parseRoutes(value) {
  const s = String(value || '').trim()
  if (!s) return []
  if (s.startsWith('[') && s.endsWith(']')) {
    return s.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean)
  }
  return [s]
}

/**
 * 写专题卡。更新时保留既有 frontmatter 字段（canon/confidence/basis/sync/source…），
 * 只覆盖 id/title/scope/created_at/updated_at/routes；routes 缺省时沿用旧值。
 * 旧实现只写 5 个字段，更新卡会把元数据冲掉（2026-11-29 修复）。
 */
function writeTopic(args) { return withEntriesLock(() => writeTopicLocked(args)) }
function writeTopicLocked({ id, title, scope, body, created_at, updated_at, routes, strongWords }) {
  const now = new Date().toISOString()
  const topicId = id || 'topic_' + crypto.randomUUID().slice(0, 8)
  const file = topicPath(topicId) // Validate before reading or writing any state.
  const meta = new Map()
  try {
    const raw = store.read(file)
    const m = TOPIC_HEADER.exec(raw)
    if (m) {
      for (const line of m[1].split('\n')) {
        const i = line.indexOf(':')
        if (i > 0) meta.set(line.slice(0, i).trim(), line.slice(i + 1).trim())
      }
    }
  } catch {
    /* 新卡：没有旧 frontmatter */
  }
  const clean = (v) => String(v ?? '').replace(/[\r\n]/g, ' ')
  meta.set('revision', Number(meta.get('revision') || 0) + 1)
  meta.set('id', clean(topicId))
  meta.set('title', clean(title))
  meta.set('scope', clean(scope || '杂项'))
  // 更新时保留原始创建时间；之前取 updated_at，导致每编辑一次 created_at 就往前漂。
  const created = meta.get('created_at') || created_at || now
  meta.set('created_at', clean(created))
  meta.set('updated_at', clean(updated_at || now))
  const nextRoutes = Array.isArray(routes) && routes.length ? routes : parseRoutes(meta.get('routes'))
  if (nextRoutes.length) meta.set('routes', '[' + nextRoutes.join(', ') + ']')
  // 触发词合并不覆盖：补词是常事，覆盖会把之前攒的丢掉。
  const incomingStrong = []
  for (const value of Array.isArray(strongWords) ? strongWords : []) {
    const word = String(value ?? '').trim()
    if (!word) continue
    if (!/[\r\n]/.test(word)) { incomingStrong.push(word); continue }
    const parts = word.split(/[\r\n]+/).map(x => x.trim()).filter(Boolean)
    if (parts.some(x => /^---$|^[^:：]+[:：]|[,\[\]]/u.test(x))) {
      throw Object.assign(new Error('Ambiguous multiline strong word'), {code:'CARD_WORD',statusCode:422})
    }
    incomingStrong.push(...parts)
  }
  const nextStrong = incomingStrong.length
    ? [...new Set([...parseRoutes(meta.get('strong_words')), ...incomingStrong])]
    : parseRoutes(meta.get('strong_words'))
  if (nextStrong.length) meta.set('strong_words', '[' + nextStrong.join(', ') + ']')
  const fm = '---\n' + [...meta.entries()].map(([k, v]) => k + ': ' + v).join('\n') + '\n---\n'
  fs.mkdirSync(TOPICS_DIR, { recursive: true })
  store.write(file, fm + String(body ?? ''))
  return topicId
}

/**
 * 按卡 frontmatter 的 routes 全量重建 topics.index.md 的 cards 行。
 * - 原地改：只重写每个 topic 的 cards 行，## / keywords / not_keywords 原样保留
 * - 全量重建：卡换组后旧 topic 不残留
 * - 保留旧顺序 + 新卡追加末尾，方便 diff
 * - routes 为空或指向不存在的 domain/topic → 进 inbox/待归类
 * - 写 .tmp → 解析校验 + 集合覆盖校验 → rename 原子覆盖
 */
function syncIndexCards() { return withEntriesLock(syncIndexLocked) }
function syncIndexLocked() {
  const raw = fs.readFileSync(ROUTE_INDEX_PATH, 'utf8')
  const lines = raw.split('\n')
  const parsed = parseTopicIndex(raw)
  // domainKey 唯一性：两个 ## 段的 · 前缀撞名就中止，避免索引错乱
  const domainKeys = new Map()
  for (const d of parsed.domains) {
    const key = String(d.label).split('·')[0].trim()
    if (domainKeys.has(key)) throw new Error('domainKey 重复: ' + key)
    domainKeys.set(key, d.label)
  }
  // 卡 → routes 聚合
  const topicCards = new Map() // 'domainKey/topicTitle' -> [id]
  const allCardIds = new Set()
  const inboxCards = []
  const legacyRoutes = new Map()
  for (const domain of parsed.domains) {
    const key = String(domain.label).split('·')[0].trim()
    for (const topic of domain.topics) {
      for (const id of topic.cards) {
        if (!legacyRoutes.has(id)) legacyRoutes.set(id, [])
        legacyRoutes.get(id).push(key + '/' + topic.title)
      }
    }
  }
  for (const t of listTopics(true)) {
    if (String(t.superseded_by || '').trim()) continue
    allCardIds.add(t.id)
    let placed = false
    // Older cards stored their assignments exclusively in topics.index.md.
    const routes = Object.hasOwn(t.metadata, 'routes') ? t.routes : legacyRoutes.get(t.id) || []
    for (const route of routes) {
      const seg = String(route || '').split('/')
      const dk = (seg.shift() || '').trim()
      const title = seg.join('/').trim()
      const domain = parsed.domains.find((d) => String(d.label).split('·')[0].trim() === dk)
      const tp = domain && domain.topics.find((x) => x.title === title)
      if (!domain || !tp) continue
      const key = dk + '/' + tp.title
      if (!topicCards.has(key)) topicCards.set(key, [])
      if (!topicCards.get(key).includes(t.id)) topicCards.get(key).push(t.id)
      placed = true
    }
    if (!placed) inboxCards.push(t.id)
  }
  if (inboxCards.length) topicCards.set('inbox/待归类', [...(topicCards.get('inbox/待归类') || []), ...inboxCards])

  const out = []
  let domainKey = null
  let topic = null
  let sawInbox = false
  const cardsFor = (dk, title) => topicCards.get(dk + '/' + title) || []
  const flushTopic = () => {
    if (topic && !topic.cardsWritten) {
      const ids = cardsFor(domainKey, topic.title)
      out.push('  cards:' + (ids.length ? ' ' + ids.join(', ') : ''))
      topic.cardsWritten = true
    }
  }
  for (const line of lines) {
    const dm = /^##\s+(.+?)\s*$/.exec(line)
    if (dm) {
      flushTopic()
      domainKey = String(dm[1]).split('·')[0].trim()
      topic = null
      out.push(line)
      continue
    }
    if (domainKey) {
      const tm = /^-\s+(.+?)\s*$/.exec(line)
      if (tm) {
        flushTopic()
        topic = { title: tm[1].trim(), cardsWritten: false }
        if (domainKey === 'inbox' && topic.title === '待归类') sawInbox = true
        out.push(line)
        continue
      }
      const cm = /^\s+cards\s*:\s*(.*)$/i.exec(line)
      if (cm && topic) {
        const want = cardsFor(domainKey, topic.title)
        const oldIds = splitRouteList(cm[1])
        const merged = oldIds.filter((id) => want.includes(id))
        for (const id of want) if (!merged.includes(id)) merged.push(id)
        out.push('  cards:' + (merged.length ? ' ' + merged.join(', ') : ''))
        topic.cardsWritten = true
        continue
      }
    }
    out.push(line)
  }
  flushTopic()
  if (!sawInbox && inboxCards.length) {
    out.push('', '## inbox · 待归类', '', '- 待归类', '  keywords:', '  cards: ' + inboxCards.join(', '))
  }
  const nextRaw = out.join('\n')




  try {
    const check = parseTopicIndex(nextRaw)
    if (!check.domains.length) throw new Error('索引解析为空，放弃写入')
    const SEP = '\u0000'
    const wantPairs = new Set()
    for (const [key, ids] of topicCards) for (const id of ids) wantPairs.add(key + SEP + id)
    const actualPairs = new Set()
    for (const d of check.domains) {
      const dk = String(d.label).split('·')[0].trim()
      for (const tp of d.topics || []) {
        for (const id of tp.cards || []) actualPairs.add(dk + '/' + tp.title + SEP + id)
      }
    }
    const fmt = (p) => p.replace(SEP, ' @ ')
    const missing = [...wantPairs].filter((p) => !actualPairs.has(p)).map(fmt)
    if (missing.length) throw new Error('索引缺少归属: ' + missing.join('; '))
    const extra = [...actualPairs].filter((p) => !wantPairs.has(p)).map(fmt)
    if (extra.length) throw new Error('索引多出或错位归属: ' + extra.join('; '))
    const covered = new Set([...actualPairs].map((p) => p.slice(p.indexOf(SEP) + 1)))
    const uncovered = [...allCardIds].filter((id) => !covered.has(id))
    if (uncovered.length) throw new Error('索引未覆盖卡: ' + uncovered.join(','))
  } catch (err) {
    throw err
  }
  store.write(ROUTE_INDEX_PATH, nextRaw)
  routeIndexCache.key = ''
  routeIndexCache.value = null
  return { ok: true, inbox: inboxCards }
}

/** 当前合法的 routes 列表（domainKey/topicTitle），供 memory_summarize 返回给模型选。 */
function listRouteOptions() {
  const idx = readRouteIndex()
  const out = []
  for (const d of (idx && idx.domains) || []) {
    const dk = String(d.label).split('·')[0].trim()
    for (const t of d.topics || []) {
      if (dk === 'inbox') continue
      out.push(dk + '/' + t.title)
    }
  }
  return out
}

const HEALTH_INTERVAL_MS = 7 * 86400000 // 惰性体检间隔（7 天）
const SNAPSHOT_KEEP = 15 // 自动快照保留份数
// 同进程只做一次「快照 + 体检」判断：L1 段是每轮求值的
let healthBootstrapped = false

/**
 * ── 只读体检 ─────────────────────────────────────────────────────
 * 2026-11-29 与 Gemini 对齐的方案：不依赖会话级定时器（窗口一关就静默漏跑），
 * 改成「进程内首次求值 L1 时查一次 + 7 天节流 + 状态写 .health-state.json」。
 * 这个函数同时被惰性触发和 memory_tools/index-check.mjs 使用，保持单一实现。
 *
 * 只读：不写任何记忆文件（只可能写 .health-state.json，由调用方负责）。
 * @returns {{ok:boolean, checked_at:string, stats:object, issues:Array<{code:string,msg:string}>}}
 */
function healthCheck() {
  const issues = []
  const stats = {}
  const add = (code, msg) => issues.push({ code, msg })
  const done = () => ({ ok: issues.length === 0, checked_at: new Date().toISOString(), stats, issues })
  let idx = null
  try { idx = readRouteIndex() } catch { idx = null }
  if (!idx || !Array.isArray(idx.domains) || !idx.domains.length) {
    add('index_unparsable', 'topics.index.md 解析为空或读不到')
    return done()
  }

  // 索引侧：domain/topic 集合 + 已映射的卡 + inbox
  const topicKeys = new Set()
  const mapped = new Set()
  const inbox = []
  for (const d of idx.domains) {
    const dk = String(d.label).split('·')[0].trim()
    for (const tp of d.topics || []) {
      topicKeys.add(dk + '/' + tp.title)
      for (const id of tp.cards || []) {
        mapped.add(id)
        if (dk === 'inbox') inbox.push(id)
      }
    }
  }

  // 卡侧：frontmatter、routes、~ 词
  let topics = []
  try { topics = listTopics() } catch { topics = [] }
  stats.cards = topics.length
  stats.mapped = mapped.size
  stats.topics = topicKeys.size
  if (topics.length !== mapped.size) {
    const uncovered = topics.map((t) => t.id).filter((id) => !mapped.has(id))
    const ghost = [...mapped].filter((id) => !topics.some((t) => t.id === id))
    if (uncovered.length) add('card_uncovered', '未进索引 ' + uncovered.length + ' 张：' + uncovered.join(','))
    if (ghost.length) add('card_ghost', '索引里有不存在的卡 ' + ghost.length + ' 个：' + ghost.join(','))
  }
  if (inbox.length) add('inbox_pending', 'inbox 待归类 ' + inbox.length + ' 张：' + inbox.join(','))

  const badRoutes = []
  const missingFm = []
  for (const t of topics) {
    const routes = Array.isArray(t.routes) ? t.routes : []
    if (!routes.length) missingFm.push(t.id + '(routes)')
    if (!String(t.title || '').trim()) missingFm.push(t.id + '(title)')
    if (!String(t.scope || '').trim()) missingFm.push(t.id + '(scope)')
    for (const r of routes) {
      if (!topicKeys.has(String(r).trim())) badRoutes.push(t.id + '→' + r)
    }
  }
  if (badRoutes.length) add('route_invalid', '非法 routes ' + badRoutes.length + ' 条：' + badRoutes.join(' '))
  if (missingFm.length) add('frontmatter_missing', '卡缺必填 frontmatter ' + missingFm.length + ' 项：' + missingFm.join(' '))

  // 同一 topic 内 `词` 与 `~词` 并存：语义互相打架，几乎一定是手滑
  const tildeCol = []
  for (const d of idx.domains) {
    const dk = String(d.label).split('·')[0].trim()
    for (const tp of d.topics || []) {
      const kws = (tp.keywords || []).map((w) => String(w).trim())
      const plain = new Set(kws.filter((w) => w && !w.startsWith('~')))
      for (const w of kws) {
        if (!w.startsWith('~')) continue
        if (plain.has(w.slice(1))) tildeCol.push(dk + '/' + tp.title + '：' + w.slice(1))
      }
    }
  }
  if (tildeCol.length) add('tilde_collision', '同 topic 内 `词` 与 `~词` 并存 ' + tildeCol.length + ' 处：' + tildeCol.join(' '))

  // 条目文件膨胀比：总行数 / 活跃条目数（append 时代会一路涨）
  try {
    const lines = fs.readFileSync(ENTRIES_PATH, 'utf8').split('\n').filter(Boolean).length
    const alive = readEntries().length
    stats.entries_lines = lines
    stats.entries_alive = alive
    if (alive > 0 && lines / alive > 2.0) {
      add('jsonl_bloat', 'memories.jsonl 膨胀 ' + lines + ' 行 / ' + alive + ' 条活跃（比值 ' + (lines / alive).toFixed(2) + '，>2.0 该压缩）')
    }
  } catch { /* 读不到就跳过这项 */ }

  // archive 位图漂移：位图记的文档数应该等于 archive/ 里的会话文件数。
  // 允许差 ≤2：刚落盘的会话还没被 sync 进位图是正常滞后，差更多才是真漂移。
  try {
    const ui = loadUnigram()
    const files = fs.readdirSync(ARCHIVE_DIR).filter((f) => !f.startsWith('_')).length
    stats.archive_files = files
    stats.bitmap_docs = ui && Array.isArray(ui.ids) ? ui.ids.length : 0
    const drift = ui && ui.ids && ui.ids.length ? Math.abs(files - ui.ids.length) : 0
    stats.bitmap_drift = drift
    if (drift > 2) {
      add('bitmap_drift', 'archive 位图漂移：位图 ' + ui.ids.length + ' 篇、目录 ' + files + ' 篇（差 ' + drift + '）')
    }
  } catch { /* 位图或目录读不到就跳过 */ }

  // 窗口 id 坍缩：上游 id 格式变化会让当天所有窗口静默塌成同一个值。
  // 统计时排除字面值 `session-`——那正是 2026-11-29 那次坍缩的产物，没有信息量；
  // 单独记成 stats.collapsed_rows，等这批历史记录被新记录挤出 20 条窗口后自然归零。
  try {
    const rows = readJournalRows().slice(0, 20)
    stats.collapsed_rows = rows.filter((r) => String(r.window || '') === 'session-').length
    const rows2 = rows.filter((r) => String(r.window || '') !== 'session-')
    if (rows2.length >= 8) {
      const byWin = new Map()
      for (const r of rows2) {
        const w = String(r.window || '')
        byWin.set(w, (byWin.get(w) || 0) + 1)
      }
      const [topWin, n] = [...byWin.entries()].sort((a, b) => b[1] - a[1])[0]
      // 「同一个窗口」本身不是问题：一次收尾常写好几条话题，全落在同一窗口是正常的。
      // 坍缩的证据是**窗口值不再像一个窗口 id**——正常是 4–12 位字母数字（如 c8a20668），
      // 坍缩后会是 `session-` 或整串 `session-xxxx-...`（带横杠、超长）。
      const looksLikeWindowId = /^[A-Za-z0-9]{4,12}$/.test(topWin)
      if (n / rows2.length > 0.6 && !looksLikeWindowId) {
        add('window_collapse', '最近 ' + rows2.length + ' 条有效 journal 里 ' + n + ' 条窗口值是「' + topWin + '」，不像正常窗口 id，疑似截断坍缩')
      }
    }
  } catch { /* 跳过 */ }




  try {
    const rs = routeHitStats(50)
    if (rs) {
      stats.route_samples = rs.total
      stats.route_fresh = rs.fresh
      stats.route_sticky = rs.sticky
      stats.route_miss = rs.miss
      stats.route_rate = Math.round(rs.rate * 100) / 100
      stats.route_sticky_rate = Math.round(rs.stickyRate * 100) / 100
      stats.route_top_card = rs.topCard || ''
      stats.route_top_count = rs.topCount
      if (rs.legacy) stats.route_legacy = true
      if (rs.total >= 20 && rs.rate > 0.6) {
        add('route_rate_high', '近 ' + rs.total + ' 轮新命中率 ' + Math.round(rs.rate * 100) + '%（>60%，疑似泛词污染）')
      }
      if (rs.topCard && rs.topCount >= 15) {
        add('route_card_spam', '近 ' + rs.total + ' 轮里「' + rs.topCard + '」新命中 ' + rs.topCount + ' 次（>15，疑似关键词过泛）')
      }
      if (rs.legacy) {
        add('route_stats_legacy', '触发率流水里 v2 样本不足 20 条，当前混用旧记录（旧的 hit 含 sticky），数值仅供参考')
      }
    }
  } catch { /* 跳过 */ }

  // L1 体积（拆分时的上限约 2,700 字节）
  try {
    const size = fs.statSync(L1_PATH).size
    stats.l1_bytes = size
    if (size > 2700) add('l1_too_big', 'L1 ' + size + ' 字节，已超 2,700 上限')
  } catch { /* 跳过 */ }

  return done()
}

/** 体检状态档：{ last_check_ts, issues: [string] } */
function healthStatePath() {
  return path.join(DIR, '.health-state.json')
}

// 同进程只查一次（L1 段每轮求值，不能让体检变成每轮 IO）
let healthIssuesCache = null

/**
 * 惰性体检：进程内第一次调用时判断「距上次 > 7 天」就跑一次，结果缓存在进程内存。
 * @returns {string[]} 当前应提示的问题（空数组=正常）
 */
function lazyHealthCheck() {
  if (healthIssuesCache !== null) return healthIssuesCache
  let state = null
  try { state = JSON.parse(fs.readFileSync(healthStatePath(), 'utf8')) } catch { state = null }
  if (state && Date.now() - Number(state.last_check_ts || 0) < HEALTH_INTERVAL_MS) {
    healthIssuesCache = Array.isArray(state.issues) ? state.issues.map(String) : []
    return healthIssuesCache
  }
  let res = null
  try { res = healthCheck() } catch (err) {
    log('health: 体检异常 ' + String(err && err.message))
    healthIssuesCache = []
    return healthIssuesCache
  }
  healthIssuesCache = res.issues.map((i) => i.code + '：' + i.msg)
  try {
    // 合并已有字段：整对象覆盖会把 ensureRollingSnapshot 记的 snapshot 签名冲掉，
    // 下次启动就以为「从没拍过快照」，内容没变也会再建一份（2026-11-29 重启验证发现的 bug）。
    const merged = Object.assign({}, state || {}, {
      last_check_ts: Date.now(),
      issues: healthIssuesCache,
    })
    atomicWrite(healthStatePath(), JSON.stringify(merged, null, 2) + '\n')
  } catch (err) {
    log('health: 状态档写入失败 ' + String(err && err.message))
  }
  log('health: 体检完成，问题 ' + healthIssuesCache.length + ' 项')
  return healthIssuesCache
}

/**
 * 滚动快照（第 0 层防护）：核心小文件（<100KB）在「距上次 > 24h 且内容有变化」时
 * 拷到 snapshots/auto-<时间戳>/，只保留最近 15 份 auto-*。
 * 只拷不删源文件；删除只针对自己建的 auto-* 目录。
 * @returns {string|null} 新建的快照目录名；没做时返回 null
 */
function ensureRollingSnapshot() {
  const files = ['l1.md', 'memories.jsonl', 'topics.index.md', 'journal/index.md']
  let sig = ''
  const info = {}
  for (const f of files) {
    try {
      const st = fs.statSync(path.join(DIR, f))
      sig += f + ':' + st.size + ':' + Math.round(st.mtimeMs) + ';'
      info[f] = true
    } catch { sig += f + ':-;' }
  }
  let state = null
  try { state = JSON.parse(fs.readFileSync(healthStatePath(), 'utf8')) } catch { state = null }
  const prev = state && state.snapshot ? state.snapshot : null
  if (prev && prev.sig === sig && Date.now() - Number(prev.ts || 0) < HEALTH_INTERVAL_MS) return null
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13) // YYYYMMDDHHmm
  const name = 'auto-' + stamp
  const dir = path.join(DIR, 'snapshots', name)
  try {
    fs.mkdirSync(dir, { recursive: true })
    for (const f of files) {
      const src = path.join(DIR, f)
      if (!info[f]) continue
      const dest = path.join(dir, f.replace('/' , '__'))
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(src, dest)
    }
  } catch (err) {
    log('snapshot: 自动快照失败 ' + String(err && err.message))
    return null
  }
  // 只清理自己建的 auto-*，保留最近 SNAPSHOT_KEEP 份
  try {
    const all = fs.readdirSync(path.join(DIR, 'snapshots')).filter((n) => n.startsWith('auto-')).sort()
    for (const old of all.slice(0, Math.max(0, all.length - SNAPSHOT_KEEP))) {
      fs.rmSync(path.join(DIR, 'snapshots', old), { recursive: true, force: true })
    }
  } catch { /* 清理失败不影响快照本身 */ }
  try {
    const next = Object.assign({}, state || {}, {
      last_check_ts: state && state.last_check_ts ? state.last_check_ts : 0,
      issues: state && Array.isArray(state.issues) ? state.issues : [],
      snapshot: { sig, ts: Date.now(), dir: name },
    })
    atomicWrite(healthStatePath(), JSON.stringify(next, null, 2) + '\n')
  } catch { /* ignore */ }
  log('snapshot: 已建自动快照 ' + name)
  return name
}

/**
 * 只改 front matter 里的若干字段，正文与其余字段原样保留。
 * writeTopic 现在会保留旧字段（2026-11-29 修复），但它是整卡写回；
 * 只想改 status/superseded_by 这类单字段时仍用这个，避免重写正文。
 */
function patchTopicMeta(id, patch) {
  if (['sources','source_history','revision'].some(k => k in patch)) throw Error('Use consolidation for source metadata')
  return withEntriesLock(() => patchMetaLocked(id, { ...patch, revision: readTopic(id).revision + 1 }))
}
function patchMetaLocked(id, patch) {
  const file = topicPath(id)
  const raw = store.read(file)
  const m = TOPIC_HEADER.exec(raw)
  if (!m) throw new Error('no front matter: ' + id)
  const lines = m[1].split(/\r?\n/)
  const seen = new Set()
  const next = lines.map((line) => {
    const i = line.indexOf(':')
    if (i <= 0) return line
    const key = line.slice(0, i).trim()
    if (!(key in patch)) return line
    seen.add(key)
    return key + ': ' + String(patch[key]).replace(/[\r\n]/g, ' ')
  })
  for (const [key, value] of Object.entries(patch)) {
    if (seen.has(key)) continue
    next.push(key + ': ' + String(value).replace(/[\r\n]/g, ' '))
  }
  const body = raw.slice(m[0].length)
  store.write(file, '---\n' + next.join('\n') + '\n---\n' + body)
  return id
}

/** 只换正文，front matter 原样保留。 */
function updateTopicBody(id, body) {
  return withEntriesLock(() => { const card = readTopic(id); return writeTopic({ ...card, body }) })
}


// A durable journal makes interruption between file renames recoverable on startup.
const IMPORT_TARGETS = ['l1.md', 'memories.jsonl', 'topics']
const ROUTE_INDEX_FILE = 'topics.index.md'
const ALL_IMPORT_TARGETS = [...IMPORT_TARGETS, ROUTE_INDEX_FILE,
  'journal', 'reminders.md', 'archive', 'aliases.json', 'retrieval.json', 'entities.json']

// Older full backups kept the transcripts and manifest but omitted _index.tsv.
function restoreLegacyArchiveIndex(dir, files) {
  const manifestFile = files.find(f => f.name === 'sync-manifest.json')
  let manifest
  try { manifest = JSON.parse(manifestFile?.content || '{}') } catch { /* derive from text */ }
  const rows = []
  for (const { name, content } of files) {
    if (!/^[a-f0-9-]{8,64}\.txt$/i.test(name)) continue
    const id = name.slice(0, -4)
    const meta = manifest?.[id] || {}
    const marks = parseMessageMarks(content)
    const title = meta.title || content.split('\n', 1)[0].replace(/^#\s*/, '') || id
    rows.push([id, marks.length || Number(meta.messages) || 0, content.length,
      meta.updated || marks.at(-1)?.ts || '', String(title).replace(/[\t\r\n]/g, ' ')].join('\t'))
  }
  if (rows.length) atomicWrite(path.join(dir, '_index.tsv'), rows.join('\n') + '\n')
}

function validateBundle(b) {
  if (b.routeIndex !== undefined && typeof b.routeIndex !== 'string') throw new Error('invalid route index')
  if (typeof b.l1 !== 'string' || !Array.isArray(b.entries) || !Array.isArray(b.topics)) {
    throw new Error('bundle requires l1, entries and topics')
  }
  for (const rows of [b.entries, b.topics]) {
    const ids = new Set()
    for (const row of rows) {
      if (!row || !validId(row.id) || ids.has(row.id)) throw new Error('invalid or duplicate id')
      ids.add(row.id)
    }
  }
  if (b.entryHistory !== undefined) {
    if (typeof b.entryHistory !== 'string') throw Error('invalid entry history')
    const latest = new Map()
    for (const line of b.entryHistory.split('\n').filter(l => l.trim())) {
      const row = JSON.parse(line)
      if (!validId(row.id) || (!row.deleted && typeof row.text !== 'string')) throw Error('invalid historical row')
      latest.set(row.id,row)
    }
    const active = [...latest.values()].filter(e=>!e.deleted)
    if (active.length !== b.entries.length || b.entries.some(e=>latest.get(e.id)?.deleted || latest.get(e.id)?.text !== e.text)) throw Error('entry history conflicts with entries')
  }
  for (const e of b.entries) {
    if (typeof e.text !== 'string') throw new Error('entry text required')
  }
  if (b.consolidationOps !== undefined && (!Array.isArray(b.consolidationOps) || b.consolidationOps.some(pair =>
    !Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1]?.request !== 'string' || !validId(pair[1]?.result?.id)))) throw Error('invalid consolidation receipts')
  const owned = new Set()
  for (const t of b.topics) {
    for (const field of ['sources','source_history']) {
      const refs = JSON.parse(t.metadata?.[field] || '[]')
      if (!Array.isArray(refs) || refs.some(r => !r || !validId(r.id) || typeof r.fingerprint !== 'string')) throw Error('invalid card sources')
      if (field === 'sources') for (const ref of refs) {
        if (owned.has(ref.id)) throw Error('duplicate source ownership')
        owned.add(ref.id)
      }
    }
    if (typeof t.title !== 'string' || typeof t.body !== 'string'
      || (t.scope !== undefined && typeof t.scope !== 'string')) throw new Error('invalid topic')
    if (t.metadata !== undefined && (!t.metadata || typeof t.metadata !== 'object' || Array.isArray(t.metadata)
      || Object.entries(t.metadata).some(([k, v]) => !k.trim() || /[:\r\n]/.test(k) || typeof v !== 'string' || /[\r\n]/.test(v)))) {
      throw new Error('invalid topic metadata')
    }
    for (const key of ['created_at', 'updated_at']) {
      if (t[key] !== undefined && t[key] !== '' && (typeof t[key] !== 'string' || !Number.isFinite(Date.parse(t[key])) || /[\r\n]/.test(t[key]))) {
        throw new Error('invalid topic timestamp')
      }
    }
  }
  if (b.scope !== undefined && b.scope !== 'lite' && b.scope !== 'full') throw new Error('invalid scope')
  const checkFiles = (files, label) => {
    if (!Array.isArray(files)) throw new Error('invalid ' + label)
    for (const f of files) {
      if (!f || typeof f.name !== 'string' || typeof f.content !== 'string'
        || f.name.split('/').some(seg => !seg || /[<>:"\\|?*\x00-\x1f]|[. ]$/.test(seg)
          || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(seg))) {
        throw new Error('invalid ' + label + ' file')
      }
    }
  }
  if (b.journal !== undefined) checkFiles(b.journal && b.journal.files, 'journal')
  if (b.archive !== undefined) checkFiles(b.archive && b.archive.files, 'archive')
  if (b.reminders !== undefined && typeof b.reminders !== 'string') throw new Error('invalid reminders')
  if (b.config !== undefined) {
    if (!b.config || typeof b.config !== 'object' || Array.isArray(b.config)) throw new Error('invalid config')
    for (const key of ['aliases', 'retrieval']) {
      const v = b.config[key]
      if (v !== undefined && v !== null && (typeof v !== 'object' || Array.isArray(v))) throw new Error('invalid config.' + key)
    }
    const ent = b.config.entities
    if (ent !== undefined && ent !== null && !Array.isArray(ent) && typeof ent !== 'object') throw new Error('invalid config.entities')
  }
  return b
}

function recoverImport() {
  if (!fs.existsSync(IMPORT_JOURNAL)) return
  const journal = JSON.parse(fs.readFileSync(IMPORT_JOURNAL, 'utf8'))
  const targets = Array.isArray(journal.targets)
    ? journal.targets
    : (journal.routeIndex === true ? [...IMPORT_TARGETS, ROUTE_INDEX_FILE] : IMPORT_TARGETS)
  if (!/^\.import-[a-f0-9-]+$/.test(journal.stage) || !Array.isArray(journal.existed)
    || journal.existed.some(n => !targets.includes(n))
    || targets.some(n => !ALL_IMPORT_TARGETS.includes(n))) throw new Error('invalid import journal')
  const stage = path.join(DIR, journal.stage)
  for (const name of targets) {
    const old = path.join(stage, 'old', name), target = path.join(DIR, name)
    if (fs.existsSync(old)) {
      fs.rmSync(target, { recursive: true, force: true })
      // Copy, rather than move, so a second interruption can repeat recovery.
      fs.cpSync(old, target, { recursive: true })
    } else if (!journal.existed.includes(name)) {
      fs.rmSync(target, { recursive: true, force: true })
    }
  }
  fs.unlinkSync(IMPORT_JOURNAL)
  fs.rmSync(stage, { recursive: true, force: true })
}

function importBundle(bundle) {
  recoverImport()
  const hasRouteIndex = bundle.routeIndex !== undefined
  const targets = [...IMPORT_TARGETS]
  if (hasRouteIndex) targets.push(ROUTE_INDEX_FILE)
  if (bundle.journal !== undefined) targets.push('journal')
  if (bundle.reminders !== undefined) targets.push('reminders.md')
  if (bundle.archive !== undefined) targets.push('archive')
  const CONFIG_FILES = [['aliases', 'aliases.json'], ['retrieval', 'retrieval.json'], ['entities', 'entities.json']]
  if (bundle.config !== undefined) {
    for (const [key, name] of CONFIG_FILES) {
      if (bundle.config[key] !== undefined && bundle.config[key] !== null) targets.push(name)
    }
  }
  const stage = path.join(DIR, '.import-' + crypto.randomUUID())
  fs.mkdirSync(stage)
  const backup = path.join(DIR, 'backups', new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomUUID())
  try {
    fs.mkdirSync(path.join(stage, 'new', 'topics'), { recursive: true })
    fs.mkdirSync(path.join(stage, 'old'))
    if (hasRouteIndex) fs.writeFileSync(path.join(stage, 'new', ROUTE_INDEX_FILE), bundle.routeIndex, 'utf8')
    fs.writeFileSync(path.join(stage, 'new', 'l1.md'), bundle.l1, 'utf8')
    fs.writeFileSync(path.join(stage, 'new', 'memories.jsonl'), bundle.entryHistory ?? (bundle.entries.map(e => JSON.stringify(e)).join('\n') + '\n'), 'utf8')
    for (const t of bundle.topics) {
      const now = new Date().toISOString()
      const meta = { ...t.metadata, id: t.id, title: t.title.replace(/[\r\n]/g, ' '),
        scope: (t.scope || '杂项').replace(/[\r\n]/g, ' '),
        created_at: t.created_at || t.updated_at || now, updated_at: t.updated_at || now }
      const lines = ['---', ...Object.entries(meta).map(([k, v]) => k + ': ' + v), '---', '']
      fs.writeFileSync(path.join(stage, 'new', 'topics', t.id + '.md'), lines.join('\n') + t.body, 'utf8')
    }

    const writeTree = (root, files) => {
      const base = path.resolve(stage, 'new', root)
      fs.mkdirSync(base, { recursive: true })
      for (const f of files) {
        const out = path.resolve(base, f.name)
        if (!isDescendant(base, out)) throw new Error('invalid ' + root + ' file')
        fs.mkdirSync(path.dirname(out), { recursive: true })
        fs.writeFileSync(out, f.content, 'utf8')
      }
    }
    if (bundle.journal !== undefined) writeTree('journal', bundle.journal.files)
    if (bundle.archive !== undefined) {
      const files = bundle.archive.files
      // Only a manifest produced by this device may authorize deletion on this device.
      writeTree('archive', files.filter(f => f.name.toLowerCase() !== 'sync-manifest.json'))
      if (!files.some(f => f.name === '_index.tsv')) {
        restoreLegacyArchiveIndex(path.join(stage, 'new', 'archive'), files)
      }
    }
    if (bundle.reminders !== undefined) fs.writeFileSync(path.join(stage, 'new', 'reminders.md'), bundle.reminders, 'utf8')
    if (bundle.config !== undefined) {
      for (const [key, name] of CONFIG_FILES) {
        if (bundle.config[key] !== undefined && bundle.config[key] !== null) {
          fs.writeFileSync(path.join(stage, 'new', name), JSON.stringify(bundle.config[key], null, 2) + '\n', 'utf8')
        }
      }
    }

    fs.mkdirSync(backup, { recursive: true })
    for (const name of [...targets, 'ui.html']) {
      const src = path.join(DIR, name)
      if (fs.existsSync(src)) fs.cpSync(src, path.join(backup, name), { recursive: true, errorOnExist: true, force: false })
    }
    const journal = { stage: path.basename(stage), routeIndex: hasRouteIndex, targets, existed: targets.filter(n => fs.existsSync(path.join(DIR, n))) }
    fs.writeFileSync(path.join(stage, 'journal'), JSON.stringify(journal), 'utf8')
    fs.renameSync(path.join(stage, 'journal'), IMPORT_JOURNAL)
    for (const name of targets) {
      if (journal.existed.includes(name)) fs.renameSync(path.join(DIR, name), path.join(stage, 'old', name))
      fs.renameSync(path.join(stage, 'new', name), path.join(DIR, name))
    }
    fs.unlinkSync(IMPORT_JOURNAL) // Commit point; later cleanup must not roll back.
    atomicWrite(path.join(DIR,'.consolidation-ops'),JSON.stringify(bundle.consolidationOps || []))
    routeIndexCache.value = null
    if (bundle.archive !== undefined) {
      DOC_CACHE.clear()
      DF_CACHE.df.clear()
      UNIGRAM = null
    }
    return backup
  } catch (error) {
    if (fs.existsSync(IMPORT_JOURNAL)) recoverImport()
    throw error
  } finally {
    if (!fs.existsSync(IMPORT_JOURNAL)) {
      try { fs.rmSync(stage, { recursive: true, force: true }) } catch (error) { log('import staging cleanup:', error.message) }
    }
  }
}

function readL1() {
  try {
    return fs.readFileSync(L1_PATH, 'utf8').trim()
  } catch {
    return ''
  }
}










function readEntries() { return store.snapshot(readRows) }
function readRows() {
  let raw = ''
  try {
    raw = store.read(ENTRIES_PATH)
  } catch {
    return []
  }
  const byId = new Map()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!e || typeof e.id !== 'string') continue
    // 后写覆盖先写：tombstone 行用 deleted:true 表达删除
    byId.set(e.id, e)
  }
  return [...byId.values()]
    .filter((e) => !e.deleted)
    // 旧数据兜底：早期条目只有 created_at。缺 updated_at 时按 created_at 算，
    // 墓碑按 deleted_at 算，读出去永远有一个可比较的时间戳（导出/合并要用）。
    .map((e) => (e.updated_at ? e : { ...e, updated_at: e.created_at || e.deleted_at || '' }))
}

// A filesystem bakery lock: publish intent before choosing a ticket. Concurrent
// equal tickets are ordered by their unique suffix. Each process only releases
// its own files; a killed process's uniquely named tickets can be safely reaped.
const lockSleep = new Int32Array(new SharedArrayBuffer(4))
const store = createStore(() => DIR, bakeryLock, importBundle, backupLegacyStore)
const withEntriesLock = store.transaction
function bakeryLock(action) {
  const dir = path.join(DIR, '.entry-locks')
  fs.mkdirSync(dir, { recursive: true })
  const owner = process.pid + '-' + crypto.randomUUID()
  const choosing = path.join(dir, '0.' + owner)
  let ticket
  fs.writeFileSync(choosing, '', { flag: 'wx' })
  try {
    const tickets = fs.readdirSync(dir).map(name => Number(name.split('.')[0]) || 0)
    const number = tickets.reduce((max, n) => Math.max(max, n), 0) + 1
    ticket = path.join(dir, number + '.' + owner)
    fs.writeFileSync(ticket, '', { flag: 'wx' })
    fs.unlinkSync(choosing)
    const deadline = Date.now() + 30000
    for (;;) {
      const blocked = fs.readdirSync(dir).some(name => {
        const [order, other] = name.split('.')
        if (!other || other === owner || Number(order) > number || (Number(order) === number && other > owner)) return false
        try { process.kill(Number(other.split('-')[0]), 0) } catch (error) {
          if (error.code === 'ESRCH') {
            fs.rmSync(path.join(dir, name), { force: true })
            return false
          }
        }
        return true
      })
      if (!blocked) return action()
      if (Date.now() >= deadline) throw new Error('memory store writer lock timed out: ' + dir)
      Atomics.wait(lockSleep, 0, 0, 5)
    }
  } finally {
    fs.rmSync(choosing, { force: true })
    if (ticket) fs.rmSync(ticket, { force: true })
  }
}

function appendEntry(entry) {
  return withEntriesLock(() => {
    const prev = readEntries().find(e => e.id === entry.id)
    const next = { ...entry }
    const owner = prev && next.deleted ? visibleStore().owners.get(prev.id) : null
    const changes = new Map()
    if (prev) captureSourceChange(changes, prev, next)
    const restored = owner && prev.superseded_by === owner.id ? JSON.stringify({...prev,superseded_by:''})+'\n' : ''
    store.write(ENTRIES_PATH, store.read(ENTRIES_PATH) + restored + JSON.stringify(next) + '\n')
    refreshChangedCards(changes)
  })
}

/**
 * 「内容字段」——只有这些变了才算条目被修改过。
 * refs / last_ref_at / restored_at 都是纯粹的记账字段，不刷新 updated_at。
 */
const CONTENT_KEYS = ['text', 'kind', 'scope', 'importance', 'state', 'locked', 'provenance']






function updateEntries(updates) {
  if (!Array.isArray(updates) || !updates.length) return
  return withEntriesLock(() => rewriteEntries(updates))
}

function rewriteEntries(updates, incrementRefs = false, projection = false) {
  const raw = store.read(ENTRIES_PATH)
  const byId = new Map()
  const order = []
  const lastLive = new Map()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (!e || typeof e.id !== 'string') continue
    if (!byId.has(e.id)) order.push(e.id)
    if (!e.deleted) lastLive.set(e.id, e)
    byId.set(e.id, e)
  }
  let changed = false
  const cardChanges = new Map()
  for (const update of updates) {
    const prev = byId.get(update.id)
    if (!prev || prev.deleted) continue
    const next = { ...prev, ...update }
    if (incrementRefs) next.refs = (Number(prev.refs) || 0) + 1
    // 仅内容字段更新会刷新时间戳；检索累加 refs 和 memory_retag 修改 routes 均保留原时间。
    if (CONTENT_KEYS.some(key => prev[key] !== next[key])) next.updated_at = new Date().toISOString()
    if (!incrementRefs && !projection) captureSourceChange(cardChanges, prev, next)
    byId.set(update.id, next)
    changed = true
  }
  // A tombstone needs its preceding live row for memory_restore.
  const next = order.flatMap((id) => {
    const row = byId.get(id)
    return row.deleted && lastLive.has(id) ? [lastLive.get(id), row] : [row]
  }).map(row => JSON.stringify(row)).join('\n')
  const text = next ? next + '\n' : ''
  const counts = { before: raw.split('\n').filter(Boolean).length, after: text.split('\n').filter(Boolean).length }
  if (!changed && text === raw) return counts

  store.write(ENTRIES_PATH, text)
  refreshChangedCards(cardChanges)
  return counts
}

/** 活动条目保留最新版，可恢复的删除条目保留正文与删除标记。 */
let lastConflictSignature = ''
function noteConflicts(conflicts) {
  if (!conflicts || !conflicts.length) { lastConflictSignature = ''; return }
  const signature = conflicts.map(c => c.source + '>' + c.dropped).sort().join('|')
  if (signature === lastConflictSignature) return
  lastConflictSignature = signature
  for (const c of conflicts) log('conflicting source owner:', c.source, 'kept', c.kept, 'dropped', c.dropped)
}
function visibleStore() {
  const view = store.snapshot(() => relationView(readRows(), topicRows(true)))
  noteConflicts(view.conflicts)
  return view
}
function operations() {
  try { return new Map(JSON.parse(store.read(path.join(DIR, '.consolidation-ops')))) }
  catch (err) { if (err.code === 'ENOENT') return new Map(); throw err }
}
const relations = createRelations({
  transaction: withEntriesLock, view: visibleStore, patch: patchMetaLocked, claims:sourceClaims,
  projectRows: rows => rows.length && rewriteEntries(rows, false, true),
  writeTopic, update: updateEntries, index: () => fs.existsSync(ROUTE_INDEX_PATH) && syncIndexCards(),
  backup: () => {
    const dest = path.join(DIR, 'backups', 'migration-' + crypto.randomUUID())
    fs.mkdirSync(dest, { recursive: true })
    fs.cpSync(TOPICS_DIR, path.join(dest, 'topics'), { recursive: true })
    fs.copyFileSync(ENTRIES_PATH, path.join(dest, 'memories.jsonl'))
  },
  ledger: op => operations().get(op),
  record: writeReceipt, operations, recordBatch:writeReceipts
})
const invalidateSource = relations.invalidate
function factKeys(input) {
  const keys = {}
  for (const key of ['subject','aspect']) if (typeof input[key] === 'string' && input[key].trim()) keys[key] = input[key].trim().slice(0,120)
  if (input.change === 'correction') keys.change = input.change
  return keys
}
function autoEnabled() { return readRetrievalConfig()?.autoConsolidate?.enabled !== false }
function currentFacts(v) {
  return v.allEntries.filter(e=>!e.archived && !['archived','superseded','deleted'].includes(e.state) &&
    (!e.superseded_by || e.superseded_by === v.owners.get(e.id)?.id))
}
function writeReceipt(op,value) { writeReceipts([[op,value]]) }
function writeReceipts(items) {
  const receipts = operations()
  for (const [op,value] of items) receipts.set(op,value)
  const autos = [...receipts.keys()].filter(key=>key.startsWith('auto-'))
  for (const key of autos.slice(0,-50)) receipts.delete(key)
  store.write(path.join(DIR,'.consolidation-ops'), JSON.stringify([...receipts]))
}
function captureSourceChange(changes,prev,next) {
  if (fingerprint(prev) === fingerprint(next) && sameContext(prev,next) && prev.archived===next.archived &&
      prev.superseded_by===next.superseded_by && !next.deleted) return
  const v=visibleStore(), card=v.owners.get(prev.id)
  if (next.text && prev.text!==next.text) {
    if (next.claims_text!==next.text && prev.claims) {
      next.claims=editedClaims(prev,next)
      next.claims_text=next.text
    }
    next.fact_history=priorVersions(prev)
  }
  if (!card && prev.superseded_by) {
    const base=v.allEntries.find(e=>e.id===prev.superseded_by)
    if (base?.claims) {
      if (!changes.evidence) changes.evidence=[]
      changes.evidence.push({baseId:base.id,prev,next})
      if (!sameContext(base,next) && !next.deleted && next.superseded_by===base.id) next.superseded_by=''
    }
  }
  if (!card || !activeCard(card) || !autoEnabled()) { invalidateSource(prev,next); return }
  if (!changes.has(card.id)) changes.set(card.id,{card,removed:new Map()})
  const replaced = next.superseded_by && next.superseded_by !== card.id
  if (replaced || next.deleted || next.archived || next.state === 'archived' || !sameContext(prev,next)) {
    changes.get(card.id).removed.set(prev.id,replaced ? next.superseded_by : '')
    if (next.superseded_by === card.id) next.superseded_by = ''
  }
}
function refreshChangedCards(changes) {
  if (changes.evidence?.length) {
    for (const {baseId,prev,next} of changes.evidence) {
      const base=readRows().find(e=>e.id===baseId)
      const update=base && editEvidence(base,prev,next)
      if (update) rewriteEntries([update])
    }
  }
  if (!changes.size) return
  const rows = new Map(readRows().map(e=>[e.id,e]))
  for (const {card,removed} of changes.values()) {
    const ids = card.sources.map(ref=>removed.has(ref.id) ? removed.get(ref.id) : ref.id).filter(Boolean)
    publishAutoCard(card,[...new Set(ids)].map(id=>rows.get(id)).filter(Boolean))
  }
}
function publishAutoCard(card,rows,title) {
  if (!rows.length) return invalidateEmptyCard(card)
  relations.commitBatch([cardDraft(card,rows,title)])
}
function cardTextForUpdate(card) {
  // Source-derived aliases are regenerated from the current facts. Keep the
  // authored sections, including event notes, in their original order.
  const oldText=card.sources.map(s=>s.text).join('\n')
  return card.body.replace(/^## 别名[ \t]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/gm,(_,block)=>{
    const aliases=block.trim().split(/[\/／\n]/u).map(t=>t.trim()).filter(t=>t && !oldText.includes(t))
    return aliases.length ? '## 别名\n'+aliases.join(' / ')+'\n\n' : ''
  }).trim()
}
function cardDraft(card,rows,title) {
  const first = rows[0]
  // Generated cards keep one paragraph per fact. On migration an authored
  // paragraph containing the old fact verbatim can be updated in place.
  let body = rows.map(e=>e.text).join('\n\n')
  if (card && card.status!=='review') {
    const main = cardTextForUpdate(card)
    if (!card.sources.length && main.trim()) body=[main,body].join('\n\n')
    const current = new Map(rows.map(e=>[e.id,e]))
    let patched = main
    let covered = true
    for (const ref of card.sources) {
      const replacement = current.get(ref.id)?.text || ''
      if (replacement === ref.text) continue
      if (!patched.includes(ref.text)) { covered=false; break }
      patched = patched.replaceAll(ref.text,()=>replacement)
    }
    if (covered && card.sources.length) {
      const previous = new Set(card.sources.map(ref=>ref.id))
      const additions = rows.filter(e=>!previous.has(e.id)).map(e=>e.text)
      const lastSection = [...patched.matchAll(/^## (.+)$/gm)].at(-1)?.[1]
      if (additions.length && TOPIC_LAYER_SECTIONS.has(lastSection)) additions.unshift('## 事实')
      body = [patched.trim(), ...additions].filter(Boolean).join('\n\n') || body
    }
  }
  return {id:card?.id,title:card?.title || title,scope:first.scope || '个人',project:first.project || '',
    routes:card?.routes?.length ? card.routes : first.routes,body,source_ids:rows.map(e=>e.id)}
}
function invalidateEmptyCard(card) {
  const preview = relations.run({id:card.id,action:'preview',source_ids:[]})
  relations.run({id:card.id,action:'undo',source_ids:[],token:preview.token,opId:preview.opId})
}
function factVersion(e) { return digest(JSON.stringify([fingerprint(e),contextKey(e),e.claims,e.fact_history])) }
function priorVersions(e) {
  return [...(e.fact_history || []),{id:e.id,text:e.text,version:fingerprint(e),claims:sourceClaims(e)}]
}
function applyFactMerge({base,plan},incoming,v) {
  const history = priorVersions(base)
  const {strength,...projection} = plan
  rewriteEntries([{id:base.id,...projection,fact_history:history},{id:incoming.id,superseded_by:base.id}],false,true)
  const owner = v.owners.get(base.id)
  if (activeCard(owner)) refreshChangedCards(new Map([[owner.id,{card:owner,removed:new Map()}]]))
  const op = 'auto-'+crypto.randomUUID()
  writeReceipt(op,{request:'merge',created_at:new Date().toISOString(),result:{id:base.id,source:incoming.id,card:owner?.id,
    before:factVersion(base),after:factVersion({...base,...projection,fact_history:history}),sourceVersion:factVersion(incoming),claims:projection.claims.map(c=>c.id),
    prior:{text:base.text,subject:base.subject,importance:base.importance,claims:base.claims,claims_text:base.claims_text,fact_history:base.fact_history}}})
  return {...base,...projection,fact_history:history}
}

// Internal recovery. Later edits or a changed ownership chain always win.
export function undoAutoOperation(op) {
  return withEntriesLock(()=>{
    const item=operations().get(op)
    if (!item || item.undone) return false
    if (item.priorCard) {
      const prior=item.priorCard, v=visibleStore()
      const card=v.allTopics.find(c=>c.id===prior.id)
      if (!card || card.revision!==item.result.revision) return false
      if (!prior.revision) invalidateEmptyCard(card)
      else {
        const facts=new Map(currentFacts(v).map(e=>[e.id,e]))
        if (prior.sources.some(s=>!facts.has(s.id) || fingerprint(facts.get(s.id))!==s.fingerprint)) return false
        const args={id:card.id,body:prior.body,title:prior.title,scope:prior.scope,project:prior.project,
          routes:prior.routes,source_ids:prior.sources.map(s=>s.id)}
        const preview=relations.run({...args,action:'preview'})
        relations.run({...args,action:'commit',opId:preview.opId,token:preview.token})
      }
      writeReceipt(op,{...item,undone:true})
      return true
    }
    if (item.request!=='merge') return false
    const v=visibleStore(), {id,source,after,prior}=item.result
    const base=v.allEntries.find(e=>e.id===id), absorbed=v.allEntries.find(e=>e.id===source)
    if (!base || !absorbed || factVersion(base)!==after || factVersion(absorbed)!==item.result.sourceVersion || absorbed.superseded_by!==id ||
        (base.superseded_by && base.superseded_by!==v.owners.get(id)?.id)) return false
    rewriteEntries([{id,subject:undefined,importance:undefined,claims:undefined,claims_text:undefined,fact_history:undefined,...prior},
      {id:source,superseded_by:''}],false,true)
    const owner=v.owners.get(id)
    if (owner) refreshChangedCards(new Map([[owner.id,{card:owner,removed:new Map()}]]))
    writeReceipt(op,{...item,undone:true})
    return true
  })
}

function consolidate(args) {
  if (args.action !== 'undo_auto') return relations.run(args)
  const {opId,request_id:requestId} = args
  const id = args.id || args.source_id
  if (!opId && (!id || !requestId)) throw conflict('undo_auto requires opId or a fact ID and request_id')
  if (requestId !== undefined && (typeof requestId!=='string' || !requestId.trim() || requestId.length>200)) throw conflict('Invalid undo request ID')
  return withEntriesLock(()=>{
    const ledger=operations(), key=requestId && 'undo-'+digest(requestId)
    const request=digest(JSON.stringify([id || '',opId || '']))
    const prior=key && ledger.get(key)
    if (prior) {
      if (prior.request!==request) throw conflict('Undo request ID reused')
      return prior.result
    }
    // Map insertion order is commit order and also orders pre-timestamp receipts.
    const selected=opId || [...ledger].reverse().find(([,r])=>r.request==='merge' && !r.undone &&
      (r.result.id===id || r.result.source===id))?.[0]
    const receipt=ledger.get(selected)
    if (!receipt || receipt.request!=='merge' || (id && id!==receipt.result.id && id!==receipt.result.source))
      throw conflict('No matching automatic fact merge')
    const undone=Boolean(receipt.undone || undoAutoOperation(selected))
    const result={id:receipt.result.id,opId:selected,undone}
    if (!undone) {
      const reason='Fact or source changed since automatic merge'
      if (!key) throw conflict(reason)
      result.reason=reason
    }
    if (key) writeReceipt(key,{request,result})
    return result
  })
}

function blockedCardSources(view) {
  const blocked=new Map()
  for (const card of view.allTopics) {
    if (card.metadata.auto_refresh_failed==='true') {
      try {
        for (const [id,version] of JSON.parse(card.metadata.auto_blocked_sources || '[]')) blocked.set(id,version)
      } catch {
        for (const ref of card.source_history.filter(s=>s.reason==='refresh failed')) blocked.set(ref.id,true)
      }
    }
    if (pendingRefresh(card)) {
      for (const ref of card.sources) blocked.set(ref.id,true)
      try {
        for (const id of JSON.parse(card.metadata.auto_refresh_ids || '[]')) blocked.set(id,true)
      } catch { /* retryCard preserves the malformed record for diagnosis */ }
    }
  }
  return e=>blocked.has(e.id) && (blocked.get(e.id)===true || blocked.get(e.id)===fingerprint(e))
}

function organizeFacts(scan, view=visibleStore(), selected=view.entries) {
  const blocked=blockedCardSources(view)
  const related = new Map()
  for (const [a,b] of scan.pairs) {
    if (!related.has(b)) related.set(b,[])
    if (!related.has(a)) related.set(a,[])
    related.get(b).push(a); related.get(a).push(b)
  }
  const groups = bucketBy(selected.filter(e=>!blocked(e)),contextKey)
  const owned = bucketBy(currentFacts(view).filter(e=>view.owners.has(e.id) && !blocked(e)),contextKey)
  const drafts=[]
  let budget=10, merged=0, cards=0, pending=false, mergeMs=0, cardMs=0
  for (const entries of groups.values()) {
    const byId=new Map(), bySubject=new Map(), byText=new Map()
    const start=performance.now()
    let unfinished=false
    const prior=owned.get(contextKey(entries[0])) || []
    for (const row of [...prior,...entries.filter(e=>!view.owners.has(e.id))]) {
      const key=subject(row)
      const textKey=decisionText(row.text) || row.text
      const candidates=new Set([...(byText.get(textKey) || []),...(key ? bySubject.get(key) || [] : []),
        ...(related.get(row.id) || [])].map(id=>byId.get(id)).filter(Boolean))
      const match=!view.owners.has(row.id) && bestMerge(isCorrection(row) ? byId.values() : candidates,row)
      if (match) {
        if (!budget) { pending=true; unfinished=true; break }
        const updated=applyFactMerge(match,row,view)
        byId.set(updated.id,updated)
        if (!byText.has(updated.text)) byText.set(updated.text,[])
        byText.get(updated.text).push(updated.id)
        merged++; budget--
      } else {
        byId.set(row.id,row)
        for (const [map,k] of [[byText,textKey],[bySubject,key]]) {
          if (!k) continue
          if (!map.has(k)) map.set(k,[])
          map.get(k).push(row.id)
        }
      }
    }
    mergeMs+=performance.now()-start
    if (unfinished) continue
    const standalone=[...byId.values()].filter(e=>!view.owners.has(e.id))
    const available=standalone.filter(e=>!temporary(e.text))
    const threshold=standalone.length>=25
    const cardStart=performance.now()
    const groupTitle=routeTitle(entries[0])
    const tentative=bucketBy(available,e=>cardTitle(e,groupTitle))
    const partitions=new Map(), loose=[]
    for (const [title,rows] of tentative) {
      if (rows.length>1 || view.topics.some(c=>c.title===title && sameContext(c,rows[0]))) partitions.set(title,rows)
      else loose.push(...rows)
    }
    if (loose.length && groupTitle) partitions.set(groupTitle,[...(partitions.get(groupTitle) || []),...loose])
    let promoted=false
    for (const [title,rows] of partitions) {
      if (!title) continue
      const card=view.topics.find(c=>c.title===title && sameContext(c,rows[0]))
      if (!card && (!threshold || rows.length<2)) continue
      if (!promoted && !budget) { pending=true; break }
      const latest=card && merged ? visibleStore() : view
      const current=card && latest.allTopics.find(c=>c.id===card.id)
      const existing=current ? latest.allEntries.filter(e=>latest.owners.get(e.id)?.id===current.id) : []
      drafts.push(cardDraft(current,[...existing,...rows],title))
      if (!promoted) { promoted=true; budget-- }
      cards++
    }
    cardMs+=performance.now()-cardStart
  }
  const beforePublish=performance.now()
  relations.commitBatch(drafts)
  return {merged,cards,pending,mergeMs,cardMs:cardMs+performance.now()-beforePublish}
}

function routeTitle(e) { return [...(e.routes || [])].sort()[0]?.split('/').pop() || '' }
function cardTitle(e,fallback) {
  // Group model/asset instances for reading, while fact matching keeps the full identifier.
  return e.subject || subject(e).replace(/\s+(?=[\w-]*\d)[A-Z\d_-]{6,}$/iu,'') || fallback
}
function organizeOnWrite(entry,view) {
  if (!autoEnabled() || temporary(entry.text) || (!entry.routes?.length && !subject(entry))) return
  const rows=view.entries.filter(e=>sameContext(e,entry))
  if (rows.length>=25) {
    organizeFacts(scanPairs(rows),view,rows)
    return
  }
  const route=routeTitle(entry)
  const title=cardTitle(entry,route)
  const card=view.topics.find(c=>sameContext(c,entry) && c.title===title)
  if (card && card.sources.length) {
    const existing=view.allEntries.filter(e=>view.owners.get(e.id)?.id===card.id)
    publishAutoCard(card,[...existing,entry])
  }
}
function admitFact(entry,requestId) {
  let pending=[]
  const result=withEntriesLock(() => {
    const view=visibleStore()
    if (autoEnabled()) pending=view.allTopics.filter(pendingRefresh)
      .sort((a,b)=>(a.metadata.refresh_at || '').localeCompare(b.metadata.refresh_at || '')).slice(0,2).map(c=>c.id)
    if (!requestId) return admitLocked(entry,view)
    if (typeof requestId!=='string' || requestId.length>200) throw Error('Invalid write request ID')
    const op='admit-'+digest(requestId)
    const request=digest(JSON.stringify([fingerprint(entry),contextKey(entry),factKeys(entry)]))
    const prior=operations().get(op)
    if (prior) {
      if (prior.request!==request) throw conflict('Write request ID reused')
      return prior.result
    }
    const result=admitLocked(entry,view)
    writeReceipt(op,{request,result})
    return result
  })
  for (const id of pending) {
    try { retryCard(id,true) } catch (err) { log('post-write card refresh:',id,err.message) }
  }
  return result
}
function admitLocked(entry,view) {
  const candidates = currentFacts(view).filter(e => sameContext(e,entry))
  let hint
  for (const e of candidates) {
    if (fingerprint(e) === fingerprint(entry) && (!entry.subject || !e.subject || entry.subject===e.subject) && (!entry.aspect || !e.aspect || entry.aspect===e.aspect)) {
      rewriteEntries([{ id: e.id, last_ref_at: new Date().toISOString() }], true)
      return { id: e.id, stored: false }
    }
    const score = similarity(e.text, entry.text)
    if (score >= 0.85 && (!hint || score > hint.similarity || (score === hint.similarity && e.id < hint.id))) hint = { id:e.id, similarity:score }
  }
  const match = autoEnabled() && bestMerge(candidates,entry)
  if (match) {
    const before = sourceClaims(match.base)
    const evidence = new Set(before.flatMap(c=>c.evidence))
    if (match.plan.claims.every((c,i)=>before[i]?.text===c.text) &&
        (view.allEntries.some(row=>evidence.has(row.id) && row.text===entry.text && row.superseded_by===match.base.id) ||
         (evidence.has(match.base.id) && match.base.fact_history?.[0]?.text===entry.text)))
      return {id:match.base.id,stored:false}
    appendEntry(entry)
    applyFactMerge(match,entry,view)
    growthLog('entry',match.base.id,entry.text)
    return {id:match.base.id,stored:true}
  }
  if (temporary(entry.text) && /这次|这一次|本次|仅限此次|this (?:trip|time|occasion)/iu.test(entry.text)) entry.occasion_only=true
  appendEntry(entry)
  organizeOnWrite(entry,{...view,entries:[...view.entries,entry],allEntries:[...view.allEntries,entry]})
  growthLog('entry', entry.id, entry.text)
  return { id: entry.id, stored: true, ...(hint ? { possible_duplicate:hint } : {}) }
}

function compactEntries() {
  return withEntriesLock(() => rewriteEntries([]))
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\u31f0-\u31ff\uac00-\ud7af]+/g

/**
 * 中文没有空格。按「非字母数字」切分会把一整句变成一个 token，
 * 只有整串子串命中才算命中，召回率接近 0。
 * 这里对 CJK 连续段取 2-gram，拉丁字母与数字仍按词切分。
 */
function tokenize(text) {
  const s = String(text ?? '').toLowerCase()
  const out = new Set()
  for (const w of s.match(/[a-z0-9]+/g) ?? []) if (w.length > 1) out.add(w)
  for (const run of s.match(CJK_RE) ?? []) {
    if (run.length === 1) {
      out.add(run)
      continue
    }
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2))
    if (run.length <= 4) out.add(run)
  }
  return [...out]
}

/** 别名表：term -> 同义表述数组；放在 memory/aliases.json，属于用户可维护的数据。 */
function readAliases() {
  try {
    const raw = JSON.parse(fs.readFileSync(ALIAS_PATH, 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

/** 查询扩展：原词照旧，同义表述以较低权重加入，多路召回后一起排序。 */
/** 疑问/语气成分：不携带检索语义，进覆盖率分母只会稀释长问句。 */
const QUERY_STOPWORDS = new Set([
  // 疑问 / 语气（原有）
  '什么','问题','遇到','到了','怎么','怎么样','什么样','咋样','为什么','为何','如何','是否','有没有',
  '哪些','哪个','哪里','谁','吗','呢','吧','啊','呀','了','的','是','有',
  '上次','那个','这个','一下','一些','东西','事情',

  '时候','之前','之后','以前','以后','当时','那会','后来','现在','最近','刚才',
  // 指代 / 泛指
  '说的','那个事','这件事','那个东西','这样的','那种','这样','那样','这类','那类',
  // 数量模糊
  '几项','几个','多少','几个事','一些事',
  // 连接 / 情态
  '还是','就是','然后','所以','但是','如果','因为','可以','应该','需要','进行','关于',
])

/**
* 先把停用词整词从查询里抹掉，再分词。
* 只靠分词后的 Set 过滤不够：「然后所以」会被切成 bigram「后所」，
* 「那个事」会切出「个事」——这些跨词边界的新组合不在停用词表里，会漏网。
* 长词优先，避免「那个事」先被「那个」切一半、留下「事」再被当成实词。
*/
function stripStopwordSubstrings(text) {
  let s = String(text || '')
  const words = [...QUERY_STOPWORDS].sort((a, b) => b.length - a.length)
  for (const w of words) {
    if (w && s.includes(w)) s = s.split(w).join(' ')
  }
  return s
}

function expandTokens(query) {
  const cleaned = stripRelativeWords(stripDateTokens(query))
  const src = cleaned || String(query ?? '')
  // 虚词整词先抹掉：剩下空就短路，不必进分词
  const stripped = stripStopwordSubstrings(src).trim()
  if (!stripped) return { tokens: [], base: [], extra: [], alias: new Set(), empty: true }
  const base = tokenize(stripped)
  const aliases = readAliases()
  const alias = new Set()
  const extra = []
  const add = (list) => {
    for (const v of Array.isArray(list) ? list : []) {
      for (const t of tokenize(String(v))) {
        if (base.includes(t) || alias.has(t)) continue
        alias.add(t)
        extra.push(t)
      }
    }
  }
  const norm = String(src).trim().toLowerCase()
  if (aliases[norm]) add(aliases[norm])
  for (const t of base) if (aliases[t]) add(aliases[t])
  // 实体关系扩展：查询提到某个实体时，把它的一跳关系对象也加进召回（低权重）。
  const ents = readEntities()
  if (ents.length) {
    for (const ent of ents) {
      const names = [ent.name, ...(ent.aliases || [])].map((x) => String(x).toLowerCase())
      if (!names.some((n) => n && norm.includes(n))) continue
      const first = []
      for (const rel of ent.relations || []) {
        const target = ents.find((e) => e.name === rel.target)
        if (!target) continue
        add([target.name, ...(target.aliases || [])])
        first.push(target)
      }
      // 二跳：关系对象的关系对象，权重同样走别名通道（低权重）。
      const seen2 = new Set([ent.name, ...first.map((x) => x.name)])
      for (const t1 of first) {
        for (const rel2 of t1.relations || []) {
          if (seen2.has(rel2.target)) continue
          const t2 = ents.find((e) => e.name === rel2.target)
          if (!t2) continue
          seen2.add(t2.name)
          add([t2.name, ...(t2.aliases || [])])
        }
      }
    }
  }
  const clean = (list) => list.filter((t) => !QUERY_STOPWORDS.has(t))
  const baseClean = clean(base)



  if (!baseClean.length) return { tokens: [], base: [], extra: [], alias, empty: true }
  return { tokens: [...baseClean, ...extra], base: baseClean, extra, alias, empty: false }
}

/** L3 原文存档：memory/archive/<session-id>.txt + _index.tsv（路径由 resolveStorePaths 提供）。 */

/** 按 zstd 帧切分解压（DSH 会话是多个帧追加的）。 */
function readZstdFrames(buf) {
  const magic = [0x28, 0xb5, 0x2f, 0xfd]
  const positions = []
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === magic[0] && buf[i + 1] === magic[1] && buf[i + 2] === magic[2] && buf[i + 3] === magic[3]) positions.push(i)
  }
  let out = ''
  for (let k = 0; k < positions.length; k++) {
    const start = positions[k]
    const end = k + 1 < positions.length ? positions[k + 1] : buf.length
    try { out += zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8') } catch { /* 跳过坏帧 */ }
  }
  return out
}

/** 把 DSH 会话事件流转成 archive 文本：只保留用户消息与助手文本。 */
function sessionToText(id, buf) {
  const events = readZstdFrames(buf).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  let title = ''
  let updated = 0
  const msgs = []
  for (const ev of events) {
    if (ev.type === 'session' && ev.createdAt) updated = Math.max(updated, ev.createdAt)
    if (ev.type === 'session/title' && ev.data && ev.data.title) title = String(ev.data.title)
    if (ev.time) updated = Math.max(updated, ev.time)
    if (ev.type === 'user/message' && ev.data && ev.data.source && ev.data.source.kind === 'user') {
      const text = (ev.data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim()
      if (text) msgs.push({ who: '用戶', ts: ev.time, text })
    }
    if (ev.type === 'assistant/message' && ev.data && ev.data.message) {
      const text = (ev.data.message.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim()
      if (text) msgs.push({ who: '助手', ts: ev.time, text })
    }
  }
  if (!msgs.length) return null
  const iso = (t) => new Date(t || Date.now()).toISOString()
  let out = '# ' + (title || id) + ' (' + id + ')\n\n'
  msgs.forEach((m, i) => {
    out += '## 【' + m.who + '】 #' + (i + 1) + ' ' + iso(m.ts) + '\n' + m.text + '\n\n'
  })
  return { title: title || id, text: out, messages: msgs.length, updated: iso(updated) }
}

/** 扫描 sessions 目录，增量同步到 archive；源会话被删则同步删除。 */
function syncSessions(force) {
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true })
  let manifest = {}
  try { manifest = JSON.parse(fs.readFileSync(SYNC_MANIFEST, 'utf8')) } catch { manifest = {} }
  const next = {}
  let synced = 0
  let skipped = 0
  const sources = new Map()
  let scanIncomplete = false
  const walk = (dir) => {
    let names = []
    try { names = fs.readdirSync(dir, { withFileTypes: true }) } catch (err) {
      if (dir !== SESSIONS_DIR || err.code !== 'ENOENT') {
        scanIncomplete = true
        log('sync: cannot scan ' + dir + ': ' + err.message)
      }
      return
    }
    for (const ent of names) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.name === 'session.v4.jsonl.zstd') sources.set(path.basename(dir).replace(/^session-/, ''), p)
    }
  }
  walk(SESSIONS_DIR)
  // 保护：一个源文件都没找到、但 manifest 里有记录，说明 sessions 目录指错了
  // （例如 setHome 传了 store 根而不是 DSH 根）。这时按「全部已删除」处理会
  // 把整个 archive 清空——宁可跳过，也不能误删。
  if (scanIncomplete || (sources.size === 0 && Object.keys(manifest).length > 0)) {
    log('sync aborted: 会话目录扫描不完整或为空，保留原归档')
    return { synced: 0, skipped: 0, removed: 0, total: 0, aborted: true }
  }
  if (sources.size && typeof zlib.zstdDecompressSync !== 'function') {
    const reason = '当前 Node.js 缺少 zstd 解压支持，无法同步 DSH 会话。'
    log(reason)
    return { synced: 0, skipped: 0, removed: 0, total: sources.size, aborted: true, reason }
  }
  for (const [id, file] of sources) {
    try {
      const st = fs.statSync(file)
      const prev = manifest[id]
      if (!force && prev && prev.mtime === st.mtimeMs && fs.existsSync(path.join(ARCHIVE_DIR, id + '.txt'))) { next[id] = prev; skipped += 1; continue }
      const doc = sessionToText(id, fs.readFileSync(file))
      if (!doc) { next[id] = { file, mtime: st.mtimeMs, updated: new Date().toISOString() }; continue }
      atomicWrite(path.join(ARCHIVE_DIR, id + '.txt'), doc.text)
      next[id] = { file, mtime: st.mtimeMs, title: doc.title, updated: doc.updated, messages: doc.messages, chars: doc.text.length }
      synced += 1
    } catch (err) {
      if (manifest[id]) next[id] = manifest[id]
      log('sync skip ' + id + ': ' + String(err && err.message))
    }
  }
  // 用户已删除的会话：源文件消失 → 从 archive 删除
  const removedIds = []
  for (const [id, prev] of Object.entries(manifest)) {
    if (sources.has(id)) continue
    // Old imports may already have installed a different device's manifest.
    // Only a record pointing into this local source tree is a deletion baseline.
    const file = archivePath(id)
    if (!file || typeof prev?.file !== 'string' || !path.isAbsolute(prev.file)
      || !isDescendant(path.resolve(SESSIONS_DIR), prev.file)) continue
    fs.rmSync(file, { force: true })
    removedIds.push(id)
  }
  // 重建 index：旧导出行 + 同步行
  const rows = new Map()
  try {
    for (const line of fs.readFileSync(path.join(ARCHIVE_DIR, '_index.tsv'), 'utf8').split('\n').filter(Boolean)) {
      const parts = line.split('\t')
      if (parts[0]) rows.set(parts[0], line)
    }
  } catch { /* 无索引 */ }
  for (const [id, meta] of Object.entries(next)) {
    // 空会话（sessionToText 返回 null）不写文件，也不能进索引——否则索引里永远
    // 留着一批读不出正文的行，每次检索都要为它们空跑一次 IO。
    if (!meta.chars && !meta.messages) {
      rows.delete(id)
      continue
    }
    rows.set(id, [id, meta.messages || 0, meta.chars || 0, meta.updated || '', meta.title || id].join('\t'))
  }
  // 已删除的会话：manifest 里有、源文件已消失 → 索引行也要删。
  // 原条件多写了一个 !rows.has(id)，而第 1 步已把旧索引全部放进 rows，
  // 这个条件恒为 false，删除永不执行——文件删了、索引留着，越积越多孤儿行。
  for (const id of removedIds) rows.delete(id)
  atomicWrite(path.join(ARCHIVE_DIR, '_index.tsv'), [...rows.values()].join('\n') + '\n')
  atomicWrite(SYNC_MANIFEST, JSON.stringify(next, null, 1))
  DOC_CACHE.clear()
  DF_CACHE.df.clear()
  DF_CACHE.at = 0
  // 同步后重建单字位图：文档集合变了，粗筛索引必须跟着更新
  let unigram = { rebuilt: false }
  try {
    unigram = rebuildUnigram(false)
  } catch (err) {
    log('unigram rebuild failed: ' + String(err && err.message))
  }
  return { synced, skipped, removed: removedIds.length, total: sources.size, unigram }
}

function readArchiveIndex() {
  try {
    return fs.readFileSync(path.join(ARCHIVE_DIR, '_index.tsv'), 'utf8')
      .split('\n').filter(Boolean).map((line) => {
        const parts = line.split('\t')
        const [id, count, chars, updated, ...rest] = parts
        return { id, count: Number(count), chars: Number(chars), updated, title: rest.join('\t') }
      })
  } catch {
    return []
  }
}

function archivePath(id) {
  if (!/^[a-f0-9-]{8,64}$/i.test(id)) return null
  return path.join(ARCHIVE_DIR, id + '.txt')
}

const DOC_CACHE = new Map()

// ── 单字位图索引（archive 粗筛） ─────────────────────────────
// 为什么不建 bigram 倒排：中文 bigram 每篇约 6000 个，424 篇就是 250 万条，
// 索引 21MB，比原文 8.6MB 还大。单字只有 5000 个左右，每篇占 1 bit：
// 5135 字 × 53 字节 ≈ 266KB，且「有『检索』必有『检』和『索』」——零假阴性。
const UNIGRAM_PATH = () => path.join(ARCHIVE_DIR, '_unigram.json')
const UNIGRAM_RE = /[\u4e00-\u9fa5a-zA-Z0-9]/
let UNIGRAM = null // { ids: string[], bits: Map<char, Uint8Array> }

/** 从 id 列表和文档正文构建位图；每个字占 ceil(n/8) 字节。 */
function buildUnigram(ids, texts) {
  const nBytes = Math.ceil(ids.length / 8)
  const bits = new Map()
  for (let i = 0; i < texts.length; i++) {
    // Set 去重：每篇每个字只置一次位
    for (const ch of new Set(texts[i].toLowerCase())) {
      if (!UNIGRAM_RE.test(ch)) continue
      let bm = bits.get(ch)
      if (!bm) {
        bm = new Uint8Array(nBytes)
        bits.set(ch, bm)
      }
      bm[i >> 3] |= 1 << (i & 7)
    }
  }
  return { ids, bits }
}

function saveUnigram(idx) {
  // sig 必须一起落盘：只 set 不 save 的话，下次 load 回来 sig 是空的，
  // 指纹比对永远失效，每次同步都会把几百 KB 的位图重写一遍。
  const obj = { ids: idx.ids, sig: idx.sig || '', bits: {} }
  for (const [ch, bm] of idx.bits) obj.bits[ch] = Buffer.from(bm).toString('base64')
  atomicWrite(UNIGRAM_PATH(), JSON.stringify(obj))
}

function loadUnigram() {
  if (UNIGRAM) return UNIGRAM
  try {
    const obj = JSON.parse(fs.readFileSync(UNIGRAM_PATH(), 'utf8'))
    const bits = new Map()
    // Older on-disk indexes used separate bitmaps for upper/lowercase letters.
    for (const [ch, b64] of Object.entries(obj.bits || {})) {
      const key = ch.toLowerCase()
      const bm = Buffer.from(b64, 'base64')
      const existing = bits.get(key)
      if (!existing) bits.set(key, new Uint8Array(bm))
      else for (let i = 0; i < bm.length; i++) existing[i] |= bm[i]
    }
    UNIGRAM = { ids: obj.ids || [], bits, sig: obj.sig || '' }
    return UNIGRAM
  } catch {
    return null
  }
}

/**
 * 用单字位图筛出「可能包含整词」的文档 id。
 * 任何一字无位图 → 直接空（该字在库里从未出现，整词必然不存在）。
 * 返回 null 表示没有可用索引，调用方应退回全量扫描。
 */
function unigramMatch(word) {
  const idx = loadUnigram()
  if (!idx || !idx.ids.length) return null
  const chars = [...String(word || '').toLowerCase()].filter((c) => UNIGRAM_RE.test(c))
  if (!chars.length) return null
  let acc = null
  for (const c of chars) {
    const bm = idx.bits.get(c)
    if (!bm) return []
    if (!acc) {
      acc = bm.slice()
      continue
    }
    for (let k = 0; k < acc.length; k++) acc[k] &= bm[k]
  }
  const out = []
  for (let i = 0; i < idx.ids.length; i++) if (acc[i >> 3] & (1 << (i & 7))) out.push(idx.ids[i])
  return out
}

/** 同步时重建位图；只有文档集合或内容变化才写盘。 */
function rebuildUnigram(force) {
  let docs = []
  try {
    docs = readArchiveIndex()
      .map((it) => ({ id: it.id, text: readArchiveText(it.id) || '' }))
      .filter((d) => d.text)
  } catch {
    return { rebuilt: false }
  }
  if (!docs.length) return { rebuilt: false }
  const ids = docs.map((d) => d.id)
  const cur = loadUnigram()
  const sig = docs.map(d => d.id + ':' + crypto.createHash('sha256').update(d.text).digest('hex')).join(',')
  const oldSig = cur && cur.sig
  if (!force && cur && oldSig === sig) return { rebuilt: false }
  const built = buildUnigram(ids, docs.map((d) => d.text))
  built.sig = sig
  UNIGRAM = built
  saveUnigram(built)
  log('unigram rebuilt: ' + ids.length + ' docs, ' + built.bits.size + ' chars')
  return { rebuilt: true, docs: ids.length, chars: built.bits.size }
}

const DF_CACHE = { at: 0, df: new Map() }
/** 文档频率缓存：5 分钟内同一 token 不重复扫全库。 */
function dfFor(token, docs) {
  if (Date.now() - DF_CACHE.at > 300000) { DF_CACHE.df.clear(); DF_CACHE.at = Date.now() }
  const hit = DF_CACHE.df.get(token)
  if (hit !== undefined) return hit
  let df = 0
  for (const d of docs) if (d.lower.includes(token)) df += 1
  DF_CACHE.df.set(token, df)
  return df
}

function readArchiveText(id) {
  const p = archivePath(id)
  if (!p) return null
  try {
    const cached = DOC_CACHE.get(id)
    if (cached && Date.now() - cached.cachedAt < 300000) return cached.text
    const st = fs.statSync(p)
    if (cached && cached.mtime === st.mtimeMs) {
      cached.cachedAt = Date.now()
      return cached.text
    }
    const text = fs.readFileSync(p, 'utf8')
    DOC_CACHE.set(id, { mtime: st.mtimeMs, cachedAt: Date.now(), text, lower: text.toLowerCase(), msgs: parseMessageMarks(text) })
    return text
  } catch { return null }
}

/** 带缓存的存档读取：同时给出小写正文与消息标记。 */
function readArchiveDoc(id) {
  const p = archivePath(id)
  if (!p) return null
  try {
    const cached = DOC_CACHE.get(id)
    if (cached && Date.now() - cached.cachedAt < 300000) return cached
    const st = fs.statSync(p)
    if (cached && cached.mtime === st.mtimeMs) {
      cached.cachedAt = Date.now()
      return cached
    }
    const text = fs.readFileSync(p, 'utf8')
    const doc = { mtime: st.mtimeMs, cachedAt: Date.now(), text, lower: text.toLowerCase(), msgs: parseMessageMarks(text) }
    DOC_CACHE.set(id, doc)
    return doc
  } catch { return null }
}

/** 解析存档里的消息标记：## 【用戶】 #97 2026-11-15T14:33:02.641Z */
function parseMessageMarks(text) {
  const out = []
  const re = /^## 【(用戶|助手)】 #(\d+) ([0-9T:.\-Z]+)/gm
  let m
  while ((m = re.exec(text))) out.push({ start: m.index, no: Number(m[2]), who: m[1], ts: m[3] })
  return out
}

/** 取第 idx 条消息的正文片段（含消息头）；anchorPos 给出时，窗口以命中点为中心。 */
function messageSlice(text, marks, idx, maxLen = 320, anchorPos = null) {
  if (!marks || idx < 0 || idx >= marks.length) return null
  const start = marks[idx].start
  const end = idx + 1 < marks.length ? marks[idx + 1].start : text.length
  const raw = text.slice(start, end).replace(/\s+$/, '')
  if (anchorPos == null || anchorPos <= start || anchorPos >= end) return raw.slice(0, maxLen)
  const headEnd = raw.indexOf('\n')
  const head = headEnd > 0 ? raw.slice(0, headEnd + 1) : ''
  const body = raw.slice(head.length)
  const rel = anchorPos - start - head.length
  const half = Math.floor(maxLen / 2)
  let ws = Math.max(0, rel - half)
  let we = Math.min(body.length, ws + maxLen)
  ws = Math.max(0, we - maxLen)
  return head + (ws > 0 ? '…' : '') + body.slice(ws, we) + (we < body.length ? '…' : '')
}

/** 本地日期字符串（YYYY-MM-DD），按本地时区加减天数。 */
function localDateISO(offsetDays = 0) {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

function addDays(iso, n) {
  const d = new Date(String(iso).slice(0, 10) + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** 会话内按消息算覆盖率，取最佳消息（用于压掉整篇标题碰瓷）。 */
function bestMessageHit(text, marks, tokens, idf, inDateRange) {
  const list = []
  for (let i = 0; i < marks.length; i++) {
    if (inDateRange && !inDateRange(marks[i].ts)) continue
    const start = marks[i].start
    const end = i + 1 < marks.length ? marks[i + 1].start : text.length
    const c = coverage(tokens, idf, text.slice(start, end).toLowerCase())
    if (c > 0) list.push({ idx: i, c })
  }
  list.sort((a, b) => b.c - a.c)
  const top = list.slice(0, 3)
  return { c: top.length ? top[0].c : 0, idx: top.length ? top[0].idx : -1, list: top }
}

/** 二分找 pos 所属的消息块。 */
function messageAt(marks, pos) {
  let lo = 0, hi = marks.length - 1, ans = null
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (marks[mid].start <= pos) { ans = marks[mid]; lo = mid + 1 } else hi = mid - 1
  }
  return ans
}

/** 实体/关系表：memory/entities.json（只读附加文件，删掉即回退）。 */
function readEntities() {
  try {
    const raw = JSON.parse(fs.readFileSync(ENTITIES_PATH, 'utf8'))
    return Array.isArray(raw) ? raw : []
  } catch {
    return []
  }
}

/** 2-gram Jaccard 相似度，用于写前去重与整理草稿。 */
function bigramSet(s) {
  const t = String(s || '').toLowerCase().replace(/\s+/g, '')
  const out = new Set()
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2))
  return out
}
function similarity(a, b) {
  const A = bigramSet(a), B = bigramSet(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  return inter / (A.size + B.size - inter)
}

/** 生成 L1/条目整理草稿（只写草稿，不自动改）。 */
let priorScan, scanHome
function pendingRefresh(card) {
  return card.status==='review' && card.metadata.auto_refresh_pending==='true' && card.metadata.auto_refresh_failed!=='true'
}

function retryCard(id, pendingOnly) {
  let revision
  try {
    withEntriesLock(()=>{
      const view=visibleStore(), card=view.allTopics.find(c=>c.id===id)
      if (!card || card.metadata.auto_refresh_failed==='true' || !autoEnabled()) return
      const pending=pendingRefresh(card)
      if (!pending && (pendingOnly || !activeCard(card) ||
          (!view.drifted.has(id) && card.sources.every(ref=>ref.claims)))) return
      revision=card.revision
      if (card.source_error) throw Error(card.source_error)
      const facts=new Map(currentFacts(view).map(e=>[e.id,e]))
      const ids=new Set(card.sources.map(s=>s.id))
      if (pending) {
        const pendingIds=JSON.parse(card.metadata.auto_refresh_ids || '[]')
        if (!Array.isArray(pendingIds)) throw Error('Invalid pending source IDs')
        for (const key of pendingIds) ids.add(key)
      }
      const rows=[...ids].map(key=>facts.get(key)).filter(e=>e && e.scope===card.scope &&
        (e.project || '')===card.project && (!view.owners.has(e.id) || view.owners.get(e.id).id===id))
      publishAutoCard(card,rows)
    })
  } catch (error) {
    // The failed transaction has unwound. Record the attempt in a new transaction.
    if (revision===undefined) throw error
    withEntriesLock(()=>{
      const v=visibleStore(), card=v.allTopics.find(c=>c.id===id)
      if (!card || card.revision!==revision) return
      const count=(Number(card.metadata.refresh_failures) || 0)+1
      const patch={status:'review',revision:revision+1,auto_refresh_pending:'true',
        refresh_failures:count,refresh_error:String(error.message).slice(0,300),refresh_at:new Date().toISOString()}
      if (count>=3) {
        let pendingIds=[]
        try { const ids=JSON.parse(card.metadata.auto_refresh_ids || '[]'); if (Array.isArray(ids)) pendingIds=ids } catch {}
        const released=new Set([...card.sources.map(s=>s.id),...pendingIds])
        const projections=v.allEntries.filter(e=>e.superseded_by===id)
        for (const e of projections) released.add(e.id)
        const history=[...card.source_history,...card.sources.map(ref=>({...ref,reason:'refresh failed'}))]
        Object.assign(patch,{auto_refresh_pending:'false',auto_refresh_failed:'true',refresh_failures:0,
          sources:'[]',source_history:JSON.stringify(history),auto_refresh_ids:'[]',
          auto_blocked_sources:JSON.stringify(v.allEntries.filter(e=>released.has(e.id)).map(e=>[e.id,fingerprint(e)]))})
        if (card.source_error) patch.auto_failed_metadata=JSON.stringify([card.metadata.sources,card.metadata.source_history])
        if (projections.length) rewriteEntries(projections.map(e=>({id:e.id,superseded_by:''})),false,true)
      }
      patchMetaLocked(id,patch)
    })
  }
}

function scanInput() {
  const v=visibleStore()
  for (const card of v.allTopics) {
    if (card.metadata.auto_refresh_failed==='true') continue
    try {
      if (autoEnabled() && (pendingRefresh(card) || (activeCard(card) &&
          (v.drifted.has(card.id) || card.sources.some(ref=>!ref.claims))))) retryCard(card.id,false)
      else if (v.drifted.has(card.id) && !card.source_error) relations.details(card.id)
    } catch (err) { log('maintenance card refresh:',card.id,err.message) }
  }
  return visibleStore().entries.map(({ id,text }) => ({id,text}))
}
function publishDraft(entries, scan) {
  const byId = new Map(entries.map(e => [e.id,e]))
  const dup = scan.pairs.map(([a,b,sim]) => ({a:byId.get(a),b:byId.get(b),sim:Math.round(sim*100)/100}))
  const now = Date.now()
  const stale = entries.filter((e) => {
    const created = Date.parse(e.created_at || '')
    const ref = Date.parse(e.last_ref_at || '')
    return Number.isFinite(created) && now - created > 90 * 86400000 && (!Number.isFinite(ref) || now - ref > 90 * 86400000)
  })
  const l1 = readL1()
  const lines = []
  lines.push('# 记忆整理草稿')
  lines.push('')
  lines.push('生成时间：' + new Date().toISOString())
  lines.push('条目数：' + entries.length + '；L1 字符数：' + l1.length)
  lines.push('')
  lines.push('## 近似重复（≥0.7）')
  if (!dup.length) lines.push('（无）')
  for (const d of dup.slice(0, 30)) lines.push('- ' + d.sim + '｜' + d.a.id + ' ↔ ' + d.b.id + '｜' + d.a.text.slice(0, 40) + ' / ' + d.b.text.slice(0, 40))
  lines.push('')
  lines.push('## 90 天未被引用（候选修剪，不自动删）')
  if (!stale.length) lines.push('（无）')
  for (const e of stale.slice(0, 30)) lines.push('- ' + e.id + '｜' + (e.created_at || '').slice(0, 10) + '｜' + e.text.slice(0, 50))
  lines.push('')
  lines.push('## L1 建议')
  lines.push(l1.length > 1200 ? '- L1 已超过 1200 字，建议压缩到 400–800。' : '- L1 长度正常。')
  atomicWrite(path.join(DIR, 'consolidation-draft.md'), lines.join('\n'))
}

/** 从最近会话里按规则抽“用户明确表达”的候选（只写草稿）。 */
function writeExtractionCandidates() {
  const cutoff = Date.now() - 3 * 86400000
  const entries = visibleStore().entries
  const existing = entries.map((e) => e.text)
  const picks = []
  for (const it of readArchiveIndex()) {
    const updated = Date.parse(it.updated || '')
    if (!Number.isFinite(updated) || updated < cutoff) continue
    const doc = readArchiveDoc(it.id)
    if (!doc) continue
    for (const m of doc.msgs) {
      if (m.who !== '用戶') continue
      const start = m.start
      const end = doc.text.indexOf('\n## ', start + 3) > 0 ? doc.text.indexOf('\n## ', start + 3) : doc.text.length
      const block = doc.text.slice(start, end)
      const body = block.split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim()
      if (body.length < 10 || body.length > 120) continue
      if (!/记住|以后都|不要再|我决定|我习惯|我不喜欢|我喜欢|我说过/.test(body)) continue
      if (existing.some((t) => similarity(t, body) >= 0.6)) continue
      picks.push({ id: it.id, no: m.no, ts: m.ts, text: body.slice(0, 100) })
      if (picks.length >= 20) break
    }
    if (picks.length >= 20) break
  }
  // 回写候选：最近 2 天里信息量较高、但没被规则命中的用户句子。
  const recent = []
  const cutoff2 = Date.now() - 2 * 86400000
  for (const it of readArchiveIndex()) {
    const updated = Date.parse(it.updated || '')
    if (!Number.isFinite(updated) || updated < cutoff2) continue
    const doc = readArchiveDoc(it.id)
    if (!doc) continue
    for (const m of doc.msgs) {
      if (m.who !== '用戶') continue
      const start = m.start
      const end = doc.text.indexOf('\n## ', start + 3) > 0 ? doc.text.indexOf('\n## ', start + 3) : doc.text.length
      const body = doc.text.slice(start, end).split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim()
      if (body.length < 30 || body.length > 120) continue
      if (!/我|我的/.test(body) || /[？?]/.test(body)) continue
      if (existing.some((t) => similarity(t, body) >= 0.6)) continue
      recent.push({ id: it.id, no: m.no, ts: m.ts, text: body.slice(0, 110) })
      if (recent.length >= 10) break
    }
    if (recent.length >= 10) break
  }
  const lines = ['# 记忆提取候选（规则草稿）', '', '生成时间：' + new Date().toISOString(), '']
  lines.push('## 明确偏好/决定')
  if (!picks.length) lines.push('（最近 3 天没有可抽的候选）')
  for (const p of picks) lines.push('- [' + p.ts + '] ' + p.text + '\n  - 来源：' + p.id + ' #' + p.no)
  lines.push('')
  lines.push('## 高信息量句子（回写候选，需人工确认）')
  if (!recent.length) lines.push('（无）')
  for (const p of recent) lines.push('- [' + p.ts + '] ' + p.text + '\n  - 来源：' + p.id + ' #' + p.no)
  atomicWrite(path.join(DIR, 'extraction-candidates.md'), lines.join('\n'))
}

/** 自动快照：代码 + 记忆数据，保留最近 10 份 auto。 */
function snapshotStore(label) {
  try {
    const backups = path.join(DIR, 'backups')
    fs.mkdirSync(backups, { recursive: true })
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const dir = path.join(backups, ts + '-' + label)
    fs.mkdirSync(path.join(dir, 'topics'), { recursive: true })
    const cp = (src, dst) => { try { fs.copyFileSync(src, dst) } catch { /* 缺文件跳过 */ } }
    cp(path.join(PLUGIN_DIR, 'index.js'), path.join(dir, 'index.js'))
    cp(L1_PATH, path.join(dir, 'l1.md'))
    cp(ENTRIES_PATH, path.join(dir, 'memories.jsonl'))
    cp(path.join(DIR, 'aliases.json'), path.join(dir, 'aliases.json'))
    cp(path.join(DIR, 'entities.json'), path.join(dir, 'entities.json'))
    let topics = 0
    for (const f of fs.readdirSync(TOPICS_DIR)) if (f.endsWith('.md')) { cp(path.join(TOPICS_DIR, f), path.join(dir, 'topics', f)); topics += 1 }
    atomicWrite(path.join(dir, 'MANIFEST'), 'auto snapshot ' + new Date().toISOString() + '\ntopics=' + topics + '\n')
    const autos = fs.readdirSync(backups).filter((n) => /-auto$/.test(n)).sort()
    for (const old of autos.slice(0, Math.max(0, autos.length - 10))) fs.rmSync(path.join(backups, old), { recursive: true, force: true })
    log('auto snapshot: ' + dir)
  } catch (err) {
    log('auto snapshot failed: ' + String(err && err.message))
  }
}

let lastMaint = 0
/**
 * 把超过 N 天的 journal 条目从主索引移到 archive/。
 * 不是物理删除：正文文件和条目都保留，主索引只留活跃窗口，查询不受老账干扰。
 * 只移动能解析成结构的行，其余原样保留——解析失败绝不丢数据。
 */
const JOURNAL_ARCHIVE_DAYS = 60

function archiveOldJournal(days = JOURNAL_ARCHIVE_DAYS) {
  let raw
  try {
    raw = fs.readFileSync(JOURNAL_INDEX, 'utf8')
  } catch {
    return { archived: 0 }
  }
  const cutoff = Date.now() - days * 86400000
  const keep = []
  const move = []
  for (const line of raw.split('\n')) {
    const row = parseJournalLine(line)
    if (!row) {
      keep.push(line)
      continue
    }
    if (row.ts < cutoff) move.push(line)
    else keep.push(line)
  }
  if (!move.length) return { archived: 0 }

  const archiveDir = path.join(JOURNAL_DIR, 'archive')
  const archiveIndex = path.join(archiveDir, 'index.md')
  fs.mkdirSync(archiveDir, { recursive: true })

  // 先把要移走的内容追加进归档索引，再重写主索引——顺序反过来的话中途失败会丢行。
  let existing = ''
  try {
    existing = fs.readFileSync(archiveIndex, 'utf8')
  } catch {
    existing = '# Journal 归档（超过 ' + days + ' 天）\n\n'
  }
  const prefix = existing === '' || existing.endsWith('\n') ? '' : '\n'
  fs.appendFileSync(archiveIndex, prefix + move.join('\n') + '\n')

  // 重写前留一份快照，出问题能回滚
  try {
    fs.copyFileSync(JOURNAL_INDEX, JOURNAL_INDEX + '.bak-' + new Date().toISOString().slice(0, 10))
  } catch {
    /* 备份失败不阻塞归档，但已记日志 */
  }
  atomicWrite(JOURNAL_INDEX, keep.join('\n'))
  journalCache.rows = null
  journalCache.key = ''
  log('journal archive: moved ' + move.length + ' entries older than ' + days + 'd')
  return { archived: move.length }
}

function runMaintenance(force, background = false) {
  const now = Date.now()
  if (!force && now - lastMaint < 6 * 3600 * 1000) return
  lastMaint = now
  try {
    syncSessions(false)
    snapshotStore('auto')
    writeStats()
    const home = DIR
    const entries = scanInput()
    const previous = scanHome === home ? priorScan : undefined
    function publish(scan) {
      if (home !== DIR) return
      return withEntriesLock(() => {
        const latest = visibleStore().entries
        if (latest.length !== entries.length || latest.some((e,i) => e.id !== entries[i].id || e.text !== entries[i].text)) return { stale:true }
        publishDraft(latest,scan)
        const organized = autoEnabled() ? organizeFacts(scan) : {}
        priorScan = scan
        scanHome = home
        return { metrics:scan.metrics, pairs:scan.pairs, ...organized }
      })
    }
    writeExtractionCandidates()
    if (!background) return publish(scanPairs(entries,previous))
    const worker = new Worker(new URL('./maintenance.js',import.meta.url), { workerData:{task:'scanPairs',entries,previous} })
    return new Promise(resolve => {
      worker.once('message', scan => {
        try {
          const result = publish(scan)
          resolve((result?.stale || result?.pending) && DIR === home ? runMaintenance(true,true) : result)
        } catch (err) { log('maintenance:',err.message); resolve({error:err.message}) }
      })
      worker.once('error', err => { log('maintenance:',err.message); resolve({error:err.message}) })
    })
    // journal 归档不自动跑：会改索引文件，留给人手动触发（archiveOldJournal(60)）。
    log('maintenance: drafts written')
  } catch (err) {
    log('maintenance failed:', String(err && err.message))
  }
}

function auditLog(tool, args) {
  try {
    const line = new Date().toISOString() + '\t' + tool + '\t' + JSON.stringify(args || {}).slice(0, 300) + '\n'
    fs.appendFileSync(path.join(DIR, 'audit.log'), line, 'utf8')
  } catch { /* 审计失败不影响主流程 */ }
}

function growthLog(kind, id, text) {
  try {
    fs.appendFileSync(path.join(DIR, 'growth.log'), new Date().toISOString() + '\t' + kind + '\t' + id + '\t' + String(text || '').slice(0, 80) + '\n', 'utf8')
  } catch { /* 忽略 */ }
}

function writeStats() {
  try {
    const view = visibleStore(), entries = view.allEntries, topics = view.allTopics
    const byScope = {}
    for (const e of entries) byScope[e.scope || '未标'] = (byScope[e.scope || '未标'] || 0) + 1
    const recent = entries.filter((e) => Date.parse(e.created_at || '') > Date.now() - 7 * 86400000).length
    const refs = entries.reduce((a, e) => a + (Number(e.refs) || 0), 0)
    atomicWrite(path.join(DIR, 'stats.json'), JSON.stringify({ generated: new Date().toISOString(), entries: entries.length, topics: topics.length, visible_entries:view.entries.length, visible_topics:view.topics.length, byScope, recent7d: recent, refs }, null, 2))
  } catch { /* 忽略 */ }
}

const IMPORTANCE_WEIGHT = { P0: 1.0, P1: 0.8, P2: 0.5, P3: 0.3 }







const MIN_COVERAGE = 0.34
const RELATIVE_CUTOFF = 0.6

/** 用 IDF 给 token 加权：常见字（今天/用户）轻，稀有词（母机/半页）重。 */
function makeIdf(tokens, entries, topics, alias) {
  const N = entries.length + topics.length
  const idf = new Map()
  for (const t of tokens) {
    let df = 0
    for (const e of entries) if (((e.text ?? '') + ' ' + (e.kind ?? '') + ' ' + (e.scope ?? '')).toLowerCase().includes(t)) df += 1
    for (const tp of topics) if ((String(tp.body) + ' ' + String(tp.title)).toLowerCase().includes(t)) df += 1





    const base = df === 0 ? 0.7 : Math.log((N + 1) / (df + 0.5)) + 0.5
    idf.set(t, base * (alias && alias.has(t) ? ALIAS_WEIGHT : 1))
  }
  return idf
}


function coverage(tokens, idf, haystack) {
  if (!tokens.length) return 0
  const text = String(haystack ?? '').toLowerCase()
  let hit = 0
  let all = 0
  for (const t of tokens) {
    const w = idf.get(t) ?? 0.5
    all += w
    if (text.includes(t)) hit += w
  }
  return all ? hit / all : 0
}

/**
 * 原词 + 同义扩展的覆盖率：扩展词走 OR 通道，不稀释原词覆盖率。
 * 原词满命中时仍是 1.00；只有同义词命中时按 ALIAS_WEIGHT 打折。
 * 之前把扩展 token 直接并进分母，查「书店 雨夜 吻」时被「旧书/便签」拉低到 0.889。
 */
function combinedCoverage(tokens, extra, idf, haystack) {
  const baseC = coverage(tokens, idf, haystack)
  if (!extra || !extra.length) return baseC
  return Math.max(baseC, coverage(extra, idf, haystack) * ALIAS_WEIGHT)
}

function pad2(n) { return String(n).padStart(2, '0') }
const PERIODS = [
  ['凌晨', '00:00:00', '05:59:59'],
  ['清晨', '05:00:00', '08:59:59'],
  ['上午', '06:00:00', '11:59:59'],
  ['中午', '11:00:00', '13:59:59'],
  ['下午', '12:00:00', '17:59:59'],
  ['傍晚', '17:00:00', '19:59:59'],
  ['晚上', '18:00:00', '23:59:59'],
  ['夜里', '20:00:00', '23:59:59'],
  ['深夜', '22:00:00', '23:59:59'],
]
function dayRange(y, mo, d, period) {
  const iso = y + '-' + pad2(mo) + '-' + pad2(d)
  const hit = period ? PERIODS.find((p) => p[0] === period) : null
  return hit
    ? { from: iso + 'T' + hit[1], to: iso + 'T' + hit[2], label: iso + ' ' + period }
    : { from: iso + 'T00:00:00', to: iso + 'T23:59:59', label: iso }
}
function monthRange(y, mo) {
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate()
  return { from: y + '-' + pad2(mo) + '-01', to: y + '-' + pad2(mo) + '-' + pad2(last), label: y + '-' + pad2(mo) }
}
/** 从查询里抽日期范围：2026-04-23 / 2026-04 / 2026年4月23日 / 4月23日。 */
function parseDateRange(query) {
  const s = String(query || '')
  const period = PERIODS.map((p) => p[0]).find((p) => s.includes(p)) || null
  let m = s.match(/(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (m) return dayRange(Number(m[1]), Number(m[2]), Number(m[3]), period)
  m = s.match(/(20\d{2})[-/.](\d{1,2})(?![-/.]\d)/)
  if (m) return monthRange(Number(m[1]), Number(m[2]))
  m = s.match(/(20\d{2})年(\d{1,2})月(\d{1,2})日/)
  if (m) return dayRange(Number(m[1]), Number(m[2]), Number(m[3]), period)
  m = s.match(/(20\d{2})年(\d{1,2})月/)
  if (m) return monthRange(Number(m[1]), Number(m[2]))
  m = s.match(/(\d{1,2})月(\d{1,2})日/)
  if (m) return dayRange(new Date().getFullYear(), Number(m[1]), Number(m[2]), period)
  return null
}

/** 把日期从「匹配词」里剔掉：日期只用于范围过滤，不参与内容打分，避免时间戳碰瓷。 */
function stripDateTokens(text) {
  return String(text || '')
    .replace(/20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}/g, ' ')
    .replace(/20\d{2}[-/.]\d{1,2}(?![-/.]\d)/g, ' ')
    .replace(/20\d{2}年\d{1,2}月(?:\d{1,2}日)?/g, ' ')
    .replace(/(?:^|\D)\d{1,2}月\d{1,2}日/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// 绝对日期词也在这里剥：它们和「之前/后来」一样没有检索意义，
// 留在 tokens 里会撞上正文含「今天」「天气」的卡（「今天天气怎么样」曾命中延伸计划/角色F卡）。
const REL_WORDS = /今天|明天|昨天|今晚|明晚|后天|前天|上次|上一次|最近一次|最新|后来|之后|后续|接着|接下来|之前|此前|那次之前|以前|第二天|次日|前几天|前阵子|最近几天|这几天/g
/** 相对时间词从匹配词里剔掉；同时解析出方向/偏好。 */
function stripRelativeWords(text) {
  return String(text || '').replace(REL_WORDS, ' ').replace(/\s+/g, ' ').trim()
}
function parseRelativeTime(query) {
  const s = String(query || '')
  const rel = {}
  if (/上次|上一次|最近一次|最新/.test(s)) rel.prefer = 'latest'
  if (/后来|之后|后续|接着|接下来/.test(s)) rel.direction = 'forward'
  else if (/之前|此前|那次之前|以前/.test(s)) rel.direction = 'backward'
  if (/前几天|前阵子|最近几天|这几天/.test(s)) rel.windowDays = 7
  if (/第二天|次日/.test(s)) rel.offsetDays = 1
  return rel
}

/** 检索配置：缺省（文件不存在）= 旧行为；retrieval.recency.enabled=true 才启用时间权重。 */
function readRetrievalConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(RETRIEVAL_PATH, 'utf8'))
    return cfg && typeof cfg === 'object' ? cfg : null
  } catch {
    return null
  }
}
function recencyEnabled(cfg) {
  return Boolean(cfg && cfg.retrieval && cfg.retrieval.recency && cfg.retrieval.recency.enabled === true)
}
/** 检索 v2 开关：缺省开启；retrieval.json 顶层或 retrieval.searchV2=false 退回 v1 打分。 */
function searchV2Enabled(cfg) {
  if (!cfg) return true
  if (cfg.searchV2 === false) return false
  if (cfg.retrieval && cfg.retrieval.searchV2 === false) return false
  return true
}

function recencyScore(entry, cfg) {
  if (!recencyEnabled(cfg)) return 1
  const kinds = cfg.retrieval.recency.kind_overrides || { plot: true, event: true }
  if (kinds[entry.kind] !== true) return 1
  // 事件时间优先取文本里的日期（记录时间常晚于事件发生日）；没有再退回 created_at。
  const evt = parseDateRange(String(entry.text || ''))
  const t = evt ? Date.parse(evt.from) : Date.parse(entry.created_at || '')
  if (!Number.isFinite(t)) return 1
  const days = (Date.now() - t) / 86400000
  if (days <= 7) return 1
  if (days <= 30) return 0.8
  if (days <= 90) return 0.5
  return 0.3
}

const KIND_WEIGHT = { event: 1.0, character: 1.0, plot: 0.8, decision: 0.9, preference: 0.9, fact: 0.75 }
/** 信息量：长文按 log 增长给加成；短条目上限低，避免一句话压过长卡。 */
function infoWeight(len) {
  const w = Math.log(1 + len) / Math.log(1 + 2000)
  return Math.min(1, Math.max(0.3, w))
}
/** 命中聚集度：命中词挤在一段里才算真命中；散落在长文各处的降权。 */
function concentration(text, tokens) {
  const lower = String(text ?? '').toLowerCase()
  const pos = []
  for (const t of tokens) {
    const i = lower.indexOf(t)
    if (i >= 0) pos.push(i)
  }
  if (pos.length < 2) return 1
  pos.sort((a, b) => a - b)
  let best = 1
  for (let i = 0; i < pos.length; i++) {
    let j = i
    while (j + 1 < pos.length && pos[j + 1] - pos[i] <= 240) j += 1
    if (j - i + 1 > best) best = j - i + 1
  }
  return best / pos.length
}

function scoreEntry(entry, tokens, idf, queryText, cfg, extra = []) {
  const text = (entry.text ?? '') + ' ' + (entry.kind ?? '') + ' ' + (entry.scope ?? '')
  const c = combinedCoverage(tokens, extra, idf, text)
  const exact = queryText.length >= 2 && text.toLowerCase().includes(queryText)
  const importance = IMPORTANCE_WEIGHT[entry.importance] ?? 0.5
  const kindW = KIND_WEIGHT[entry.kind] ?? 0.8
  const p3Penalty = entry.importance === 'P3' ? 0.65 : 1
  const info = infoWeight(String(entry.text ?? '').length)
  const conc = 0.8 + 0.2 * concentration(text, tokens)
  const rel = c * kindW * p3Penalty * info * conc
  const exactBoost = exact ? 0.5 * kindW * p3Penalty : 0
  let score
  if (recencyEnabled(cfg)) {
    const rec = recencyScore(entry, cfg)
    const refsTerm = Math.min(0.1, 0.02 * Math.log(1 + (Number(entry.refs) || 0)))
    score = 0.6 * rel + 0.25 * importance + 0.15 * rec + refsTerm + exactBoost
  } else {
    // 缺省：与旧行为完全一致（向后兼容）。
    score = rel + importance * 0.05 + exactBoost
  }
  const matches = [...tokens, ...extra].filter((t) => text.toLowerCase().includes(t)).length
  return { c, exact, score, matches }
}

function scoreTopic(topic, tokens, idf, queryText, extra = []) {
  const body = String(topic.body ?? '')
  const title = String(topic.title ?? '')
  const bodyC = combinedCoverage(tokens, extra, idf, body)
  const titleC = combinedCoverage(tokens, extra, idf, title)
  const c = bodyC * 0.75 + titleC * 0.25
  const exact = queryText.length >= 2 && (body + ' ' + title).toLowerCase().includes(queryText)
  const info = infoWeight(body.length)
  const conc = 0.8 + 0.2 * concentration(body + ' ' + title, tokens)
  const matches = [...tokens, ...extra].filter((t) => (body + ' ' + title).toLowerCase().includes(t)).length
  const detail = matches >= 3 ? Math.min(0.3, 0.05 * matches) : 0
  const score = c * info * conc + 0.05 + detail + (exact ? 0.5 : 0)
  return { c, exact, score, matches }
}

/** 先按门槛筛，再按分数排序，最后做相对截断。 */
export function rankFacts(entries, args) {
  const { base, extra, tokens } = expandTokens(args.query || '')
  if (!tokens.length) return []
  const corpus = entries.filter(e => (!e.occasion_only || args.force || temporary(args.query || '')) && (!args.scope || e.scope === args.scope) &&
    (!args.project || e.project === args.project) && (!args.route || e.routes?.includes(args.route)))
  const idf = new Map()
  const texts = corpus.map(e => [e.text,e.kind,e.scope].join(' ').toLowerCase())
  for (const term of new Set(tokens)) {
    const df = texts.reduce((n,text) => n + Number(text.includes(term)), 0)
    idf.set(term, Math.log((corpus.length + 1) / (df + 1)) + 1)
  }
  const query = (stripDateTokens(args.query) || args.query).trim().toLowerCase()
  const cfg = readRetrievalConfig()
  const hits = corpus.map(e => ({ type:'entry', e, canon:e.canon || '', layer:'正文',
    ...scoreEntry(e,base,idf,query,cfg,extra) })).filter(h => h.c > 0 || h.exact)
  hits.sort((a,b) => b.c - a.c || b.score - a.score || (a.e.id < b.e.id ? -1 : a.e.id > b.e.id ? 1 : 0))
  const cutoff = Math.max(0.28, (hits[0]?.c || 0) * RELATIVE_CUTOFF)
  const qualified = hits.filter(h => h.score >= (hits[0]?.score || 0)*0.65 && (h.exact || (h.c >= cutoff && (h.c >= MIN_COVERAGE || h.matches >= 3))))
  return qualified.length ? qualified : hits.slice(0,searchV2Enabled(cfg) ? 3 : 2)
}

function keepHits(hits) {
  // 单/双词命中要求更高；能命中 3 个以上词的，覆盖率可以放宽一点（长查询的常态）。
  const kept = hits.filter((h) => h.c >= MIN_COVERAGE || h.exact || (h.matches >= 3 && h.c >= 0.28))
  kept.sort((a, b) => b.score - a.score)
  const top = kept.length ? kept[0].c : 0
  const cut = Math.max(0.28, top * RELATIVE_CUTOFF)
  return kept.filter((h) => h.c >= cut)
}







const CANON_RANK = { 原著: 0, 原创: 0, 现实: 0, 项目: 0, 规格: 0, 解读: 1, 评论: 2, 魔改: 3, 同人: 3, 场外: 4, 待确认: 5 }
const CANON_WEIGHT = { 原著: 1, 原创: 1, 现实: 1, 项目: 1, 规格: 1, 解读: 0.97, 评论: 0.85, 魔改: 0.8, 同人: 0.8, 场外: 0.75, 待确认: 0.9 }
const MIN_PARTIAL = 0.2

function canonRank(canon) { return CANON_RANK[String(canon ?? '')] ?? 9 }
function canonWeight(canon) { return CANON_WEIGHT[String(canon ?? '')] ?? 1 }






const CONFIDENCE_WEIGHT = { quote: 1, observed: 0.8, inferred: 0.4 }
function confidenceWeight(confidence) {
  const key = String(confidence ?? '').trim()
  return CONFIDENCE_WEIGHT[key] ?? 0.8
}
/** 本轮是否在明确问旧版/以前的写法：只有这时路由才允许注入 superseded 卡。 */
function routeWantsOld(text) {
  return /(旧版|旧写法|以前怎么写|之前的版本|历史版本|被覆盖|改版前)/.test(String(text || ''))
}
/** 路由可用性：推断卡不注入；被覆盖的卡只在本轮明确问旧版时放行。 */
function routeCardUsable(card, userText) {
  if (!card || ['review','archived'].includes(card.status)) return false
  if (String(card.confidence ?? '') === 'inferred') return false
  if (String(card.superseded_by ?? '').trim() && !routeWantsOld(userText)) return false
  return true
}

/** 短查询（去日期/相对时间/标点后 ≤6 个 CJK 字）拆成单字；只做兜底通道。 */
function shortQueryChars(query) {
  const s = stripRelativeWords(stripDateTokens(query)).replace(/[\s\p{P}\p{S}]/gu, '')
  const chars = [...new Set([...s].filter((ch) => /[\u3400-\u4dbf\u4e00-\u9fff]/.test(ch)))]
  return chars.length && chars.length <= 6 ? chars : []
}

/** 单字 IDF：常见字（不/手）轻，罕见字（措/及）重。 */
function makeCharIdf(chars, entries, topics) {
  const N = entries.length + topics.length
  const idf = new Map()
  for (const c of chars) {
    let df = 0
    for (const e of entries) if (((e.text ?? '') + ' ' + (e.kind ?? '') + ' ' + (e.scope ?? '')).toLowerCase().includes(c)) df += 1
    for (const tp of topics) if ((String(tp.body) + ' ' + String(tp.title)).toLowerCase().includes(c)) df += 1
    idf.set(c, Math.log((N + 1) / (df + 0.5)) + 0.5)
  }
  return idf
}

function charCoverage(chars, idf, haystack) {
  if (!chars.length) return 0
  const text = String(haystack ?? '').toLowerCase()
  let hit = 0
  let all = 0
  for (const c of chars) {
    const w = idf.get(c) ?? 0.5
    all += w
    if (text.includes(c)) hit += w
  }
  return all ? hit / all : 0
}

/**
 * 卡片 v2 打分：
 * - 正文层不再把「别名/事件」小节算进去，避免同一句被算两次；
 * - 别名层满覆盖 = 正文 2 倍，事件层满覆盖 = 正文 3 倍；
 * - c 取三层最大值，只有 c 全 0 才走单字兜底。
 */
function scoreTopicV2(topic, tokens, idf, queryText, charCtx, extra = []) {
  const full = String(topic.body ?? '')
  const body = String(topic.main_body ?? full)
  const title = String(topic.title ?? '')
  const aliasText = String(topic.alias_text ?? '')
  const eventText = String(topic.event_text ?? '')
  const bodyC = combinedCoverage(tokens, extra, idf, body)
  const titleC = combinedCoverage(tokens, extra, idf, title)
  const baseC = bodyC * 0.75 + titleC * 0.25
  const aliasC = aliasText ? combinedCoverage(tokens, extra, idf, aliasText) : 0
  const eventC = eventText ? combinedCoverage(tokens, extra, idf, eventText) : 0
  const c = Math.max(baseC, aliasC, eventC)
  const exact = queryText.length >= 2 && (full + ' ' + title).toLowerCase().includes(queryText)
  const info = infoWeight(full.length)
  const conc = 0.8 + 0.2 * concentration(body + ' ' + title, tokens)
  const matches = [...tokens, ...extra].filter((t) => (full + ' ' + title).toLowerCase().includes(t)).length
  const detail = matches >= 3 ? Math.min(0.3, 0.05 * matches) : 0
  const layer = eventC > 0 && eventC >= aliasC && eventC >= baseC ? '事件'
    : aliasC > 0 && aliasC >= baseC ? '别名'
      : baseC > 0 || exact ? '正文' : '部分'
  const layerMult = 1 + aliasC + 2 * eventC
  const score = (c * info * conc + 0.05 + detail + (exact ? 0.5 : 0)) * layerMult * canonWeight(topic.canon) * confidenceWeight(topic.confidence)
  let partial = 0
  let partialScore = 0
  if (!c && !exact && charCtx && charCtx.chars.length) {
    partial = charCoverage(charCtx.chars, charCtx.idf, full + ' ' + title)
    if (partial >= MIN_PARTIAL) partialScore = partial * 0.5 * canonWeight(topic.canon) * confidenceWeight(topic.confidence)
  }
  return { c, exact, score, matches, layer, aliasC, eventC, baseC, partial, partialScore }
}

function sortCanon(hits) {
  return hits.slice().sort((a, b) => b.score - a.score || canonRank(a.canon) - canonRank(b.canon))
}

/**
 * 在正文里定位命中：返回所有命中的 token、以及最值得开窗的那一处偏移。
 * span 是相对完整正文的偏移，不是相对片段；管理页据此高亮。
 */
function locateHit(text, tokens, idf) {
  const lower = String(text ?? '').toLowerCase()
  const found = []
  for (const t of tokens) {
    const i = lower.indexOf(t)
    if (i >= 0) found.push({ term: t, pos: i, idf: idf.get(t) ?? 0.5 })
  }
  if (!found.length) return null
  found.sort((a, b) => b.idf - a.idf || a.pos - b.pos)
  const best = found[0]
  const terms = [...new Set(found.map((f) => f.term))]
  return { terms, span: { start: best.pos, end: best.pos + best.term.length } }
}

/** 以命中点为中心截取摘要；命中段超过窗口时扩到整段长度。 */
function windowAround(body, span, size = TOPIC_SNIPPET_CHARS) {
  const len = body.length
  const windowSize = Math.max(size, span.end - span.start)
  const half = Math.floor(windowSize / 2)
  let start = Math.max(0, span.start - half)
  let end = Math.min(len, start + windowSize)
  if (end < span.end) end = Math.min(len, span.end)
  start = Math.max(0, end - windowSize)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < len ? '…' : ''
  return { text: prefix + body.slice(start, end) + suffix, cut: start > 0 || end < len }
}


// All plugin instances share one management transport, but each L1 section is updated.
const management = { members: new Set(), web: null, close: null, timer: null }
function publishAllSections() {
  for (const member of management.members) member.publish()
}
function reconcileManagement() {
  const enabled = [...management.members].filter(member => member.useHttp)
  const web = enabled.find(member => member.web)?.web || null
  if (!enabled.length || (web && web !== management.web)) {
    if (management.close) management.close()
    management.close = null
    management.web = null
  }
  if (web || !enabled.length) {
    clearTimeout(management.timer)
    management.timer = null
  }
  if (web && !management.close) {
    management.close = setupRoutes(web, publishAllSections)
    management.web = web
  } else if (!web && management.web) {
    management.close?.()
    management.close = null
    management.web = null
  }
  if (enabled.length && !web && !management.close && !management.timer) {
    management.timer = setTimeout(() => {
      management.timer = null
      if (!management.close) management.close = startFallbackServer(publishAllSections)
    }, 15000)
  }
}

// ── 专题硬路由（生成前注入）──────────────────────────────────
// 目标：本轮用户消息命中某专题时，在提示词组装那一刻把对应卡的摘要拼进来；
// 无关闲聊返回空串（零注入，系统提示与旧行为逐字一致）。
// 数据源：memory/topics.index.md（Domain → Topic → keywords/cards）+ memory/topics/*.md。
// 任何异常或超限都回退纯 L1：section 返回 ''，不动 L1 文本。
const ROUTE_MAX_CHARS = 800
const ROUTE_SECTION_ORDER = 201 // 紧跟 memory:l1（order 200）；L1 段本身一个字都不改
const ROUTE_HAS_CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/
/** 章节名太通用，不能当触发词，否则「细节」「背景」会把所有卡带出来。 */
const ROUTE_GENERIC_HEADINGS = new Set([
  '摘要', '关键原句', '细节', '背景', '角色表', '道具与梗', '剧情线', '场外事件',
  '关联', '来源', '未决问题', '结论', '人物', '设定', '时间线', '备注', '状态',
  '下一步', '变更', '引用', '要点', '事件', '摘要与要点', '原文', '版本', '道具',


  '边界', '关键决策', '当前状态', '未决', '演进', '别名',
  '事实与约定', '用户自述与场外', '第一轮', '第二轮', '第三轮',
])

const routeIndexCache = { key: '', value: null }

/** 读并解析 topics.index.md，按 mtime+size 缓存；文件不存在返回 null（不是错误）。 */
function readRouteIndex() {
  let stat
  try {
    stat = fs.statSync(ROUTE_INDEX_PATH)
  } catch {
    return null
  }
  const key = DIR + ':' + store.generation() + ':' + stat.mtimeMs + ':' + stat.size
  if (routeIndexCache.value && routeIndexCache.key === key) return routeIndexCache.value
  try {
    const value = parseTopicIndex(fs.readFileSync(ROUTE_INDEX_PATH, 'utf8'))
    routeIndexCache.key = key
    routeIndexCache.value = value
    return value
  } catch (err) {
    log('route: topics.index.md 解析失败，本轮不注入', String(err && err.message))
    return null
  }
}

function parseTopicIndex(raw) {
  const domains = []
  let domain = null
  let topic = null
  for (const line of String(raw || '').split(/\r?\n/)) {
    const domainMatch = /^##\s+(.+?)\s*$/.exec(line)
    if (domainMatch) {
      domain = { label: domainMatch[1], topics: [] }
      domains.push(domain)
      topic = null
      continue
    }
    if (!domain) continue
    const topicMatch = /^-\s+(.+?)\s*$/.exec(line)
    if (topicMatch) {
      topic = { title: topicMatch[1], keywords: [], notKeywords: [], cards: [] }
      domain.topics.push(topic)
      continue
    }
    if (!topic) continue
    const keywords = /^\s+keywords\s*:\s*(.*)$/i.exec(line)
    if (keywords) {
      topic.keywords = splitRouteList(keywords[1])
      continue
    }
    const notKeys = /^\s+not_keywords\s*:\s*(.*)$/i.exec(line)
    if (notKeys) {
      topic.notKeywords = splitRouteList(notKeys[1])
      if (!topic.notKeywords.length) log('route: not_keywords 为空，跳过 topic=' + topic.title)
      continue
    }
    // 行看起来是 not_keywords 但缺冒号/格式坏：跳过着一条，不中断整份索引。
    if (/^\s*not_keywords\b/i.test(line)) {
      log('route: not_keywords 行格式跳过 topic=' + topic.title + ' line=' + line.trim().slice(0, 40))
      continue
    }
    const cards = /^\s+cards\s*:\s*(.*)$/i.exec(line)
    if (cards) topic.cards = splitRouteList(cards[1])
  }
  return { domains }
}

function splitRouteList(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * 词面命中：中文按子串；拉丁词要求词边界（避免 ai 命中 said、l1 命中 l10）。
 * allowSingle 只给「专题关键词」用（用户在 topics.index.md 里手写的「雨」这种单字触发词）。
 */
function routeTermHit(hay, term, allowSingle = false) {
  const t = String(term || '').trim().toLowerCase()
  if (t.length < 2) {
    if (!allowSingle || t.length !== 1 || !ROUTE_HAS_CJK.test(t)) return false
    return hay.includes(t)
  }
  if (ROUTE_HAS_CJK.test(t)) return hay.includes(t)
  let at = hay.indexOf(t)
  while (at >= 0) {
    const before = at === 0 ? '' : hay[at - 1]
    const after = hay[at + t.length] || ''
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true
    at = hay.indexOf(t, at + 1)
  }
  return false
}

/**
 * 关键词索引：topics.index.md 的 topic → 卡映射 + 关键词。
 * 「~」前缀是「仅检索」标记：自动注入（routeMatch）跳过，检索通道使用。
 * memory_recall / memory_search 共用，避免两边各一套卡组逻辑。
 */
function buildKeywordIndex() {
  const cardRows = new Map()
  const groups = []
  const index = readRouteIndex()
  for (const d of (index && index.domains) || []) {
    for (const tp of d.topics || []) {
      groups.push({ domain: d.label, topic: tp.title, cards: tp.cards || [] })
      for (const id of tp.cards || []) {
        if (!cardRows.has(id)) cardRows.set(id, [])
        cardRows.get(id).push({
          domain: d.label,
          topic: tp.title,
          keywords: (tp.keywords || []).map((w) => String(w).replace(/^~/, '')),
        })
      }
    }
  }
  return { cardRows, groups }
}

/** 卡 id 所属 topic 的关键词命中；返回 { row, n }（n=命中词数）或 null。 */
function keywordHitOf(index, id, queryText) {
  if (!index || !index.cardRows) return null
  const rows = index.cardRows.get(id)
  if (!rows) return null


  let best = null
  for (const r of rows) {
    let n = 0
    for (const w of r.keywords) if (routeTermHit(queryText, w)) n += 1
    if (!n) continue
    const ratio = n / Math.max(1, r.keywords.length)
    if (!best || ratio > best.ratio || (ratio === best.ratio && n > best.n)) best = { row: r, n, ratio }
  }
  return best ? { row: best.row, n: best.n } : null
}

/** 标题的 2-gram：只用来细化「同一专题里选哪张卡」，不单独当触发词。 */
function routeTitleGrams(title) {
  const grams = []
  for (const run of String(title || '').match(CJK_RE) || []) {
    if (run.length < 2) continue
    for (let i = 0; i + 1 < run.length; i++) grams.push(run.slice(i, i + 2))
  }
  return [...new Set(grams)]
}

/**
 * 卡的触发词分组：
 * - strong：标题（拆段）+ 章节名（去掉通用名）+ 卡上登记的 strong_words；
 * - alias：`## 别名` 拆出来的 alias_terms（权重低于标题、高于补扫弱词）；
 * - event：`## 事件` 的「事件名｜发生了什么｜结果」拆段（整行太长，按段匹配）。
 */
function routeCardHints(card) {
  const strong = []
  const title = String(card.title || '')
  if (title) strong.push(title)
  // 2026-12-02：标题拆段也要过滤通用词，否则标题里带「第一轮」这类段名时，
  // 随便一句「第一轮测试」就能勾出这张卡。
  for (const seg of title.split(/[·•、,，/|()（）\s]+/)) {
    if (seg.length >= 2 && !ROUTE_GENERIC_HEADINGS.has(seg)) strong.push(seg)
  }
  for (const m of String(card.body || '').matchAll(/^##\s+(.+?)\s*$/gm)) {
    const heading = m[1].trim()
    if (heading.length >= 2 && !ROUTE_GENERIC_HEADINGS.has(heading)) strong.push(heading)
  }
  for (const word of Array.isArray(card.strong_words) ? card.strong_words : []) {
    const text = String(word || '').trim()
    // 单字不再在这里拦：放行到 addTerm 里由 routeSingleCharUsable 做防呆
    // （虚词黑名单 + 卡库字频 > 80 拒），否则低频但对题的单字进不了路由。
    if (text.length >= 1) strong.push(text)
  }
  const alias = []
  for (const term of Array.isArray(card.alias_terms) ? card.alias_terms : []) {
    const text = String(term || '').trim()
    if (text.length >= 2) alias.push(text)
  }
  const event = []
  for (const line of Array.isArray(card.event_terms) ? card.event_terms : []) {
    for (const part of String(line || '').split(/[｜|]/)) {
      const text = part.trim()
      if (text.length >= 2) event.push(text)
    }
  }
  return {
    strong: [...new Set(strong)],
    alias: [...new Set(alias)],
    event: [...new Set(event)],
  }
}

/** 把卡切成 [{ name, text }] 章节，用于取摘要和命中的小节。 */
function routeSections(body) {
  const marks = []
  for (const m of String(body || '').matchAll(/^##\s+(.+?)\s*$/gm)) {
    marks.push({ name: m[1].trim(), start: m.index, bodyStart: m.index + m[0].length })
  }
  const out = []
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].start : String(body).length
    out.push({ name: marks[i].name, text: String(body).slice(marks[i].bodyStart, end).trim() })
  }
  return out
}

function routeTruncate(text, max) {
  const chars = [...String(text == null ? '' : text)]
  if (chars.length <= max) return chars.join('')
  return chars.slice(0, Math.max(0, max - 1)).join('') + '…'
}

/** 读路由配置项；缺省用 def，显式 false/0 才关闭。 */
function routeOption(cfg, key, def) {
  return cfg && Object.prototype.hasOwnProperty.call(cfg, key) ? cfg[key] : def
}

/** 全局否定词：不看 topic 归属，命中即整轮零注入（配置在 retrieval.json 的 globalNotKeys）。 */
function routeGlobalNotKeys(cfg) {
  const list = cfg && cfg.globalNotKeys
  if (!Array.isArray(list)) return []
  return list.map((x) => String(x || '').trim()).filter(Boolean)
}

/** 返回命中的全局否定词，没命中返回 null。 */
function routeGlobalNegated(userText, cfg) {
  const list = routeGlobalNotKeys(cfg)
  if (!list.length) return null
  const hay = String(userText || '').toLowerCase()
  for (const term of list) if (routeTermHit(hay, term, true)) return term
  return null
}

/** C · 注入预算：capChars 硬上限 + ratio 占系统提示的比例。 */
function routeBudgetConfig(cfg) {
  const b = cfg && cfg.routeBudget
  const cap = Number(b && b.capChars)
  const ratio = Number(b && b.ratio)
  return {
    capChars: Number.isFinite(cap) && cap > 0 ? cap : ROUTE_MAX_CHARS,
    ratio: Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : 0.15,
  }
}

/**
 * 本轮用户消息 → 命中的卡。没命中返回 null（零注入）。
 * 两级判定：
 *   1) 强触发：专题关键词 / 专题名 / 卡的标题段或章节名 / 标题≥2 个 2-gram —— 都没有就零注入；
 *   2) 同专题内选卡：标题 2-gram 加分，枢纽卡（id 是其他卡前缀）减分。
 * 卡片列表会自动吃掉「枢纽卡拆分出来的子卡」（topic_x → topic_x-lit4…），
 * 这样新拆的卡不用改 topics.index.md 也能被路由到。
 */
// ── 窗口话题域（2026-12-02） ───────────────────────────────────────────
// 为什么要：路由只按词命中，不看「这个窗口在聊什么域」，于是聊着检索系统会
// 突然注入一张无关的卡。这里给每个 agent 记一份「最近命中过的域」权重，注入时
// 同域加成、跨域降权。软加权不是硬门槛——换话题时强触发词仍能突破。
const routeDomainState = new Map()
const DOMAIN_SAME_BOOST = 1.2
const DOMAIN_SEEN_FACTOR = 0.85
const DOMAIN_UNSEEN_FACTOR = 0.5
const DOMAIN_DECAY = 0.85

function domainKeyOf(card) {
  const routes = Array.isArray(card && card.routes) ? card.routes : []
  const first = String(routes[0] || '').trim()
  return first.includes('/') ? first.split('/')[0].trim() : first
}

function domainTop(agentId) {
  if (!agentId) return null
  const st = routeDomainState.get(String(agentId))
  if (!st || !st.size) return null
  let top = null
  for (const [d, v] of st) if (!top || v > top[1]) top = [d, v]
  return top
}

/** 命中后给该域加权、其他域衰减。只在真正注入后调用。 */
function touchDomain(agentId, domainKey) {
  if (!agentId || !domainKey) return
  const key = String(agentId)
  let st = routeDomainState.get(key)
  if (!st) {
    st = new Map()
    routeDomainState.set(key, st)
  }
  for (const [d, v] of st) st.set(d, v * DOMAIN_DECAY)
  st.set(domainKey, (st.get(domainKey) || 0) + 1)
  for (const [d, v] of [...st]) if (v < 0.1) st.delete(d)
  if (routeDomainState.size > 32) {
    const oldest = routeDomainState.keys().next().value
    if (oldest !== undefined && oldest !== key) routeDomainState.delete(oldest)
  }
}

// ── 单字触发的防呆（2026-12-02） ─────────────────────────────────────
// 单字能让「鉴权」同时命中「鉴权失败/权限校验」里的那个字，但也会让「的/了/记」
// 变成噪音源。两道闸：虚词黑名单 + 卡库字频兜底。即使有人把「记」配进
// strong_words，也会在这里被拒——这是防止配置错误，不是防止用户说话。
const ROUTE_COMMON_CHARS = new Set(
  '的一了是我你他她它在有就都不人上到说要去会着没看好自己这那为从能可以并且但而且还如果因为所以' +
    '什么怎样如何哪个些个把被让给对向与及或再又很太更最也还只再才已经正在过吧呢吗啊哦嗯' +
    '时年月日天点钟分秒东西南北中大小多少长短高低前后左右里外间',
)
const ROUTE_CHAR_FREQ_CACHE = { key: '', value: null }

/** 卡库汉字字频（按 topics 目录 mtime+size 缓存，只算一次）。 */
function routeCharFreq(ch) {
  let stat
  try {
    stat = fs.statSync(TOPICS_DIR)
  } catch {
    return 0
  }
  const key = stat.mtimeMs + ':' + stat.size
  if (ROUTE_CHAR_FREQ_CACHE.key !== key) {
    const freq = new Map()
    try {
      for (const name of fs.readdirSync(TOPICS_DIR)) {
        if (!name.endsWith('.md')) continue
        const raw = fs.readFileSync(path.join(TOPICS_DIR, name), 'utf8')
        for (const c of raw) if (/[\u4e00-\u9fff]/.test(c)) freq.set(c, (freq.get(c) || 0) + 1)
      }
    } catch {
      /* 读不到就当全零，不阻断路由 */
    }
    ROUTE_CHAR_FREQ_CACHE.key = key
    ROUTE_CHAR_FREQ_CACHE.value = freq
  }
  return ROUTE_CHAR_FREQ_CACHE.value.get(ch) || 0
}

/** 单字能不能当触发词：虚词黑名单 + 字频 > 80 都拒。 */
function routeSingleCharUsable(ch) {
  if (!ch || ch.length !== 1) return false
  if (!/[\u4e00-\u9fff]/.test(ch)) return false
  if (ROUTE_COMMON_CHARS.has(ch)) return false
  if (routeCharFreq(ch) > 80) return false
  return true
}

function routeMatch(userText, agentId) { return store.snapshot(() => routeMatchSnapshot(userText, agentId)) }
function routeMatchSnapshot(userText, agentId) {
  const hay = String(userText || '').toLowerCase().trim()
  if (hay.length < 2) return null
  const index = readRouteIndex()
  const retrievalCfg = readRetrievalConfig()
  const notKeysOn = routeOption(retrievalCfg, 'routeNotKeys', true) !== false
  // 全局否定词：不看 topic 归属。命中就整轮不注入，也不许补扫顶上。
  const globalBad = routeGlobalNegated(hay, retrievalCfg)
  if (globalBad) {
    log('route: skip global_not_keys hit=' + globalBad)
    return null
  }
  if (!index) return null
  let cards
  try {
    cards = new Map(listTopics().map((t) => [t.id, t]))
  } catch {
    return null
  }
  // 只认 topics.index.md 里显式列出的卡。
  // 不做「枢纽卡自动展开子卡」：一个枢纽卡被多个 topic 引用时，自动展开会让它的
  // 子卡同时归属两个 topic，负关键词与 sticky 的 topic 归属就都乱了。
  const expandCards = (listed) => {
    const out = []
    for (const id of listed) if (cards.has(id) && !out.includes(id)) out.push(id)
    return out
  }
  let best = null
  for (const domain of index.domains) {
    for (const topic of domain.topics) {
      // 否定优先：not_keywords 命中时整组排除，即使 keywords 也命中。
      if (notKeysOn && Array.isArray(topic.notKeywords) && topic.notKeywords.length) {
        const bad = topic.notKeywords.find((term) => routeTermHit(hay, term, true))
        if (bad) {
          log('route: skip not_keywords topic=' + topic.title + ' hit=' + bad)
          continue
        }
      }
      let ids = expandCards(topic.cards)
      // searchable:false 的卡是内部规格，不参与自动注入；整组都是 false 时退回原列表
      const searchableIds = ids.filter((id) => cards.get(id).searchable !== false)
      if (searchableIds.length) ids = searchableIds
      // 枢纽卡：本专题里另一张卡的 id 以它开头（topic_x 之于 topic_x-part1）
      const hubs = new Set(ids.filter((id) => ids.some((other) => other !== id && other.startsWith(id + '-'))))
      const topicHits = []
      let topicScore = 0
      for (const keyword of topic.keywords) {
        // 「~」前缀 = 仅检索词：日常高频元词（如「配置」「进展」）只给
        // memory_search / memory_recall 用，不参与自动注入，避免闲聊误挂卡片。
        if (keyword.startsWith('~')) continue
        if (routeTermHit(hay, keyword, true)) {
          topicScore += Math.max(2, Math.min(6, keyword.length))
          topicHits.push(keyword)
        }
      }
      if (routeTermHit(hay, topic.title)) {
        topicScore += 4
        topicHits.push(topic.title)
      }
      for (const id of ids) {
        const card = cards.get(id)
        if (!card) continue
        // 证据强度：推断卡不注入；被覆盖的卡只在本轮明确问旧版时放行。
        if (!routeCardUsable(card, userText)) continue
        const hits = topicHits.slice()
        let score = topicScore
        const hints = routeCardHints(card)
        let strongTermHits = 0 // 非单字命中数：canon 加成只在有实质证据时给
        const addTerm = (terms, weight) => {
          for (const term of terms) {
            const t = String(term || '')



            if (t.length === 1) {
              if (!routeSingleCharUsable(t)) continue
              if (!hay.includes(t.toLowerCase())) continue
              score += 1
              hits.push(t)
              continue
            }
            if (!routeTermHit(hay, term)) continue
            score += Math.min(6, term.length) * weight
            strongTermHits += 1
            hits.push(term)
          }
        }
        addTerm(hints.strong, 2)
        addTerm(hints.event, 1.5)
        addTerm(hints.alias, 1)
        // 「剧情B」这种只写在某张卡「场外事件」正文里的词，命中后给这张卡加权，
        // 否则同 topic 下所有卡同分，先出现的那张靠顺序赢（会误中设定卡/评论卡）。
        const outside = routeSections(card.body).find((s) => s.name === '场外事件')
        if (outside && outside.text && hits.some((h) => outside.text.includes(h))) score += 3
        // canon：原著优先；评论卡仍可命中，但同分时让位。
        // canon 只在有双字/标题级证据时生效：否则单字 + 原著 1.5 就够 2.5，
        // 一句只带单个字的话会被误注入（2026-12-02）。
        if (strongTermHits > 0) {
          if (card.canon === '原著') score += 1.5
          else if (card.canon === '评论') score -= 1.5
        }
        let gramHits = 0
        for (const gram of routeTitleGrams(card.title)) if (hay.includes(gram)) gramHits += 1
        const gramBonus = gramHits >= 2 ? Math.min(3, gramHits) : 0
        // 强触发：关键词/专题名/标题段/章节名，或标题 2-gram 至少中 2 个
        if (!hits.length && gramHits < 2) continue
        score += gramBonus
        const leaf = !hubs.has(id)
        if (!leaf) score -= 1.5



        const rawScore = score
        // 话题域软加权：同域 ×1.2；本窗口见过的别的域 ×0.85；没见过的域 ×0.5。
        const dk = domainKeyOf(card)
        const dTop = domainTop(agentId)
        if (dTop && dk) {
          if (dk === dTop[0]) score *= DOMAIN_SAME_BOOST
          else {
            const st = routeDomainState.get(String(agentId))
            score *= st && st.has(dk) ? DOMAIN_SEEN_FACTOR : DOMAIN_UNSEEN_FACTOR
          }
        }
        const better =
          !best ||
          score > best.score + 1e-9 ||
          (Math.abs(score - best.score) <= 1e-9 && leaf && !best.leaf)
        if (better) {
          best = {
            score,
            rawScore,
            card,
            leaf,
            domain: domain.label,
            domainKey: dk,
            topic: topic.title,
            hits: [...new Set(hits)],
          }
        }
      }
    }
  }
  // 准入看词面相关性（rawScore），排序才看话题一致性（score）
  if (!best || best.rawScore < 2) return null
  touchDomain(agentId, best.domainKey)
  return best
}

/** 补扫只处理「有实词」的消息：去标点后 ≥4 字，且至少一个 CJK 或 2+ 拉丁字母。 */
function routeHasContent(text) {
  const s = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '')
  if ([...s].length < 4) return false
  return /[\u3400-\u4dbf\u4e00-\u9fff]/.test(s) || /[a-z]{2,}/i.test(s)
}

/** 查询 + aliases.json 的扩展变体，供 weak_words 补扫做字面匹配。 */
function routeAliasVariants(userText) {
  const norm = String(userText || '').trim().toLowerCase()
  const aliases = readAliases()
  const out = new Set([norm])
  const add = (list) => {
    for (const v of Array.isArray(list) ? list : []) {
      const text = String(v || '').trim().toLowerCase()
      if (text) out.add(text)
    }
  }
  if (aliases[norm]) add(aliases[norm])
  // 长句里的别名键（如「那个谁好像不太高兴」里的「不太高兴」）也要能扩展。
  for (const [key, list] of Object.entries(aliases)) {
    const k = String(key || '').trim().toLowerCase()
    if (k && norm.includes(k)) add(list)
  }
  for (const t of tokenize(norm)) if (aliases[t]) add(aliases[t])
  return [...out]
}

/**
 * D · 零命中补扫：常规 routeMatch 为 null 时，用 weak_words + aliases 扩展词取 top-1。
 * 只返回低置信 hit，由 routeComposeFallback 压到 ≤200 字。
 */
function routeFallbackMatch(userText, cfg) { return store.snapshot(() => routeFallbackSnapshot(userText, cfg)) }
function routeFallbackSnapshot(userText, cfg) {
  if (routeOption(cfg, 'routeFallback', true) === false) return null
  // 全局否定优先：补扫也不许顶上（section 层已拦，这里是防御）。
  const globalBad = routeGlobalNegated(userText, cfg)
  if (globalBad) {
    log('route: skip global_not_keys hit=' + globalBad + ' (fallback)')
    return null
  }
  if (!routeHasContent(userText)) return null
  const index = readRouteIndex()
  if (!index) return null
  let cards
  try {
    cards = new Map(listTopics().map((t) => [t.id, t]))
  } catch {
    return null
  }
  const variants = routeAliasVariants(userText)
  const notKeysOn = routeOption(cfg, 'routeNotKeys', true) !== false
  let best = null
  for (const domain of index.domains) {
    for (const topic of domain.topics) {
      // 补扫同样服从否定优先：负关键词命中时整组不参与。
      if (notKeysOn && Array.isArray(topic.notKeywords) && topic.notKeywords.some((term) => routeTermHit(String(userText || '').toLowerCase(), term, true))) continue
      const ids = []
      for (const id of topic.cards) if (cards.has(id) && !ids.includes(id)) ids.push(id)
      for (const hubId of topic.cards) {
        for (const cid of cards.keys()) if (cid.startsWith(hubId + '-') && !ids.includes(cid)) ids.push(cid)
      }
      for (const id of ids) {
        const card = cards.get(id)
        if (!card || card.searchable === false) continue
        // 补扫同样不吃推断卡与被覆盖卡（「旧版/以前怎么写」例外）。
        if (!routeCardUsable(card, userText)) continue
        const weak = Array.isArray(card.weak_words) ? card.weak_words : []
        if (!weak.length) continue
        let score = 0
        const hits = []
        for (const word of weak) {
          const term = String(word || '').trim().toLowerCase()
          if (term.length < 2) continue
          if (variants.some((v) => v.includes(term) || term.includes(v))) {
            score += Math.min(6, term.length) * 2
            hits.push(word)
          }
        }
        if (!hits.length) continue
        if (!best || score > best.score) {
          best = { score, card, leaf: true, domain: domain.label, topic: topic.title, hits, lowConfidence: true, fallback: true }
        }
      }
    }
  }
  if (!best || best.score < 2) return null
  return best
}

/** 低置信补扫注入：段头明标，正文压到 ≤200 字。 */
function routeComposeFallback(hit, maxChars = 200) {
  const body = String(hit.card.body || '')
  const summary = routeSections(body).find((s) => s.name === '摘要')
  const text = String((summary && summary.text) || body).trim()
  const head =
    '## 记忆专题命中（低置信：可能相关，未确认）\n' +
    '- ' + hit.domain + ' / ' + hit.topic + ' / ' + (hit.card.title || hit.card.id) + '｜卡 ' + hit.card.id
  const foot = '（低置信补扫：只做提示，未确认；需要细节再 memory_get "' + hit.card.id + '"。）'
  const budget = maxChars - [...head].length - [...foot].length - 6
  const out = head + '\n\n' + routeTruncate(text, Math.max(20, budget)) + '\n\n' + foot
  return routeTruncate(out, maxChars)
}

// 只在已选中的证据里压缩。最小单位是一整句或一整行，不能把数值或限定条件截断。
// 优先命中章节及含命中词的事实句；装饰只有在不挤占证据时才添加。
function routeCompact(hit, evidence, max, label) {
  if (!evidence || max < 1) return { text: '', evidence: '' }
  if ([...evidence].length > max) {
    const scoreTerms = s => {
      const hay = s.toLowerCase()
      return hit.hits.reduce((n, term) =>
        n + (routeTermHit(hay, term, true) ? Math.min(6, term.length) : 0), 0)
    }
    let heading = 0
    const candidates = []
    for (const line of evidence.split('\n')) {
      if (/^「.+」$/.test(line)) {
        heading = 1 + scoreTerms(line)
        continue
      }
      for (const part of line.split(/(?<=[。！？!?])|(?<=\.)\s+/u)) {
        const sentence = part.trim()
        if (!sentence || /…$/.test(sentence)) continue
        const terms = scoreTerms(sentence)
        const fact = /[0-9:=：是为為]/.test(sentence)
        const score = heading + Math.min(6, terms) + (fact ? (terms || heading ? 6 : 2) : 0)
        candidates.push({ sentence, score, index: candidates.length, size: [...sentence].length })
      }
    }
    // 先留最相关的完整事实；它放不下时不拿无关短句填空。其余按原顺序呈现。
    candidates.sort((a, b) => b.score - a.score || Number(a.size > max) - Number(b.size > max))
    const selected = []
    let room = max
    for (const item of candidates) {
      if (item.size > room && !selected.length) break
      if (item.size > room || (selected.length && (!item.score || item.score < candidates[0].score / 2))) continue
      selected.push(item)
      room -= item.size + 1
    }
    evidence = selected.sort((a, b) => a.index - b.index).map(x => x.sentence).join('\n')
  }
  if (!evidence) return { text: '', evidence: '' }
  const prefix = '【' + label + '·' + hit.card.id + '】\n'
  return { text: [...(prefix + evidence)].length <= max ? prefix + evidence : evidence, evidence }
}

/** 拼注入文本：标题行 + 摘要 + 命中小节；默认硬上限 800 字。 */
function routeCompose(hit, maxChars = ROUTE_MAX_CHARS) {
  return routeRender(hit, maxChars).text
}

function routeRender(hit, maxChars) {
  const max = Math.max(1, Math.floor(Number(maxChars) || ROUTE_MAX_CHARS))
  const body = String(hit.card.body || '')
  const sections = routeSections(body)
  const parts = []
  const summary = sections.find((s) => s.name === '摘要')
  if (summary && summary.text) parts.push(routeTruncate(summary.text, 240))
  let extra = 0
  for (const section of sections) {
    if (extra >= 2) break
    if (!section.text || section.name === '摘要') continue
    if (!hit.hits.some((h) => section.name.includes(h) || section.text.includes(h))) continue
    parts.push('「' + section.name + '」\n' + routeTruncate(section.text, 220))
    extra += 1
  }
  if (!parts.length) parts.push(routeTruncate(body.trim(), 480))
  const head =
    '## 记忆专题命中（自动注入）\n' +
    '- ' + hit.domain + ' / ' + hit.topic + ' / ' + (hit.card.title || hit.card.id) + '｜卡 ' + hit.card.id
  const foot =
    '（以上为本轮自动注入的卡摘要，可直接使用；需要更多细节再 memory_get "' + hit.card.id + '"。）'
  const evidence = parts.join('\n\n')
  const text = head + '\n\n' + evidence + '\n\n' + foot
  if ([...text].length <= max) return { text, evidence }
  return routeCompact(hit, evidence, max, '专题')
}

// ── journal 流水账：回指时补扫最近收尾（跨窗口连续性） ──────────────
const JOURNAL_RECALL_WORDS =
  /别的窗口|另一个对话|另一个窗口|那个聊天|上次|上一次|继续|接着|然后呢|之前|还有一个|上个|前面|刚才|刚刚/
const journalCache = { rows: null, key: '' }

function journalWantsRecall(text) {
  return JOURNAL_RECALL_WORDS.test(String(text || ''))
}
function journalDecay(ts, now = Date.now()) {
  const h = (now - ts) / 3600000
  if (h <= 24) return 1.0
  if (h <= 24 * 7) return 0.7
  if (h <= 24 * 30) return 0.4
  return 0.3
}
/** index 行的状态词：只有这些词才当作 status 从 summary 里剥出来。 */
const JOURNAL_STATUS_WORDS = /^(?:已结|未定|在做|已验|未决)(?:（[^）]*）)?$/

/**
 * 解析 index.md 的一行：`- 日期 [时间] · 窗口 · 一句话 · 状态 · 卡：x`。
 * 状态与卡号必须剥掉，否则会被当成 summary 的一部分（150 字预算被元信息吃掉，
 * A 方案编进检索索引时还会污染查询词）。兼容只有 3-4 段的老行。
 */
function parseJournalLine(line) {
  const m = String(line || '').match(
    /^\s*-\s+(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2})?\s*·\s*([^·]+?)\s*·\s*(.+?)\s*$/,
  )
  if (!m) return null
  const date = m[1]
  const time = m[2] ? m[2].padStart(5, '0') : ''
  const window = m[3].trim()
  let rest = m[4].trim()
  let card = ''
  const cardHit = rest.match(/^(.*?)\s*·\s*卡：\s*(.*)$/)
  if (cardHit) {
    rest = cardHit[1].trim()
    card = cardHit[2].trim()
  }
  let status = ''
  const statusHit = rest.match(/^(.*?)\s*·\s*([^·]+)$/)
  if (statusHit && JOURNAL_STATUS_WORDS.test(statusHit[2].trim())) {
    rest = statusHit[1].trim()
    status = statusHit[2].trim()
  }
  const summary = rest.trim()
  if (!summary) return null
  const ts = new Date(date + 'T' + (time || '00:00') + ':00+08:00').getTime()
  if (!Number.isFinite(ts)) return null
  return { ts, date, time, window, summary, status, card }
}

function readJournalRows() {
  try {
    const st = fs.statSync(JOURNAL_INDEX)
    // 缓存键带 size：只比 mtimeMs 时，同一毫秒内两次写入会读到旧结果（2026-11-29 写测试时踩到）
    const key = st.mtimeMs + ':' + st.size
    if (journalCache.rows && journalCache.key === key) return journalCache.rows
    const raw = fs.readFileSync(JOURNAL_INDEX, 'utf8')
    const rows = []
    for (const line of raw.split('\n')) {
      const row = parseJournalLine(line)
      if (row) rows.push(row)
    }
    rows.sort((a, b) => b.ts - a.ts)
    journalCache.rows = rows
    journalCache.key = key
    return rows
  } catch {
    return []
  }
}








function isFinalJournalStatus(status) {
  const t = String(status || '').trim()
  if (t === '已结' || t === '已验') return true
  const m = /^(已结|已验)\s*[（(]([^）)]*)[）)]/.exec(t)
  if (!m) return false
  return !/[待未暂]|临时/.test(m[2])
}













function journalRecentSection() {
  let rows = []
  try { rows = readJournalRows() } catch { return '' }
  if (!rows || !rows.length) return ''

  const row = rows.find((r) => {
    if (!isFinalJournalStatus(r.status)) return false
    return String(r.summary || '').replace(/\s+/g, ' ').trim() !== ''
  })
  if (!row) return ''
  const one = String(row.summary || '').replace(/\s+/g, ' ').trim()
  return '\n## 最近收尾\n- ' + row.date + ' · ' + one
}

function journalPick(userText, limit) {
  if (!journalWantsRecall(userText)) return []
  const rows = readJournalRows()
  if (!rows.length) return []
  const now = Date.now()
  return rows
    .slice(0, limit)
    .map((r) => ({ ...r, weight: journalDecay(r.ts, now) }))
    .sort((a, b) => b.weight - a.weight || b.ts - a.ts)
}
function journalRecallText(userText, maxChars = 150) {
  const picked = journalPick(userText, 2)
  if (!picked.length) return ''
  const head = '## 上次聊到（journal 收尾）\n'
  const foot = '\n（更早用 journal_recall。）'
  const budget = maxChars - [...head].length - [...foot].length
  // 按预算整行装填：装不下就停，不留「- 2…」这种半截行。
  // 显示用紧凑格式：日期只留「月-日」（年份在正文里），摘要截到 32 字兜底，
  // 这样 150 字通常能装下两条。完整摘要和窗口 id 都在正文文件里。
  const RECALL_SUMMARY_CHARS = 40
  const lines = []
  let used = 0
  for (const r of picked) {
    const md = String(r.date || '').slice(5) || String(r.date || '')
    const line =
      '- ' + md + (r.time ? ' ' + r.time : '') + ' · ' + routeTruncate(String(r.summary || '').trim(), RECALL_SUMMARY_CHARS)
    const cost = [...line].length + (lines.length ? 1 : 0)
    if (used + cost > budget) break
    lines.push(line)
    used += cost
  }
  if (!lines.length) {
    // 一条都装不下时至少给最近一条，压到预算内（结尾省略号说明被截）。
    const r = picked[0]
    const md = String(r.date || '').slice(5) || String(r.date || '')
    lines.push(routeTruncate('- ' + md + ' · ' + r.summary, Math.max(10, budget)))
  }
  return head + lines.join('\n') + foot
}
function journalNoteText(userText, maxChars = 80) {
  // 有专题命中时，取最近一条收尾作附注，不要求回指词。
  const rows = readJournalRows()
  if (!rows.length) return ''
  const r = rows[0]
  return routeTruncate('（上次收尾：' + r.date + ' · ' + r.summary + '）', maxChars)
}

// ── journal_write：收尾的唯一写入入口（对话模式也放行） ────────────
// 权限最小化：只允许写 JOURNAL_DIR 下的直接子文件，任何越界路径一律拒绝。
const JOURNAL_SUMMARY_MAX = 60
/** 一次最多写几条：一个窗口的大事很难超过这个数，防止误传超长数组。 */
const JOURNAL_MAX_ENTRIES = 12

// ── journal 节奏提醒 ──────────────────────────────────────────
// 连续这么多条用户消息没写 journal，就在系统提示里提醒一句。
// 为什么要有这道提醒：漏写 journal 不会当场报错，只会让下一个窗口接不上——
// 这种「慢慢变坏」的漏，只能靠提示补，不能靠检查。计数落
// .journal-cadence.json（每个会话一条），写一次 journal 就清零。
const JOURNAL_CADENCE_LIMIT = 25

function readCadence() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CADENCE_PATH, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeCadence(map) {
  try {
    atomicWrite(CADENCE_PATH, JSON.stringify(map))
  } catch (err) {
    log('cadence: 写计数失败（不影响主流程）', String(err && err.message))
  }
}

/** 用户每发一条消息 +1，返回新计数。同一 turn 只加一次（续轮不算新消息）。 */
function cadenceBump(agentId, turn) {
  if (!agentId) return 0
  const key = String(agentId)
  const map = readCadence()
  const prev = map[key]
  const prevTurn = prev && prev.turn
  const sameTurn = prevTurn !== undefined && String(prevTurn) === String(turn)
  const count = (prev && Number(prev.count) > 0 ? Number(prev.count) : 0) + (sameTurn ? 0 : 1)
  map[key] = { turn: turn === undefined || turn === null ? prevTurn : turn, count }
  writeCadence(map)
  return count
}

/** 写了 journal 就认为「接上了」，当前会话计数清零。 */
function cadenceClear(agentId) {
  if (!agentId) return
  const key = String(agentId)
  const map = readCadence()
  if (!Object.prototype.hasOwnProperty.call(map, key)) return
  delete map[key]
  writeCadence(map)
  log('cadence: 已写 journal，计数清零')
}

/** 到阈值才出文案；没到阈值返回空串（零注入）。 */
function cadenceText(agentId) {
  if (!agentId) return ''
  const rec = readCadence()[String(agentId)]
  const count = rec && Number(rec.count) > 0 ? Number(rec.count) : 0
  if (count < JOURNAL_CADENCE_LIMIT) return ''
  return (
    '⚠️ 这个窗口已经连续 ' + count + ' 条消息没写 journal。\n' +
    '把「聊到哪、什么没结」写成一句收尾，写完这个计数会清零。'
  )
}

function journalTimeParts(now = new Date()) {
  return {
    date: now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()),
    time: pad2(now.getHours()) + ':' + pad2(now.getMinutes()),
  }
}

/** 路径守卫：目标必须是 journal 目录下的直接子文件。 */
function journalTargetPath(fileName) {
  const name = String(fileName || '')
  if (!name) throw new Error('journal: 文件名不能为空')
  if (name.includes('..') || name.includes('/') || name.includes('\\')) {
    throw new Error('journal: 文件名不允许包含路径分隔符或 ..')
  }
  if (!/^[A-Za-z0-9_.\-\u4e00-\u9fff]+$/.test(name)) throw new Error('journal: 文件名含非法字符')
  const dir = path.resolve(JOURNAL_DIR)
  const target = path.resolve(dir, name)
  if (target !== path.join(dir, name) || !target.startsWith(dir + path.sep)) {
    throw new Error('journal: 目标越界，只允许写 journal 目录')
  }
  return target
}

function journalEnsureDir() {
  const dir = path.resolve(JOURNAL_DIR)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 追加写；写前再过一次守卫，防止调用方传绝对路径绕过。 */
function journalAppendFile(file, text) {
  const guarded = journalTargetPath(path.basename(String(file)))
  if (path.resolve(String(file)) !== guarded) throw new Error('journal: 目标越界，只允许写 journal 目录')
  fs.appendFileSync(guarded, text, { flush: true })
  return guarded
}

/** 收尾落盘：index.md 追加一行 + {date}_{window}.md 追加正文。 */
function journalAppend(args) {
  const now = journalTimeParts()
  const date = String(args.date || now.date).trim()
  const rawTime = String(args.time || now.time).trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('journal: date 必须是 YYYY-MM-DD')
  if (!/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(rawTime)) throw new Error('journal: time 必须是有效的 HH:MM')
  const time = rawTime.padStart(5, '0')

  const window = String(args.window || '').trim()
  if (!window) throw new Error('journal: window 不能为空（自动推导失败时请显式传入 window 后重试）')
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(window)) throw new Error('journal: window 只允许字母数字下划线横线（4-40 位）')

  const summary = String(args.summary || '').replace(/\s+/g, ' ').trim()
  if (!summary) throw new Error('journal: summary 不能为空')
  if ([...summary].length > JOURNAL_SUMMARY_MAX) {
    throw new Error('journal: summary 超过 ' + JOURNAL_SUMMARY_MAX + ' 字（当前 ' + [...summary].length + '）')
  }

  const status = String(args.status || '未定').replace(/\s+/g, ' ').trim() || '未定'
  const card = String(args.card || '—').replace(/\s+/g, ' ').trim() || '—'

  journalEnsureDir()
  const indexPath = journalTargetPath('index.md')
  const entryPath = journalTargetPath(date + '_' + window + '.md')
  const line = '- ' + date + ' ' + time + ' · ' + window + ' · ' + summary + ' · ' + status + ' · 卡：' + card

  const readJournalFile = file => {
    try { return fs.readFileSync(file, 'utf8') } catch (err) {
      if (err.code === 'ENOENT') return ''
      throw err
    }
  }
  const normalizeHour = s => s.replace(/^(.*?\d{4}-\d{2}-\d{2} )(\d):/, (_, start, hour) => start + '0' + hour + ':')
  const indexText = readJournalFile(indexPath)
  const indexLines = indexText.split('\n').map(l => normalizeHour(l.trim()))
  const indexed = indexLines.includes(line)
  const heading = '## ' + date + ' ' + time + ' · ' + window + ' · 收尾'
  const marker = '<!-- journal:' + crypto.createHash('sha256').update(line).digest('hex') + ' -->'
  const entryText = readJournalFile(entryPath)
  const entryLines = entryText.split('\n')
  let complete = entryLines.includes(marker)
  if (indexed && !complete) {
    // Legacy blocks lack IDs. Rows from the same minute share a heading.
    const prefix = '- ' + date + ' ' + time + ' · ' + window + ' · '
    complete = entryLines.filter(l => normalizeHour(l.trim()) === heading).length >= indexLines.filter(l => l.startsWith(prefix)).length
  }
  // 正文只留两样：一句话（summary）+ 未决（open）。
  // 「聊了什么 / 聊到哪」与 summary 重叠；「关键原话」属于会话原文（session_search），
  // 在 journal 里再存一遍是重复。旧字段仍然接受但不写正文，只记一行日志——
  // 静默丢弃会让按旧签名调用的窗口以为自己写进去了。
  const deprecated = ['talked', 'where', 'quote'].filter((key) => String(args[key] || '').trim())
  if (deprecated.length) log('journal_write: 忽略已废弃字段 ' + deprecated.join('/'))
  const open = String(args.open || '').trim()
  const blocks = [heading, '', summary]
  if (open) blocks.push('- 未决：' + open)
  if (!complete) {
    const sep = !entryText || entryText.endsWith('\n\n') ? '' : entryText.endsWith('\n') ? '\n' : '\n\n'
    journalAppendFile(entryPath, sep + blocks.concat(marker, '').join('\n'))
  }
  if (!indexed) {
    const prefix = !indexText ? '# Journal 索引\n' : indexText.endsWith('\n') ? '' : '\n'
    journalAppendFile(indexPath, prefix + line + '\n')
  }

  // 缓存失效：下一轮召回立刻能看到这条
  journalCache.rows = null
  journalCache.key = ''

  return { ok: true, duplicate: indexed && complete, index_file: indexPath, entry_file: entryPath, index_line: line }
}

// ── journal_recall：只查结构化元数据（时间 / 窗口 / 状态 / 近期改动） ──
// 不做打分检索：keyword 是整行大小写不敏感子串，status 是前缀匹配。
// ── 催办清单：只有用户明确要求「提醒我」的事才进来 ──────────────
// 和 journal 分开：journal 只增不改记历史，这里结了立刻删，只留真正要催的。
const REMINDERS_MAX = 8
const REMINDERS_INJECT_CHARS = 160

function readReminders() {
  let raw
  try {
    raw = fs.readFileSync(REMINDERS_PATH, 'utf8')
  } catch {
    return []
  }
  const out = []
  let current = null
  for (const line of raw.split('\n')) {
    // 主行：- [r3] 主题 | 关键词1,关键词2 | 2026-11-26
    const m = line.match(/^\s*-\s*\[([^\]]+)\]\s*(.+?)\s*\|\s*(.+?)\s*\|\s*(\d{4}-\d{2}-\d{2})\s*$/)
    if (m) {
      current = {
        id: m[1].trim(),
        text: m[2].trim(),
        keywords: m[3].split(/[,，]/).map((k) => k.trim().toLowerCase()).filter(Boolean),
        since: m[4],
        items: [],
      }
      out.push(current)
      continue
    }
    // 子行：缩进两个空格 + - 具体事项
    const sub = line.match(/^\s{2,}-\s+(.+?)\s*$/)
    if (sub && current) current.items.push(sub[1].trim())
  }
  return out
}

function reminderFormat(r) {
  const head = '- [' + r.id + '] ' + r.text + ' | ' + r.keywords.join(',') + ' | ' + r.since
  const subs = (r.items || []).map((it) => '  - ' + it)
  return [head, ...subs].join('\n')
}

function writeReminders(list) {
  const head = '# 催办\n\n> 只有用户明确要求「提醒我 / 催我」时才写这里。结了就删，不保留历史。\n\n'
  atomicWrite(REMINDERS_PATH, head + list.map(reminderFormat).join('\n') + (list.length ? '\n' : ''))
}

/** 用户消息命中某条催办的关键词时返回它——这是「相关话题」的判据。 */
function reminderHits(userText) {
  const q = String(userText || '').toLowerCase()
  if (!q) return []
  const list = readReminders()
  return list.filter((r) => r.keywords.some((k) => k && q.includes(k)))
}

function reminderCompose(hits, maxChars = REMINDERS_INJECT_CHARS) {
  if (!hits.length) return ''
  const head = '## 你让我催的事\n'
  const lines = []
  for (const r of hits) {
    lines.push('- ' + r.text + '（' + r.since + ' 起）')
    const subs = (r.items || []).slice(0, 5)
    for (const it of subs) lines.push('  · ' + it)
    if ((r.items || []).length > subs.length) lines.push('  · 另有 ' + (r.items.length - subs.length) + ' 项')
  }
  const foot = '\n（结了就说一声，我会从清单删掉。）'
  const budget = maxChars - [...head].length - [...foot].length
  return head + routeTruncate(lines.join('\n'), Math.max(20, budget)) + foot
}

const JOURNAL_RECALL_DEFAULT_LIMIT = 10
const JOURNAL_RECALL_MAX_LIMIT = 30

/** 年龄标记：让模型一眼看出哪条是旧账，旧账自动降级、但不删除。 */
function journalAgeLabel(ts) {
  if (!Number.isFinite(ts)) return '?'
  const days = Math.floor((Date.now() - ts) / 86400000)
  if (days <= 0) return '今天'
  if (days <= 7) return days + 'd'
  if (days <= 30) return days + 'd·旧'
  return days + 'd·陈旧'
}


// ── 工作区写盘：白名单 = 宿主显式给出的工作区目录之内 ──────────────
// 这个工具是给「没有 write/edit 工具的宿主」用的（Android 对话模式就是这样），
// 需要一条受控的口子把文本落到用户能取走的地方。工作区目录必须由宿主用
// setWorkspace() 显式给出；不给就不注册这个工具——否则核心库、MCP、桌面插件
// 会平白多出一个指向 Android 路径的工具。
let WORKSPACE_ROOT = ''
let WORKSPACE_ROOT_FROM = 'none'
const WORKSPACE_MAX_BYTES = 2 * 1024 * 1024

/**
 * 宿主在 mount() **之前**调用，指定 workspace_write 的白名单根目录。
 * 优先级：显式参数（宿主 config）> DSH_MEMORY_WORKSPACE > 未设置（不注册工具）。
 *
 * 来源标记（`options.source`）由调用方声明，优先于引擎自己推断：
 * 适配层可能把「平台内置默认值」当显式参数传进来，如果引擎只按「有没有传值」
 * 判断，那个默认值会被标成 `config`——排查时看不出到底有没有人配过。
 * 四档：`config`（真配置）/ `env`（环境变量）/ `android-default`（内置兜底）/ `none`。
 *
 * 顺序很关键：workspace_write 的描述里直接拼了根路径，而描述在 defineTool 时求值。
 * 接线顺序错了，描述还是旧值。
 *
 * 默认值是空而不是某个平台路径：桌面/服务器没有共享存储，
 * 硬编码 Android 路径会让「只能写 X」这条规则指向一个不存在的目录。
 */
function setWorkspace(dir, options = {}) {
  const explicit = String(dir || '').trim()
  const fromEnv = String(process.env.DSH_MEMORY_WORKSPACE || '').trim()
  const picked = explicit || fromEnv
  WORKSPACE_ROOT = picked ? path.resolve(picked) : ''
  const declared = String((options && options.source) || '').trim()
  // `fromEnv` 而不是 `picked`：picked 是 `explicit || fromEnv`，两个都空时才是 none，
  // 但读的人得在脑子里展开一次才看得出这两者等价。直接写来源更直白。
  WORKSPACE_ROOT_FROM = declared || (explicit ? 'config' : fromEnv ? 'env' : 'none')
  if (WORKSPACE_ROOT && !fs.existsSync(WORKSPACE_ROOT)) {
    log(
      'workspace: 根目录不存在 ' + WORKSPACE_ROOT + '（来源 ' + WORKSPACE_ROOT_FROM + '）；' +
        'workspace_write 会全部拒绝。换端请配 config.workspaceRoot 或 DSH_MEMORY_WORKSPACE。',
    )
  }
  return WORKSPACE_ROOT
}

function isDescendant(root, target) {
  const rel = path.relative(root, target)
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function workspaceResolve(target) {
  if (!WORKSPACE_ROOT) throw new Error('workspace_write: 未设置工作区（宿主需先调用 setWorkspace）')
  const raw = String(target || '').trim()
  if (!raw) throw new Error('workspace_write: path 不能为空')
  const abs = raw.startsWith('/') ? path.resolve(raw) : path.resolve(WORKSPACE_ROOT, raw)
  const root = WORKSPACE_ROOT
  if (!isDescendant(root, abs)) {
    throw new Error(
      'workspace_write: 只能写 ' + root + ' 之内，拒绝 ' + abs +
        '（工作区根来源：' + WORKSPACE_ROOT_FROM + '；换端请配 config.workspaceRoot 或 DSH_MEMORY_WORKSPACE）',
    )
  }
  const physicalRoot = fs.realpathSync(root)
  let current = physicalRoot
  for (const part of path.relative(root, abs).split(path.sep)) {
    current = path.join(current, part)
    if (fs.lstatSync(current, { throwIfNoEntry: false })) {
      current = fs.realpathSync(current)
      if (!isDescendant(physicalRoot, current)) throw new Error('workspace_write: 链接目标越出工作区')
    }
  }
  return current
}

function workspaceWrite(args) {
  const abs = workspaceResolve(args.path)
  const content = String(args.content || '')
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > WORKSPACE_MAX_BYTES) throw new Error('workspace_write: 内容超过 ' + WORKSPACE_MAX_BYTES + ' 字节')
  const mode = String(args.mode || 'overwrite') === 'append' ? 'append' : 'overwrite'
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  if (workspaceResolve(args.path) !== abs) throw new Error('workspace_write: 写入前路径已改变')
  if (mode === 'append') {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0)
    const fd = fs.openSync(abs, flags | fs.constants.O_APPEND)
    try {
      const file = fs.fstatSync(fd, { bigint: true })
      const target = fs.statSync(workspaceResolve(args.path), { bigint: true })
      if (!file.isFile() || file.dev !== target.dev || file.ino !== target.ino) {
        throw new Error('workspace_write: 文件已改变或并非常规文件')
      }
      fs.writeFileSync(fd, content)
    } finally {
      fs.closeSync(fd)
    }
    return { ok: true, path: abs, bytes, mode }
  }
  // overwrite：写同目录临时文件，fsync 后 rename 覆盖；崩溃时旧文件保持完整。
  const before = fs.lstatSync(abs, { throwIfNoEntry: false })
  if (before) {
    if (!before.isFile()) throw new Error('workspace_write: 文件已改变或并非常规文件')
    fs.accessSync(abs, fs.constants.W_OK)
  }
  const tmp = abs + '.' + crypto.randomUUID() + '.tmp'
  let fd
  try {
    fd = fs.openSync(tmp, 'wx', before ? (before.mode & 0o7777) : 0o666)
    if (before) {
      try { fs.fchmodSync(fd, before.mode & 0o7777) } catch { /* 保留原权限位失败不拦写入 */ }
    }
    fs.writeFileSync(fd, content)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    if (workspaceResolve(args.path) !== abs) throw new Error('workspace_write: 写入前路径已改变')
    const after = fs.lstatSync(abs, { throwIfNoEntry: false })
    if (before) {
      if (!after || !after.isFile() || after.dev !== before.dev || after.ino !== before.ino) {
        throw new Error('workspace_write: 文件已改变或并非常规文件')
      }
    } else if (after) {
      throw new Error('workspace_write: 文件已改变或并非常规文件')
    }
    fs.renameSync(tmp, abs)
    if (process.platform !== 'win32') {
      try {
        const parent = fs.openSync(path.dirname(abs), 'r')
        try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
      } catch { /* 目录 fsync 失败不回滚已完成的 rename */ }
    }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
    fs.rmSync(tmp, { force: true })
  }
  return { ok: true, path: abs, bytes, mode }
}

function journalFormatRow(r) {
  const card = r.card && r.card !== '—' ? r.card : '—'
  const age = journalAgeLabel(r.ts)
  return [r.date + ' ' + (r.time || '--:--') + ' [' + age + ']', r.window || '—', r.status || '—', r.summary || '', card].join(' | ')
}

function journalQuery(args = {}) {
  const dateFrom = String(args.date_from || '').trim()
  const dateTo = String(args.date_to || '').trim()
  if (dateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) throw new Error('journal_recall: date_from 必须是 YYYY-MM-DD')
  if (dateTo && !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) throw new Error('journal_recall: date_to 必须是 YYYY-MM-DD')
  if (dateFrom && dateTo && dateFrom > dateTo) throw new Error('journal_recall: date_from 不能晚于 date_to')

  const windowPat = String(args.window || '').trim().toLowerCase()
  const statusPat = String(args.status || '').trim()
  const keyword = String(args.keyword || '').trim().toLowerCase()
  const rawLimit = Number(args.limit)
  const limit = Math.min(
    Math.max(Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : JOURNAL_RECALL_DEFAULT_LIMIT, 1),
    JOURNAL_RECALL_MAX_LIMIT,
  )



  const decayed = String(statusPat || '').trim().length > 0
  const rows = readJournalRows()
  const rowsOrdered = decayed ? rows.slice().sort((a, b) => journalDecay(b.ts) - journalDecay(a.ts) || b.ts - a.ts) : rows
  const hit = rowsOrdered.filter((r) => {
    if (dateFrom && String(r.date) < dateFrom) return false
    if (dateTo && String(r.date) > dateTo) return false
    if (windowPat && !String(r.window || '').toLowerCase().startsWith(windowPat)) return false
    if (statusPat && !String(r.status || '').startsWith(statusPat)) return false
    if (keyword) {
      const line = [r.date, r.time, r.window, r.summary, r.status, r.card].join(' ').toLowerCase()
      if (!line.includes(keyword)) return false
    }
    return true
  })

  const picked = hit.slice(0, limit)
  if (!picked.length) {
    return { total: 0, returned: 0, text: '（没有符合条件的 journal 条目；可放宽日期范围或去掉状态/keyword 再试）' }
  }
  const lines = picked.map(journalFormatRow)
  const tail =
    '（共 ' + hit.length + ' 条匹配，显示 ' + picked.length + ' 条。正文文件名规则：{date}_{window}.md，' +
    '如 2026-11-27_4ce12052.md；要细节 read ~/.dsh/memory/journal/ 下的对应文件。' +
    '状态查询按时间衰减排序：7 天内正常、7-30 天标「旧」、30 天以上标「陈旧」（降级保留，不删））'
  return { total: hit.length, returned: picked.length, text: lines.join('\n') + '\n' + tail }
}

// 本轮用户消息（session id → { turn, text, at }）。
// agent/inbox/claimed 在提示词组装之前同步派发，而真正的 user/message 是组装之后才写进
// session 的，所以只能在 claim 时先接住。同一轮内（多个 step）复用同一段注入文本，
// 让系统提示的前缀保持稳定；换轮才替换，10 分钟没被读到就当过期（防止自动续轮残留）。

/**
 * 会话 id → 8 位短窗口名。
 * DSH 的 agent id 现在带 session- 前缀（session-<uuid>），直接 slice(0,8) 只会得到
 * 「session-」，当天所有窗口在 journal 里会塌成同一个 window、同一个 .md 文件。
 * 所以先剥前缀再取 8 位；非 uuid 的旧 id（4ce12052…）行为不变。
 */
function shortWindowOf(id) {
  const s = String(id || '').trim()
  const bare = s.replace(/^session-/, '').replace(/[^0-9A-Za-z_-]/g, '')
  // 剥完是空（id 恰好只有前缀）就返回空串，让调用方走兜底——
  // 原来写的是 `bare || s.replace(...)`，那种情况会原样回吐 "session-"。
  return bare.slice(0, 8)
}

const ROUTE_PENDING_TTL_MS = 10 * 60 * 1000
const ROUTE_PENDING_MAX = 256
const routePending = new Map()

// cooldown：同一会话内，同一张卡在 cooldownTurns 轮内不重复注入。
// 只影响路由注入，不影响 memory_search；重启即清空。
const routeCooldownMap = new Map()
function routeCooldownTurns(cfg) {
  const n = Number(routeOption(cfg, 'routeCooldown', 3))
  return Number.isFinite(n) && n >= 0 ? n : 3
}
function routeCooldownHit(agentId, cardId, turn, cfg) {
  const n = routeCooldownTurns(cfg)
  if (!n) return false
  const t = Number(turn)
  const last = routeCooldownMap.get(agentId)?.get(cardId)
  if (!Number.isFinite(t) || last === undefined) return false
  const diff = t - last
  return diff > 0 && diff < n
}
function routeMarkCooldown(agentId, cardId, turn) {
  const t = Number(turn)
  if (Number.isFinite(t)) {
    if (!routeCooldownMap.has(agentId)) routeCooldownMap.set(agentId, new Map())
    routeCooldownMap.get(agentId).set(cardId, t)
  }
}
function routeMarkFired(agentId, cardId, turn) {
  routeMarkCooldown(agentId, cardId, turn)
  // 顺便记下最近一张真正被选中的卡：路由段在 IIFE 里判定，外层只能靠这个变量知道是谁，
  // 用于触发率流水（见 logRouteHit）。
  lastRouteCardId = String(cardId || '')
}




const ROUTE_HITS_MAX = 400
let lastRouteCardId = ''
let lastRouteKind = ''
let routeHitCachedLines = -1

function routeHitsPath() {
  return path.join(DIR, 'route-hits.jsonl')
}

/** 记录一轮路由结果：kind = hit / miss；card 只在命中时非空。 */
function logRouteHit(agentId, kind, cardId) {
  try {
    if (routeHitCachedLines < 0) {
      try { routeHitCachedLines = fs.readFileSync(routeHitsPath(), 'utf8').split('\n').filter(Boolean).length } catch { routeHitCachedLines = 0 }
    }
    // v:2 起区分新命中与 sticky 保持——旧版把两者都记成 hit，触发率会虚高（2026-12-01 修）
    const row = { ts: Date.now(), v: 2, agent: String(agentId || '').slice(0, 12), kind: String(kind || 'miss'), card: String(cardId || '') }
    fs.appendFileSync(routeHitsPath(), JSON.stringify(row) + '\n', 'utf8')
    routeHitCachedLines += 1
    // 滚动：超过上限只留最近一半，避免无限增长（每轮一行，一天也就几百行）
    if (routeHitCachedLines > ROUTE_HITS_MAX) {
      const lines = fs.readFileSync(routeHitsPath(), 'utf8').split('\n').filter(Boolean)
      const keep = lines.slice(-Math.floor(ROUTE_HITS_MAX / 2))
      const tmp = routeHitsPath() + '.tmp'
      fs.writeFileSync(tmp, keep.join('\n') + '\n', 'utf8')
      fs.renameSync(tmp, routeHitsPath())
      routeHitCachedLines = keep.length
    }
  } catch {
    /* 流水落盘失败绝不影响注入 */
  }
}

/** 读最近 N 轮流水做统计；没有流水返回 null。 */
function routeHitStats(limit = 50) {
  let rows = []
  try {
    rows = fs.readFileSync(routeHitsPath(), 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch {
    return null
  }
  // 只信 v>=2 的记录：旧的 hit 里混着 sticky 保持，会把触发率算虚高。
  const v2 = rows.filter((r) => Number(r.v) >= 2)
  const legacy = v2.length < 20
  const recent = (legacy ? rows : v2).slice(-limit)
  if (!recent.length) return null
  const FRESH = new Set(['hit', 'fallback', 'reminder'])
  let fresh = 0
  let sticky = 0
  let miss = 0
  const byCard = new Map()
  for (const r of recent) {
    const k = String(r.kind || 'miss')
    if (FRESH.has(k)) {
      fresh += 1
      if (r.card) byCard.set(r.card, (byCard.get(r.card) || 0) + 1)
    } else if (k === 'sticky') {
      sticky += 1
    } else {
      miss += 1
    }
  }
  const [topCard, topCount] = [...byCard.entries()].sort((a, b) => b[1] - a[1])[0] || ['', 0]
  const total = recent.length
  return {
    total,
    fresh,
    sticky,
    miss,
    // rate 只算「新命中」：sticky 是上一次命中的延续，不是这一轮被触发的
    rate: fresh / total,
    stickyRate: sticky / total,
    missRate: miss / total,
    topCard,
    topCount,
    legacy,
  }
}

// 每个窗口只保留一次真实命中的正文，保持不续期。冷却按窗口、卡分别记录。
const routeStickyMap = new Map()
const STICKY_MAX_CHARS = 200

function routeStickyTurns(cfg) {
  const n = Number(routeOption(cfg, 'routeSticky', 2))
  return Number.isFinite(n) && n >= 0 ? n : 2
}
function routeStickyClear(agentId, reason) {
  const sticky = routeStickyMap.get(agentId)
  if (!sticky) return
  routeStickyMap.delete(agentId)
  log('route: sticky clear ' + reason + ' card=' + sticky.cardId)
}
function routeStickySet(agentId, hit, turn, cfg, evidence) {
  const n = routeStickyTurns(cfg), t = Number(turn)
  if (!n || !Number.isFinite(t) || !evidence) {
    routeStickyClear(agentId, 'empty')
    return
  }
  routeStickyMap.set(agentId, { cardId: hit.card.id, atTurn: t, untilTurn: t + n, hit, evidence })
}

// 手改 Markdown 可能没有递增 revision。每次持有及最终组装时都检查正文和资格。
// 更正只刷新同卡证据，不延长原定期限，也不把旧值和新值拼在一起。
function routeStickyRefresh(agentId, sticky, current) {
  if (!activeCard(current) || !routeCardUsable(current, '') || current.title !== sticky.hit.card.title) {
    routeCooldownMap.get(agentId)?.delete(sticky.cardId)
    routeStickyClear(agentId, 'inactive')
    return false
  }
  const old = sticky.hit.card
  if (old.revision !== current.revision || old.body !== current.body) {
    sticky.hit = { ...sticky.hit, card: current }
    if (old.body !== current.body) sticky.evidence = routeRender(sticky.hit, ROUTE_MAX_CHARS).evidence
  }
  return true
}

/**
 * sticky 续期前的话题校验（2026-12-02）。
 * 为什么要：sticky 只按 turn 数过期，话题早换了它还挂着，于是「上一轮那张卡的后续」
 * 会被上一轮的无关卡占位。这里检查当前消息和这张卡还有没有词面关系，
 * 没有就提前释放，让路由重新判断。
 * 未通过可用性检查的卡不会续用。
 */
function routeStickyTopicAlive(sticky, text) {
  const card = sticky && sticky.hit && sticky.hit.card
  if (!card) return false
  const hay = String(text || '').toLowerCase()
  if (!hay) return false
  // 泛指只放行短承接句，避免「那明天去哪里旅行」这样的新问题继承旧卡。
  const plain = hay.replace(/[\s\p{P}\p{S}]/gu, '')
  if (/^(?:那|这|這|它|其|上面|前面|刚才|剛才|继续|繼續|接着|接著|然后|然後|后来|後來|第[一二三]条)(?:段|个|個|条|條|部分|说|說|讲|講|怎么样|怎麼樣)?(?:的?[呢吗嗎])?$/.test(plain)) return true
  if (/^(?:那|那它|它)?(?:现在|現在|目前|如今)(?:是|为|為)?(?:多少|几|幾|什么|什麼)?(?:了|呢|吗|嗎)?$/.test(plain)) return true
  const hints = routeCardHints(card)
  // 第一次命中时留下的证据词（可能是 route 级关键词），命中其一就算还在话题上
  const hitWords = Array.isArray(sticky.hit && sticky.hit.hits) ? sticky.hit.hits : []
  const terms = [...hints.strong, ...hints.alias, ...hints.event, ...hitWords]
  for (const route of Array.isArray(card.routes) ? card.routes : []) {
    const tail = String(route).split('/').pop()
    if (tail) terms.push(tail)
  }
  for (const t of terms) {
    if (t && routeTermHit(hay, t, true)) return true
  }
  return false
}

/** 这个 topic 的 cards 列表是否覆盖某张卡（含枢纽卡自动展开出来的子卡）。 */
function routeTopicCoversCard(topic, cardId) {
  if (!Array.isArray(topic.cards)) return false
  return topic.cards.some((id) => id === cardId || cardId.startsWith(id + '-'))
}
/**
 * sticky 卡所属的**任一** topic 命中 not_keywords → 立即清除，本轮不注入（否定优先）。
 * 不能只比对 sticky.topicId：同一张卡可能被多个 topic 引用，
 * 只认命中时那一个 topic 会漏掉挂在另一个 topic 上的负关键词。
 */
function routeStickyExcluded(sticky, userText, cfg) {
  if (routeOption(cfg, 'routeNotKeys', true) === false) return false
  const index = readRouteIndex()
  if (!index) return false
  const cardId = String(sticky.cardId || '')
  if (!cardId) return false
  const hay = String(userText || '').toLowerCase()
  for (const domain of index.domains) {
    for (const topic of domain.topics) {
      if (!Array.isArray(topic.notKeywords) || !topic.notKeywords.length) continue
      if (!routeTopicCoversCard(topic, cardId)) continue
      if (topic.notKeywords.some((term) => routeTermHit(hay, term, true))) return true
    }
  }
  return false
}
function routeComposeSticky(sticky, max = STICKY_MAX_CHARS) {
  return routeCompact(sticky.hit, sticky.evidence, Math.min(max, STICKY_MAX_CHARS), '保持')
}

function routeForgetWindow(key) {
  routePending.delete(key)
  routeStickyMap.delete(key)
  routeCooldownMap.delete(key)
}

function routeSession(ctx) {
  return ctx?.session?.id ?? ctx?.sessionId ?? ctx?.agent?.sessionId
}

function routeRememberClaim(agentId, message, turn, session) {
  if (!agentId || !message || message.role !== 'user') return
  const key = String(agentId)
  let prev = routePending.get(key)
  if (prev && (prev.session !== session || Number(turn) < Number(prev.turn) ||
      Date.now() - prev.at > ROUTE_PENDING_TTL_MS)) {
    routeForgetWindow(key)
    prev = null
  }
  const sameTurn = prev && String(prev.turn) === String(turn)
  if (!sameTurn && prev) routePending.set(key, { turn, session, at: Date.now(), text: '' })
  const source = message.source
  if (source && source.kind && source.kind !== 'user') return // 跳过系统/工具/运行时上下文的注入消息
  const blocks = Array.isArray(message.content) ? message.content : []
  const text = blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
  if (!text) return
  if (!prev && routePending.size >= ROUTE_PENDING_MAX) {
    // 只淘汰最旧的，别把别的 agent 正在组装的那一条一起清掉
    const oldest = routePending.keys().next().value
    if (oldest !== undefined) routeForgetWindow(oldest)
  }
  routePending.set(key, { turn, session, text: sameTurn && prev.text ? prev.text + '\n' + text : text, at: Date.now() })
  // 走到这里说明是一条真实用户消息（非 user 来源、无文本的都已在上面 return），
  // 正好是「连续几条没写 journal」的计数点。
  cadenceBump(agentId, turn)
}

// ── 写入前的结构残留校验（防呆，不是修复） ─────────────────────
// 模型有时会把工具调用的结构边界当成正文写进参数值里（<parameter name="where">…</parameter>、
// <｜｜DSML｜｜ …、<invoke> …）。这发生在生成侧，改工具说明治不了；
// 唯一能做的是入盘前拦一道：命中就拒写 + 指名到字段，让模型重写。
// 刻意不自动清洗：清洗要猜「哪里是标签、哪里是真内容」，猜错会静默吃掉真实记忆，
// 而且问题被掩盖——模型不知道自己写坏了，下次继续写。
// 闭合标签同样要拦：它单独出现时也是「边界被写进值里」的证据。
const STRUCTURAL_RESIDUE = [
  /<parameter/i,
  /<\/parameter/i,
  /parameter\s+name\s*=/i,
  /DSML/i,
  /<invoke\b/i,
  /<\/invoke\b/i,
  /<function_calls\b/i,
  /<\/function_calls\b/i,
  /antml:[a-z_]+/i,
  /<\/(?:talked|where|quote|open|summary|card|time|status|entries|text|title|scope|routes)>/i,
]

/** 返回命中的结构标记原文，干净内容返回 ''。 */
function findStructuralResidue(value) {
  const text = String(value == null ? '' : value)
  if (!text) return ''
  for (const pattern of STRUCTURAL_RESIDUE) {
    const hit = text.match(pattern)
    if (hit) return hit[0]
  }
  return ''
}

/**
 * 四个写入工具共用的一道关：任一字段命中就整批拒写。
 * 报错必须说清三件事——第几条、哪个字段、命中了什么标记；只说「内容有问题」
 * 等于让模型自己猜，它会原地重试。
 * @param {string} tool 工具名
 * @param {Array<[string, unknown]>} fields [字段标签, 值] 列表
 * @returns {string} 命中时的报错文案，干净内容返回 ''
 */
function structuralResidueError(tool, fields) {
  for (const [label, value] of fields) {
    const hit = findStructuralResidue(value)
    if (hit) {
      return tool + ' rejected: ' + label + ' contains structural marker "' + hit + '"' +
        ' — rewrite that field as plain text (no tags, no parameter wrappers)'
    }
  }
  return ''
}

/** journal_write 要查的字段（正文 + 索引元数据）。 */
const JOURNAL_RESIDUE_FIELDS = ['summary', 'talked', 'where', 'quote', 'open', 'time', 'status', 'card']

export function mount(host, opts = {}) {
  // 兜底：有的宿主只传 opts.workspaceRoot，不走适配层的 setWorkspace()。
  // 包一层 try/catch——workspace 配置错不该让整个 mount 挂掉，
  // 最坏情况只是 workspace_write 不注册，记忆工具照常可用。
  if (opts.workspaceRoot) {
    try {
      setWorkspace(opts.workspaceRoot)
    } catch (err) {
      log('workspace: mount 设置失败', String(err && err.message))
    }
  }
  const useHttp = opts.http !== false && process.env.DSH_MEMORY_HTTP !== '0'
  // 按 profile 裁剪工具：chat 只保留日常检索/写入，维护类（stats/sync/restore）不挂。
  // 用黑名单而不是白名单——插件升级新增工具时默认仍会注册，不会漏挂。
  const excludeTools = new Set(Array.isArray(opts.toolsExclude) ? opts.toolsExclude.map(String) : [])
  const registeredTools = []
  // A read can collide with a transaction that lands mid-read. Retry only the
  // flagged races, and retry outside the ticket so the retry takes a fresh lock
  // instead of re-entering the one that just conflicted. Semantic 409s (stale
  // preview, ineligible source, reused op id) are never retried.
  const RETRY_ROUNDS = 2
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const withRetry = (execute) => async (...args) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await execute(...args)
      } catch (error) {
        if (!error || error.retriable !== true || attempt >= RETRY_ROUNDS) throw error
        log('retrying after transient conflict:', error.message)
        await pause(8 * (attempt + 1))
      }
    }
  }
  const registerTool = (descriptor) => {
    if (excludeTools.has(String(descriptor && descriptor.name))) {
      log('tool skipped by profile:', descriptor.name)
      return undefined
    }
    // These handlers read an entire record and then replace it. Keep the read and write under one ticket.
    if (['memory_restore','memory_summarize','memory_forget','memory_retag','memory_get'].includes(descriptor.name)) {
      const execute = descriptor.execute
      descriptor.execute = async (...args) => withEntriesLock(() => execute(...args))
    }
    if (typeof descriptor.execute === 'function') descriptor.execute = withRetry(descriptor.execute)
    const result = host.tools.register(descriptor)
    registeredTools.push(descriptor.name)
    return result
  }
  ensureStore()
  log('store ready at', DIR)

  /*
   * 版本检查：每天一次，异步跑，失败静默。
   * 只提示不升级——Android 侧载和桌面 dsh plugin add 的升级路径不同，
   * 跨渠道自动升级容易装坏。结果挂到 globalThis 供管理页/诊断读取。
   */
  void (async () => {
    try {
      const { readFile } = await import('node:fs/promises')
      const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
      const found = await checkForUpdate({ home: DIR, pkg })
      if (found) {
        globalThis.__tanMemoryUpdate = found
        log('update available:', found.name, found.current, '->', found.latest)
      }
    } catch {
      // 版本检查是锦上添花，任何失败都不能影响记忆本身
    }
  })()

  // ── L1 注入 ────────────────────────────────────────────────
  // section() 若返回 disposer，就支持在 L1 改动后重新发布，实现免重启生效。
  let disposeSection
  // Older hosts may omit the tool execution context. Infer a window only
  // while this mount has observed exactly one distinct session.
  let soleAgentId
  function observeAgent(id) {
    if (!id) return
    if (soleAgentId === undefined) soleAgentId = String(id)
    else if (soleAgentId !== String(id)) soleAgentId = null
  }

  function publishSection() {


    const l1Text = readL1()
    const body = '## 长期记忆（用户档案）\n\n' + l1Text
    // 快照不可靠（读失败 → 空串）时不给动态段：宁可这行暂时缺，也不和未知的手写段打架。
    const showRecent = Boolean(l1Text) && !/^##\s*最近收尾\s*$/m.test(l1Text)
    const tail =
      '\n\n当用户提到过去的事情而这里没有记录时，先调用 memory_search 再回答。' +
      '不要声称记得未经检索确认的内容。记忆无命中时可以用 session_search 检索原始会话存档（L3），再用 session_get 读取上下文。' +
      '\n\n当用户明确表达长期偏好、原则或决定时，调用 memory_add 记一条（一句话，≤' +
      MAX_ENTRY_CHARS +
      ' 字，越短越好）。' +
      '不要记录一次性情绪、猜测，或用户没有明说的内容。'
    if (typeof disposeSection === 'function') {
      try {
        disposeSection()
      } catch {
        /* ignore */
      }
      disposeSection = undefined
    }
    try {
      disposeSection = host.systemPrompt.section({
        name: 'memory:l1',
        order: 200,
        // 会话 id 放在 L1 段：每轮必注入、不会被 onAssemble 覆盖。
        // 没有它，journal_write 的 window 只能靠 session_sync 反查。
        text: (assemblyContext) => {
          let head = ''
          try {
            const sid = assemblyContext && assemblyContext.agent && assemblyContext.agent.id
            if (sid) {
              observeAgent(sid)
              const win = shortWindowOf(sid)
              if (win) {
                head =
                  '## 当前会话\n- 窗口 id：' +
                  win +
                  '（journal_write 的 window 参数填这个）\n\n'
              }
            }
          } catch {
            /* ignore */
          }
          // inbox 有未归类卡时在 L1 末尾带一行极短提醒（清零即消失）
          try {
            const idx = readRouteIndex()
            if (idx) {
              let n = 0
              for (const d of idx.domains) {
                if (!String(d.label).includes('inbox')) continue
                for (const t of d.topics || []) n += (t.cards || []).length
              }
              if (n) head += '[索引提醒] inbox 有 ' + n + ' 张待归类卡（看 topics.index.md 的 inbox 段）\n\n'
            }
          } catch {
            /* ignore */
          }
          // 惰性体检（7 天节流，同进程只判断一次）+ 滚动快照（24h + 有变化才拍）。
          // 不依赖会话级定时器：窗口一关 schedule 就不触发，而这里只要开 App 聊天就必然跑到。
          try {
            if (!healthBootstrapped) {
              healthBootstrapped = true
              ensureRollingSnapshot()
            }
            const hIssues = lazyHealthCheck()
            if (hIssues.length) {
              head += '[体检] ' + hIssues.length + ' 项异常：' + String(hIssues[0]).slice(0, 60) + '…（跑 memory_tools/index-check.mjs 看详情）\n\n'
            }
          } catch {
            /* 体检失败不影响注入 */
          }
          // 手写判定用发布时的 L1 快照（showRecent）；journal 那半每轮现取（有 mtime 缓存）。
          return head + body + (showRecent ? journalRecentSection() : '') + tail
        },
        interpolate: false,
      })
    } catch (err) {
      log('systemPrompt.section failed:', String(err && err.message))
    }
  }

  publishSection()
  log('L1 section published:', typeof disposeSection === 'function' ? 'reloadable' : 'static')

  // ── 专题硬路由：命中才注入卡摘要，无关闲聊零注入 ──────────────
  // 独立 section（order 201），L1 段保持静态串，一个字都不改。
  let disposeRouteSection
  function takeRouteEntry(agentId) {
    const key = String(agentId)
    const entry = routePending.get(key)
    if (!entry) return null
    if (Date.now() - entry.at > ROUTE_PENDING_TTL_MS) {
      routeForgetWindow(key)
      return null
    }
    return entry
  }
  function publishRouteSection() {
    if (typeof disposeRouteSection === 'function') {
      try {
        disposeRouteSection()
      } catch {
        /* ignore */
      }
      disposeRouteSection = undefined
    }
    try {
      disposeRouteSection = host.systemPrompt.section({
        name: 'memory:route',
        order: ROUTE_SECTION_ORDER,
        interpolate: false,
        text: (assemblyContext) => {
          const agentId = assemblyContext?.agent?.id
          observeAgent(agentId)
          const __body = (() => {
          try {
            if (!agentId) return ''
            const entry = takeRouteEntry(agentId)
            if (!entry || !entry.text) return ''
            const session = routeSession(assemblyContext)
            if (session != null && entry.session != null && session !== entry.session) return ''
            if (assemblyContext.turn != null && String(assemblyContext.turn) !== String(entry.turn)) return ''
            // 同轮可能重绘；否定、未命中不能沿用上一稿的 hit。
            entry.hit = entry.sticky = entry.reminders = null
            entry.fallback = false
            // 催办优先：用户点过名要催的事，一旦话题相关就先提一句。
            // 但催办回答「还差哪几步」，卡回答「这件事的来龙去脉」——两种信息不是一回事，
            // 所以命中催办后再跑一次 routeMatch，命中就追加一段卡摘要（≤400 字）。
            try {
              const hits = reminderHits(entry.text)
              entry.reminders = hits
              if (hits.length) {
                routeStickyClear(agentId, 'reminder')
                lastRouteKind = 'reminder'
                log('route: reminder hit ' + hits.map((h) => h.id).join(','))
                const reminderText = reminderCompose(hits)
                try {
                  const cardHit = routeMatch(entry.text, agentId)
                  if (cardHit) {
                    const cardText = routeCompose(cardHit, 400)
                    if (cardText) {
                      lastRouteCardId = cardHit.card.id
                      routeMarkFired(agentId, cardHit.card.id, entry.turn)
                      return reminderText + '\n\n' + cardText
                    }
                  }
                } catch {
                  /* 附带失败不影响催办 */
                }
                return reminderText
              }
            } catch (err) {
              log('route: reminder 匹配失败', String(err && err.message))
            }
            const cfg = readRetrievalConfig()
            // 0) 全局否定：范围是全局意图，清所有 agent 的 sticky，本轮零注入，也不补扫。
            const globalBad = routeGlobalNegated(entry.text, cfg)
            if (globalBad) {
              routeStickyMap.clear()
              log('route: skip global_not_keys hit=' + globalBad)
              lastRouteKind = 'miss'
              return ''
            }
            let sticky = routeStickyMap.get(agentId)
            if (sticky && (!routeStickyTurns(cfg) || !Number.isFinite(Number(entry.turn)) ||
                Number(entry.turn) <= sticky.atTurn || Number(entry.turn) > sticky.untilTurn)) {
              routeStickyClear(agentId, 'expire')
              sticky = null
            }
            if (sticky && !routeStickyRefresh(agentId, sticky, readTopic(sticky.cardId))) sticky = null
            let stickyClearedByNegative = false

            // 4) 负关键词清除优先：sticky 卡所在 topic 被否定 → 清 sticky，不注入 sticky。
            if (sticky && routeStickyExcluded(sticky, entry.text, cfg)) {
              routeStickyClear(agentId, 'not_keywords')
              sticky = null
              stickyClearedByNegative = true
            }
            const hit = routeMatch(entry.text, agentId)
            if (!hit) {
              // 负关键词刚清掉 sticky：本轮不注入，也不拿补扫顶上来。
              if (stickyClearedByNegative) {
                lastRouteKind = 'miss'
                return ''
              }
              // 2) 未命中但 sticky 未过期：注入精简版；不再走补扫（sticky 卡不参与补扫）。
              // 话题漂移提前释放：sticky 只按 turn 数过期，话题早换了它还挂着，
              // 会让「上一轮的后续」被无关卡占位。当前消息和这张卡没有词面关系就释放。
              if (sticky && !routeStickyTopicAlive(sticky, entry.text)) {
                routeStickyClear(agentId, 'topic_drift')
                sticky = null
              }
              if (sticky) {
                entry.hit = null
                entry.fallback = false
                entry.sticky = sticky
                lastRouteCardId = sticky.cardId
                lastRouteKind = 'sticky'
                log('route: sticky hold card=' + sticky.cardId + ' turn=' + entry.turn + ' until=' + sticky.untilTurn)
                return routeComposeSticky(sticky).text
              }
              // 7) 无 sticky 才补扫；补扫不设 sticky，避免把低置信卡黏住。
              const fb = routeFallbackMatch(entry.text, cfg)
              if (!fb) {
                lastRouteKind = 'miss'
                return ''
              }
              log('route: fallback low-confidence card=' + fb.card.id + ' score=' + fb.score)
              entry.hit = fb
              entry.fallback = true
              entry.sticky = null
              lastRouteKind = 'fallback'
              routeMarkFired(agentId, fb.card.id, entry.turn)
              return routeComposeFallback(fb)
            }

            if (sticky && sticky.cardId !== hit.card.id) routeStickyClear(agentId, 'replace')
            if (routeCooldownHit(agentId, hit.card.id, entry.turn, cfg)) {
              log('route: skip cooldown ' + hit.card.id + ' turn=' + entry.turn)
              // 8) sticky 保持期间不因 cooldown 断片：同卡命中被 cooldown 拦下时，改走 sticky 保持。
              if (sticky && sticky.cardId === hit.card.id) {
                entry.hit = null
                entry.fallback = false
                entry.sticky = sticky
                lastRouteCardId = sticky.cardId
                lastRouteKind = 'sticky'
                log('route: sticky hold card=' + sticky.cardId + ' turn=' + entry.turn + ' until=' + sticky.untilTurn + ' (cooldown)')
                return routeComposeSticky(sticky).text
              }
              lastRouteKind = 'miss'
              return ''
            }

            // 5) 新命中替换旧 sticky；1) 命中后设 untilTurn = 当前 turn + stickyTurns。
            // 无 assemble 的宿主以初稿为准，有 waterfall 时再以实际预算的结果覆盖。
            const draft = routeRender(hit, ROUTE_MAX_CHARS)
            routeStickySet(agentId, hit, entry.turn, cfg, draft.evidence)
            entry.hit = hit
            entry.fallback = false
            entry.sticky = null
            lastRouteKind = 'hit'
            routeMarkFired(agentId, hit.card.id, entry.turn)
            return draft.text
          } catch (err) {
            log('route: 注入失败，回退纯 L1', String(err && err.message))
            lastRouteKind = 'error'
            return ''
          }
          })()


          try {
            if (lastRouteKind) {
              const k = lastRouteKind
              const withCard = k === 'hit' || k === 'fallback' || k === 'sticky'
              logRouteHit(agentId, k, withCard ? lastRouteCardId : '')
            }
          } catch { /* 不影响注入 */ }
          lastRouteKind = ''
          lastRouteCardId = ''
          return __body
        },
      })
    } catch (err) {
      log('systemPrompt.section failed (route):', String(err && err.message))
    }
  }

  const onClaimed = (payload) => {
    try {
      observeAgent(payload?.agent?.id)
      routeRememberClaim(
        payload && payload.agent && payload.agent.id,
        payload && payload.message,
        payload && payload.turn,
        routeSession(payload),
      )
    } catch (err) {
      log('route: claim 记录失败', String(err && err.message))
    }
  }
  host.on('agent/inbox/claimed', onClaimed)

  // C · 预算：section.text(context) 拿不到系统提示总长；在 system-prompt/assemble
  // waterfall 里能拿到已渲染的全部 sections，所以预算在这里做。
  const onAssemble = async (assembly, context, next) => {
    const out = await next()
    try {
      const agentId = context && context.agent && context.agent.id
      if (!agentId) return out
      const entry = takeRouteEntry(agentId)
      const routeSection = Array.isArray(out.sections) ? out.sections.find((s) => s.name === 'memory:route') : null
      if (!routeSection) {
        // 拿不到 assembly sections 时退化为 cap-only：保留 section 回调里已按 800 拼好的文本。
        log('route: budget cap-only (no assembly total)')
        return out
      }
      const session = routeSession(context)
      if (!entry?.text || (session != null && entry.session != null && session !== entry.session) ||
          (context.turn != null && String(context.turn) !== String(entry.turn))) {
        routeSection.text = ''
        return out
      }
      // 出错时也不能把未复核的初稿（可能含旧值）送到宿主。
      const before = [...String(routeSection.text)].length
      routeSection.text = ''
      const cfg = readRetrievalConfig()
      const { capChars, ratio } = routeBudgetConfig(cfg)
      // 分母排除路由段自身，避免「预算取决于自己」；工具 schema 不在 sections 里，这里只算提示词段。
      let rest = 0
      for (const section of out.sections) {
        if (section.name === 'memory:route') continue
        rest += [...String(section.text || '')].length
      }
      const dynamic = Math.min(Math.floor(capChars), Math.round(rest * ratio))
      if (entry.reminders?.length) {
        routeSection.text = dynamic > 0 ? routeTruncate(reminderCompose(entry.reminders), dynamic) : ''
        return out
      }
      if (!entry.hit && !entry.sticky) {
        // 无专题命中：只有回指词才补扫 journal 收尾（≤150 字），否则零注入。
        const recall = dynamic > 0 ? journalRecallText(entry.text, Math.min(150, dynamic)) : ''
        routeSection.text = recall
        if (recall) log('route: journal recall chars=' + [...recall].length)
        return out
      }
      if (entry.hit && !entry.fallback) {
        // 初稿被丢弃时不能把它当成已投递的证据，也不能让冷却拦住下次重问。
        routeStickyMap.delete(agentId)
        routeCooldownMap.get(agentId)?.delete(entry.hit.card.id)
      }
      if (dynamic <= 0) return out
      const pendingHit = entry.sticky?.hit || entry.hit
      const current = readTopic(pendingHit.card.id)
      let nextText
      if (entry.sticky) {
        if (routeStickyMap.get(agentId) !== entry.sticky ||
            !routeStickyRefresh(agentId, entry.sticky, current)) return out
        const held = routeComposeSticky(entry.sticky, dynamic)
        nextText = held.text
        if (held.evidence) entry.sticky.evidence = held.evidence
      } else {
        if (!activeCard(current) || !routeCardUsable(current, entry.text) ||
            current.title !== pendingHit.card.title) return out
        entry.hit = { ...pendingHit, card: current }
        if (entry.fallback) {
          nextText = routeComposeFallback(entry.hit, Math.min(200, dynamic))
        } else {
          const rendered = routeRender(entry.hit, dynamic)
          nextText = rendered.text
          if (rendered.evidence) {
            routeStickySet(agentId, entry.hit, entry.turn, cfg, rendered.evidence)
            routeMarkCooldown(agentId, current.id, entry.turn)
          }
        }
      }
      // 有专题命中：收尾只作附注（≤80 字），且要有回指词才加，避免每轮都挂。
      const note = journalNoteText(entry.text)
      if (note) {
        const room = dynamic - [...nextText].length
        if (room > 12) nextText = nextText + '\n' + routeTruncate(note, room - 1)
      }
      routeSection.text = nextText
      log('route: budget total=' + rest + ' ratio=' + ratio + ' cap=' + capChars + ' -> ' + [...nextText].length + ' chars (was ' + before + ')')
    } catch (err) {
      log('route: budget 失败', String(err && err.message))
    }
    return out
  }
  host.on('system-prompt/assemble', onAssemble, { prepend: true })
  publishRouteSection()
  log('route section published:', typeof disposeRouteSection === 'function' ? 'reloadable' : 'static')
  if (!readRouteIndex()) log('route: 没找到 memory/topics.index.md，专题卡不会被注入')



  let disposeCadenceSection
  function publishCadenceSection() {
    if (typeof disposeCadenceSection === 'function') {
      try {
        disposeCadenceSection()
      } catch {
        /* ignore */
      }
      disposeCadenceSection = undefined
    }
    try {
      disposeCadenceSection = host.systemPrompt.section({
        name: 'memory:cadence',
        order: 202,
        interpolate: false,
        text: (assemblyContext) => cadenceText(assemblyContext && assemblyContext.agent && assemblyContext.agent.id),
      })
    } catch (err) {
      log('systemPrompt.section failed (cadence):', String(err && err.message))
    }
  }
  publishCadenceSection()
  log('cadence section published:', typeof disposeCadenceSection === 'function' ? 'reloadable' : 'static')

  // ── 工具：检索 ─────────────────────────────────────────────
  registerTool(
    defineTool({
      name: 'memory_search',
      description:
        'Search long-term memory for facts, preferences and decisions recorded in earlier conversations. ' +
        'Call this whenever the user refers to something from before, instead of assuming you do not remember. ' +
        'Use it for 方案是什么 / 怎么做的 / 长期事实 / 偏好 / 决策. ' +
        'Do NOT use it for 什么时候做的 / 哪个窗口 / 结没结 / 还有哪些没落 — those are timeline questions, use journal_recall. ' +
        'Do NOT use it for 原话 / 逐字引用 — use session_search. ' +
        '（选我：一句话事实/偏好。要四源全景用 memory_recall；要时间线/窗口用 journal_recall；要逐字原话用 session_search.）',
      parameters: {
        query: { type: 'string', required: true, description: 'Keywords describing what to recall.' },
        scope: {
          type: 'string',
          description: 'Optional scope filter.',
          enum: ['个人', '项目', '文学宇宙', '工作', '杂项'],
        },
        limit: { type: 'number', description: 'Max results, default 8, max 20. Raise it when the topic spans many entries.' },
        project: { type:'string' }, route: { type:'string' },
        force: {
          type: 'boolean',
          description:
            'Include superseded/archived cards (they are skipped by default). Use when the user explicitly asks about an old version.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            results: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  type: { type: 'string' },
                  id: { type: 'string', required: true },
                  title: { type: 'string' },
                  updated_at: { type: 'string' },
                  text: { type: 'string', required: true },
                  kind: { type: 'string' },
                  scope: { type: 'string' },
                  importance: { type: 'string' },
                  created_at: { type: 'string' },
                  canon: { type: 'string', required: true },
                  matched: { type: 'boolean', required: true },
                  span: {
                    oneOf: [
                      { type: 'null' },
                      {
                        type: 'object',
                        additionalProperties: false,
                        properties: { start: { type: 'number', required: true }, end: { type: 'number', required: true } },
                      },
                    ],
                  },
                  matched_terms: { type: 'array', items: { type: 'string' }, required: true },
                  hit_layer: { type: 'string', required: true },
                  low_confidence: { type: 'boolean', required: true },
                  relevance: { type: 'number', required: true },
                  score: { type: 'number', required: true },
                  confidence: { type: 'string', required: true },
                  superseded: { type: 'boolean', required: true },
                  archived: { type: 'boolean', required: true },
                },
              },
            },
            idx_version: { type: 'string', required: true },
            total_related: { type: 'number', required: true },
            returned: { type: 'number', required: true },
            hint: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('memory_search', args)
        const retrievalCfg = readRetrievalConfig()
        const v2 = searchV2Enabled(retrievalCfg)
        const idxVersion = v2 ? '2' : '1'
        const limit = Math.min(Math.max(Number(args.limit) || 8, 1), 20)
        const force = args.force === true
        const { tokens, base, extra, alias } = expandTokens(args.query || '')
        const queryText = (stripDateTokens(args.query || '') || String(args.query || '')).trim().toLowerCase()
        const inScope = (scope) => (!args.scope ? true : scope === args.scope)

        if (!tokens.length) {
          return { results: [], idx_version: idxVersion, total_related: 0, returned: 0, hint: '查询里只有虚词或时间词，没有实义关键词。换一个具体的名词 / 项目名 / 代号再试；想问「什么时候 / 哪个窗口」用 journal_recall，想要原话用 session_search。没有查到就如实说不记得，不要编造。' }
        }


        const view = visibleStore()
        const allEntries = force ? view.allEntries : view.entries
        const allTopics = (force ? view.allTopics : view.topics).filter(t=>(!args.project || t.project===args.project) && (!args.route || t.routes?.includes(args.route)))
        const facts = rankFacts(allEntries,args)
        const idf = makeIdf(tokens, allEntries, allTopics, alias)
        // 短查询单字兜底只给 v2 用；chars 为空（长查询/纯拉丁）时整条通道关闭。
        const shortChars = v2 ? shortQueryChars(args.query || '') : []
        const charCtx = shortChars.length ? { chars: shortChars, idf: makeCharIdf(shortChars, allEntries, allTopics) } : null

        const range = parseDateRange(args.query || '')
        const hits = []
        const partialHits = []
        // 关键词通道（P1-2）：memory_search 与 memory_recall 共用 topics.index.md 的关键词，
        // 不再出现「同一个词 recall 查得到、search 查不到」。
        const kwHits = []
        const kwIndex = buildKeywordIndex()
        for (const t of allTopics) {
          if (!inScope(t.scope) || t.searchable === false) continue
          // 默认跳过被覆盖/已归档的卡；force:true 才返回并在结果里打标。
          if (!force && (String(t.superseded_by || '').trim() || String(t.status || '') === 'archived')) continue
          const s = v2 ? scoreTopicV2(t, base, idf, queryText, charCtx, extra) : { ...scoreTopic(t, tokens, idf, queryText), layer: '正文', partial: 0, partialScore: 0 }
          const kwHit = keywordHitOf(kwIndex, t.id, queryText)
          let boost = 0
          if (range) {
            const day = String(t.updated_at || '').slice(0, 10)
            if (day && day >= range.from && day <= range.to) boost = 0.03
          }
          if (t.canon === '同人' || t.canon === '待确认') boost -= 0.15
          const canon = t.canon || ''
          if (s.c < MIN_COVERAGE && !s.exact && kwHit) {

            kwHits.push({ type: 'topic', t, ...s, canon, layer: '关键词', c: 0.5, score: 0.5, matches: kwHit.n, partial: 0, partialScore: 0 })
            continue
          }
          if (s.c <= 0 && !s.exact) {
            if (v2 && s.partial >= MIN_PARTIAL) partialHits.push({ type: 'topic', t, ...s, canon, layer: '部分', score: s.partialScore })
            continue
          }
          // 关键词命中但正文分数够门槛的卡也进兜底表：keepHits 的相对截断可能把它砍掉，
          // 合并时按 id 去重，正文保留则不重复。
          if (kwHit) {
            kwHits.push({ type: 'topic', t, ...s, canon, layer: '关键词', c: 0.5, score: 0.5, matches: kwHit.n, partial: 0, partialScore: 0 })
          }
          hits.push({ type: 'topic', t, ...s, canon, score: s.score + boost })
        }

        // 实体/关系加分：查询里出现某实体（含别名）时，关联的卡片/条目上浮。
        const entities = readEntities()
        if (entities.length) {
          for (const h of [...hits, ...partialHits]) {
            for (const ent of entities) {
              const names = [ent.name, ...(ent.aliases || [])].filter(Boolean)
              if (!names.some((n) => queryText.includes(String(n).toLowerCase()))) continue
              if (h.type === 'topic' && (ent.cards || []).includes(h.t.id)) h.score += Number(ent.boost) || 0.12
              else if (h.type === 'entry' && (ent.entries || []).includes(h.e.id)) h.score += (Number(ent.boost) || 0.12) * 0.6
            }
          }
        }
        if (!facts.length && hits.length === 0 && partialHits.length === 0 && kwHits.length === 0) {
          return { results: [], idx_version: idxVersion, total_related: 0, returned: 0, hint: '记忆中无命中。涉及具体日期、原话或细节时，请用 session_search（可带 date_from/date_to）检索原文。' }
        }

        let final = []
        let lowConfidence = false
        let partialOnly = false
        let totalRelated = 0
        if (hits.length || kwHits.length) {
          // 关键词卡不混进 keepHits：它的相对截断（top×0.7）会把 0.5 的兜底卡当噪音切掉。
          // 正文卡过滤完再追加，limit 没满时总能露出来。
          let keptAll = keepHits(hits)
          if (kwHits.length) {
            const seen = new Set(keptAll.map((h) => (h.type === 'topic' ? h.t.id : h.e.id)))
            const extra = kwHits.filter((h) => !seen.has(h.t.id))
            if (extra.length) {
              extra.sort((a, b) => b.matches - a.matches)
              keptAll = keptAll.concat(extra)
            }
          }
          totalRelated = keptAll.length
          const kept = keptAll.slice(0, limit)
          if (kept.length) {
            final = kept
            // 只有过门槛的才算确定命中；不足门槛的逐条标 low_confidence。
            lowConfidence = !final.some((h) => h.c >= MIN_COVERAGE || h.exact)
          } else {
            // 有重叠但没过门槛：不装确定，给 top 几条并标低置信，避免「返回空＝没记」的沉默失败。
            final = (v2 ? sortCanon(hits) : hits.slice().sort((a, b) => b.score - a.score)).slice(0, Math.min(v2 ? 3 : 2, limit))
            totalRelated = final.length
            lowConfidence = final.length > 0
          }
        } else {

          final = sortCanon(partialHits).slice(0, limit)
          totalRelated = partialHits.length
          lowConfidence = true
          partialOnly = true
        }

        if (v2) {
          // 关键词卡不参与 sortCanon 的 canon 排序：它们同分 0.5，按 canon 会把「待确认」的
          // 角色设定卡压到 budget 截断线外。正文排完，关键词卡内部按命中词数排。
          const kwFinal = final.filter((h) => h.layer === '关键词')
          if (kwFinal.length) {
            const rest = sortCanon(final.filter((h) => h.layer !== '关键词'))
            kwFinal.sort((a, b) => b.matches - a.matches || canonRank(a.canon) - canonRank(b.canon))
            final = rest.concat(kwFinal)
          } else {
            final = sortCanon(final)
          }
        }

        totalRelated += facts.length
        const merged = []
        let cardAt = 0, factAt = 0
        while (merged.length < limit && (cardAt < final.length || factAt < facts.length)) {
          if (cardAt < final.length && (factAt === facts.length || final[cardAt].score >= facts[factAt].score)) merged.push(final[cardAt++])
          else merged.push(facts[factAt++])
        }
        final = merged
        partialOnly = partialOnly && !facts.length
        lowConfidence = final.length > 0 && !final.some(h => h.exact || h.c >= MIN_COVERAGE)
        log('[mem-recall] q="' + String(args.query || '') + '" idx=' + idxVersion + ' top:' + final.map((h) => '(' + (h.type === 'topic' ? h.t.id : h.e.id) + ',' + Math.round(h.score * 1000) / 1000 + ')').join(' ') + ' injected=' + final.length)



        const refUpdates = []
        for (const hit of final) {
          if (hit.type !== 'entry') continue
          refUpdates.push({ id: hit.e.id, last_ref_at: new Date().toISOString() })
        }
        if (refUpdates.length) {
          try {
            withEntriesLock(() => rewriteEntries(refUpdates, true))
          } catch (err) {
            log('refs update failed:', String(err && err.message))
          }
        }

        let anyWindowCut = false
        const results = final.map((hit) => {
          const layer = partialOnly ? '部分' : (hit.layer || '正文')
          const relevance = partialOnly ? Math.round((hit.partial || 0) * 1000) / 1000 : Math.round(hit.c * 1000) / 1000
          const evidence = hit.type === 'topic' ? String(hit.t.confidence || 'unknown') : 'unknown'
          const superseded = hit.type === 'topic' && Boolean(String(hit.t.superseded_by || '').trim())
          const archived = hit.type === 'topic' && String(hit.t.status || '') === 'archived'
          // 推断卡（inferred）不管相关度多高，都必须标低置信。
          const low = partialOnly || !(hit.c >= MIN_COVERAGE || hit.exact) || evidence === 'inferred'
          const locTokens = partialOnly && charCtx ? charCtx.chars : tokens
          if (hit.type === 'topic') {
            const body = String(hit.t.body || '')
            // 关键词卡是「主题相关」而非「正文命中」：只给 240 字头部，避免整张 600 字窗口
            // 占满 2400 字预算，把同批关键词卡挤出结果。
            if (layer === '关键词') {
              const kwText = body.length > 240 ? body.slice(0, 240) + '…' : body
              return {
                type: 'topic',
                id: hit.t.id,
                title: hit.t.title,
                text: kwText,
                scope: hit.t.scope,
                canon: hit.canon || '',
                updated_at: hit.t.updated_at,
                matched: false,
                span: null,
                matched_terms: [],
                hit_layer: layer,
                low_confidence: low,
                relevance,
                score: Math.round(hit.score * 1000) / 1000,
                confidence: evidence,
                superseded,
                archived,
              }
            }
            const loc = locateHit(body, locTokens, idf)
            if (loc) {
              const w = windowAround(body, loc.span)
              if (w.cut) anyWindowCut = true
              return {
                type: 'topic',
                id: hit.t.id,
                title: hit.t.title,
                text: w.text,
                scope: hit.t.scope,
                canon: hit.canon || '',
                updated_at: hit.t.updated_at,
                matched: true,
                span: loc.span,
                matched_terms: loc.terms,
                hit_layer: layer,
                low_confidence: low,
                relevance,
                score: Math.round(hit.score * 1000) / 1000,
                confidence: evidence,
                superseded,
                archived,
              }
            }
            // 正文没有命中词（只会是标题命中）：退回头部窗口，明确标 matched=false。
            const head = body.length > TOPIC_SNIPPET_CHARS ? body.slice(0, TOPIC_SNIPPET_CHARS) + '…' : body
            if (body.length > TOPIC_SNIPPET_CHARS) anyWindowCut = true
            const titleLoc = locateHit(hit.t.title, locTokens, idf)
            return {
              type: 'topic',
              id: hit.t.id,
              title: hit.t.title,
              text: head,
              scope: hit.t.scope,
              canon: hit.canon || '',
              updated_at: hit.t.updated_at,
              matched: false,
              span: null,
              matched_terms: titleLoc ? titleLoc.terms : [],
              hit_layer: layer,
              low_confidence: low,
              relevance,
              score: Math.round(hit.score * 1000) / 1000,
              confidence: evidence,
              superseded,
              archived,
            }
          }
          const entryText = String(hit.e.text || '')
          const loc = locateHit(entryText, locTokens, idf)
          return {
            type: 'entry',
            id: hit.e.id,
            text: entryText,
            kind: hit.e.kind,
            scope: hit.e.scope,
            importance: hit.e.importance,
            created_at: hit.e.created_at,
            updated_at: hit.e.updated_at,
            canon: hit.canon || '',
            matched: Boolean(loc),
            span: loc ? loc.span : null,
            matched_terms: loc ? loc.terms : [],
            hit_layer: layer,
            low_confidence: low,
            relevance,
            score: Math.round(hit.score * 1000) / 1000,
            confidence: evidence,
            superseded,
            archived,
          }
        })
        // 组装预算 + 去重：同一事实在卡片和条目里重复时只留一处，总字符超预算就截断。
        const budget = []
        let used = 0
        let deduped = 0
        let budgetCut = 0
        let kwBudgetCut = 0
        for (let idx = 0; idx < results.length; idx += 1) {
          const r = results[idx]
          if (r.type === 'entry' && budget.some((p) => p.type === 'topic' && r.text && p.text.includes(r.text))) {
            deduped += 1
            continue
          }
          if (budget.length && used + r.text.length > 2400) {
            budgetCut = results.length - idx
            // 分别数一下被截掉的部分里有多少张「关键词命中」的卡：它们正文没命中，
            // 模型很容易误判成「没记过」。见下文给显性提示。
            for (let k = idx; k < results.length; k += 1) {
              if (results[k] && results[k].hit_layer === '关键词') kwBudgetCut += 1
            }
            break
          }
          used += r.text.length
          budget.push(r)
        }
        // 三种「没返回」的原因分开记：去重是「已在别处列了」，超预算是「装不下」，
        // 超 limit 是「候选本身就没取够」。混成一个数字再统一归因给 limit，就是在编造原因。
        const limitCut = Math.max(0, totalRelated - results.length)
        const notes = []
        // 只有真的给出了候选，才说「以下是低置信候选」
        if (lowConfidence && budget.length > 0) {
          notes.push('相关度低于门槛，以下是低置信候选（low_confidence=true，relevance 为 0-1 分）；若是具体日期/原话，用 session_search 回原文。')
        }
        if (anyWindowCut) {
          notes.push('结果正文是以命中点为中心的窗口（span 指向完整正文）；全文用 memory_get(id) 读取。')
        }
        if (limitCut > 0) {
          notes.push('另有 ' + limitCut + ' 条相关记录超出本次 limit=' + limit + '，调大 limit 或换关键词再查一次。')
        }
        if (budgetCut > 0) {
          notes.push('有 ' + budgetCut + ' 条因单次总字符预算 2400 未返回，调大 limit 不会变多，请换更窄的关键词。')
        }
        if (kwBudgetCut > 0) {
          // 显性信号：这些卡正文没命中、只靠索引关键词命中，被预算截掉了不代表不存在。
          notes.push('其中 ' + kwBudgetCut + ' 张是「关键词命中」的专题卡（正文没匹配，靠 index 的 keywords 命中）——它们存在，要看内容用 memory_recall 或 memory_get。')
        }
        if (deduped > 0) {
          notes.push('另有 ' + deduped + ' 条与已列出的专题卡内容重复，已合并展示。')
        }
        const out = { results: budget, idx_version: idxVersion, total_related: totalRelated, returned: budget.length }
        if (notes.length) out.hint = notes.join(' ')
        return out
      },
    }),
  )

  // ── 工具：聚合检索 ─────────────────────────────────────────
  // 一次调用看四个源。分组返回，不做跨源排序（粒度不同，一把尺子量不准）。
  registerTool(
    defineTool({
      name: 'memory_recall',
      description:
        'Search all four memory sources at once: topic cards, fact entries, journal (what we talked about last time), and raw session archive. ' +
        'Returns them grouped, not merged. Use this first when you need the whole picture; drill down with memory_get / session_get. ' +
        '（选我：四源全景。只要一句话事实用 memory_search；要时间线/窗口用 journal_recall；要逐字原话用 session_search.）',
      parameters: {
        query: { type: 'string', required: true, description: 'Keywords or a natural-language question.' },
        limit: { type: 'number', description: 'Max items per group, default 5, max 10.' },
        project: { type:'string' }, route: { type:'string' },
        scope: { type: 'string', description: 'Optional scope filter for entries.', enum: ['个人', '项目', '文学宇宙', '工作', '杂项'] },
        force: { type: 'boolean', description: 'Include superseded/archived cards. Use when asking about an older version.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', required: true },
            suggest: { type: 'string', required: true },
            cards: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            siblings: { type: 'array', items: { type: 'object', additionalProperties: true } },
            entries: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            journal: { type: 'string', required: true },
            archive: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
            counts: { type: 'object', required: true, additionalProperties: true },
            hint: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('memory_recall', args)
        const { recallAll } = await import('./recall.js')
        const engineApi = {
          expandTokens,
          stripRelativeWords,
          stripDateTokens,
          readRetrievalConfig,
          visibleStore, rankFacts,
          makeIdf,
          scoreTopicV2,
          scoreEntry,
          readRouteIndex,
          routeTermHit,
          buildKeywordIndex,
          keywordHitOf,
          journalQuery,
          journalRecallText,
          journalNoteText,
          readArchiveIndex,
          unigramMatch,
          readArchiveText,
        }
        return recallAll(engineApi, args.query, args)
      },
    }),
  )

  registerTool(defineTool({
    name: 'memory_consolidate',
    description: 'Preview the card body and the complete set of explicitly confirmed source IDs. Commit with the same arguments and returned id, opId and token. Omitted current sources are released. Undo releases all sources and marks the card for review. Report legacy links before migrate. Supersede explicitly replaces a fact within the same context.',
    parameters: { action: { type:'string', required:true, enum:['preview','commit','undo','undo_auto','report','migrate','repair','release','supersede'] },
      request_id: {type:'string',description:'Stable request ID, required when undo_auto resolves the latest merge by fact ID. Pass opId for an exact undo.'},
      ...Object.fromEntries(['id','opId','token','title','body','scope','project','source_id','target_id','legacy_target'].map(k => [k,{ type:'string' }])),
      source_ids: { type:'array', items:{type:'string'}, description:'Every ID explicitly confirmed fully covered.' },
      routes: { type:'array', items:{type:'string'} } },
    output: { schema:{type:'object', additionalProperties:true}, render: (_a,v) => [{type:'text',text:JSON.stringify(v)}] },
    execute: async args => consolidate(args)
  }))

  // ── 工具：写入 ─────────────────────────────────────────────
  registerTool(
    defineTool({
      name: 'memory_add',
      description:
        'Record one reusable conclusion as soon as the user states it: a fact, preference, method, decision, naming or convention. ' +
        'Write it the moment it appears — do not wait for the session to wrap up or for the fact to look "stable"; ' +
        'a method the user just taught you is already worth keeping. One conclusion per call, no story, no chronology. ' +
        '同一事项可传稳定的 subject（对象）和 aspect（具体属性）。明确长期更正可传 change=correction，一次性例外在原文中保留时间或场景。后台自动归并。',
      parameters: {
        project: { type: 'string', description: 'Project identifier' },
        request_id: {type:'string',description:'Stable ID of the original write when retrying a request.'},
        subject: {type:'string',description:'Stable, specific subject of this rule, including its applicable context.'},
        aspect: {type:'string',description:'Property of that subject, for a single conclusion.'},
        change: {type:'string',enum:['correction'],description:'Only for an explicit enduring correction.'},
        text: { type: 'string', required: true, description: 'One short sentence, <= ' + MAX_ENTRY_CHARS + ' chars.' },
        kind: {
          type: 'string',
          description: 'Entry kind.',
          enum: ['preference', 'fact', 'decision', 'character', 'plot', 'event'],
        },
        scope: {
          type: 'string',
          description: 'Where it applies.',
          enum: ['个人', '项目', '文学宇宙', '工作', '杂项'],
        },
        importance: { type: 'string', description: 'P0..P3, default P2.', enum: ['P0', 'P1', 'P2', 'P3'] },
        routes: {
          type: 'array',
          items: { type: 'string' },
          description:
            '归属，与专题卡同一套坐标系（domainKey/topicTitle，如 infra/部署流程），可多挂。' +
            '只认显式传入：靠相似度自动推断会错标，而错标比没标难修。不填就进「未归属」池，收束时统一归类。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            stored: { type: 'boolean', required: true },
            possible_duplicate: { type: 'object', additionalProperties:false, properties: { id: {type:'string'}, similarity: {type:'number'} } },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('memory_add', args)
        const residue = structuralResidueError('memory_add', [['text', args.text]])
        if (residue) {
          log(residue)
          throw new Error(residue)
        }
        const incoming = String(args.text || '')
        if (!incoming.trim() || incoming.length > MAX_ENTRY_CHARS) throw Error('Expected 1–' + MAX_ENTRY_CHARS + ' characters')




        const entryRoutes = Array.isArray(args.routes)
          ? args.routes.map((r) => String(r).trim()).filter(Boolean)
          : []
        // 新建即「新建 + 最后修改」同一时刻；之后只有内容真的变了才刷新 updated_at。
        const at = new Date().toISOString()
        const entry = {
          id: 'mem_' + crypto.randomUUID(),
          text: incoming,
          ...factKeys(args),
          ...(args.project ? { project:args.project } : {}),
          kind: args.kind ?? 'fact',
          scope: args.scope ?? '个人',
          provenance: 'stated',
          importance: args.importance ?? 'P2',
          state: 'active',
          locked: false,
          refs: 0,
          routes: entryRoutes,
          created_at: at,
          updated_at: at,
        }
        return admitFact(entry,args.request_id)
      },
    }),
  )

  // ── 工具：删除 ─────────────────────────────────────────────
  registerTool(
    defineTool({
      name: 'memory_forget',
      description: 'Soft-delete one fact entry by id so it can be restored later. Use it when the user asks to forget something, or when an entry is wrong — add the corrected entry first, then forget the stale one. Only affects fact entries; topic cards and the session archive are edited as files or superseded by a new card.',
      parameters: {
        id: { type: 'string', required: true, description: 'Entry id from memory_search.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            removed: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(args) {
        auditLog('memory_forget', args)
        const exists = readEntries().some((e) => e.id === args.id)
        // 墓碑也是一次状态变更：updated_at 跟 deleted_at 同刻，别让「改过」和「删过」分家。
        const at = new Date().toISOString()
        appendEntry({ id: args.id, deleted: true, deleted_at: at, updated_at: at })
        return { id: args.id, removed: exists }
      },
    }),
  )

  // ── 工具：回收站恢复 ───────────────────────────────────────
  registerTool(
    defineTool({
      name: 'memory_restore',
      description: 'Bring back a fact entry that memory_forget removed. The id is preserved, so existing search results and references keep working. Restoring an entry that was never deleted is a no-op that reports restored: false.',
      parameters: {
        id: { type: 'string', required: true, description: 'Entry id from memory_search / trash.' },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: { id: { type: 'string', required: true }, restored: { type: 'boolean', required: true } },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(args) {
        auditLog('memory_restore', args)
        let last = null
        let deleted = false
        for (const line of fs.readFileSync(ENTRIES_PATH, 'utf8').split('\n').filter(Boolean)) {
          let o
          try { o = JSON.parse(line) } catch { continue }
          if (o?.id !== args.id) continue
          deleted = Boolean(o.deleted)
          if (!deleted && typeof o.text === 'string') last = o
        }
        if (!last || !deleted) return { id: args.id, restored: false }
        // 恢复算一次状态变更：刷 updated_at，但 created_at 保持原始创建时间。
        appendEntry({ ...last, deleted: false, restored_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        return { id: args.id, restored: true }
      },
    }),
  )

  // ── 工具：会话同步 ─────────────────────────────────────────
  registerTool(
    defineTool({
      name: 'session_sync',
      description: 'Pull the host session logs into the local archive (L3) so session_search and session_get can find the original wording. Supports the DSH format (session.v4.jsonl.zstd) only; other hosts leave the archive empty. Deleted sessions are pruned as well. Run it once after install, then whenever you need transcripts newer than the last run — unchanged files are skipped unless force is true.',
      parameters: {
        force: { type: 'boolean', description: 'Re-parse even if mtime unchanged.' },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            synced: { type: 'number', required: true },
            skipped: { type: 'number', required: true },
            removed: { type: 'number', required: true },
            total: { type: 'number', required: true },
            aborted: { type: 'boolean' },
            reason: { type: 'string' },
            unigram: { type: 'object', additionalProperties: false, properties: {
              rebuilt: { type: 'boolean', required: true },
              docs: { type: 'number' }, chars: { type: 'number' },
            } },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('session_sync', args)
        return syncSessions(Boolean(args.force))
      },
    }),
  )

  // ── 工具：统计 ─────────────────────────────────────────────
  registerTool(
    defineTool({
      name: 'memory_stats',
      description: 'Return counts for the memory store: entries, topic cards, scope distribution, 7-day growth, refs, archive sessions and audit lines.',
      parameters: {},
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            entries: { type: 'number', required: true },
            topics: { type: 'number', required: true },
            visible_entries: {type:'number'}, visible_topics:{type:'number'}, conflicted_sources:{type:'number'},
            review_pending:{type:'number'}, refresh_failures:{type:'number'}, degraded_cards:{type:'number'},
            byScope: { type: 'string', required: true },
            recent7d: { type: 'number', required: true },
            refs: { type: 'number', required: true },
            archives: { type: 'number', required: true },
            auditLines: { type: 'number', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute() {
        auditLog('memory_stats', {})
        const view = visibleStore()
        const entries = view.allEntries, topics = view.allTopics
        const by = {}
        for (const e of entries) by[e.scope || '未标'] = (by[e.scope || '未标'] || 0) + 1
        const byScope = Object.entries(by).map(([k, v]) => k + ' ' + v).join('；')
        const recent7d = entries.filter((e) => Date.parse(e.created_at || '') > Date.now() - 7 * 86400000).length
        const refs = entries.reduce((a, e) => a + (Number(e.refs) || 0), 0)
        let archives = 0
        try { archives = readArchiveIndex().length } catch { /* 无存档 */ }
        let auditLines = 0
        try { auditLines = fs.readFileSync(path.join(DIR, 'audit.log'), 'utf8').split('\n').filter(Boolean).length } catch { /* 无日志 */ }
        return { entries: entries.length, topics: topics.length, visible_entries:view.entries.length, visible_topics:view.topics.length, conflicted_sources:(view.conflicts||[]).length,
          review_pending:topics.filter(pendingRefresh).length,
          refresh_failures:topics.reduce((n,c)=>n+(Number(c.metadata.refresh_failures)||0),0),
          degraded_cards:topics.filter(c=>c.metadata.auto_refresh_failed==='true').length, byScope, recent7d, refs, archives, auditLines }
      },
    }),
  )

  // ── 工具：专题摘要 ─────────────────────────────────────────
  registerTool(
    defineTool({
      name: 'memory_summarize',
      description:
        'Save a stage summary as a topic card when the user asks to remember this stretch of conversation. ' +
        'Use it for project progress, plot or character archives, and decision history — not for one-line facts, which belong in memory_add.',
      parameters: {
        title: { type: 'string', description: 'Short card title. 新建卡必填；只补词或改归属时可省略，省略保留原标题。' },
        scope: { type: 'string', description: 'Scope.', enum: ['个人', '项目', '文学宇宙', '工作', '杂项'] },
        summary: { type: 'string', description: 'Markdown body: 背景 / 当前状态 / 关键决策 / 未决问题. 新建卡必填；更新时可省略，省略保留原正文。' },
        id: { type: 'string', description: 'Existing card id to update instead of creating a new one.' },
        routes: {
          type: 'array',
          items: { type: 'string' },
          description: '分类归属，格式 domainKey/topicTitle（如 infra/部署流程），可多挂；不填时更新沿用旧 routes，新建落 inbox。',
        },
        strong_words: {
          type: 'array',
          items: { type: 'string' },
          description:
            '触发词：用户可能会怎么说这张卡。写卡时顺手给，比事后补省事得多。' +
            '同时给书面说法和口语说法（如「发布」和「上线」），单个汉字也行但只在和其他证据叠加时生效。' +
            '更新已有卡时与旧词合并，不会覆盖。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            title: { type: 'string', required: true },
            updated: { type: 'boolean', required: true },
            duplicates: { type: 'number', required: true },
            duplicate_ids: { type: 'array', required: true, items: { type: 'string' } },
            indexed_to_inbox: { type: 'boolean' },
            warning: { type: 'string' },
            available_routes: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(args) {
        auditLog('memory_summarize', args)
        const residue = structuralResidueError('memory_summarize', [['title', args.title], ['summary', args.summary]])
        if (residue) {
          log(residue)
          throw new Error(residue)
        }
        // 只补词 / 改归属时不用重发正文：省略的字段沿用原卡。
        const existing = args.id ? readTopic(args.id) : null
        if (args.id && !existing) throw new Error('memory_summarize: 找不到卡 ' + args.id)
        const title = args.title === undefined || args.title === null
          ? String((existing && existing.title) || '')
          : String(args.title)
        const body = args.summary === undefined || args.summary === null
          ? String((existing && existing.body) || '')
          : String(args.summary)
        if (!args.id && (!title.trim() || !body.trim())) {
          throw new Error('memory_summarize: 新建卡必须同时给 title 和 summary')
        }
        // 写卡前看一眼条目：同一件事已经用 memory_add 记过的话，提示可能重复，但不阻止写。
        const dupIds = []
        try {
          for (const e of readEntries()) {
            const t = String(e.text || '').trim()
            if (t.length >= 10 && body.includes(t)) dupIds.push(e.id)
          }
        } catch {
          /* 查重失败不影响写卡 */
        }
        const explicitRoutes = Array.isArray(args.routes)
          ? args.routes.map((r) => String(r == null ? '' : r).trim()).filter(Boolean)
          : []
        const routes = explicitRoutes.length
          ? explicitRoutes
          : existing && Array.isArray(existing.routes) && existing.routes.length
            ? existing.routes
            : []



        if (explicitRoutes.length) {
          const valid = new Set(listRouteOptions())
          const bad = explicitRoutes.filter((r) => !valid.has(r))
          if (bad.length) {
            log('memory_summarize: routes 无效，未写卡 -> ' + bad.join(', '))
            return {
              id: '',
              title,
              updated: false,
              duplicates: dupIds.length,
              duplicate_ids: dupIds.slice(0, 10),
              warning: 'routes 无效，未写卡：' + bad.join(', ') + '（合法值见 available_routes）',
              available_routes: [...valid],
            }
          }
        }
        const scope = args.scope ?? existing?.scope
        const id = writeTopic({ id: args.id, title, scope, body, routes, strongWords: args.strong_words })
        growthLog('topic', id, title)
        log('topic written', id)
        if (dupIds.length) log('memory_summarize: ' + dupIds.length + ' 条内容与已有条目重叠')
        // 写卡后全量重建索引 cards 行；失败不回滚卡，只回 warning（卡落盘优先级最高）
        let syncInfo = null
        try {
          syncInfo = syncIndexCards()
        } catch (err) {
          syncInfo = { ok: false, warning: '索引同步失败: ' + String(err && err.message ? err.message : err) }
          log('memory_summarize: 索引同步失败，卡已落盘', syncInfo.warning)
        }
        const out = { id, title, updated: Boolean(args.id), duplicates: dupIds.length, duplicate_ids: dupIds.slice(0, 10) }
        if (syncInfo && Array.isArray(syncInfo.inbox) && syncInfo.inbox.includes(id)) out.indexed_to_inbox = true
        if (syncInfo && syncInfo.warning) out.warning = syncInfo.warning
        out.available_routes = listRouteOptions()
        return out
      },
    }),
  )

  // ── 工具：改归属 ────────────────────────────────────────────
  // 收束时会读出整组条目，模型发现分类错了就用这个改。改归属不刷 updated_at
  // （不是内容变更），清空 routes 表示退回未归属池。
  registerTool(
    defineTool({
      name: 'memory_retag',
      description:
        'Change the routes (domain/topic attribution) of existing entries. Use it when an entry was filed under the wrong group, ' +
        'or when consolidating: move entries to the right route before summarizing, or clear routes to send them back to the ungrouped pool.',
      parameters: {
        items: {
          type: 'array',
          required: true,
          description: '要改的条目，每条给 id 和新的 routes（空数组 = 清空归属）。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              routes: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            changed: { type: 'number', required: true },
            skipped: { type: 'array', items: { type: 'string' }, required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(args) {
        auditLog('memory_retag', args)
        const list = Array.isArray(args.items) ? args.items : []
        if (!list.length) return { ok: false, changed: 0, skipped: [] }
        const alive = new Set(readEntries().map((e) => e.id))
        const updates = []
        const skipped = []
        for (const it of list) {
          const id = String((it && it.id) || '')
          if (!id || !alive.has(id)) {
            skipped.push(id || '(空)')
            continue
          }
          const routes = Array.isArray(it.routes) ? it.routes.map((r) => String(r).trim()).filter(Boolean) : []
          updates.push({ id, routes })
        }
        if (!updates.length) return { ok: false, changed: 0, skipped }
        updateEntries(updates)
        return { ok: true, changed: updates.length, skipped }
      },
    }),
  )






  registerTool(
    defineTool({
      name: 'memory_group',
      description:
        'Inspect entries by route (domain/topic). Without routes: list every group with entry/card counts, plus how many entries are ungrouped. ' +
        "With routes: return that group's entries so you can read them and decide whether any is mis-filed (fix with memory_retag before consolidating). " +
        'Note: entries in one group are different facets of the same topic, so low similarity between them is normal, not a signal.',
      parameters: {
        routes: {
          type: 'array',
          items: { type: 'string' },
          description: '要查看的组，如 ["infra/部署流程"]。省略则列出全部组。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            groups: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  route: { type: 'string' },
                  entries: { type: 'number' },
                  cards: { type: 'number' },
                },
              },
            },
            ungrouped: { type: 'number' },
            route: { type: 'string' },
            total: { type: 'number' },
            entries: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  text: { type: 'string' },
                  kind: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('memory_group', args)
        const { entries:live, topics:cards } = visibleStore()
        const wanted = Array.isArray(args.routes) ? args.routes.map((r) => String(r).trim()).filter(Boolean) : []

        if (!wanted.length) {
          const count = new Map()
          let ungrouped = 0
          for (const e of live) {
            const rs = Array.isArray(e.routes) ? e.routes.filter(Boolean) : []
            if (!rs.length) {
              ungrouped += 1
              continue
            }
            for (const r of rs) count.set(r, (count.get(r) || 0) + 1)
          }
          const cardCount = new Map()
          for (const t of cards) {
            for (const r of t.routes || []) cardCount.set(r, (cardCount.get(r) || 0) + 1)
          }
          const names = new Set([...count.keys(), ...cardCount.keys()])
          const groups = [...names]
            .map((r) => ({ route: r, entries: count.get(r) || 0, cards: cardCount.get(r) || 0 }))
            .sort((a, b) => b.entries - a.entries)
          return { ok: true, groups, ungrouped }
        }

        const route = wanted[0]
        const list = live.filter((e) => Array.isArray(e.routes) && e.routes.includes(route))
        return {
          ok: true,
          route,
          total: list.length,
          entries: list.slice(0, 60).map((e) => ({ id: e.id, text: e.text, kind: String(e.kind || '') })),
        }
      },
    }),
  )

  // ── 工具：按 id 读全文 ─────────────────────────────────────
  registerTool(
    defineTool({
      name: 'memory_get',
      description:
        'Read one memory item in full by id: a topic card (topic_*) or a fact entry (mem_*). ' +
        'Use it when memory_search returns a topic card clipped with an ellipsis and a "memory_get" hint.',
      parameters: {
        sources: { type:'boolean', description:'Include current and historical sources' },
        id: { type: 'string', required: true, description: 'id returned by memory_search.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            type: { type: 'string', required: true },
            id: { type: 'string', required: true },
            title: { type: 'string' },
            text: { type: 'string', required: true },
            chars: { type: 'number', required: true },
            provenance: {type:'object', additionalProperties:true},
            scope: { type: 'string' },
            updated_at: { type: 'string' },
            kind: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(args) {
        auditLog('memory_get', args)
        const id = String(args.id || '')
        const topic = readTopic(id)
        if (topic) {
          const body = String(topic.body || '')
          return { ...(args.sources ? {provenance:relations.details(id)} : {}), type: 'topic', id: topic.id, title: topic.title, text: body, chars: body.length, scope: topic.scope, updated_at: topic.updated_at }
        }
        const entry = readEntries().find((e) => e.id === id)
        if (entry) {
          const text = String(entry.text || '')
          let provenance
          if (args.sources) {
            const rows=readEntries()
            provenance={claims:sourceClaims(entry),history:entry.fact_history || [],
              sources:[{id:entry.id,text:entry.fact_history?.[0]?.text || entry.text},
                ...rows.filter(e=>e.superseded_by===id).map(e=>({id:e.id,text:e.text}))]}
          }
          return { type: 'entry', id: entry.id, text, chars: text.length, scope: entry.scope, kind: entry.kind,...(provenance && {provenance}) }
        }
        throw new Error('memory_get: not found ' + id)
      },
    }),
  )

  // ── 工具：L3 原文检索 ─────────────────────────────────────
  registerTool(
    defineTool({
      name: 'session_search',
      description:
        'Search the raw session archive (L3) for exact phrases or keywords. Use when memory_search has no confident hit, ' +
        'or when you need to see the original wording. Returns session title/date plus a context window around the hit. ' +
        'Use it for 原话 / 逐字引用 / 「他当时怎么说的」. ' +
        'Do NOT use it for 方案结论 / 长期事实 — use memory_search first; and not for 时间线 / 未决状态 — use journal_recall. ' +
        '（选我：逐字原话/「他当时怎么说的」。要全景用 memory_recall；只查时间线用 journal_recall.）',
      parameters: {
        query: { type: 'string', required: true, description: 'Keyword or original phrase.' },
        limit: { type: 'number', description: 'Max results, default 5, max 10.' },
        date_from: { type: 'string', description: 'YYYY-MM-DD lower bound (optional); also auto-detected from query.' },
        date_to: { type: 'string', description: 'YYYY-MM-DD upper bound (optional); also auto-detected from query.' },
        context: { type: 'number', description: 'Messages of context around the hit, default 1, max 3.' },
        timeline_days: { type: 'number', description: 'Also return later sessions on the same topic within N days of the hit, default 30, 0 disables.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            results: {
              type: 'array', required: true,
              items: {
                type: 'object', additionalProperties: false,
                properties: {
                  type: { type: 'string', required: true },
                  id: { type: 'string', required: true },
                  title: { type: 'string' },
                  date: { type: 'string' },
                  text: { type: 'string', required: true },
                  matched: { type: 'boolean', required: true },
                  span: { oneOf: [ { type: 'null' }, { type: 'object', additionalProperties: false, properties: { start: { type: 'number', required: true }, end: { type: 'number', required: true } } } ] },
                  matched_terms: { type: 'array', items: { type: 'string' }, required: true },
                  low_confidence: { type: 'boolean', required: true },
                  confidence: { type: 'number', required: true },
                  message: {
                    oneOf: [
                      { type: 'null' },
                      {
                        type: 'object', additionalProperties: false,
                        properties: {
                          no: { type: 'number', required: true },
                          who: { type: 'string', required: true },
                          ts: { type: 'string', required: true },
                        },
                      },
                    ],
                  },
                  matched_messages: {
                    type: 'array', required: true,
                    items: {
                      type: 'object', additionalProperties: false,
                      properties: {
                        no: { type: 'number', required: true },
                        who: { type: 'string', required: true },
                        ts: { type: 'string', required: true },
                        c: { type: 'number', required: true },
                      },
                    },
                  },
                },
              },
            },
            related: {
              type: 'array', required: true,
              items: {
                type: 'object', additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  title: { type: 'string', required: true },
                  date: { type: 'string', required: true },
                  snippet: { type: 'string', required: true },
                },
              },
            },
            hint: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('session_search', args)
        const q = String(args.query || '')
        const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 10)
        const contextSize = Math.min(Math.max(Number(args.context) || 1, 0), 3)
        const timelineDays = args.timeline_days === undefined ? 30 : Math.max(Number(args.timeline_days) || 0, 0)
        const { tokens, alias } = expandTokens(q)
        if (!tokens.length) return { results: [], related: [], hint: '空查询。' }
        const queryText = (stripRelativeWords(stripDateTokens(q)) || q).trim().toLowerCase()
        const rel = parseRelativeTime(q)
        const inferred = parseDateRange(q)
        let from = String(args.date_from || (inferred && inferred.from) || '')
        let to = String(args.date_to || (inferred && inferred.to) || '')
        const relativeWindow = !from && !to && rel.windowDays
        if (relativeWindow) from = localDateISO(-rel.windowDays)
        if (/^\d{4}-\d{2}-\d{2}$/.test(from)) from += 'T00:00:00'
        if (/^\d{4}-\d{2}-\d{2}$/.test(to)) to += 'T23:59:59.999'
        // 时区：from/to 是本地时间（无时区标记，Date.parse 按本地解析），
        // 存档里的 ts 是 UTC ISO。直接比字符串会把本地凌晨的事算到 UTC 前一天。
        const fromMs = from ? Date.parse(from) : null
        const toMs = to ? Date.parse(to) : null
        const inDateRange = from || to ? ts => {
          const ms = Date.parse(ts)
          return Number.isFinite(ms) && (fromMs === null || ms >= fromMs) && (toMs === null || ms <= toMs)
        } : null
        const docs = []
        for (const it of readArchiveIndex()) {
          const text = readArchiveText(it.id)
          if (text) docs.push({ ...it, text, lower: text.toLowerCase() })
        }
        if (!docs.length) return { results: [], related: [], hint: '原文存档是空的。' }
        const N = docs.length
        const idf = new Map()
        for (const t of tokens) {
          const df = dfFor(t, docs)
          const base = Math.log((N + 1) / (df + 0.5)) + 0.5
          idf.set(t, base * (alias.has(t) ? ALIAS_WEIGHT : 1))
        }

        const anchorToken = tokens.slice().sort((a, b) => b.length - a.length)[0]
        const pool = anchorToken ? docs.filter((d) => d.lower.includes(anchorToken)) : docs
        const scan = pool.length ? pool : docs
        const hits = []
        for (const d of scan) {
          const c = coverage(tokens, idf, d.lower)
          if (c <= 0) continue
          const marks = d.msgs || (d.msgs = parseMessageMarks(d.text))
          const msgHit = bestMessageHit(d.text, marks, tokens, idf, inDateRange)
          if (inDateRange && msgHit.idx < 0 && !(relativeWindow && !marks.length && inDateRange(d.updated))) continue
          const exact = queryText.length >= 2 && d.lower.includes(queryText)
          const titleC = coverage(tokens, idf, d.title.toLowerCase())
          let msgExact = 0
          let userMsg = 0
          if (msgHit.idx >= 0) {
            const ms = marks[msgHit.idx].start
            const me = msgHit.idx + 1 < marks.length ? marks[msgHit.idx + 1].start : d.text.length
            const mtext = d.text.slice(ms, me).toLowerCase()
            if (queryText.length >= 2 && mtext.includes(queryText)) msgExact = 0.25
            if (marks[msgHit.idx].who === '用戶') userMsg = 0.08
          }
          // 消息级 > 整篇 > 标题；用户提问消息略加分，消息内整串命中再加分。
          const score = c * 0.25 + msgHit.c * 0.6 + titleC * 0.3 + msgExact + userMsg + (exact ? 0.4 : 0) + Math.min(0.1, d.text.length / 2000000)
          hits.push({ d, c, exact, score, msgIdx: msgHit.idx, msgC: msgHit.c, titleC, msgList: msgHit.list })
        }
        if (!hits.length) {
          const hint = inDateRange ? '原文存档里 ' + (from || '?') + ' ~ ' + (to || '?') + ' 这个范围没有命中的消息（按消息时间过滤）。' : '原始存档里没有相近内容。'
          return { results: [], related: [], hint }
        }
        let kept = hits.filter((h) => h.c >= MIN_COVERAGE || h.exact)
        const top = kept.length ? Math.max(...kept.map((h) => h.c)) : 0
        kept = kept.filter((h) => h.c >= Math.max(0.28, top * RELATIVE_CUTOFF))
        const hitTs = (h) => {
          const marks = h.d.msgs || []
          const m = h.msgIdx >= 0 ? marks[h.msgIdx] : null
          return String((m && m.ts) || h.d.updated || '')
        }
        if (rel.prefer === 'latest') kept.sort((a, b) => hitTs(b).localeCompare(hitTs(a)))
        else kept.sort((a, b) => b.score - a.score)
        let lowConfidence = false
        if (!kept.length) {
          kept = hits.slice().sort((a, b) => b.score - a.score).slice(0, 2)
          lowConfidence = true
        }
        const allResults = kept.slice(0, limit).map((h) => {
          const marks = h.d.msgs || (h.d.msgs = parseMessageMarks(h.d.text))
          const mi = h.msgIdx >= 0 ? h.msgIdx : -1
          let loc = null
          let span = null
          if (mi >= 0) {
            const ms = marks[mi].start
            const me = mi + 1 < marks.length ? marks[mi + 1].start : h.d.text.length
            const inside = locateHit(h.d.text.slice(ms, me), tokens, idf)
            if (inside) {
              loc = { terms: inside.terms, span: { start: ms + inside.span.start, end: ms + inside.span.end } }
              span = loc.span
            }
          }
          if (!span) {
            loc = locateHit(h.d.text, tokens, idf)
            span = loc ? loc.span : null
          }
          const w = span ? windowAround(h.d.text, span, 500) : { text: h.d.text.slice(0, 500), cut: true }
          const msg = h.msg !== undefined ? h.msg : (mi >= 0 ? marks[mi] : messageAt(marks, span ? span.start : 0))
          let textOut = w.text
          if (contextSize > 0 && marks.length) {
            const mi = msg ? marks.findIndex((x) => x.start === msg.start) : -1
            if (mi >= 0) {
              const parts = []
              for (let j = Math.max(0, mi - contextSize); j <= Math.min(marks.length - 1, mi + contextSize); j++) {
                const piece = j === mi
                  ? messageSlice(h.d.text, marks, j, 1200, span ? span.start : null)
                  : messageSlice(h.d.text, marks, j, 320)
                if (piece) parts.push(piece)
              }
              if (parts.length) textOut = parts.join('\n\n')
            }
          }
          return {
            type: 'session',
            id: h.d.id,
            title: h.d.title,
            date: h.d.updated,
            text: textOut,
            matched: Boolean(span),
            span,
            matched_terms: loc ? loc.terms : [],
            low_confidence: lowConfidence,
            confidence: Math.round(h.c * 1000) / 1000,
            message: msg ? { no: msg.no, who: msg.who, ts: msg.ts } : null,
            matched_messages: (h.msgList || [])
              .map((m) => ({ no: marks[m.idx].no, who: marks[m.idx].who, ts: marks[m.idx].ts, c: Math.round(m.c * 1000) / 1000 }))
              .filter((m) => m.c >= 0.2),
          }
        })
        const results = []
        let usedChars = 0
        for (const r of allResults) {
          if (results.length && usedChars + r.text.length > 5000) break
          usedChars += r.text.length
          results.push(r)
        }
        // 时间线扩展：命中日期之后 N 天内、同话题的其他会话。
        let related = []
        if (timelineDays > 0 && results.length) {
          const anchorTs = results[0].message ? results[0].message.ts : results[0].date
          const anchorDay = String(anchorTs).slice(0, 10)
          const backward = rel.direction === 'backward'
          const startDay = backward ? addDays(anchorDay, -timelineDays) : addDays(anchorDay, rel.offsetDays || 0)
          const endDay = backward ? anchorDay : addDays(anchorDay, rel.offsetDays || timelineDays)
          const chosen = new Set(results.map((r) => r.id))
          const cands = []
          for (const d of docs) {
            if (chosen.has(d.id)) continue
            const c = coverage(tokens, idf, d.lower)
            if (c <= 0.25) continue
            const marks = d.msgs || (d.msgs = parseMessageMarks(d.text))
            let best = -1
            for (let k = 0; k < marks.length; k++) {
              const day = String(marks[k].ts).slice(0, 10)
              if (day < startDay || day > endDay) continue
              best = k
              break
            }
            if (best < 0) continue
            cands.push({ d, c, idx: best, ts: marks[best].ts })
          }
          cands.sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
          related = cands.slice(0, 3).map((x) => ({
            id: x.d.id,
            title: x.d.title,
            date: x.ts,
            snippet: messageSlice(x.d.text, x.d.msgs, x.idx, 220) || '',
          }))
        }
        return {
          results,
          related,
          hint: (from || to ? '（已按消息时间 ' + (from || '…') + ' ~ ' + (to || '…') + ' 过滤）' : '') +
            (lowConfidence
              ? '原文里只有低置信命中（low_confidence=true）；换更具体的原句更稳。'
              : '返回命中窗口；全文用 session_get(id, offset) 分段读取。引用原话时必须同时给出 message.ts 核对时间。'),
        }
      },
    }),
  )

  registerTool(
    defineTool({
      name: 'session_get',
      description: 'Read a slice of one archived session by id (from session_search).',
      parameters: {
        id: { type: 'string', required: true, description: 'Session id from session_search.' },
        offset: { type: 'number', description: 'Start offset in characters, default 0.' },
        limit: { type: 'number', description: 'Slice length, default 6000, max 20000.' },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            title: { type: 'string' },
            text: { type: 'string', required: true },
            offset: { type: 'number', required: true },
            total: { type: 'number', required: true },
            next_offset: { oneOf: [ { type: 'null' }, { type: 'number' } ] },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('session_get', args)
        const id = String(args.id || '')
        const text = readArchiveText(id)
        if (text == null) throw new Error('session_get: not found ' + id)
        const offset = Math.max(0, Number(args.offset) || 0)
        const limit = Math.min(Math.max(Number(args.limit) || 6000, 500), 20000)
        const slice = text.slice(offset, offset + limit)
        const title = (text.match(/^# (.+?) \(/) || [])[1] || id
        return {
          id, title, text: slice, offset, total: text.length,
          next_offset: offset + slice.length < text.length ? offset + slice.length : null,
        }
      },
    }),
  )

  // ── workspace_write：对话模式唯一能写普通文件的口子，白名单只在工作区 ──
  // 只在宿主用 setWorkspace() 指定了工作区时才注册。
  if (WORKSPACE_ROOT)
    registerTool(
    defineTool({
      name: 'workspace_write',
      description:
        'Write a plain text file inside the shared workspace (' + WORKSPACE_ROOT + '). ' +
        'Use it in 对话模式 when the user wants a file they can copy off the phone (问题池、脚本、清单). ' +
        'Only paths under ' + WORKSPACE_ROOT + ' are allowed; everything else is refused. ' +
        'Returns the absolute path and bytes written.',
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: '工作区内的相对路径或绝对路径，如 项目A延伸计划/问题池.md',
        },
        content: { type: 'string', required: true, description: '文件内容（纯文本）。' },
        mode: {
          type: 'string',
          description: 'overwrite（默认，整文件替换）或 append（追加）。',
          enum: ['overwrite', 'append'],
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            path: { type: 'string' },
            bytes: { type: 'number', required: true },
            mode: { type: 'string', required: true },
            error: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('workspace_write', { path: args.path, mode: args.mode, bytes: String(args.content || '').length })
        try {
          const out = workspaceWrite(args)
          log('workspace_write ok ' + out.path + ' ' + out.bytes + 'B')
          return out
        } catch (err) {
          const msg = String(err && err.message ? err.message : err)
          log('workspace_write failed: ' + msg)
          return { ok: false, bytes: 0, mode: String(args.mode || 'overwrite'), error: msg }
        }
      },
    }),
  )

  // ── reminder_write：只有用户明确要求「提醒我 / 催我」时才写 ──
  registerTool(
    defineTool({
      name: 'reminder_write',
      description:
        'Manage the user-named reminder list (~/.dsh/memory/reminders.md). ONLY call this when the user explicitly asks to be reminded or chased (提醒我 / 催我 / 记得问我). ' +
        'Do NOT put ordinary loose ends here — those stay in journal as history. ' +
        'Pass keywords that should trigger the reminder: it is injected only when the user text mentions one of them. ' +
        'When the user says the matter is settled, remove it by id.',
      parameters: {
        text: { type: 'string', description: '催办内容，一句话（≤60 字）。写时必填。' },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '触发词（2-5 个），用户提到其中任一个才注入。写时必填。',
        },
        items: {
          type: 'array',
          items: { type: 'string' },
          description: '具体事项（可选，最多 5 条）。命中触发词时一并列出，让模型直接知道要催哪几件，不用再查。',
        },
        remove: { type: 'string', description: '要删除的条目 id（如 r2）或其文本关键词。删除时必填，可与 text 二选一。' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            id: { type: 'string' },
            total: { type: 'number', required: true },
            file: { type: 'string', required: true },
            error: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('reminder_write', args)
        const residue = structuralResidueError('reminder_write', [
          ['text', args.text],
          ...(Array.isArray(args.keywords) ? args.keywords.map((k, i) => ['keywords[' + i + ']', k]) : []),
        ])
        if (residue) {
          log(residue)
          // 残留检测不抛异常：这个工具的输出 schema 本来就带 error 字段，
          // 把可读的拒绝原因交给模型，比一个裸异常更有用（它知道该重写哪个字段）。
          let total = 0
          try {
            total = readReminders().length
          } catch {
            /* 读不到就当 0 */
          }
          return { ok: false, action: 'write', total, file: REMINDERS_PATH, error: residue }
        }
        try {
          let list = readReminders()
          const now = new Date()
          const today = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate())

          // 删除
          const removeKey = String(args.remove || '').trim()
          if (removeKey) {
            const lower = removeKey.toLowerCase()
            const before = list.length
            list = list.filter((r) => r.id.toLowerCase() !== lower && !r.text.toLowerCase().includes(lower))
            if (list.length === before) {
              return { ok: false, action: 'remove', total: list.length, file: REMINDERS_PATH, error: '没找到要删的条目：' + removeKey }
            }
            writeReminders(list)
            log('reminder removed: ' + removeKey + ' left=' + list.length)
            return { ok: true, action: 'remove', total: list.length, file: REMINDERS_PATH }
          }

          // 新增
          const text = String(args.text || '').trim()
          if (!text) return { ok: false, action: 'add', total: list.length, file: REMINDERS_PATH, error: 'text 不能为空' }
          const kws = (Array.isArray(args.keywords) ? args.keywords : [])
            .map((k) => String(k || '').trim().toLowerCase())
            .filter(Boolean)
          if (!kws.length) return { ok: false, action: 'add', total: list.length, file: REMINDERS_PATH, error: 'keywords 不能为空，否则永远不会被注入' }
          if (list.length >= REMINDERS_MAX) {
            return { ok: false, action: 'add', total: list.length, file: REMINDERS_PATH, error: '催办清单已满（' + REMINDERS_MAX + ' 条），先删掉已结的' }
          }
          const dup = list.find((r) => r.text === text)
          if (dup) {
            return { ok: true, action: 'exists', id: dup.id, total: list.length, file: REMINDERS_PATH }
          }
          let n = 1
          while (list.some((r) => r.id === 'r' + n)) n++
          const subItems = (Array.isArray(args.items) ? args.items : [])
            .map((x) => String(x || '').trim())
            .filter(Boolean)
            .slice(0, 5)
          const item = { id: 'r' + n, text: text.slice(0, 60), keywords: kws.slice(0, 5), since: today, items: subItems }
          list.push(item)
          writeReminders(list)
          log('reminder added: ' + item.id + ' total=' + list.length)
          return { ok: true, action: 'add', id: item.id, total: list.length, file: REMINDERS_PATH }
        } catch (err) {
          const msg = String(err && err.message ? err.message : err)
          log('reminder_write failed: ' + msg)
          return { ok: false, action: 'unknown', total: 0, file: REMINDERS_PATH, error: msg }
        }
      },
    }),
  )

  // ── journal_recall：只读 journal 索引，答「什么时候 / 哪个窗口 / 结没结」 ──
  registerTool(
    defineTool({
      name: 'journal_recall',
      description:
        'Query the cross-window journal index by structured fields: date range, window id, status, or a keyword. ' +
        'Use it for questions like 什么时候做的 / 哪个窗口 / 结没结 / 还有哪些没落 / 最近改了什么. ' +
        'Do NOT use it for 方案是什么 / 怎么做的 / 长期事实 — those belong to memory_search. ' +
        'This tool only reads ~/.dsh/memory/journal/index.md and never does content ranking. ' +
        '（选我：时间线/窗口/状态/未决。要方案用 memory_search；要四源全景用 memory_recall；要逐字原话用 session_search.）',
      parameters: {
        date_from: { type: 'string', description: '起始日期 YYYY-MM-DD（含），可省略。' },
        date_to: { type: 'string', description: '结束日期 YYYY-MM-DD（含），可省略。' },
        window: { type: 'string', description: '窗口 id 前缀，如 4ce1，可省略。' },
        status: {
          type: 'string',
          description: '状态前缀：已结 / 未决 / 在做 / 已验。「未决」会同时命中「未决（备份缺失）」这类带备注的。',
        },
        keyword: {
          type: 'string',
          description: '整行子串（含状态备注和卡号），大小写不敏感。如「备份」能命中 status 里的「未决（备份缺失）」。',
        },
        limit: { type: 'number', description: '最多返回几条，默认 10，上限 30。' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            total: { type: 'number', required: true },
            returned: { type: 'number', required: true },
            text: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        auditLog('journal_recall', args)
        try {
          const out = journalQuery(args)
          log('journal_recall total=' + out.total + ' returned=' + out.returned)
          return out
        } catch (err) {
          const msg = String(err && err.message ? err.message : err)
          log('journal_recall failed: ' + msg)
          throw new Error(msg)
        }
      },
    }),
  )

  // ── journal_write：对话模式唯一的写入口，权限只在 journal 目录 ──
  // 支持一次写多条：一个窗口常聊好几件事，只落一条会把其余全挤掉。
  registerTool(
    defineTool({
      name: 'journal_write',
      description:
        'Append 收尾 entries to the cross-window journal (~/.dsh/memory/journal/). ' +
        'This is the only write path available in 对话模式, so use it whenever a session wraps up, ' +
        'the user says 收尾/换窗口/晚安, or before compacting context. ' +
        'A journal entry is 接续 material only: one sentence saying where this session got to, plus 未决. ' +
        'Conclusions, methods, decisions, namings and conventions do NOT belong here — write them with memory_add ' +
        'as they happen, not at wrap-up; verbatim quotes belong to the session text, so do not copy them in. ' +
        'If the window covered several distinct topics, pass them all in ONE call as `entries` — ' +
        'one item per topic — instead of writing a single summary that swallows the rest. ' +
        'Only writes inside the journal directory and returns the exact files written.',
      parameters: {
        // 单条模式（兼容）与多条模式共用：条目里没给的字段回落到顶层。
        summary: { type: 'string', description: '一句话收尾：这个窗口聊到哪了（≤' + JOURNAL_SUMMARY_MAX + ' 字），单条模式必填。' },
        window: {
          type: 'string',
          description: '窗口 id，如 dbd7e1ce（会话 id 前 8 位）。省略时自动用当前会话 id 前缀。',
        },
        date: { type: 'string', description: 'YYYY-MM-DD，默认今天。' },
        time: { type: 'string', description: 'HH:MM，默认现在。' },
        status: { type: 'string', description: '已结 / 未定 / 在做，默认未定。' },
        card: { type: 'string', description: '对应专题卡 id，没有就省略。' },
        talked: { type: 'string', description: '【已废弃】传了不写正文，只记一行日志。内容请合进 summary 或改记 memory_add。' },
        where: { type: 'string', description: '【已废弃】传了不写正文，只记一行日志。与 summary 重叠。' },
        quote: { type: 'string', description: '【已废弃】传了不写正文，只记一行日志。原话属于会话原文，不另存。' },
        open: { type: 'string', description: '未决：下次接着做什么。' },
        entries: {
          type: 'array',
          description:
            '多条模式：一个窗口聊了几件事就传几条，每条一个话题。每项可覆盖 summary/time/status/card/open（talked/where/quote 已废弃）；window 与 date 取顶层。',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              summary: { type: 'string' },
              time: { type: 'string' },
              status: { type: 'string' },
              card: { type: 'string' },
              talked: { type: 'string', description: '【已废弃】同上，传了不写正文。' },
              where: { type: 'string', description: '【已废弃】同上，传了不写正文。' },
              quote: { type: 'string', description: '【已废弃】同上，传了不写正文。' },
              open: { type: 'string' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            duplicate: { type: 'boolean', required: true },
            written: { type: 'number', required: true },
            index_file: { type: 'string' },
            entry_file: { type: 'string' },
            index_line: { type: 'string' },
            error: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  summary: { type: 'string' },
                  ok: { type: 'boolean', required: true },
                  duplicate: { type: 'boolean', required: true },
                  index_line: { type: 'string' },
                  error: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, context) {
        auditLog('journal_write', args)
        const top = { ...args }
        delete top.entries
        const callerId = context?.agent?.id ?? context?.agentId ?? context?.session?.id ?? context?.sessionId
        observeAgent(callerId)
        if (!top.window) top.window = shortWindowOf(callerId ?? soleAgentId)
        const list =
          Array.isArray(args.entries) && args.entries.length
            ? args.entries.slice(0, JOURNAL_MAX_ENTRIES)
            : [{ summary: args.summary }]
        if (!list.length) {
          return { ok: false, duplicate: false, written: 0, error: 'journal: 没有要写的条目' }
        }

        // 单条模式与多条模式统一成「一批」：条目里没给的字段回落到顶层。
        const batch = list.map((raw) => {
          const merged = { ...top }
          for (const [k, v] of Object.entries(raw || {})) {
            if (v !== undefined && v !== null && String(v).trim() !== '') merged[k] = v
          }
          return merged
        })

        // 结构残留：整批先查，任何一条命中就全拒——半批写进去比全拒更难收拾
        // （索引有了、正文缺了，对账会乱）。
        for (let i = 0; i < batch.length; i++) {
          const prefix = batch.length > 1 ? 'entries[' + i + '].' : ''
          const residue = structuralResidueError(
            'journal_write',
            JOURNAL_RESIDUE_FIELDS.map((field) => [prefix + field, batch[i][field]]),
          )
          if (residue) {
            log(residue)
            return { ok: false, duplicate: false, written: 0, error: residue }
          }
        }

        const items = []
        let written = 0
        let firstIndex = ''
        let firstEntry = ''
        let firstLine = ''
        let allDuplicate = true

        for (const merged of batch) {
          try {
            const out = journalAppend(merged)
            written += 1
            if (!out.duplicate) allDuplicate = false
            if (!firstIndex) {
              firstIndex = out.index_file
              firstEntry = out.entry_file
              firstLine = out.index_line
            }
            items.push({ summary: String(merged.summary || ''), ok: true, duplicate: out.duplicate, index_line: out.index_line })
            log('journal_write ok index=' + out.index_file + ' line=' + out.index_line + (out.duplicate ? ' (duplicate)' : ''))
          } catch (err) {
            const msg = String(err && err.message ? err.message : err)
            allDuplicate = false
            items.push({ summary: String(merged.summary || ''), ok: false, duplicate: false, error: msg })
            log('journal_write item failed: ' + msg)
          }
        }

        const failed = items.filter((i) => !i.ok)







        const result = {
          ok: failed.length === 0,
          duplicate: failed.length === 0 && allDuplicate,
          written,
          index_file: firstIndex,
          entry_file: firstEntry,
          index_line: firstLine,
          items,
        }
        if (failed.length) result.error = failed.map((f) => f.error).join('; ')
        // 写进去了就算「接上了」：清掉本会话的节奏计数，下一轮的警告随之消失。
        if (result.ok) cadenceClear(callerId)
        return result
      },
    }),
  )

  // ── 管理界面 ────────────────────────────────────────────────
  // web / desktop 组合里有 WebServer，直接挂同源路由，不占新端口。
  // sdk / acp 组合里没有这个服务，只能自己起一个只听 127.0.0.1 的小服务，
  // 否则把 chat 切到 sdk profile 之后，记忆管理页就彻底打不开了。
  const member = { publish: publishSection, web: null, useHttp }
  management.members.add(member)
  const setWeb = web => {
    if (!management.members.has(member)) return
    member.web = web
    reconcileManagement()
  }
  const existingWebServer = useHttp && typeof host.get === 'function' ? host.get('webServer') : undefined
  if (existingWebServer) setWeb(existingWebServer)
  else if (useHttp && typeof host.inject === 'function') {
    host.inject(['webServer'], scoped => {
      const web = typeof scoped.get === 'function' ? scoped.get('webServer') : scoped.webServer
      if (web) setWeb(web)
      return () => { if (member.web === web) setWeb(null) }
    })
  }
  reconcileManagement()
  let timer, first
  try {
    timer = setInterval(() => runMaintenance(false,true), 6 * 3600 * 1000)
    timer.unref?.()
    first = setTimeout(() => runMaintenance(false,true), 60 * 1000)
    first.unref?.()
  } catch { /* 定时器不可用时跳过 */ }
  const dispose = () => {
    clearInterval(timer)
    clearTimeout(first)
    management.members.delete(member)
    reconcileManagement()
    if (typeof disposeSection === 'function') disposeSection()
    disposeSection = undefined
    if (typeof disposeRouteSection === 'function') disposeRouteSection()
    disposeRouteSection = undefined
    if (typeof disposeCadenceSection === 'function') disposeCadenceSection()
    disposeCadenceSection = undefined
  }
  if (typeof host.effect === 'function') host.effect(() => dispose)
  else if (typeof host.on === 'function') host.on('dispose', dispose)

  log('tools registered (' + registeredTools.length + '): ' + registeredTools.join(', '))
  if (process.env.DSH_MEMORY_MAINT_ONCE === '1') runMaintenance(true)
}

function setupRoutes(webServer, publishSection) {
  const disposers = []
  const register = route => {
    const dispose = webServer.register(route)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  const readPage = () => {
    for (const p of uiCandidates()) {
      try {
        const page = fs.readFileSync(p,'utf8')
        if (p === path.join(DIR,'ui.html') && !page.includes('tan-memory-store-v5')) continue
        return page
      } catch {
        /* 下一个候选 */
      }
    }
    return MEMORY_PAGE
  }

  const send = (res, code, body, type = 'application/json; charset=utf-8') => {
    if (!res.writableEnded) {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    }
  }

  const configuredLimit = Number(process.env.DSH_MEMORY_BUNDLE_MAX_BYTES)
  const bundleLimit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 64 * 1024 * 1024
  const readBody = (req, maxBytes = 1_000_000) =>
    new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (c) => {
        if (size > maxBytes) return
        size += c.length
        if (size > maxBytes) {
          chunks.length = 0
          reject(Object.assign(new Error('body too large'), { statusCode: 413 }))
          return
        }
        chunks.push(c)
      })
      req.on('end', () => { if (size <= maxBytes) resolve(Buffer.concat(chunks).toString('utf8')) })
      req.on('error', reject)
    })

  register({
    kind: 'exact',
    path: '/memory',
    handler: (_req, res) => send(res, 200, readPage(), 'text/html; charset=utf-8'),
  })

  register({
    kind: 'prefix',
    path: '/memory/api',
    handler: async (req, res) => {
      // PUT /memory/api/l1 这类请求属于「简单请求」，浏览器不做预检也能发出；
      // 不校验就挡不住任意网页改写记忆。此处按 Origin 与 Host 同源比对拒绝跨站。
      if (!isSameOrigin(req)) return send(res, 403, { error: 'cross-origin request rejected' })
      const url = new URL(req.url, 'http://localhost')
      const pathname = url.pathname
      try {
        if (req.method === 'GET' && pathname === '/memory/api/state') {
          // 条目按「最近动过」倒序返回：管理页的新旧两版 ui.html 都能吃到这个顺序，
          // 不依赖前端是否带 byTime。refs 累加不刷 updated_at，所以这个顺序稳定。
          const {view,l1} = store.snapshot(() => ({view:visibleStore(),l1:store.read(L1_PATH)}))
          const entries = view.entries.sort((a, b) => {
            const ta = String(a.updated_at || a.created_at || '')
            const tb = String(b.updated_at || b.created_at || '')
            return tb.localeCompare(ta)
          })
          return send(res, 200, { l1, fingerprint:digest(l1), entries, inventory:view.allEntries.length, visible:entries.length, entities: readEntities() })
        }
        if (req.method === 'GET' && pathname === '/memory/api/search') {
          const q = url.searchParams.get('q') || ''
          const { tokens, alias } = expandTokens(q)
          if (!tokens.length) return send(res, 200, { query: q, entries: [], topics: [], results: [], hint: '查询里没有实义关键词。' })
          const queryText = String(q).trim().toLowerCase()
          const retrievalCfg = readRetrievalConfig()
          const { entries:allEntries, topics:allTopics } = visibleStore()
          const idf = makeIdf(tokens, allEntries, allTopics, alias)
          const entryHits = []
          for (const e of allEntries) {
            const s = scoreEntry(e, tokens, idf, queryText, retrievalCfg)
            if (s.c > 0 || s.exact) entryHits.push({ e, ...s })
          }
          const topicHits = []
          for (const t of allTopics) {
            if (t.searchable === false) continue
            const s = scoreTopic(t, tokens, idf, queryText)
            if (s.c > 0 || s.exact) topicHits.push({ t, ...s })
          }
          // 专题卡也一起检索：管理页和外部壳层都期望「搜一次拿到两类结果」。
          const entries = keepHits(entryHits).map((x) => x.e)
          const topics = keepHits(topicHits).map(({ t }) => {
            const body = String(t.body || '')
            const loc = locateHit(body, tokens, idf)
            const titleLoc = locateHit(t.title, tokens, idf)
            return {
              id: t.id,
              title: t.title,
              scope: t.scope,
              created_at: t.created_at,
              updated_at: t.updated_at,
              matched: Boolean(loc),
              span: loc ? loc.span : null,
              matched_terms: loc ? loc.terms : (titleLoc ? titleLoc.terms : []),
            }
          })
          return send(res, 200, { query: q, entries, topics })
        }
        if (req.method === 'PUT' && pathname === '/memory/api/l1') {
          const body = await readBody(req)
          const expected = req.headers['if-match']
          withEntriesLock(() => {
            if (expected !== digest(store.read(L1_PATH))) throw conflict('摘要已变更，请重新载入后核对')
            store.write(L1_PATH,body)
          })
          publishSection()
          return send(res, 200, { ok: true, fingerprint:digest(body) })
        }
        if (req.method === 'POST' && pathname === '/memory/api/entries') {
          const body = JSON.parse((await readBody(req)) || '{}')
          if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > MAX_ENTRY_CHARS || (body.routes && (!Array.isArray(body.routes) || body.routes.some(r => typeof r !== 'string')))) return send(res,400,{error:'Invalid text or routes'})
          const at = new Date().toISOString()
          const entry = {
            id: 'mem_' + crypto.randomUUID(),
            text: String(body.text).slice(0, MAX_ENTRY_CHARS),
            ...factKeys(body),
            kind: body.kind ?? 'fact',
            scope: body.scope ?? '个人',
            provenance: 'stated',
            importance: body.importance ?? 'P2',
            state: 'active',
            locked: true, // 用户在窗口里写的，视为手工确认
            refs: 0,
            created_at: at,
            updated_at: at,
          }
          entry.routes = body.routes || []
          if (body.project) entry.project = body.project
          const result = admitFact(entry,body.request_id || req.headers['idempotency-key'])
          return send(res, 200, { ...entry, ...result })
        }
        if (req.method === 'PATCH' && pathname === '/memory/api/entries') {
          const id = url.searchParams.get('id')
          if (!id) return send(res, 400, { error: 'id required' })
          const payload = JSON.parse((await readBody(req)) || '{}')
          if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > MAX_ENTRY_CHARS) return send(res,400,{error:'Invalid text'})
          const cur = readEntries().find((e) => e.id === id)
          if (!cur) return send(res, 404, { error: 'not found' })
          updateEntries([{
            id,
            text: String(payload.text).slice(0, MAX_ENTRY_CHARS),
            locked: true,
            updated_at: new Date().toISOString(),
          }])
          return send(res, 200, { ok: true, id })
        }
        if (req.method === 'DELETE' && pathname === '/memory/api/entries') {
          const id = url.searchParams.get('id')
          if (!id) return send(res, 400, { error: 'id required' })
          const at = new Date().toISOString()
          appendEntry({ id, deleted: true, deleted_at: at, updated_at: at })
          return send(res, 200, { ok: true, id })
        }
        if (req.method === 'GET' && pathname === '/memory/api/export') {
          const scope = url.searchParams.get('scope') === 'full' ? 'full' : 'lite'
          const bundle = store.snapshot(() => ({
            consolidationOps:[...operations()],
            app: 'dsh-memory',
            schemaVersion: 1,
            scope,
            exportedAt: new Date().toISOString(),
            l1: fs.readFileSync(L1_PATH, 'utf8'),
            ...(fs.existsSync(ROUTE_INDEX_PATH) ? { routeIndex: fs.readFileSync(ROUTE_INDEX_PATH, 'utf8') } : {}),
            entryHistory:store.read(ENTRIES_PATH),
            entries: readEntries(),
            topics: listTopics(true).map((t) => ({
              id: t.id,
              metadata: t.metadata,
              title: t.title,
              scope: t.scope,
              created_at: t.created_at,
              updated_at: t.updated_at,
              body: t.body,
            })),
          }))
          if (scope === 'full') {
            // 完整版：带上 journal / reminders / archive / 配置，用于整机迁移。
            bundle.journal = { files: readDirBundle(JOURNAL_DIR) }
            bundle.reminders = fs.existsSync(REMINDERS_PATH) ? fs.readFileSync(REMINDERS_PATH, 'utf8') : ''
            bundle.archive = { files: readDirBundle(ARCHIVE_DIR, true) }
            bundle.config = {
              aliases: readJsonFileSafe(ALIAS_PATH),
              retrieval: readJsonFileSafe(RETRIEVAL_PATH),
              entities: readJsonFileSafe(ENTITIES_PATH),
            }
          }
          const data = JSON.stringify(bundle)
          if (Buffer.byteLength(data) > bundleLimit) {
            return send(res, 413, { error: '备份超过大小上限，可调大 DSH_MEMORY_BUNDLE_MAX_BYTES 后重试。' })
          }
          /*
           * 落盘保存。WebView 里的 <a download> 在 DSH App 壳里是静默失效的
           * （没有 DownloadListener），导出的文件从来没写进磁盘。所以给页面一条
           * 「直接写到共享存储」的路：save=1 时由这里写文件并把绝对路径回给页面。
           * 不带 save 参数时保持原来的 attachment 下载行为，向后兼容。
           */
          const saveMode = url.searchParams.get('save')
          if (saveMode === '1' || saveMode === 'true') {
            const dirSpec = String(url.searchParams.get('dir') || 'DSH')
            const outDir = exportTargetDir(dirSpec)
            if (!outDir) {
              // 桌面 / 服务器没有共享存储：不落盘，直接回退成 attachment 下载。
              const why = 'no shared storage (spec=' + dirSpec + ')'
              log('export: 没有共享存储，回退为浏览器下载：' + why)
              res.setHeader('x-dsh-export-fallback', encodeURIComponent(why.slice(0, 120)))
            } else {
              try {
                fs.mkdirSync(outDir, { recursive: true })
                const now = new Date()
                const pad = (n) => String(n).padStart(2, '0')
                const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) +
                  '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds())
                const file = path.join(outDir, 'dsh-memory-' + stamp + '.json')
                atomicWrite(file, data)
                log('export saved: ' + file + ' (' + Buffer.byteLength(data) + ' bytes)')
                return send(res, 200, { ok: true, path: file, bytes: Buffer.byteLength(data) })
              } catch (err) {
                // 落盘失败不返回 500：记一行 + 标记头，继续走下面的 attachment 分支。
                // 页面看到 x-dsh-export-fallback 就知道「没保存成功，但文件已经下载了」。
                const why = err && err.message ? err.message : String(err)
                log('export: 落盘失败（' + outDir + '），回退为浏览器下载：' + why)
                res.setHeader('x-dsh-export-fallback', encodeURIComponent(why.slice(0, 120)))
              }
            }
          }
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'content-disposition': 'attachment; filename="dsh-memory-' + Date.now() + '.json"',
            'cache-control': 'no-store',
          })
          return res.end(data)
        }

        if (req.method === 'POST' && pathname === '/memory/api/import') {
          const raw = await readBody(req, bundleLimit)
          let b
          try {
            b = JSON.parse(raw)
          } catch {
            return send(res, 400, { error: 'invalid json' })
          }
          if (!b || b.app !== 'dsh-memory' || b.schemaVersion !== 1) {
            return send(res, 400, { error: 'unsupported bundle' })
          }
          let bundle
          try { bundle = validateBundle(b) } catch (err) {
            return send(res, 400, { error: err.message })
          }
          const backup = store.importData(bundle)
          const entryCount = bundle.entries.length
          publishSection()
          return send(res, 200, {
            ok: true,
            counts: {
              entries: entryCount,
              topics: bundle.topics.length,
            },
            backup: backup,
          })
        }

        if (req.method === 'GET' && pathname === '/memory/api/topics') {
          const id = url.searchParams.get('id')
          if (id) {
            const t = readTopic(id)
            return t ? send(res, 200, t) : send(res, 404, { error: 'not found' })
          }
          return send(res, 200, { topics: visibleStore().topics.map(({ body, ...rest }) => rest) })
        }
        if (req.method === 'PUT' && pathname === '/memory/api/topics') {
          const id = url.searchParams.get('id')
          const t = id ? readTopic(id) : null
          if (!t) return send(res, 404, { error: 'not found' })
          const body = await readBody(req)
          withEntriesLock(() => {
            const current = readTopic(id)
            const expected = req.headers['if-match']
            if (!current || (expected !== undefined && String(current.revision) !== expected)) throw conflict('专题卡已变更，请重新载入')
            updateTopicBody(id,body)
          })
          return send(res, 200, { ok: true })
        }
        if (pathname === '/memory/api/review' && req.method === 'GET') { const v = visibleStore(); return send(res,200,{topics:v.allTopics.filter(c => c.status === 'review'), conflicts:v.conflicts||[]}) }
        if (pathname === '/memory/api/sources' && req.method === 'GET') return send(res,200,relations.details(url.searchParams.get('id')))
        if (pathname === '/memory/api/consolidate' && req.method === 'POST') return send(res,200,consolidate(JSON.parse(await readBody(req))))
        return send(res, 404, { error: 'not found' })
      } catch (err) {
        log('api error:', String(err && err.message))
        return send(res, err.statusCode || 500, { error: String(err && err.message) })
      }
    },
  })

  log('management UI at /memory')
  return () => { for (const dispose of disposers.splice(0)) dispose() }
}

/**
 * 同源判断：带 Origin 就必须与 Host 一致，没有 Origin 视为本地客户端（curl 等）放行。
 * 另外直接拒绝 Sec-Fetch-Site: cross-site，浏览器发起的跨站请求一律挡掉。
 */
function isSameOrigin(req) {
  if (String(req.headers['sec-fetch-site'] || '') === 'cross-site') return false
  const origin = req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === String(req.headers.host || '')
  } catch {
    return false
  }
}

/**
 * 一个最小 WebServer 替身：只实现 register(route) 与请求分发，
 * 匹配顺序与真实服务一致——exact 表，然后最长前缀。
 * 这样 setupRoutes 里的那份路由定义两种传输都能直接用，不用抄两遍。
 */
function createWebServerShim() {
  const routes = []
  return {
    register(route) {
      routes.push(route)
      return () => {
        const i = routes.indexOf(route)
        if (i >= 0) routes.splice(i, 1)
      }
    },
    dispatch(req, res) {
      const pathname = new URL(req.url, 'http://localhost').pathname
      const exact = routes.find((r) => r.kind === 'exact' && r.path === pathname)
      if (exact) return exact.handler(req, res)
      const prefixed = routes
        .filter((r) => r.kind === 'prefix' && (pathname === r.path || pathname.startsWith(r.path + '/')))
        .sort((a, b) => b.path.length - a.path.length)[0]
      if (prefixed) return prefixed.handler(req, res)
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'not found' }))
      return undefined
    },
  }
}

/**
 * sdk / acp 组合没有 WebServer，用一个只监听 127.0.0.1 的 node:http 服务补位。
 * 端口默认 37346（DSH_MEMORY_PORT 可覆盖），被占用时退到系统分配的端口。
 * 实际地址写到 $DSH_HOME/memory/server.json，壳层读它就能找到管理页。
 */
function startFallbackServer(publishSection) {
  const shim = createWebServerShim()
  setupRoutes(shim, publishSection)

  const fail = (res, err) => {
    log('fallback handler error: ' + String(err && err.message))
    try {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'internal error' }))
      }
    } catch {
      /* 连接已断，忽略 */
    }
  }

  const server = http.createServer((req, res) => {
    try {
      const ret = shim.dispatch(req, res)
      if (ret && typeof ret.catch === 'function') ret.catch((err) => fail(res, err))
    } catch (err) {
      fail(res, err)
    }
  })

  let listening = false
  let stopped = false
  const owner = crypto.randomUUID()

  server.on('error', (err) => {
    if (stopped) return
    if (!listening && err && err.code === 'EADDRINUSE') {
      log('port ' + FALLBACK_PORT + ' busy — falling back to an ephemeral port')
      server.listen(0, '127.0.0.1')
      return
    }
    log('fallback http error: ' + String(err && err.message))
  })

  server.on('listening', () => {
    if (stopped) { server.close(); return }
    listening = true
    const { port } = server.address()
    const info = { owner, pid: process.pid, port, url: 'http://127.0.0.1:' + port + '/memory', startedAt: new Date().toISOString() }
    try {
      atomicWrite(SERVER_INFO_PATH, JSON.stringify(info, null, 2))
    } catch (err) {
      log('cannot write server.json: ' + String(err && err.message))
    }
    // 注意：这里**不能**打印完整 URL。Android 宿主（dsh-android 的
    // NodeServer.extractUrl）会从子进程日志里抓取第一个 http://127.0.0.1:... 当作
    // 页面地址，把 WebView 导航过去 —— 曾经因此一进 App 就弹记忆页。
    // 只打端口；要发现地址请读 server.json。
    log('management UI on port ' + port + ' (path /memory)')
  })

  server.listen(FALLBACK_PORT, '127.0.0.1')

  return () => {
    stopped = true
    try {
      server.close()
    } catch {
      /* 已关闭 */
    }
    try {
      const info = JSON.parse(fs.readFileSync(SERVER_INFO_PATH, 'utf8'))
      if (info.owner === owner) fs.rmSync(SERVER_INFO_PATH, { force: true })
    } catch {
      /* 忽略 */
    }
  }
}

const MEMORY_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>记忆管理</title>
<style>
:root{color-scheme:light dark}
body{font:15px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif;margin:0;padding:16px;max-width:760px}
h1{font-size:18px;margin:0 0 4px}
.muted{opacity:.6;font-size:13px}
section{margin-top:20px}
textarea{width:100%;box-sizing:border-box;font:13px/1.5 ui-monospace,monospace;padding:8px;border-radius:8px;border:1px solid #8884;min-height:120px;background:transparent;color:inherit}
button{font:inherit;padding:6px 12px;border-radius:8px;border:1px solid #8884;background:#8881;color:inherit;cursor:pointer}
button.primary{background:#3b82f6;border-color:#3b82f6;color:#fff}
.row{display:flex;gap:8px;align-items:center}
.item{padding:10px;border:1px solid #8883;border-radius:10px;margin-bottom:8px}
.item .meta{font-size:12px;opacity:.6;margin-top:4px}
.tag{display:inline-block;font-size:11px;padding:1px 6px;border-radius:6px;background:#8882;margin-right:4px}
input[type=text]{flex:1;padding:8px;border-radius:8px;border:1px solid #8884;background:transparent;color:inherit;font:inherit}
</style></head><body>
<h1>记忆管理</h1>
<div class="muted" id="stat">加载中…</div>

<section>
  <div class="row" style="justify-content:space-between">
    <strong>L1 常驻摘要</strong>
    <span class="muted" id="l1size"></span>
  </div>
  <div class="muted">每轮对话都会注入。改完立即生效。</div>
  <textarea id="l1"></textarea>
  <div class="row" style="margin-top:8px">
    <button class="primary" onclick="saveL1()">保存 L1</button>
    <span class="muted" id="l1msg"></span>
  </div>
</section>

<section>
  <strong>事实条目</strong>
  <div class="row" style="margin:8px 0">
    <input type="text" id="q" placeholder="搜索记忆…" oninput="render()">
    <button onclick="render()">刷新</button>
  </div>
  <div class="row" style="margin-bottom:12px">
    <input type="text" id="newtext" placeholder="新增一条记忆…">
    <select id="newscope">
      <option>个人</option><option>项目</option><option>文学宇宙</option><option>工作</option><option>杂项</option>
    </select>
    <button class="primary" onclick="addEntry()">添加</button>
  </div>
  <div id="list"></div>
</section>

<script>
let state={l1:"",entries:[]}
async function load(){
  const r=await fetch("/memory/api/state");state=await r.json();
  document.getElementById("l1").value=state.l1;
  document.getElementById("l1size").textContent="约 "+state.l1.length+" 字";
  document.getElementById("stat").textContent="共 "+state.entries.length+" 条记忆";
  render();
}
function esc(s){return (s||"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]))}
function render(){
  const q=document.getElementById("q").value.toLowerCase();
  const list=document.getElementById("list");
  const items=state.entries.filter(e=>!q||(e.text+" "+e.kind+" "+e.scope).toLowerCase().includes(q));
  list.innerHTML=items.length?items.map(e=>
    '<div class="item"><div>'+esc(e.text)+'</div><div class="meta">'+
    '<span class="tag">'+esc(e.scope||"")+'</span>'+
    '<span class="tag">'+esc(e.kind||"")+'</span>'+
    '<span class="tag">'+esc(e.importance||"")+'</span>'+
    '<span class="tag">'+(e.provenance==="stated"?"你说过":"推断")+'</span>'+
    (e.locked?'<span class="tag">已锁定</span>':'')+
    ' · '+(e.created_at||"").slice(0,10)+
    ' <a href="#" onclick="del(\\''+e.id+'\\');return false" style="color:#e55">删除</a></div></div>'
  ).join(""):'<div class="muted">没有条目</div>';
}
async function saveL1(){
  const msg=document.getElementById("l1msg");
  try {
    const response=await fetch("/memory/api/l1",{method:"PUT",body:document.getElementById("l1").value});
    if(!response.ok) throw new Error("HTTP "+response.status);
    msg.textContent="已保存，立即生效";
  } catch(err) {
    msg.textContent="保存失败："+err.message;
  }
}
async function addEntry(){
  const t=document.getElementById("newtext").value.trim();if(!t)return;
  await fetch("/memory/api/entries",{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({text:t,scope:document.getElementById("newscope").value})});
  document.getElementById("newtext").value="";await load();
}
async function del(id){
  if(!confirm("删除这条记忆？"))return;
  await fetch("/memory/api/entries?id="+encodeURIComponent(id),{method:"DELETE"});await load();
}
load();
</script></body></html>`

/* ─────────────────────────── 对外 API ───────────────────────────
 * 宿主适配器、CLI 与测试只依赖这里导出的符号；
 * 内部实现函数可以改名，这一层保持稳定。
 */
export function apply(host, opts) {
  return mount(host, opts)
}

export function storePaths() {
  return {
    home: HOME,
    dir: DIR,
    l1: L1_PATH,
    entries: ENTRIES_PATH,
    topics: TOPICS_DIR,
    journal: JOURNAL_DIR,
    aliases: ALIAS_PATH,
    archive: ARCHIVE_DIR,
    sessions: SESSIONS_DIR,
  }
}

export {
  readL1,
  readEntries,
  appendEntry,
  listTopics,
  readTopic,
  writeTopic,
  parseTopicSections,
  tokenize,
  readAliases,
  expandTokens,
  stripRelativeWords,
  stripDateTokens,
  updateEntries,
  compactEntries,
  patchTopicMeta,
  updateTopicBody,
  makeIdf,
  coverage,
  scoreEntry,
  scoreTopic,
  scoreTopicV2,
  keepHits,
  parseTopicIndex,
  readRouteIndex,
  buildKeywordIndex,
  syncIndexCards,
  keywordHitOf,
  routeTermHit,
  routeSections,
  routeTruncate,
  routeMatch,
  routeCompose,
  journalDecay,
  journalWantsRecall,
  readJournalRows,
  journalPick,
  journalRecallText,
  journalNoteText,
  journalAppend,
  workspaceWrite,
  workspaceResolve,
  setWorkspace,
  QUERY_STOPWORDS,
  reminderHits,
  reminderCompose,
  readReminders,
  journalQuery,
  archiveOldJournal,
  journalFormatRow,
  parseJournalLine,
  journalTargetPath,
  journalTimeParts,
  readRetrievalConfig,
  runMaintenance,
  syncSessions,
  readArchiveIndex,
  unigramMatch,
  rebuildUnigram,
  readArchiveText,
  readArchiveDoc,
  readEntities,
  healthCheck,
  logRouteHit,
  routeHitStats,
  lazyHealthCheck,
  ensureRollingSnapshot,
  writeStats,
  ensureStore,
  validId,
  topicPath,
  locateHit,
  windowAround,
  confidenceWeight,
  canonRank,
  canonWeight,
}
