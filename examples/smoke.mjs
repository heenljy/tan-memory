// 最小可运行示例：不接任何客户端，直接读写记忆。
// 运行：node examples/smoke.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mount, setHome, storePaths } from '../src/engine.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tan-memory-demo-'))
setHome(home)

const tools = []
mount(
  {
    systemPrompt: { section: () => () => {} },
    tools: { register: (tool) => tools.push(tool) },
    on: () => {},
    get: () => undefined,
    inject: () => {},
    effect: () => {},
  },
  { http: false },
)

const byName = new Map(tools.map((tool) => [tool.name, tool]))
const call = (name, args) => byName.get(name).execute(args)

await call('memory_add', { text: '用户住在示例城市', scope: '个人', kind: 'fact' })
await call('memory_add', { text: '引用原话要带出处', scope: '个人', kind: 'preference' })

const found = await call('memory_search', { query: '示例城市' })
console.log('命中：', found.results.map((item) => item.text))

const stats = await call('memory_stats', {})
console.log('统计：', stats)

console.log('存储根：', storePaths().dir)
