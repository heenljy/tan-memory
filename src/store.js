import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

// retriable marks races a caller may safely re-run (a read saw a transaction
// in flight, or one finished underneath it). Semantic conflicts stay false so
// nothing above retries a rejected consolidation or a stale preview.
export function conflict(message, retriable = false) {
  return Object.assign(new Error(message), { statusCode: 409, retriable })
}

export function atomicWrite(file, text) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp'
  let existing = null
  try { existing = fs.statSync(file) } catch { existing = null }
  const fd = fs.openSync(tmp, 'wx')
  try {
    try {
      if (existing && existing.isFile()) {
        try { fs.fchmodSync(fd, existing.mode & 0o7777) } catch { /* 保留原权限位失败不拦写入 */ }
      }
      fs.writeFileSync(fd, text); fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    fs.renameSync(tmp, file)
    if (process.platform !== 'win32') {
      const parent = fs.openSync(path.dirname(file),'r')
      try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
    }
  } finally { fs.rmSync(tmp, { force: true }) }
}

export function createStore(root, lock, applyImport, backupLegacy) {
  let staged = null
  const file = name => path.join(root(), name)
  const format = '.store-format', gen = '.store-generation', journal = '.store-redo'
  function generation() {
    if (fs.readFileSync(file(format), 'utf8') !== '0.5\n') throw Error('Unknown store format')
    const raw = fs.readFileSync(file(gen), 'utf8').trim()
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw Error('Invalid store generation')
    return Number(raw)
  }
  function apply(record, recovering = false) {
    if (!Number.isSafeInteger(record.base) || record.base % 2 || !Array.isArray(record.files)) throw Error('Invalid redo record')
    const current = generation()
    if (![record.base, record.base + 1, record.base + 2].includes(current)) throw Error('Redo generation mismatch')
    if (recovering && current === record.base) { fs.unlinkSync(file(journal)); return }
    let result
    if (current !== record.base + 2) {
      atomicWrite(file(gen), String(record.base + 1))
      if (record.bundle) result = applyImport(record.bundle)
      for (const [name, data] of record.files) {
        if (!/^(?:memories\.jsonl|topics\.index\.md|l1\.md|\.consolidation-ops|topics[\\/][\p{L}\p{N}_-]+\.md)$/u.test(name)) throw Error('Invalid redo target')
        atomicWrite(file(name), data)
      }
      atomicWrite(file(gen), String(record.base + 2))
    }
    fs.unlinkSync(file(journal))
    return result
  }
  function recover() {
    if (!fs.existsSync(file(format))) {
      const init = file('.store-init')
      if (fs.existsSync(file(journal)) || (fs.existsSync(file(gen)) && (!fs.existsSync(init) || fs.readFileSync(file(gen),'utf8') !== '0'))) throw Error('Missing store format')
      if (!fs.existsSync(init)) { backupLegacy(); atomicWrite(init,'0.5') }
      atomicWrite(file(gen), '0')
      atomicWrite(file(format), '0.5\n')
      fs.unlinkSync(init)
    }
    if (fs.existsSync(file(journal))) apply(JSON.parse(fs.readFileSync(file(journal), 'utf8')), true)
    if (generation() % 2) throw conflict('Incomplete store transaction', true)
  }
  function transaction(fn) {
    if (staged) return fn()
    return lock(() => {
      recover()
      staged = new Map()
      try {
        const result = fn()
        if (staged.size) {
          const base = generation()
          const record = { opId: crypto.randomUUID(), phase:'prepared', base, target:base+2, files: [...staged].map(([k,v]) => [path.relative(root(), k),v]) }
          atomicWrite(file(journal), JSON.stringify(record))
          apply(record)
        }
        return result
      } finally { staged = null }
    })
  }
  function importData(bundle) {
    return lock(() => {
      recover()
      const base = generation()
      const record = { opId: crypto.randomUUID(), phase:'prepared', base, target:base+2, bundle, files:[] }
      atomicWrite(file(journal), JSON.stringify(record))
      return apply(record)
    })
  }
  // Reads retry on their own instead of surfacing a 409 to the caller: a
  // transaction landing mid-read is normal traffic, not a user-visible error.
  // Back off a little each round so a burst of writers cannot starve the read.
  const paceCell = new Int32Array(new SharedArrayBuffer(4))
  const pace = ms => { if (ms > 0) Atomics.wait(paceCell, 0, 0, ms) }
  function snapshot(fn) {
    if (staged) return fn()
    for (let attempt = 0; attempt < 8; attempt++) {
      const before = generation()
      if (before % 2) { pace(Math.min(40, 1 << attempt)); continue }
      const result = fn(before)
      if (before === generation()) return result
      pace(Math.min(40, 1 << attempt))
    }
    throw conflict('Store changed during read. Retry.', true)
  }
  function write(target, data) {
    if (!staged) throw Error('Store write outside transaction')
    staged.set(target, data)
  }
  const read = target => staged?.has(target) ? staged.get(target) : fs.readFileSync(target, 'utf8')
  const names = dir => [...new Set([...fs.readdirSync(dir), ...[...(staged?.keys() || [])].filter(p => path.dirname(p) === dir).map(p => path.basename(p))])]
  return { transaction, importData, snapshot, generation, read, write, names }
}
