/**
 * MCP 传输层共用的部分：工具注册、schema 转换、JSON-RPC 分发。
 *
 * adapters/mcp.js（stdio）与 adapters/mcp-http.js（Streamable HTTP）都从这里取，
 * 保证两个传输暴露的工具、描述、错误码完全一致。
 */
import { readFile } from 'node:fs/promises'
import { mount, PLUGIN_NAME } from '../src/engine.js'

export const PROTOCOL_VERSION = '2024-11-05'

/** 挂载引擎并收集工具描述符。http: false —— 传输层自己管连接。 */
export function collectTools() {
  const tools = []
  mount(
    {
      systemPrompt: { section: () => () => {} },
      tools: { register: (descriptor) => tools.push(descriptor) },
      on: () => {},
      get: () => undefined,
      inject: () => {},
      effect: () => {},
    },
    { http: false },
  )
  return tools
}

/** 参数说明 → JSON Schema（MCP 要标准 schema，不是自定义简写）。 */
export function specToSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, value] of Object.entries(spec || {})) {
    properties[key] = fieldSchema(value)
    if (value.required === true) required.push(key)
  }
  const schema = { type: 'object', properties }
  if (required.length) schema.required = required
  return schema
}

function fieldSchema(field) {
  const { required, properties, items, ...schema } = field
  if (properties) Object.assign(schema, specToSchema(properties))
  if (Array.isArray(required)) schema.required = [...new Set([...(schema.required || []), ...required])]
  if (items) schema.items = items.type ? fieldSchema(items) : specToSchema(items)
  return schema
}

export function toContent(value) {
  if (value === undefined || value === null) return [{ type: 'text', text: '' }]
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/**
 * 处理一条 JSON-RPC 消息。
 * 返回 { result } / { error } / null（通知不需要回复）。
 */
export async function dispatch(message, tools) {
  const { id, method, params } = message || {}

  if (method === 'initialize') {
    return {
      result: {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'tan-memory', version: await packageVersion() },
      },
    }
  }
  if (method === 'notifications/initialized' || method === 'initialized') return null
  if (method === 'ping') return { result: {} }
  if (method === 'tools/list') {
    return {
      result: {
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: specToSchema(tool.parameters),
        })),
      },
    }
  }
  if (method === 'tools/call') {
    const tool = tools.find((candidate) => candidate.name === params?.name)
    if (!tool) return { error: { code: -32602, message: 'unknown tool: ' + params?.name } }
    try {
      const value = await tool.execute(params?.arguments || {})
      return { result: { content: toContent(value), isError: false } }
    } catch (err) {
      return {
        result: {
          content: [{ type: 'text', text: String(err && err.message ? err.message : err) }],
          isError: true,
        },
      }
    }
  }
  if (id === undefined) return null
  return { error: { code: -32601, message: 'method not found: ' + method } }
}

let cachedVersion = null
async function packageVersion() {
  if (cachedVersion) return cachedVersion
  try {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    cachedVersion = pkg.version || '0.0.0'
  } catch {
    cachedVersion = '0.0.0'
  }
  return cachedVersion
}
