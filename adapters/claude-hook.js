#!/usr/bin/env node
/**
 * Claude Code `UserPromptSubmit` 钩子。
 *
 * Claude Code 会在模型看到用户输入之前运行这个脚本，并读取它的 stdout。
 * 打印出 hookSpecificOutput.additionalContext 的内容会被注入到这一轮的上下文里
 * ——这就是一个纯 MCP 服务器（只有工具）拿到 DSH 那种「自动注入」的唯一办法。
 *
 * 契约（code.claude.com/docs/en/hooks）：
 *   - stdin 给一段 JSON，我们只用其中的 prompt。
 *   - stdout 只能有那个 JSON 对象本身，多一个字都会解析失败。
 *   - **退出码 2 会清空用户刚输入的内容**，所以本脚本无论如何都 exit 0。
 *   - additionalContext 上限 10,000 字符，我们压得更低。
 *
 * 刻意 fail-open：记忆库坏了也绝不能把对话卡住。
 */
import fs from 'node:fs'
import { routeMatch, routeCompose, ensureStore, storePaths } from '../src/engine.js'

const MAX_CHARS = Number(process.env.TAN_MEMORY_HOOK_MAX_CHARS || 600)
const DEADLINE_MS = Number(process.env.TAN_MEMORY_HOOK_TIMEOUT_MS || 4000)

const PREFIX =
  'tan-memory：记忆库里有与本次提问相关的专题卡，已自动带入（需要全文可调用 memory_get）。\n'

function readStdin() {
  return new Promise((resolve) => {
    let buf = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      buf += chunk
    })
    process.stdin.on('end', () => resolve(buf))
    process.stdin.on('error', () => resolve(buf))
  })
}

function deadline() {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(''), DEADLINE_MS)
    // 别为了这个计时器让进程多活一会儿
    if (typeof timer.unref === 'function') timer.unref()
  })
}

/** 返回要打到 stdout 的字符串；空串表示「这一轮不注入」。 */
async function buildContext() {
  const raw = await Promise.race([readStdin(), deadline()])
  if (!raw || !raw.trim()) return ''

  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    return ''
  }

  const prompt = typeof payload?.prompt === 'string' ? payload.prompt : ''
  if (prompt.trim().length < 2) return ''

  if (!fs.existsSync(storePaths().dir)) return ''
  ensureStore()
  const hit = routeMatch(prompt)
  if (!hit) return ''

  let text = String(routeCompose(hit, MAX_CHARS) || '').trim()
  if (!text) return ''
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS) + '…'

  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: PREFIX + text,
    },
  })
}

buildContext()
  .then((out) => {
    if (!out) {
      process.exit(0)
      return
    }
    process.stdout.write(out + '\n', () => process.exit(0))
  })
  .catch(() => {
    // 任何异常都静默吞掉：宁可这一轮没有记忆，也不能让用户的话打不出去。
    process.exit(0)
  })
