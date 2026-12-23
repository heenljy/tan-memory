/**
 * 轻量版本检查：读一次 update.json，比较本包版本，有新版就返回一条记录。
 *
 * 设计约束：
 * - 只提示，不下载、不升级。升级路径按宿主不同（Android 侧载 / 桌面 dsh plugin add），
 *   跨渠道自动升级容易把用户装坏。
 * - 每天最多一次。失败静默——网络问题不该影响记忆本身。
 * - 端点用 jsDelivr（国内比 raw.githubusercontent.com 稳）；可被 TAN_MEMORY_UPDATE_FEED 覆盖。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from './store.js'

const DEFAULT_FEED =
  'https://cdn.jsdelivr.net/gh/heenljy/tan-memory@main/update.json'
const STATE_FILE = '.update-check.json'
const DAY_MS = 24 * 60 * 60 * 1000

/** 数字段比较：0.5.0 < 0.10.0（字符串比较会错）。 */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0)
  const pb = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

/**
 * @param {object} opts
 * @param {string} opts.home 记忆库根目录（状态文件落这里）
 * @param {{name:string,version:string}} opts.pkg 本包身份
 * @param {string} [opts.feed] 覆盖端点
 * @param {number} [opts.timeout] 请求超时，默认 3s
 * @param {boolean} [opts.force] 忽略当天缓存
 * @returns {Promise<null | {name:string,current:string,latest:string,url:string,sha256?:string}>}
 */
export async function checkForUpdate({ home, pkg, feed, timeout = 3000, force = false } = {}) {
  if (!home || !pkg?.name || !pkg?.version) return null

  const stateFile = join(home, STATE_FILE)
  let state = null
  try {
    state = JSON.parse(await readFile(stateFile, 'utf8'))
  } catch {
    state = null
  }
  if (!force && state?.lastCheck && Date.now() - state.lastCheck < DAY_MS) {
    return state.result || null
  }

  const url = String(process.env.TAN_MEMORY_UPDATE_FEED || feed || DEFAULT_FEED).trim()
  let payload = null
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': `tan-memory/${pkg.version}` },
      })
      if (!res.ok) throw new Error(`update feed returned ${res.status}`)
      payload = await res.json()
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // 网络失败不写状态：明天重试，别把一次失败当成「今天查过了」。
    return null
  }

  const remote = payload?.packages?.[pkg.name]
  let result = null
  if (remote?.version && compareVersions(remote.version, pkg.version) > 0) {
    result = {
      name: pkg.name,
      current: pkg.version,
      latest: remote.version,
      url: remote.url || '',
      ...(remote.sha256 ? { sha256: remote.sha256 } : {}),
    }
  }

  try {
    atomicWrite(stateFile, JSON.stringify({ lastCheck: Date.now(), result }, null, 2))
  } catch { /* 缓存写失败不影响主流程 */ }

  return result
}
