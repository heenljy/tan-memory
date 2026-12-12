#!/usr/bin/env node
/**
 * tan-memory 命令行：不接任何客户端也能直接读写记忆。
 *
 *   tan-memory search "示例城市"
 *   tan-memory add "用户住在示例城市" --scope 个人 --kind fact
 *   tan-memory get mem_xxx
 *   tan-memory stats
 *   tan-memory l1
 *   tan-memory route "上次聊到哪了"
 *   tan-memory sync
 *
 * 存储根：--home 优先，其次 $TAN_MEMORY_HOME，其次 $DSH_HOME/memory。
 */
import { mount, setHome, storePaths } from '../src/engine.js'

const argv = process.argv.slice(2)
const flags = {}
const positional = []
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  if (arg.startsWith('--')) {
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      flags[key] = next
      i++
    } else {
      flags[key] = true
    }
  } else {
    positional.push(arg)
  }
}

if (flags.home) setHome(flags.home)

const [command, ...rest] = positional
const joined = rest.join(' ')

const tools = []
// mcp / hook 都不在这里挂载：它们各自的适配器自己会 import 引擎。
// 这里再 mount 一次只会多建一遍目录、多注册一份工具。
if (['search','get','add','forget','stats','route','sync','l1'].includes(command)) {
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
}

const byName = new Map(tools.map((t) => [t.name, t]))
async function call(name, args) {
  const tool = byName.get(name)
  if (!tool) throw new Error('no such tool: ' + name)
  return tool.execute(args)
}

function out(value) {
  process.stdout.write((typeof value === 'string' ? value : JSON.stringify(value, null, 2)) + '\n')
}

switch (command) {
  case 'mcp':
    // 适配器 import 即启动 stdio JSON-RPC 循环，进程靠 stdin 维持。
    // 注意：stdout 只能走 JSON-RPC，任何调试输出都得去 stderr。
    await import('../adapters/mcp.js')
    break
  case 'hook':
    // Claude Code 的 UserPromptSubmit 钩子：读 stdin 的 prompt，命中专题卡就把摘要
    // 打到 stdout（由 Claude Code 注入上下文）。全程 fail-open，永远 exit 0。
    await import('../adapters/claude-hook.js')
    break
  case 'serve':
    // MCP over Streamable HTTP：给远程客户端（ChatGPT 连接器、远程 Claude）用。
    // 必须设 MCP_HTTP_TOKEN，否则拒绝启动。
    await import('../adapters/mcp-http.js')
    break
  case 'search':
    out(await call('memory_search', { query: joined, scope: flags.scope, limit: flags.limit ? Number(flags.limit) : undefined }))
    break
  case 'add':
    out(await call('memory_add', {
      text: joined,
      kind: flags.kind,
      scope: flags.scope,
      importance: flags.importance,
    }))
    break
  case 'get':
    out(await call('memory_get', { id: joined }))
    break
  case 'forget':
    out(await call('memory_forget', { id: joined }))
    break
  case 'stats':
    out(await call('memory_stats', {}))
    break
  case 'sync':
    out(await call('session_sync', { force: flags.force === true }))
    break
  case 'l1': {
    const { readL1 } = await import('../src/engine.js')
    out(readL1())
    break
  }
  case 'route': {
    const { routeMatch, routeCompose } = await import('../src/engine.js')
    const hit = routeMatch(joined)
    out(hit ? { card: hit.card.id, text: routeCompose(hit) } : { card: null, text: '' })
    break
  }
  case 'paths':
    out(storePaths())
    break
  default:
    process.stdout.write(
      'usage: tan-memory <search|add|get|forget|stats|sync|l1|route|paths|mcp|hook|serve> [args]\n' +
        '  mcp                 serve MCP over stdio (for Claude Desktop / Cursor / any MCP client)\n' +
        '  serve               serve MCP over Streamable HTTP (remote clients; needs MCP_HTTP_TOKEN)\n' +
        '  hook                Claude Code UserPromptSubmit hook (reads JSON on stdin)\n' +
        '  --home <dir>        memory dir (default: $TAN_MEMORY_HOME or $DSH_HOME/memory)\n' +
        '  --scope <scope>     --kind <kind>  --importance <P0..P3>\n',
    )
    process.exit(command ? 1 : 0)
}
