/**
 * Android / 宿主侧入口：把 tan-memory 引擎挂到 DSH（cordis）。
 *
 * 与桌面版 dsh-plugin 的区别：
 * - 这个包被 DeepHand 作为「profile 插件」侧载（/sdcard/DSH/plugins/*.tgz），
 *   不是 bundle，所以不带 cordis.patch.yml；
 * - 包名保持 `dsh-memory`，已有 cordis 配置不需要改。
 *
 * 引擎位置有三种布局，都要找一遍：
 * - 打好的 tgz 里：./vendor/tan-memory/src/engine.js（pack.sh 生成，自包含）
 * - 侧载后的平铺布局：./engine.js（DeepHand 把四个文件直接铺在插件目录，不打 vendor）
 * - 直接在仓库里：../src/engine.js
 * 只认前两种会让平铺布局在加载 index.js 时就崩，不是断言失败而是根本起不来。
 *
 * @deepseek-ai/dsh-tools 的解析：不同运行时的模块根不一样，这里按
 * DSH_INSTALL_DIR → 运行位置 → 包自身位置 依次尝试，避免硬编码路径。
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

function findEngine() {
  const candidates = [
    path.join(here, 'vendor', 'tan-memory', 'src', 'engine.js'),
    path.join(here, 'engine.js'),
    path.join(here, '..', 'src', 'engine.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('找不到引擎文件，尝试过：' + candidates.join(' | '))
}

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

const { mount, setWorkspace } = await import(pathToFileURL(findEngine()).href)
const defineTool = loadDefineTool()

/** Android 上 workspace_write 的白名单根目录；config.workspace 可覆盖。 */
const DEFAULT_WORKSPACE = '/storage/emulated/0/DSH'

export const name = 'dsh-memory'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config = {}) {
  // 引擎默认不注册 workspace_write；Android 对话模式要靠它写文件，所以这里显式给根目录。
  // 优先级：config.workspace > DSH_MEMORY_WORKSPACE > Android 默认工作区。
  if (typeof setWorkspace === 'function') {
    // 三档来源分开标记，别让硬编码默认冒充 config。
    // 排查时看到 android-default 就知道「没人配过，用的是内置值」。
    const configured = String(config.workspace || '').trim()
    if (configured) {
      setWorkspace(configured, { source: 'config' })
    } else if (String(process.env.DSH_MEMORY_WORKSPACE || '').trim()) {
      // 只声明来源、不传值：让引擎自己从环境变量解析，避免两处各读一次。
      setWorkspace(undefined, { source: 'env' })
    } else {
      setWorkspace(DEFAULT_WORKSPACE, { source: 'android-default' })
    }
  }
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
