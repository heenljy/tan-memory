import { parentPort, workerData } from 'node:worker_threads'

export function grams(text) {
  const s = String(text || '').toLowerCase().replace(/\s+/g,'')
  return new Set(Array.from({length:Math.max(0,s.length-1)}, (_,i) => s.slice(i,i+2)))
}
export function jaccard(a,b) {
  let overlap = 0
  for (const token of a) if (b.has(token)) overlap++
  return overlap ? overlap / (a.size + b.size - overlap) : 0
}

// For a Jaccard hit at 0.7, both sets must share a term in these prefixes
// when ordered by the same global term order (AllPairs prefix filter).
export function scanPairs(entries, previous = {}, exhaustive = false) {
  const start = performance.now(), threshold = 0.7
  const priorText = new Map(previous.texts || [])
  const texts = new Map(entries.map(e => [e.id,e.text]))
  const changed = new Set(entries.filter(e => priorText.get(e.id) !== e.text).map(e => e.id))
  const pairs = (previous.pairs || []).filter(([a,b]) => texts.has(a) && texts.has(b) && !changed.has(a) && !changed.has(b))
  const metrics = { comparisons:0, candidates:0, bucketSizes:[], slices:0, milliseconds:0 }
  if (changed.size) {
    const rows = entries.map(e => ({ id:e.id, tokens:grams(e.text) }))
    const df = new Map(), buckets = new Map()
    for (const row of rows) for (const t of row.tokens) df.set(t,(df.get(t)||0)+1)
    for (const row of rows) {
      row.prefix = [...row.tokens].sort((a,b) => df.get(a)-df.get(b) || (a<b?-1:1))
        .slice(0,row.tokens.size - Math.ceil(row.tokens.size*threshold) + 1)
      for (const t of row.prefix) {
        if (!buckets.has(t)) buckets.set(t,[])
        buckets.get(t).push(row)
      }
    }
    metrics.bucketSizes = [...buckets.values()].map(b => b.length)
    for (const row of rows) {
      if (!changed.has(row.id)) continue
      const seen = new Set()
      const lists = exhaustive ? [rows] : row.prefix.map(t => buckets.get(t))
      for (const list of lists) for (let offset=0; offset<list.length; offset+=256) {
        metrics.slices++
        for (const other of list.slice(offset,offset+256)) {
          if (other.id === row.id || (changed.has(other.id) && other.id < row.id) || seen.has(other.id)) continue
          seen.add(other.id)
          metrics.candidates++
          const a = row.tokens, b = other.tokens
          if (!exhaustive && Math.min(a.size,b.size) < threshold*Math.max(a.size,b.size)) continue
          // Even with every unexamined gram matching, a large set difference rules out a hit.
          if (!exhaustive) {
            let missing = 0
            const budget = a.size - Math.ceil(threshold*(a.size+b.size)/(1+threshold)-1e-10)
            for (const t of row.prefix) if (!b.has(t) && ++missing > budget) break
            if (missing > budget) continue
          }
          metrics.comparisons++
          const sim = jaccard(a,b)
          if (sim >= threshold) pairs.push([...[row.id,other.id].sort(),sim])
        }
      }
    }
  }
  pairs.sort(([a,b],[c,d]) => (a<c?-1:a>c?1:b<d?-1:b>d?1:0))
  metrics.milliseconds = performance.now()-start
  return { texts:[...texts], pairs, metrics }
}
if (parentPort && workerData?.task === 'scanPairs') {
  parentPort.postMessage(scanPairs(workerData.entries, workerData.previous))
}
