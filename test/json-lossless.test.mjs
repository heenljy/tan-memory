// 严格序列化测试：模拟 DSH 工具层的 JSON 序列化，捕捉返回体里的 undefined。
//
// 背景：tool.execute() 在 Node 里直接调用不做任何 schema 校验，undefined 会躺过去；
// 只有 DSH 的工具层做严格序列化，届时整个调用失败。这个测试把那条边界前移到这里。
import test from 'node:test'
import assert from 'node:assert/strict'
import { fakeHost, loadEngine, makeStore } from './helpers.mjs'

/** 严格序列化：遇到 undefined 直接抛，并指出字段名。 */
function strictJson(value) {
  return JSON.stringify(value, (key, val) => {
    if (val === undefined) throw new Error('undefined at 字段 "' + key + '"')
    return val
  })
}

async function probe(t, name, args) {
  const home = makeStore()
  const engine = await loadEngine(home)
  const host = fakeHost(engine, home)
  return host.call(name, args)
}

/** 正常路径：返回值必须能严格序列化。 */
const okPaths = [
  ['memory_search', { query: '宠物' }],
  ['memory_search', { query: '宠物', scope: '个人' }],
  ['memory_search', { query: '宠物', limit: 20 }],
  ['memory_stats', {}],
  ['memory_add', { text: '严格序列化测试条目' }],
  ['memory_summarize', { title: '序列化测试卡', summary: '正文内容' }],
  ['session_search', { query: '不存在的词' }],
]

for (const [name, args] of okPaths) {
  test('严格序列化：' + name + ' ' + JSON.stringify(args), async (t) => {
    const out = await probe(t, name, args)
    assert.doesNotThrow(() => strictJson(out), name + ' 的返回体含 undefined')
  })
}

/**
 * 错误路径：工具可以抛业务错误，但不能返回带 undefined 的对象。
 * 单独覆盖，因为「报错时返回什么」是另一条容易漏的分支。
 */
const errorPaths = [
  ['memory_get', { id: 'mem_not_exist' }],
  ['memory_get', {}],
  ['memory_forget', { id: 'mem_not_exist' }],
  ['memory_restore', { id: 'mem_not_exist' }],
  ['session_get', { id: 'no-such-session' }],
  ['memory_add', {}],
  ['memory_add', { text: '   ' }],
]

for (const [name, args] of errorPaths) {
  test('错误路径不返回 undefined：' + name + ' ' + JSON.stringify(args), async (t) => {
    let out
    try {
      out = await probe(t, name, args)
    } catch (err) {
      // 抛业务错误是允许的；只要不是我们自己的 undefined 断言即可
      assert.ok(!String(err && err.message).includes('undefined at'), String(err && err.message))
      return
    }
    assert.doesNotThrow(() => strictJson(out), name + ' 的错误返回体含 undefined')
  })
}

test('空查询不会让返回体出现 undefined', async (t) => {
  for (const query of ['', '   ', '什么', '之前那个']) {
    const out = await probe(t, 'memory_search', { query })
    assert.doesNotThrow(() => strictJson(out), 'query=' + JSON.stringify(query))
  }
})
