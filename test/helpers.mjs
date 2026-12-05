// 测试公共件：每个测试文件一个独立沙盒，跑完不碰真实记忆库。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const FIXTURES = path.join(HERE, 'fixtures', 'memory')

/** 把 fixtures 复制到一个临时目录，返回该目录（= 记忆存储根）。 */
export function makeStore(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-memory-test-'))
  for (const name of fs.readdirSync(FIXTURES)) {
    const src = path.join(FIXTURES, name)
    const dest = path.join(dir, name)
    const st = fs.statSync(src)
    if (st.isDirectory()) fs.cpSync(src, dest, { recursive: true })
    else fs.copyFileSync(src, dest)
  }
  if (options.journal) {
    fs.mkdirSync(path.join(dir, 'journal'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'journal', 'index.md'), options.journal, 'utf8')
  }
  return dir
}

/** 加载引擎并切到沙盒存储根。 */
export async function loadEngine(home) {
  const engine = await import('../src/engine.js')
  engine.setHome(home)
  engine.ensureStore()
  return engine
}

/**
 * 假宿主：收集工具与 section，模拟 cordis 的最小表面。
 * http: false —— 不起管理页端口，测试进程能正常退出。
 */
export function fakeHost(engine, home, options = {}) {
  const tools = []
  const sections = []
  const handlers = new Map()
  engine.setHome(home)
  engine.mount(
    {
      systemPrompt: {
        section(opts) {
          sections.push(opts)
          return () => {}
        },
      },
      tools: {
        register(descriptor) {
          tools.push(descriptor)
        },
      },
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, [])
        handlers.get(event).push(handler)
      },
      get: () => undefined,
      inject: () => {},
      effect: () => {},
    },
    { ...options, http: false },
  )
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  return {
    tools,
    sections,
    handlers,
    call: (name, args = {}) => {
      const tool = byName.get(name)
      if (!tool) throw new Error('unknown tool: ' + name)
      return tool.execute(args)
    },
  }
}
