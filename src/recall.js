/**
 * 聚合检索：一次查四个源（卡 / 条目 / journal / 原文），分组返回。
 *
 * 为什么不合并排序：四种东西粒度不同——卡是浓缩、条目是一句事实、journal 是时间线、
 * 原文是逐字记录。塞进一个列表就要用一把尺子量，而长卡和短条目共用尺子已经吃过一次亏
 * （idf 稀释那次）。分组返回，让调用方自己决定先看哪个。
 */

/**
 * 关键词命中率的分母下限。关键词表 4–26 个，4 个词的 topic 中 1 个（25%）
 * 会不当地压过 12 个里中 2 个（16.7%）。见 kwRatio 处的注释。
 */
const KW_RATIO_MIN_DENOM = 8

/**
 * @param engine 引擎模块（已 setHome）
 * @param query  自然语言或关键词
 * @param opts   { limit, scope, dateFrom, dateTo }
 */
export function recallAll(engine, query, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 5, 1), 10)
  // force：连被覆盖/归档的卡一起看（查「上一版怎么写」时需要）
  const force = opts.force === true || opts.include_archived === true
  const q = String(query || '').trim()
  // 早返回也必须带 suggest：memory_recall 的 output schema 里 suggest 是 required，
  // 缺了会在工具层校验阶段直接报 invalid output（「上次说的那个」这类停止词查询就撞过）。
  if (!q) return { query: q, suggest: '空查询。', cards: [], entries: [], journal: '', archive: [], counts: { cards: 0, entries: 0, archive: 0 }, hint: '空查询。' }

  const { tokens, base, alias } = engine.expandTokens(q)
  if (!tokens.length) return { query: q, suggest: '没有可检索的词；换一个具体的名词 / 项目名 / 代号再试。', cards: [], entries: [], journal: '', archive: [], counts: { cards: 0, entries: 0, archive: 0 }, hint: '没有可检索的词。' }

  const queryText = (engine.stripRelativeWords(engine.stripDateTokens(q)) || q).trim().toLowerCase()
  const cfg = engine.readRetrievalConfig()
  const entries = engine.readEntries().filter((e) => !String(e.superseded_by || '').trim())
  const topics = engine.listTopics().filter((t) => t.searchable !== false
    && (force || (!String(t.superseded_by || '').trim() && t.status !== 'archived')))
  const idf = engine.makeIdf(tokens, entries, topics, alias)

  // 卡：正文打分 + 索引关键词通道
  // 关键词来自 topics.index.md（人工维护）。正文里不长出现的元词（角色卡 / 立绘 / 设定 / 剧情）
  // 靠这里进卡组——这是 11-29「角色卡问不出 claude-gpt 8 张卡」的修法。
  // 关键词索引抽到 engine.buildKeywordIndex，memory_search 共用同一套（P1-2）。
  const kwIndex = typeof engine.buildKeywordIndex === 'function' ? engine.buildKeywordIndex() : null
  const kwCache = new Map()
  const kwHitOf = (id) => {
    if (kwCache.has(id)) return kwCache.get(id)
    const hit = kwIndex && typeof engine.keywordHitOf === 'function' ? engine.keywordHitOf(kwIndex, id, queryText) : null
    kwCache.set(id, hit)
    return hit
  }
  const cards = []
  for (const t of topics) {
    const s = engine.scoreTopicV2(t, tokens, idf, queryText, null, [])
    const kwHit = kwHitOf(t.id)
    let relevance = Math.round(s.c * 1000) / 1000
    if (kwHit && relevance < 0.5) relevance = 0.5
    if (relevance >= 0.34 || s.exact) {
      // domain 只在命中关键词时写。直接写 undefined 会让工具层报
      // 「value is not lossless JSON」——JSON 表达不了 undefined，校验器又不肯丢字段。
      const card = {
        id: t.id, title: t.title, canon: t.canon, confidence: t.confidence,
        relevance, via: kwHit && s.c < 0.34 ? 'keywords' : 'body',
      }
      if (kwHit) card.domain = kwHit.row.domain
      cards.push(card)
    }
  }
  // 排序：relevance → 正文优先 → 关键词命中率（命中词数 / 该 topic 关键词总数）。
  // 用「命中率」而不是绝对命中词数：一个大 topic 有 26 个关键词，小 topic 只有 12 个；
  // 同一句查询在大 topic 里中 3 个（11.5%）、在小 topic 里中 2 个（16.7%），
  // 小 topic 更「集中被问到」，应排在前面。否则大 topic 的卡会把小 topic 挤出 limit。
  //
  // 分母下限 KW_RATIO_MIN_DENOM：只有 4 个关键词的小 topic 中 1 个就是 25%，
  // 会轻松碾过 12 个里中 2 个（16.7%）。用 max(分母, 8) 压住这种「小分母红利」。
  // 注意这里必须是 max 不是 min——用 min 等于给大 topic 封顶（26→12），
  // 反而让大 topic 的 3/12=25% 重新压过小 topic，把命中率的本意抵消掉。
  const kwRatio = (id) => {
    const hit = kwHitOf(id)
    return hit ? hit.n / Math.max(KW_RATIO_MIN_DENOM, hit.row.keywords.length) : 0
  }
  cards.sort((a, b) => b.relevance - a.relevance
    || (a.via === 'keywords') - (b.via === 'keywords')
    || kwRatio(b.id) - kwRatio(a.id)
    || ((kwHitOf(b.id) || {}).n || 0) - ((kwHitOf(a.id) || {}).n || 0))
  const cardHits = cards.slice(0, limit)

  // 同 topic 兄弟卡：命中一张时把同 topic 其余卡列出来（只给 id/title，不占正文预算）
  const siblings = []
  {
    const hitIds = new Set(cards.map((c) => c.id))
    const seen = new Set(hitIds)
    for (const g of (kwIndex && kwIndex.groups) || []) {
      if (!g.cards.some((id) => hitIds.has(id))) continue
      for (const id of g.cards) {
        if (seen.has(id)) continue
        const t = topics.find((x) => x.id === id)
        if (!t) continue
        seen.add(id)
        siblings.push({ id, title: t.title, topic: g.topic })
      }
    }
  }

  // 条目
  const entryRows = []
  for (const e of entries) {
    if (opts.scope && e.scope !== opts.scope) continue
    const s = engine.scoreEntry(e, tokens, idf, queryText, cfg)
    if (s.c >= 0.34 || s.exact) entryRows.push({ id: e.id, text: e.text, scope: e.scope, created_at: e.created_at, updated_at: e.updated_at, relevance: Math.round(s.c * 1000) / 1000 })
  }
  entryRows.sort((a, b) => b.relevance - a.relevance)
  const entryHits = entryRows.slice(0, limit)

  // journal：有回指词时取相关的两条；没有就给最近一条，标明「未必相关」。
  // 聚合工具的意义是「四个源都看一眼」，空着一路会让人以为那路没记。
  // journal：按关键词查结构化索引（日期/窗口/状态），查不到再退回「最近一条」并标明未必相关。
  let journalText = ''
  let journalMatched = false
  try {
    if (typeof engine.journalQuery === 'function') {
      const jr = engine.journalQuery({ keyword: q, limit: 3 })
      if (jr.total > 0) {
        journalText = jr.text
        journalMatched = true
      }
    }
  } catch {
    journalText = ''
  }
  if (!journalText && typeof engine.journalRecallText === 'function') {
    journalText = engine.journalRecallText(q, 200)
  }
  if (!journalText && typeof engine.journalNoteText === 'function') {
    const note = engine.journalNoteText(q, 120)
    if (note) journalText = '（最近一条收尾，未必与本查询相关）' + note
  }

  const notes = []
  // 原文（会话存档）：只用最长词粗筛，避免全量 400+ 文件逐字扫描
  const archive = []
  // 「没命中」和「没去查」是两件事：区分度门槛会主动跳过 archive，
  // 汇总时若只看 counts.archive === 0，会把「主动跳过」误报成「没命中」。
  let archiveSkipped = false
  // 锚词只从「用户真正输入」的 base 里取最长的一个。
  // 不能用 tokens：别名扩展会产出更长的词，原文里往往没有那个长词，锚词一错整组就永远空。
  const anchorPool = base && base.length ? base : tokens
  const anchor = anchorPool.slice().sort((a, b) => b.length - a.length)[0]
  let docs = []
  try {
    // 先用单字位图圈出「可能含 anchor」的候选，只读它们。
    // 位图对任意词零假阴性（含「检索」必含「检」和「索」），候选再逐个 includes 验证。
    const candIds = typeof engine.unigramMatch === 'function' && anchor ? engine.unigramMatch(anchor) : null
    const archiveIndex = engine.readArchiveIndex() || []
    const totalDocs = archiveIndex.length
    // 位图只给 id，title/updated 要从索引补回来，否则下游渲染拿不到字段
    const metaById = new Map(archiveIndex.map((it) => [it.id, it]))
    // 区分度门槛：候选超过全库 30% 时，这个锚词筛不出东西（实测「停用词」148 候选只
    // 命中 2 篇、「显存」258 候选命中 14 篇），读它们的成本换不来有效信息。
    // 这类查询交给 session_search 更合适，archive 组直接留空。
    const anchorTooCommon = totalDocs > 0 && candIds && candIds.length > totalDocs * 0.3
    if (candIds && !candIds.length) {
      docs = [] // 有索引且必然无候选，不必退全量
    } else if (anchorTooCommon) {
      docs = []
      archiveSkipped = true
      notes.push('锚词区分度太低（候选 ' + candIds.length + '/' + totalDocs + '），未查原文；要原话用 session_search。')
    } else if (candIds && candIds.length) {
      docs = candIds
        .map((id) => {
          const meta = metaById.get(id) || {}
          return { id, title: meta.title || id, updated: meta.updated || '', text: engine.readArchiveText(id) || '' }
        })
        .filter((d) => d.text)
    } else {
      docs = engine.readArchiveIndex().map((it) => ({ ...it, text: engine.readArchiveText(it.id) || '' })).filter((d) => d.text)
    }
  } catch {
    docs = []
  }
  for (const d of docs) {
    const lower = d.text.toLowerCase()
    if (anchor && !lower.includes(anchor)) continue
    let hit = 0
    let all = 0
    for (const t of tokens) {
      const w = idf.get(t) ?? 0.5
      all += w
      if (lower.includes(t)) hit += w
    }
    const c = all ? hit / all : 0
    // 覆盖率是二值的：只要含「延伸计划」整串就是 1.0，分不出「专门讲这个」和「顺嘴提一句」。
    // 再按 anchor 出现次数做一次密度排序，排序用 score，relevance 仍报覆盖率（可解释）。
    const count = anchor ? lower.split(anchor).length - 1 : 1
    const score = c * (1 + Math.log(1 + Math.max(0, count)))
    // relevance 用 score（含词频密度）才有区分度；coverage 单独返回，保留可解释性。
    if (c > 0) {
      archive.push({
        id: d.id,
        title: d.title,
        updated: d.updated,
        relevance: Math.round(score * 100) / 100,
        coverage: Math.round(c * 1000) / 1000,
        score: Math.round(score * 100) / 100,
      })
    }
  }
  archive.sort((a, b) => b.score - a.score)
  // 原文组只给前 3 条：覆盖率对短查询恒为 1，靠 score（锚词密度）排序才有区分度。
  // 返回满 limit 条只会把弱命中一起端上来，稀释真正有用的那条。
  const ARCHIVE_MAX = 3
  const archiveHits = archive.slice(0, Math.min(limit, ARCHIVE_MAX))
  if (archive.length > archiveHits.length) {
    notes.push(`原文命中 ${archive.length} 条，只显示前 ${archiveHits.length} 条；需要更多用 session_search。`)
  }

  const counts = { cards: cardHits.length, entries: entryHits.length, archive: archiveHits.length }
  // 卡的域分布：cards 跨域时明确说出来，让调用方判断「问的是哪个域」，
  // 比暗地里加权重更可靠——权重猜不准，而模型手里有对话上下文。
  // 域优先取 topics.index.md 的 domain（比 scope 细：站立科技和 claude-gpt
  // 同属「文学宇宙」scope，但对话里是两个域）；index 里没有的卡退回 scope。
  const scopeOf = new Map(topics.map((t) => [t.id, String(t.scope || '?')]))
  const domOf = (c) => String(c.domain || '').split('·')[0].trim() || scopeOf.get(c.id) || '?'
  const scopeCount = new Map()
  for (const c of cardHits) {
    const sc = domOf(c)
    scopeCount.set(sc, (scopeCount.get(sc) || 0) + 1)
  }
  const scopeText = [...scopeCount.entries()].map(([sc, n]) => sc + '×' + n).join('、')
  const topTitle = cardHits.length ? String(cardHits[0].title || '') : ''

  // suggest：直接告诉调用方「这题主要该看哪一组」，省掉它在四组之间权衡。
  const suggest = (() => {
    const c = counts.cards > 0
    const e = counts.entries > 0
    const a = counts.archive > 0
    // 跨域优先：卡片来自两个以上域时，先让人确认问的是哪个域
    const multiScope = scopeCount.size > 1
    if (c && multiScope) {
      return 'cards 跨域：' + scopeText + '；先确认问的是哪个域，别混着看。最相关：' + topTitle.slice(0, 24)
    }
    if (c && !e && !a) {
      return '看 cards（' + scopeText + '）：' + topTitle.slice(0, 24) +
        (siblings.length ? '；同 topic 还有 ' + siblings.length + ' 张兄弟卡，需要细节用 memory_get' : '') +
        (archiveSkipped ? '（原文因锚词太泛未查）' : '')
    }
    if (e && !c && !a) return '看 entries（事实条目）'
    if (a && !c && !e) return '看 archive（原文），要逐字细节再用 session_search'
    if (c && a) return '先看 cards（' + scopeText + '）拿结论：' + topTitle.slice(0, 20) + '，需要原话再看 archive'
    if (c && e) return '先看 cards（' + scopeText + '），再补 entries'
    if (e && a) return '先看 entries，需要原文再看 archive'
    if (c && e && a) return '三组都有命中，按 cards → entries → archive 顺序看（cards 域：' + scopeText + '）'
    // 三路都没命中时，也要区分「原文没查」和「原文没命中」
    if (journalMatched) return '看 journal：日志索引里有匹配记录。'
    if (archiveSkipped) {
      return '卡 / 条目都没命中，原文因锚词太泛未查；要原话用 session_search，或换更具体的词再试'
    }
    return '没有结构化命中；换同义词，或直接说不记得，不要编造'
  })()
  const hardHits = counts.cards + counts.entries + counts.archive
  // 哪些组「真的空了」——被主动跳过的不算。全空与部分为空两个分支共用这一份，
  // 避免同一个语义在两处各判一次、各说一套。
  const emptyGroups = []
  if (!counts.cards) emptyGroups.push('卡')
  if (!counts.entries) emptyGroups.push('条目')
  if (!counts.archive && !archiveSkipped) emptyGroups.push('原文')
  // journal 那条是「最近收尾」，跟本次查询不一定相关，不能算命中。
  if (!hardHits) {
    const label = emptyGroups.length ? emptyGroups.join(' / ') : '卡 / 条目 / 原文'
    notes.push(
      label +
        ' 都没命中' +
        (journalMatched ? '。可按 journal 的日期和窗口查看正文。' :
          (journalText ? '（journal 返回的是最近收尾，未必相关）' : '') + '。换同义词再试，或直接说「不记得」，不要编造。'),
    )
  } else if (emptyGroups.length && emptyGroups.length < 3) {
    notes.push(emptyGroups.join(' / ') + ' 这一路没命中——不代表没记，换个说法可能就在那里。')
  }
  if (archiveHits.length && !entryHits.length && !cardHits.length) {
    notes.push('只有原文命中：细节在会话里，用 session_get 读原文。')
  }

  return {
    query: q,
    suggest,
    cards: cardHits,
    ...(siblings.length ? { siblings: siblings.slice(0, 8) } : {}),
    entries: entryHits,
    journal: journalText,
    archive: archiveHits,
    counts,
    ...(notes.length ? { hint: notes.join(' ') } : {}),
  }
}
