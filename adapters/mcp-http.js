#!/usr/bin/env node
/**
 * MCP over Streamable HTTP —— 给远程客户端用（ChatGPT 自定义连接器、远程 Claude、
 * 自建 agent）。本地 stdio 场景请用 adapters/mcp.js。
 *
 * 规范：modelcontextprotocol.io/specification/2025-03-26/basic/transports
 *   - 单个端点同时接受 POST 与 GET；
 *   - POST 只含通知/响应 → 202 无 body；
 *   - POST 含请求 → 回 application/json（规范也允许 SSE，这里选了简单的 JSON）；
 *   - initialize 时下发 Mcp-Session-Id。
 *
 * 安全（规范要求）：
 *   - **必须校验 Origin**，防 DNS rebinding。没带 Origin 的非浏览器客户端放行，
 *     带了但不在白名单里的直接 403。
 *   - **必须有鉴权**。MCP_HTTP_TOKEN 未设置时拒绝启动——公网端点裸奔等于公开记忆库。
 *
 * 环境变量：
 *   MCP_HTTP_TOKEN        必填，Bearer 令牌，客户端用 Authorization: Bearer <token>
 *   TAN_MEMORY_HOME       记忆库目录
 *   MCP_HTTP_HOST         默认 127.0.0.1（放在反代后面时用它；要直接对外再改）
 *   MCP_HTTP_PORT         默认 37600
 *   MCP_HTTP_PATH         默认 /mcp
 *   MCP_HTTP_ALLOW_ORIGINS 逗号分隔的 Origin 白名单；* 表示全放行
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { collectTools, dispatch } from './mcp-shared.js'

const TOKEN = String(process.env.MCP_HTTP_TOKEN || '').trim()
const HOST = String(process.env.MCP_HTTP_HOST || '127.0.0.1')
const PORT = Number(process.env.MCP_HTTP_PORT || 37600)
const PATH = String(process.env.MCP_HTTP_PATH || '/mcp')
const ALLOW_ORIGINS = String(process.env.MCP_HTTP_ALLOW_ORIGINS || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean)
const MAX_BODY = 4 * 1024 * 1024

if (!TOKEN) {
  process.stderr.write(
    '[tan-memory] MCP_HTTP_TOKEN 未设置，拒绝启动。\n' +
      '  这个端点是给远程客户端用的，没有鉴权等于把记忆库公开到公网。\n' +
      '  生成一个：node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"\n',
  )
  process.exit(1)
}

const tools = collectTools()
const sessions = new Set()

function send(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

function originAllowed(req) {
  const origin = req.headers.origin
  // 非浏览器客户端不发 Origin；这属于正常情况。
  if (!origin) return true
  if (ALLOW_ORIGINS.includes('*')) return true
  return ALLOW_ORIGINS.includes(origin)
}

function authorized(req) {
  const header = String(req.headers.authorization || '')
  if (!header.startsWith('Bearer ')) return false
  const got = header.slice(7).trim()
  // 长度先比一遍，避免把比较时间泄漏成信息
  if (got.length !== TOKEN.length) return false
  let diff = 0
  for (let i = 0; i < TOKEN.length; i += 1) diff |= got.charCodeAt(i) ^ TOKEN.charCodeAt(i)
  return diff === 0
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const isNotificationOrResponse = (msg) =>
  msg && (typeof msg.method !== 'string' || msg.method.startsWith('notifications/') || msg.id === undefined || msg.id === null)

async function handlePost(req, res) {
  let raw
  try {
    raw = await readBody(req)
  } catch {
    return send(res, 413, { error: 'body too large' })
  }

  let message
  try {
    message = JSON.parse(raw || 'null')
  } catch {
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
  }
  if (!message || typeof message !== 'object') {
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } })
  }

  // 批量：全是通知/响应就 202，否则逐个处理
  const batch = Array.isArray(message) ? message : null
  const incoming = batch || [message]

  const sessionId = String(req.headers['mcp-session-id'] || '')
  if (sessionId && !sessions.has(sessionId)) {
    return send(res, 404, { error: 'unknown session' })
  }

  const hasRequest = incoming.some((item) => !isNotificationOrResponse(item))
  if (!hasRequest) {
    // 通知/响应：接受即可，不回 body
    res.writeHead(202, { 'cache-control': 'no-store' })
    res.end()
    return
  }

  const replies = []
  let issuedSession = null
  for (const item of incoming) {
    if (isNotificationOrResponse(item)) continue
    const reply = await dispatch(item, tools).catch((err) => ({
      error: { code: -32603, message: String(err && err.message ? err.message : err) },
    }))
    if (!reply) continue
    if (item.method === 'initialize' && !issuedSession) {
      issuedSession = randomUUID()
      sessions.add(issuedSession)
    }
    replies.push({ jsonrpc: '2.0', id: item.id ?? null, ...reply })
  }

  if (!replies.length) {
    res.writeHead(202, { 'cache-control': 'no-store' })
    res.end()
    return
  }

  const headers = issuedSession ? { 'mcp-session-id': issuedSession } : {}
  return send(res, 200, batch ? replies : replies[0], headers)
}

const server = createServer((req, res) => {
  if (!originAllowed(req)) {
    return send(res, 403, { error: 'origin not allowed' })
  }
  if (!authorized(req)) {
    return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' })
  }
  if (req.url && req.url.split('?')[0] !== PATH) {
    return send(res, 404, { error: 'not found' })
  }

  if (req.method === 'POST') return handlePost(req, res)
  if (req.method === 'GET') {
    // 我们不提供服务端主动推送的 SSE 流。规范允许不实现。
    return send(res, 405, { error: 'GET not supported; use POST' }, { allow: 'POST, DELETE' })
  }
  if (req.method === 'DELETE') {
    const sessionId = String(req.headers['mcp-session-id'] || '')
    sessions.delete(sessionId)
    res.writeHead(204)
    res.end()
    return undefined
  }
  return send(res, 405, { error: 'method not allowed' }, { allow: 'POST, DELETE' })
})

server.listen(PORT, HOST, () => {
  // 打真实端口：PORT=0 时由系统分配，测试从这行里读。
  const actual = server.address()?.port ?? PORT
  process.stderr.write(`[tan-memory] MCP over Streamable HTTP listening on ${HOST}:${actual}${PATH}\n`)
  process.stderr.write(`[tan-memory] ${tools.length} tools\n`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
  })
}
