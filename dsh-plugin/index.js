/**
 * 桌面端 DSH 插件入口：把 tan-memory 引擎挂到 cordis。
 *
 * 引擎只有一份 —— 仓库根目录的 src/engine.js。这里按布局查找，
 * 避免维护一份需要手工同步的副本：
 * - 仓库里 / npm 布局：../src/engine.js（与根包共用同一份）
 * - 打好的 tgz：./vendor/tan-memory/src/engine.js（pack.sh 打包时生成）
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

function findEngine() {
  const candidates = [
    path.join(here, '..', 'src', 'engine.js'),
    path.join(here, 'vendor', 'tan-memory', 'src', 'engine.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('找不到引擎文件，尝试过：' + candidates.join(' | '))
}

/**
 * 解析宿主的 @deepseek-ai/dsh-tools —— defineTool 负责把 parameters 规格转成
 * JSON Schema 并包上校验，不能在插件里手搓副本。
 *
 * 为什么不直接 import：插件的模块解析根是它自己的目录（用户工作区 / 仓库），
 * 而 dsh 自带的包只在 dsh 安装目录里。而且宿主进程的 env 通常**没有**
 * DSH_INSTALL_DIR（那个变量是发给 shell 用的），所以必须从运行位置反推安装目录：
 * Electron 宿主的 process.resourcesPath 最可靠，env 只当兜底。
 */
function loadDefineTool() {
  const anchors = []
  const push = (dir) => {
    if (dir) anchors.push(path.join(dir, 'package.json'))
  }
  push(process.env.DSH_INSTALL_DIR)
  const resources = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''
  if (resources) {
    push(path.join(resources, 'app.asar', 'dsh'))
    push(path.join(resources, 'app', 'dsh'))
  }
  if (process.execPath) push(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh'))
  if (process.env.DSH_PRIMARY_RUNTIME) push(path.join(process.env.DSH_PRIMARY_RUNTIME, '..', '..', 'app.asar', 'dsh'))
  push(process.env.DSH_RUNTIME_DIR)
  anchors.push(import.meta.url)

  const tried = []
  for (const anchor of anchors) {
    try {
      return createRequire(anchor)('@deepseek-ai/dsh-tools').defineTool
    } catch (err) {
      const detail = String(err && err.message ? err.message : err).replace(/\s+/g, ' ').slice(0, 90)
      tried.push(anchor + ' -> ' + detail)
    }
  }
  throw new Error('无法解析 @deepseek-ai/dsh-tools（尝试过 ' + anchors.length + ' 个锚点）：' + tried.join(' | '))
}

const { mount } = await import(pathToFileURL(findEngine()).href)
const defineTool = loadDefineTool()

export const name = 'dsh-memory'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config = {}) {
  return mount({
    systemPrompt: {
      section: (opts) => ctx.systemPrompt.section(opts),
    },
    tools: {
      register: (descriptor) => ctx.tools.register(defineTool(descriptor)),
    },
    on: (event, handler, opts) => ctx.on(event, handler, opts),
    get: (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined),
    inject: (deps, fn) => (typeof ctx.inject === 'function' ? ctx.inject(deps, fn) : undefined),
    effect: (fn) => (typeof ctx.effect === 'function' ? ctx.effect(fn) : undefined),
  }, config)
}
