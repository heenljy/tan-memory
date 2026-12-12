# 在 Claude Code 里自动带入记忆

Claude Code 的 MCP 客户端只能**调用**工具——模型得先想起来调 `memory_search`，实际上它大多数时候想不起来。DSH 里没这个问题，因为插件能把记忆直接写进系统提示词。

Claude Code 留了一个等价的通道：**`UserPromptSubmit` 钩子**。你每提交一句话，它都会先跑一个你指定的命令；这个命令写到 stdout 的内容会被注入到这一轮的上下文里。于是「模型自己想起来查」变成「记忆自己进来」。

> 状态：0.3.0 起随包提供（`tan-memory hook`）。0.3.0 发布前，从仓库源码运行，见下方「从源码跑」。

---

## 它做了什么

```
你打字 ──► Claude Code 跑 tan-memory hook
              │
       读 stdin 的 JSON，取出 prompt
              │
       走引擎的专题硬路由（topic keywords / 排除词 / `~` 只检索词）
              │
       ├─ 命中 → stdout 输出 hookSpecificOutput.additionalContext（≤600 字）
       └─ 未命中 → 什么都不输出，零成本
```

命中的是**专题卡摘要**，和 DSH 插件自动注入的内容同源。需要全文时，模型可以再调 `memory_get`。

## 配置

在 `.claude/settings.json`（项目级）或 `~/.claude/settings.json`（全局）里加：

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "npx -y tan-memory hook" }
        ]
      }
    ]
  }
}
```

从源码跑（0.3.0 发布之前）：

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /absolute/path/to/tan-memory/bin/tan-memory.js hook"
          }
        ]
      }
    ]
  }
}
```

**记忆库位置**由 `TAN_MEMORY_HOME` 决定，和 MCP 配置用同一个：

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/bin/tan-memory.js hook",
            "env": { "TAN_MEMORY_HOME": "~/.tan-memory" }
          }
        ]
      }
    ]
  }
}
```

> 不同版本的 Claude Code 对 hook 条目里 `env` 字段的支持不完全一致。不确定时，把环境变量写进命令本身（`TAN_MEMORY_HOME=/path node ... hook`）更稳。

## 验证

手动喂一条 payload，看它有没有输出：

```bash
echo '{"prompt":"上次那个缓存迁移为什么回滚了"}' \
  | TAN_MEMORY_HOME=~/.tan-memory tan-memory hook
```

- **有输出** → 一行 JSON，`additionalContext` 里是命中的卡摘要
- **无输出** → 这张库的 `topics.index.md` 里没有匹配的关键词（正常）

想看它为什么没命中，看 stderr（Claude Code 不读 stderr）：

```bash
echo '{"prompt":"随便说点什么"}' | TAN_MEMORY_HOME=~/.tan-memory tan-memory hook 2>&1 >/dev/null
```

会打印类似 `route: skip not_keywords topic=…` 的排查信息。

## 可调参数

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `TAN_MEMORY_HOME` | `~/.dsh/memory` | 记忆库目录 |
| `TAN_MEMORY_HOOK_MAX_CHARS` | `600` | 单次注入的字符上限 |
| `TAN_MEMORY_HOOK_TIMEOUT_MS` | `4000` | 超过这个时间就放弃注入 |

Claude Code 自己对 `additionalContext` 的上限是 10,000 字符，我们压得低得多——每轮都注入，太长反而挤占上下文。

## 三条硬约束（实现上必须遵守）

1. **stdout 只能是那个 JSON 对象。** 多打一行日志，Claude Code 就解析不了，整个 hook 失效。所以诊断信息全部走 stderr。
2. **退出码不能是 2。** exit 2 在 `UserPromptSubmit` 上会**清空用户刚输入的内容**。这个脚本无论出什么事都 `exit 0`。
3. **必须 fail-open。** 记忆库不存在、JSON 坏了、超时——一律静默跳过这一轮，绝不阻塞对话。

这三条都有测试守着（`test/claude-hook.test.mjs`）。

## 与 DSH 插件的差别

| 能力 | DSH 插件 | Claude Code 钩子 |
|---|---|---|
| 自动注入专题卡 | ✅ | ✅ |
| L1 常驻档案每轮注入 | ✅ | ❌（每轮重发太浪费，只做路由注入） |
| 冷却（同一张卡不连续注入） | ✅ | ❌ 钩子每轮是新进程，进程内状态留不住 |
| Sticky（已触发的卡延续几轮） | ✅ | ❌ 同上 |
| 注入预算与排除词 | ✅ | ✅（复用同一套路由规则） |

**冷却和 Sticky 用不上是真实降级**，不是遗漏：这两个机制依赖进程内存，而钩子是「一问一进程」。写在这里，不假装和插件一样。

## 覆盖范围

**只有 Claude Code。**

- **Cursor**：rules 是静态文件，改不了每轮内容，做不了自动注入。可以在 `.cursorrules` 里写一句「本项目装了 tan-memory，需要回忆时调用 MCP 工具」——那是文档，不是代码。
- **Codex**：靠 `AGENTS.md`，同样是静态的，同上。

判断标准不是「哪个模型」，是**宿主有没有逐轮注入的接口**：有接口的写垫片，没接口的写文档。
