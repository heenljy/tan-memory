/**
 * Client 侧：设置里的「记忆」页。
 *
 * 用 React 组件渲染在 settings.section slot 里（不做 iframe：iframe 拿不到
 * 宿主的主题令牌与 locale）。数据走宿主 webServer 的同源路由 /memory/api/*。
 */
window.__ModuleLoader__.load({
  id: 'tan-memory-dsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const T = {
      text: 'inherit',
      dim: 'var(--dsw-alias-text-secondary, rgba(140,140,145,0.95))',
      border: 'var(--dsw-alias-border-subtle, rgba(128,128,128,0.28))',
      surface: 'var(--dsw-alias-bg-subtle, rgba(128,128,128,0.08))',
      accent: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      radius: 10,
    }

    const styles = {
      page: { display: 'flex', flexDirection: 'column', gap: 12, color: T.text, minHeight: 0 },
      tabs: { display: 'flex', gap: 6, flexWrap: 'wrap' },
      tab: (active) => ({
        appearance: 'none', cursor: 'pointer', font: 'inherit', fontSize: 13,
        padding: '6px 12px', borderRadius: 999,
        border: '1px solid ' + (active ? 'transparent' : T.border),
        background: active ? T.accent : 'transparent',
        color: active ? '#fff' : T.text,
      }),
      row: { display: 'flex', gap: 8, alignItems: 'center' },
      card: { border: '1px solid ' + T.border, borderRadius: T.radius, padding: 12, background: T.surface },
      input: {
        font: 'inherit', fontSize: 13, padding: '7px 10px', borderRadius: 8,
        border: '1px solid ' + T.border, background: 'transparent', color: T.text, minWidth: 0,
      },
      area: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12.5,
        lineHeight: 1.55, width: '100%', minHeight: 220, resize: 'vertical',
        padding: 10, borderRadius: 8, border: '1px solid ' + T.border,
        background: 'transparent', color: T.text, boxSizing: 'border-box',
      },
      btn: (primary) => ({
        appearance: 'none', cursor: 'pointer', font: 'inherit', fontSize: 13,
        padding: '6px 12px', borderRadius: 8,
        border: '1px solid ' + (primary ? 'transparent' : T.border),
        background: primary ? T.accent : 'transparent',
        color: primary ? '#fff' : T.text,
      }),
      item: { borderBottom: '1px solid ' + T.border, padding: '8px 0', display: 'flex', gap: 10, alignItems: 'flex-start' },
      meta: { fontSize: 11.5, color: T.dim, marginTop: 2 },
      empty: { fontSize: 13, color: T.dim, padding: '16px 0' },
      err: { fontSize: 12.5, color: '#e5484d', whiteSpace: 'pre-wrap' },
      stat: { display: 'flex', gap: 18, flexWrap: 'wrap' },
      statItem: { minWidth: 96 },
      statNum: { fontSize: 22, fontWeight: 600, lineHeight: 1.2 },
      statLabel: { fontSize: 11.5, color: T.dim },
    }

    async function api(path, init) {
      const response = await fetch(path, { credentials: 'same-origin', ...init })
      if (!response.ok) {
        let detail = ''
        try { detail = (await response.json()).error || '' } catch { /* ignore */ }
        throw new Error(detail || ('请求失败 ' + response.status))
      }
      const type = response.headers.get('content-type') || ''
      return type.includes('json') ? response.json() : response.text()
    }

    function MemorySection() {
      const [tab, setTab] = useState('overview')
      const [l1, setL1] = useState('')
      const [entries, setEntries] = useState([])
      const [topics, setTopics] = useState([])
      const [topicBody, setTopicBody] = useState(null)
      const [query, setQuery] = useState('')
      const [draft, setDraft] = useState({ text: '', kind: 'fact', scope: '个人' })
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const fileRef = useRef(null)

      const run = useCallback(async (fn) => {
        setBusy(true); setError('')
        try { await fn() } catch (err) { setError(String(err && err.message ? err.message : err)) } finally { setBusy(false) }
      }, [])

      const refresh = useCallback(() => run(async () => {
        const state = await api('/memory/api/state')
        setL1(String(state.l1 || ''))
        setEntries(Array.isArray(state.entries) ? state.entries : [])
        const list = await api('/memory/api/topics')
        setTopics(Array.isArray(list.topics) ? list.topics : [])
      }), [run])

      useEffect(() => { refresh() }, [refresh])

      const flash = (text) => {
        setNotice(text)
        window.setTimeout(() => setNotice(''), 1800)
      }

      const saveL1 = () => run(async () => {
        await api('/memory/api/l1', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: l1 })
        flash('档案已保存')
      })

      const search = () => run(async () => {
        const q = query.trim()
        if (!q) return refresh()
        const result = await api('/memory/api/search?q=' + encodeURIComponent(q))
        setEntries(Array.isArray(result.entries) ? result.entries : [])
      })

      const addEntry = () => run(async () => {
        const text = draft.text.trim()
        if (!text) return
        await api('/memory/api/entries', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, kind: draft.kind, scope: draft.scope || '个人' }),
        })
        setDraft({ text: '', kind: 'fact', scope: draft.scope || '个人' })
        flash('已记下')
        await refresh()
      })

      const removeEntry = (id) => run(async () => {
        await api('/memory/api/entries?id=' + encodeURIComponent(id), { method: 'DELETE' })
        await refresh()
      })

      const openTopic = (id) => run(async () => {
        const topic = await api('/memory/api/topics?id=' + encodeURIComponent(id))
        setTopicBody({ id, title: topic.title || id, body: String(topic.body || '') })
      })

      const saveTopic = () => run(async () => {
        if (!topicBody) return
        await api('/memory/api/topics?id=' + encodeURIComponent(topicBody.id), {
          method: 'PUT', headers: { 'content-type': 'text/plain' }, body: topicBody.body,
        })
        flash('专题卡已保存')
        setTopicBody(null)
      })

      // 两档导出：轻量（L1 + 条目 + 专题卡 + 路由索引）与完整（再加 journal / reminders /
      // archive / 配置）。早先这里固定调 /memory/api/export，不带 scope，等于永远只有轻量版。
      const exportAll = async (scope = 'lite') => {
        const full = scope === 'full'
        try {
          const dump = await api('/memory/api/export?scope=' + (full ? 'full' : 'lite'))
          const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = 'tan-memory-' + (full ? 'full' : 'lite') + '-' + new Date().toISOString().slice(0, 10) + '.json'
          a.click()
          URL.revokeObjectURL(url)
          flash('已导出' + (full ? '完整版' : '轻量版'))
        } catch (err) { setError(String(err.message || err)) }
      }

      const importFile = (event) => {
        const file = event.target.files && event.target.files[0]
        if (!file) return
        const reader = new FileReader()
        reader.onload = () => run(async () => {
          const result = await api('/memory/api/import', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: String(reader.result),
          })
          flash('已导入 ' + result.counts.entries + ' 条 / ' + result.counts.topics + ' 张卡')
          await refresh()
        })
        reader.readAsText(file)
        event.target.value = ''
      }

      const scopeCount = entries.reduce((acc, e) => {
        const k = e.scope || '未分类'
        acc[k] = (acc[k] || 0) + 1
        return acc
      }, {})

      const tabButton = (id, label) => h('button', {
        key: id, type: 'button', style: styles.tab(tab === id),
        onClick: () => { setTab(id); setTopicBody(null) },
      }, label)

      return h('div', { style: styles.page },
        h('div', { style: styles.tabs },
          tabButton('overview', '概览'),
          tabButton('l1', '档案'),
          tabButton('entries', '条目'),
          tabButton('topics', '专题卡'),
          tabButton('io', '导入 / 导出'),
        ),
        error ? h('div', { style: styles.err }, error) : null,
        notice ? h('div', { style: { fontSize: 12.5, color: T.dim } }, notice) : null,
        busy ? h('div', { style: { fontSize: 12, color: T.dim } }, '处理中…') : null,

        tab === 'overview' ? h('div', { style: styles.card },
          h('div', { style: styles.stat },
            h('div', { style: styles.statItem },
              h('div', { style: styles.statNum }, String(entries.length)),
              h('div', { style: styles.statLabel }, '事实条目')),
            h('div', { style: styles.statItem },
              h('div', { style: styles.statNum }, String(topics.length)),
              h('div', { style: styles.statLabel }, '专题卡')),
            h('div', { style: styles.statItem },
              h('div', { style: styles.statNum }, String(l1.length)),
              h('div', { style: styles.statLabel }, 'L1 字符')),
          ),
          Object.keys(scopeCount).length
            ? h('div', { style: { ...styles.meta, marginTop: 12 } },
                '分域：' + Object.entries(scopeCount).map(([k, v]) => k + ' ' + v).join(' · '))
            : null,
        ) : null,

        tab === 'l1' ? h('div', { style: styles.card },
          h('div', { style: { ...styles.meta, marginBottom: 8 } }, '常驻档案（进入系统提示，建议 400–800 字）'),
          h('textarea', { style: styles.area, value: l1, onChange: (e) => setL1(e.target.value) }),
          h('div', { style: { ...styles.row, marginTop: 10, justifyContent: 'space-between' } },
            h('span', { style: styles.meta }, l1.length + ' 字'),
            h('button', { type: 'button', style: styles.btn(true), onClick: saveL1, disabled: busy }, '保存')),
        ) : null,

        tab === 'entries' ? h('div', null,
          h('div', { style: { ...styles.row, marginBottom: 10 } },
            h('input', {
              style: { ...styles.input, flex: 1 }, value: query, placeholder: '检索条目与专题卡',
              onChange: (e) => setQuery(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') search() },
            }),
            h('button', { type: 'button', style: styles.btn(false), onClick: search, disabled: busy }, '检索'),
            h('button', { type: 'button', style: styles.btn(false), onClick: refresh, disabled: busy }, '全部')),
          h('div', { style: styles.card },
            entries.length === 0 ? h('div', { style: styles.empty }, '没有条目') : null,
            entries.map((entry) => h('div', { key: entry.id, style: styles.item },
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { style: { fontSize: 13.5, wordBreak: 'break-word' } }, entry.text || ''),
                h('div', { style: styles.meta },
                  [entry.kind, entry.scope, entry.importance, entry.created_at ? String(entry.created_at).slice(0, 10) : '']
                    .filter(Boolean).join(' · '))),
              h('button', {
                type: 'button', style: styles.btn(false), disabled: busy,
                onClick: () => removeEntry(entry.id),
              }, '删除'))),
          ),
          h('div', { style: { ...styles.card, marginTop: 10 } },
            h('div', { style: { ...styles.meta, marginBottom: 8 } }, '记一条'),
            h('textarea', {
              style: { ...styles.area, minHeight: 72 }, value: draft.text, placeholder: '一条事实，最多 200 字',
              onChange: (e) => setDraft({ ...draft, text: e.target.value }),
            }),
            h('div', { style: { ...styles.row, marginTop: 8 } },
              h('select', {
                style: styles.input, value: draft.kind,
                onChange: (e) => setDraft({ ...draft, kind: e.target.value }),
              },
                h('option', { value: 'fact' }, 'fact'),
                h('option', { value: 'preference' }, 'preference'),
                h('option', { value: 'decision' }, 'decision'),
              ),
              h('input', {
                style: { ...styles.input, width: 120 }, value: draft.scope, placeholder: '分域',
                onChange: (e) => setDraft({ ...draft, scope: e.target.value }),
              }),
              h('button', { type: 'button', style: styles.btn(true), onClick: addEntry, disabled: busy }, '添加')),
          ),
        ) : null,

        tab === 'topics' ? h('div', null,
          topicBody
            ? h('div', { style: styles.card },
                h('div', { style: { ...styles.row, marginBottom: 8, justifyContent: 'space-between' } },
                  h('strong', { style: { fontSize: 13.5 } }, topicBody.title),
                  h('button', { type: 'button', style: styles.btn(false), onClick: () => setTopicBody(null) }, '返回列表')),
                h('textarea', {
                  style: styles.area, value: topicBody.body,
                  onChange: (e) => setTopicBody({ ...topicBody, body: e.target.value }),
                }),
                h('div', { style: { ...styles.row, marginTop: 10, justifyContent: 'flex-end' } },
                  h('button', { type: 'button', style: styles.btn(true), onClick: saveTopic, disabled: busy }, '保存')))
            : h('div', { style: styles.card },
                topics.length === 0 ? h('div', { style: styles.empty }, '还没有专题卡') : null,
                topics.map((topic) => h('div', { key: topic.id, style: styles.item },
                  h('div', { style: { flex: 1, minWidth: 0 } },
                    h('div', { style: { fontSize: 13.5 } }, topic.title || topic.id),
                    h('div', { style: styles.meta },
                      [topic.scope, topic.confidence, topic.updated_at ? String(topic.updated_at).slice(0, 10) : '']
                        .filter(Boolean).join(' · '))),
                  h('button', { type: 'button', style: styles.btn(false), disabled: busy, onClick: () => openTopic(topic.id) }, '编辑'))),
              ),
        ) : null,

        tab === 'io' ? h('div', { style: styles.card },
          h('div', { style: styles.meta },
            '轻量版含 L1、事实条目、专题卡与路由索引，用于日常备份；' +
            '完整版再加 Journal、Reminders、原始会话与别名/检索配置，用于整机迁移。导入会覆盖当前内容，并先做一次备份。'),
          h('div', { style: { ...styles.row, marginTop: 12 } },
            h('button', { type: 'button', style: styles.btn(false), onClick: () => exportAll('lite'), disabled: busy }, '导出轻量版'),
            h('button', { type: 'button', style: styles.btn(false), onClick: () => exportAll('full'), disabled: busy }, '导出完整版'),
            h('button', {
              type: 'button', style: styles.btn(false), disabled: busy,
              onClick: () => fileRef.current && fileRef.current.click(),
            }, '导入 JSON'),
            h('input', { ref: fileRef, type: 'file', accept: 'application/json,.json', style: { display: 'none' }, onChange: importFile }),
          ),
        ) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const label = () => (/^zh/i.test((typeof navigator !== 'undefined' && navigator.language) || '')
          ? '记忆' : 'Memory')
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'memory',
          order: -9,
          label,
        }, MemorySection))
      },
    }
  },
})
