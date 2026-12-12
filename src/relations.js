import crypto from 'node:crypto'
import { conflict } from './store.js'

export const digest = value => crypto.createHash('sha256').update(value).digest('hex')
const fields = ['text','kind','scope','importance','state','locked','provenance','project']
export const fingerprint = entry => digest(JSON.stringify(fields.map(key => entry[key] ?? null)))
export const activeCard = t => t && !t.superseded_by && !['archived','review','deleted'].includes(t.status) && t.searchable !== false
const live = e => e && !e.deleted && !e.archived && !['archived','deleted','superseded'].includes(e.state)
const routesKey = item => JSON.stringify([...new Set(item.routes || [])].sort())
export const sameContext = (a,b) => (a.project || '') === (b.project || '') && a.scope === b.scope && routesKey(a) === routesKey(b)
const source = e => ({ id: e.id, fingerprint: fingerprint(e), text: e.text })

export function relationView(entries, cards) {
  const owners = new Map()
  const conflicts = []
  for (const card of cards) for (const ref of card.sources) {
    const prior = owners.get(ref.id)
    // One source claimed by two cards. Keep the first owner, record the rest and
    // keep reading: a single bad record must not make the whole store unreadable.
    // details()/repair() reconcile the duplicate on the next write or review.
    if (prior) { conflicts.push({ source: ref.id, kept: prior.id, dropped: card.id }); continue }
    owners.set(ref.id, card)
  }
  const damaged=new Map(cards.filter(c=>c.source_error).map(c=>[c.id,c]))
  if (damaged.size) for (const e of entries) {
    if (!owners.has(e.id) && damaged.has(e.superseded_by)) owners.set(e.id,damaged.get(e.superseded_by))
  }
  const facts = owners.size ? new Map(entries.map(e => [e.id,e])) : null
  const drifted = new Set()
  for (const card of cards) {
    if (card.sources.some(ref=>{
      if (!/^[a-f0-9]{64}$/u.test(ref.fingerprint)) return false
      const row=facts.get(ref.id)
      return !live(row) || ref.fingerprint!==fingerprint(row) || (row.superseded_by && row.superseded_by!==card.id)
    })) drifted.add(card.id)
  }
  const visible = entries.filter(e => {
    const owner = owners.get(e.id)
    if (!live(e) || (e.superseded_by && (!owner || facts.has(e.superseded_by)))) return false
    return !owner || !activeCard(owner) || drifted.has(owner.id)
  })
  return { entries: visible, topics: cards.filter(c=>activeCard(c) && !drifted.has(c.id)), owners, allEntries: entries, allTopics: cards, conflicts, drifted }
}

export function createRelations(api) {
  const { transaction, view, patch, projectRows, writeTopic, index, backup, ledger, record } = api
  function save(card, refs, history, status) {
    patch(card.id, { sources: JSON.stringify(refs), source_history: JSON.stringify(history),
      status, revision: card.revision + 1 })
  }
  function invalidate(prev, next) {
    if (!next.deleted && fingerprint(prev) === fingerprint(next) && prev.superseded_by === next.superseded_by && sameContext(prev,next) && prev.archived === next.archived) return
    const card = view().owners.get(prev.id)
    if (!card) return
    const ref = card.sources.find(s => s.id === prev.id)
    if (!ref) return // A malformed source list can temporarily rely on its legacy projection.
    save(card, card.sources.filter(s => s !== ref), [...card.source_history, { ...ref,
      reason: next.deleted ? 'deleted' : next.superseded_by && next.superseded_by !== card.id ? 'superseded' : 'edited' }], 'review')
    const ids=JSON.parse(card.metadata?.auto_refresh_ids || '[]')
    if (!next.deleted && sameContext(prev,next)) ids.push(next.superseded_by && next.superseded_by!==card.id ? next.superseded_by : next.id)
    patch(card.id,{auto_refresh_pending:'true',auto_refresh_ids:JSON.stringify(ids)})
    if (next.superseded_by === card.id) next.superseded_by = ''
  }
  function details(id) {
    return transaction(() => {
      const v = view(), card = v.allTopics.find(c => c.id === id)
      if (!card) throw Error('Unknown card')
      const byId = new Map(v.allEntries.map(e => [e.id,e]))
      const current = [], history = [...card.source_history], updates = []
      for (const ref of card.sources) {
        const entry = byId.get(ref.id)
        if (live(entry) && ref.fingerprint === fingerprint(entry) && (!entry.superseded_by || entry.superseded_by === id)) current.push(ref)
        else {
          history.push({ ...ref, reason: 'source drift' })
          if (entry?.superseded_by === id) updates.push({ id: ref.id, superseded_by: '' })
        }
      }
      const changed = history.length !== card.source_history.length
      if (changed) {
        save(card,current,history,'review')
        const ids=JSON.parse(card.metadata?.auto_refresh_ids || '[]')
        patch(card.id,{auto_refresh_pending:'true',auto_refresh_ids:JSON.stringify([...ids,...history.slice(card.source_history.length).map(s=>s.id)])})
        projectRows(updates)
      }
      return { revision: card.revision + Number(changed), status: changed ? 'review' : card.status,
        sources: current.map(ref => ({ ...ref, entry: byId.get(ref.id) })), history,
        legacy: v.allEntries.filter(e => e.superseded_by === id && !v.owners.has(e.id)).map(source) }
    })
  }
  function migration(v) {
    const facts = new Set(v.allEntries.map(e => e.id)), cards = new Map(v.allTopics.map(c => [c.id,c]))
    return v.allEntries.filter(e => e.superseded_by || v.owners.has(e.id)).map(e => {
      const target = e.superseded_by, card = cards.get(target), owner = v.owners.get(e.id)
      const reason = facts.has(target) ? 'fact' : owner ? (owner.id === target ? 'owned' : 'projection mismatch') :
        !card ? 'missing target' : !activeCard(card) ? 'inactive target' : !live(e) ? 'inactive source' : 'convert'
      return { id: e.id, target: target || '', reason }
    })
  }
  function run(a, batch) {
    return transaction(() => {
      const v = batch?.view || view()
      const facts = batch?.facts || new Map(v.allEntries.map(e => [e.id,e]))
      const cards = batch?.cards || new Map(v.allTopics.map(c => [c.id,c]))
      if (a.action === 'repair') {
        const repaired = []
        for (const [id, owner] of v.owners) {
          const entry = facts.get(id)
          if (!live(entry) || facts.has(entry.superseded_by) || entry.superseded_by === owner.id) continue
          repaired.push({ id, previous: entry.superseded_by || '', superseded_by: owner.id })
        }
        if (repaired.length) {
          backup()
          projectRows(repaired.map(({id,superseded_by}) => ({id,superseded_by})))
          record('repair-' + crypto.randomUUID(), {request:'repair',result:{id:repaired[0].id,repairs:repaired}})
        }
        return { repaired }
      }
      if (a.action === 'report' || a.action === 'migrate') {
        const rows = migration(v)
        if (a.action === 'migrate') {
          const groups = new Map()
          for (const r of rows.filter(r => r.reason === 'convert')) {
            if (!groups.has(r.target)) groups.set(r.target, [])
            groups.get(r.target).push(source(facts.get(r.id)))
          }
          if (groups.size) backup()
          for (const [id, refs] of groups) {
            const card = cards.get(id)
            save(card,[...card.sources,...refs],card.source_history,card.status)
          }
        }
        return { rows }
      }
      if (a.action === 'supersede') {
        const old = facts.get(a.source_id), target = facts.get(a.target_id)
        if (live(old) && live(target) && old.superseded_by===target.id && sameContext(old,target)) return {id:old.id,superseded_by:target.id}
        const next = v.entries.find(e => e.id === a.target_id)
        if (!live(old) || !next || old.id === next.id || !sameContext(old,next) ||
          (old.superseded_by && old.superseded_by !== v.owners.get(old.id)?.id && old.superseded_by !== next.id)) throw conflict('Ineligible replacement')
        if (old.superseded_by !== next.id) api.update([{ id: old.id, superseded_by: next.id }])
        return { id: old.id, superseded_by: next.id }
      }
      if (a.action === 'release') {
        const row = migration(v).find(r => r.id === a.source_id && r.target === a.target_id)
        if (!row || !['missing target','inactive target'].includes(row.reason)) throw conflict('Legacy target changed')
        projectRows([{ id: row.id, superseded_by: '' }])
        return { released: row.id }
      }
      if (!['preview','commit','undo'].includes(a.action)) throw Error('Unknown consolidation action')
      const id = a.id || ('topic_' + crypto.randomUUID()), card = cards.get(id)
      if (facts.has(id)) throw conflict('Card ID belongs to a fact')
      const op = a.opId || crypto.randomUUID(), ids = a.source_ids || []
      if (!Array.isArray(ids) || ids.some(x => typeof x !== 'string') || new Set(ids).size !== ids.length) throw Error('Invalid source selection')
      const request = digest(JSON.stringify([id,ids,a.body,a.title,a.project,a.scope,a.token,a.action,a.routes,a.legacy_target]))
      if (a.action !== 'preview') {
        if (!a.id || !a.opId || !a.token) throw conflict('Preview required')
        const prior = batch ? batch.prior.get(op) : ledger(op)
        if (prior) {
          if (prior.request !== request) throw conflict('Operation ID reused')
          return prior.result
        }
      }
      const scope = a.scope ?? card?.scope, project = a.project ?? card?.project ?? ''
      if (!scope || (card && (scope !== card.scope || project !== card.project || card.superseded_by || card.status === 'archived'))) throw conflict('Ineligible card scope or state')
      const selected = ids.map(key => {
        const e = facts.get(key), owner = v.owners.get(key)
        if (!live(e) || e.scope !== scope || (e.project || '') !== project || (owner && owner.id !== id) ||
          (e.superseded_by && e.superseded_by !== id && (facts.has(e.superseded_by) || activeCard(cards.get(e.superseded_by)) || a.legacy_target !== e.superseded_by))) throw conflict('Ineligible source: ' + key)
        return { ...source(e), claims:api.claims(e) }
      })
      const before = card?.body || '', title = a.title ?? card?.title
      const draft = a.body ?? before
      const terms = new Set()
      for (const ref of selected) {
        for (const term of ref.text.match(/[\p{Script=Han}]{2,}|[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) || []) {
          if (term.length > 1 && !draft.toLowerCase().includes(term.toLowerCase())) terms.add(term)
        }
      }
      const body = terms.size ? draft.trimEnd() + '\n\n## 别名\n' + [...terms].join(' / ') : draft
      if (!title || !draft.trim()) throw Error('A title and body are required')
      const token = digest(JSON.stringify([id,op,card?.revision || 0,before,title,body,scope,project,a.routes,selected,card?.sources,a.legacy_target,ids.map(key => facts.get(key).superseded_by || '')]))
      if (a.action === 'preview') return { id, opId: op, token, before, after: body, sources: selected, released: (card?.sources || []).filter(s => !ids.includes(s.id)) }
      if (token !== a.token) throw conflict('Stale consolidation preview')
      if (a.action === 'undo' && (!card || selected.length || body !== before)) throw conflict('Preview undo with unchanged body and empty selection')
      const removed = (card?.sources || []).filter(s => !ids.includes(s.id))
      const revised = (card?.sources || []).filter(s => selected.some(n => n.id === s.id && n.fingerprint !== s.fingerprint))
      const history = [...(card?.source_history || []), ...revised.map(s=>({...s,reason:'edited'})), ...removed.map(s => ({ ...s, reason: a.action === 'undo' ? 'undo' : 'released' }))]
      writeTopic({ id,title,body,scope,routes:a.routes })
      patch(id, { sources: JSON.stringify(selected), source_history: JSON.stringify(history),project,
        auto_refresh_pending:'false',auto_refresh_ids:'[]',auto_refresh_failed:'false',refresh_failures:0,refresh_error:'',auto_blocked_sources:'[]',status: a.action === 'undo' ? 'review' : 'active' })
      const projections=[...removed.filter(s => facts.get(s.id)?.superseded_by === id).map(s => ({id:s.id,superseded_by:''})),
        ...selected.filter(s=>facts.get(s.id)?.superseded_by!==id).map(s => ({id:s.id,superseded_by:id}))]
      if (batch) batch.rows.push(...projections)
      else { projectRows(projections); index() }
      const result = { id, revision: (card?.revision || 0) + 1, absorbed: ids }
      const priorCard = op.startsWith('auto-') && {id,revision:card?.revision || 0,title:card?.title,body:card?.body,scope,project,routes:card?.routes,
        sources:(card?.sources || []).map(s=>({id:s.id,fingerprint:s.fingerprint}))}
      const receipt={request,result,...(priorCard && {priorCard})}
      if (batch) batch.receipts.push([op,receipt]); else record(op,receipt)
      return result
    })
  }
  // Disjoint cards share a single locked snapshot, source projection write and
  // index rebuild. No decision from an earlier maintenance scan is trusted.
  function commitBatch(drafts) {
    if (!drafts.length) return
    return transaction(()=>{
      const v=view(), batch={view:v,facts:new Map(v.allEntries.map(e=>[e.id,e])),
        cards:new Map(v.allTopics.map(c=>[c.id,c])),prior:api.operations(),receipts:[],rows:[]}
      const usedCards=new Set(), usedFacts=new Set()
      for (const draft of drafts) {
        const opId='auto-'+crypto.randomUUID()
        const preview=run({...draft,action:'preview',opId},batch)
        if (usedCards.has(preview.id) || [...draft.source_ids,...preview.released.map(r=>r.id)].some(id=>usedFacts.has(id)))
          throw conflict('Overlapping automatic card updates')
        usedCards.add(preview.id)
        for (const id of [...draft.source_ids,...preview.released.map(r=>r.id)]) usedFacts.add(id)
        run({...draft,action:'commit',id:preview.id,opId,token:preview.token},batch)
      }
      projectRows(batch.rows)
      api.recordBatch(batch.receipts)
      index()
    })
  }
  return { invalidate, details, run:a=>run(a), commitBatch }
}
