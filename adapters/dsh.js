/**
 * DSH（DeepSeek Harness / cordis）适配器
 *
 * 作用只有一个：把 tan-memory 的通用宿主接口翻译成 cordis 插件 ctx。
 * 所有记忆逻辑都在 src/engine.js，这里不写业务代码。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mount, PLUGIN_NAME, inject } from '../src/engine.js'

export const name = PLUGIN_NAME
export { inject }

export function apply(ctx, opts = {}) {
  return mount({
    systemPrompt: {
      section: (opts) => ctx.systemPrompt.section(opts),
    },
    tools: {
      // 引擎产出的是纯描述符；schema 校验与展示层交给 dsh-tools。
      register: (descriptor) => ctx.tools.register(defineTool(descriptor)),
    },
    on: (event, handler, opts) => ctx.on(event, handler, opts),
    get: (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined),
    inject: (deps, fn) => {
      if (typeof ctx.inject === 'function') return ctx.inject(deps, fn)
      return undefined
    },
    effect: (fn) => {
      if (typeof ctx.effect === 'function') return ctx.effect(fn)
      return undefined
    },
  }, opts)
}
