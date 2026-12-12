#!/usr/bin/env node
/**
 * MCP（Model Context Protocol）适配器：stdio + 换行分隔的 JSON-RPC。
 *
 * 零依赖，任何支持 stdio MCP 的客户端都能接：
 *   Claude Desktop / Cursor / 自写 agent。
 *
 * 启动：
 *   TAN_MEMORY_HOME=~/.tan-memory node adapters/mcp.js
 *
 * 说明：MCP 没有系统提示词注入点，所以 L1 与专题路由不在这里生效；
 * 客户端通过 memory_search / memory_get 主动取记忆。需要注入的宿主
 * （DSH 等）请用 adapters/dsh.js；Claude Code 可用 adapters/claude-hook.js。
 *
 * 远程 / ChatGPT 请用 adapters/mcp-http.js（Streamable HTTP + Bearer）。
 */
import { createInterface } from 'node:readline'
import { collectTools, dispatch } from './mcp-shared.js'

const tools = collectTools()

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n')
    return
  }
  Promise.resolve(dispatch(message, tools))
    .then((reply) => {
      if (!reply) return
      const payload = { jsonrpc: '2.0', id: message.id ?? null, ...reply }
      process.stdout.write(JSON.stringify(payload) + '\n')
    })
    .catch((err) => {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: message.id ?? null, error: { code: -32603, message: String(err && err.message ? err.message : err) } }) + '\n',
      )
    })
})
