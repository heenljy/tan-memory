# tan-memory

**中文** | [English](README.en.md)

[![tan-memory MCP server](https://glama.ai/mcp/servers/heenljy/tan-memory/badges/score.svg)](https://glama.ai/mcp/servers/heenljy/tan-memory) [![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/heenljy/tan-memory) [![Tan Memory MCP on mcprush](https://mcprush.com/badge/tan-memory-mcp/compact.svg)](https://mcprush.com/to/tan-memory-mcp?ref=badge)

**一个会成长的本地记忆系统：零依赖、数据不出设备、可审计。**

它不做语义理解，但它记住你给语义起的每一个名字。
用得越久，它越懂你的说法。

Agent 记住的每一条，都能追回它是在哪句话里说的：会话原文归档后，按关键词定位到具体消息，再读回原句——不用只相信一条摘要。

跨会话保存稳定偏好和项目决策，按当前话题带入相关记忆。记忆保存在本地文件里，可以直接查看、编辑和备份。核心引擎零第三方运行时依赖。

**同一份引擎，六种接入方式**：DSH 插件（桌面 / Android，原生自动注入）· Claude Code 钩子（自动注入）· MCP over stdio · MCP over Streamable HTTP（ChatGPT 等远程客户端）· JavaScript 库 · 命令行。换宿主不用换数据。

> **许可** · [GNU AGPL-3.0](LICENSE)（`AGPL-3.0-only`）。个人与企业均可自由使用、修改和分发，**包括商业用途**；如需把本项目嵌入闭源产品且不愿承担 AGPL 的源码义务，可申请[商业授权](#商业授权)。

[一个补不上的边界](#一个补不上的边界) · [为什么用](#为什么用-tan-memory) · [工作原理](#工作原理) · [检索与注入](#检索与注入) · [接入与快速开始](#接入与快速开始) · [技术参考](#技术参考) · [已知限制](#已知限制) · [将来](#将来) · [排查手册](docs/TROUBLESHOOTING.md) · [Claude Code 自动注入](docs/claude-code.md) · [ChatGPT / 远程接入](docs/chatgpt.md)

## 一个补不上的边界

有共同字的说法，能靠字面重合覆盖：

```
鉴权 / 鉴权失败 / 权限校验   →  共享「鉴权」  ✅
```

没有共同字的同义词，只能人工写进词表：

```
鉴权 / 认证          →  一个字都不共享  ⚠️
```

这是「不依赖模型」的硬边界。想要它自动认出「认证」，**只有两条路：加向量（要模型）或人工补一个词（现在这样）**。

## 为什么用 tan-memory

| 你能做什么 | tan-memory 如何实现 |
| --- | --- |
| **记住的能追回原话** | 归档会话原文后可全文检索；命中给出会话 ID 与消息位置，能直接读回当时那句话，而不是只相信一条摘要。 |
| **每个结论都标了出处** | 事实条目带创建时间与分域；专题卡在 front matter 里记 `basis`（出处）、`confidence`（证据强度）、`canon` 与 `updated_at`。 |
| **控制哪些记忆进入上下文** | 在支持自动注入的宿主中，按关键词选择专题卡，用排除词、冷却轮数、Sticky 和注入预算控制内容与时机。 |
| **看懂一条记忆为什么被找到** | 检索 v2 提供相关性分数、匹配词和命中片段。需要更多上下文时，可按 ID 读取正文。 |
| **自己维护 Agent 的记忆** | 用编辑器查看和修改 Markdown、JSONL 与 JSON 文件。事实条目可软删除和恢复，专题卡可标注证据来源和替代版本。 |
| **在摘要和原文之间切换** | 用常驻档案保存稳定背景，用事实和专题卡保存结论，用流水账回顾近期进展，在宿主提供会话日志时查阅归档原文。 |
| **在不同类型的宿主中使用同一套记忆引擎** | DSH 插件、Claude Code 钩子、MCP（stdio / HTTP）、JavaScript 库、CLI 六种形态共用一份引擎与一份记忆文件。见下方「适配不同的 Agent 宿主」。 |

### 适配不同的 Agent 宿主

选接入方式时，看的不是「用哪个模型」，而是**宿主提供了哪两个接口**：

- **注册工具** —— 有它，模型才能主动调 `memory_search` 这类工具；
- **逐轮注入提示词** —— 有它，记忆才能自己进入上下文，不用模型想起来查。

两个都没有的宿主，只能当普通 Markdown 文件用。

| 宿主 | 接入形态 | 调工具 | 自动注入 | 说明 |
| --- | --- | --- | --- | --- |
| **DeepSeek Harness**（桌面 / Android） | cordis 插件 | ✅ | ✅ **原生** | 唯一拿到全套路由能力：冷却、Sticky、注入预算、排除词。见 [dsh-plugin](dsh-plugin/) / [android-plugin](android-plugin/) |
| **Claude Code** | `UserPromptSubmit` 钩子 + MCP | ✅ | ✅ **钩子注入** | 每轮跑一次路由，命中就把卡摘要塞进上下文。**无冷却与 Sticky**（钩子每轮是新进程）。见 [docs/claude-code.md](docs/claude-code.md) |
| **ChatGPT**（自定义连接器） | MCP over Streamable HTTP | ✅ | ❌ 只能主动调用 | 需要公网 HTTPS 端点 + Bearer 鉴权。见 [docs/chatgpt.md](docs/chatgpt.md) |
| **Claude Desktop / Cursor / Continue** | MCP over stdio | ✅ | ❌ 只能主动调用 | 一行 `npx -y tan-memory mcp`，见「MCP Server」 |
| **Google Antigravity** | MCP over stdio 或 HTTP | ✅ | ❌ 只能主动调用 | 配置在 `~/.gemini/config/mcp_config.json`。它的 `hooks.json` 只有 `allow` / `deny` / `ask`，**契约里没有注入上下文的字段**，所以同样是「工具能调、模型得自己想起来」 |
| **自建 Agent** | JavaScript 库 | ✅ | 取决于你实现的接口 | 宿主提供 `systemPrompt.section` 就能拿到 L1 与专题路由，见「JavaScript 库」 |
| **终端 / 脚本** | 命令行 | ✅ | — | 12 个子命令，见「命令行」 |

**同一个记忆库可以同时接多个宿主**——数据是本地明文文件，没有常驻服务、没有锁服务。但路由的冷却与 Sticky 状态是进程内的，多个宿主并发时各自独立，不会互相影响。

> 一个反直觉的点：**能调工具 ≠ 会调工具**。纯 MCP 客户端里，模型大多数时候想不起来主动查记忆，「装了但用不上」是常态。真正让它有体感的，是带注入通道的两种形态（DSH 插件、Claude Code 钩子）。

### 适用场景

- **长期编程 Agent**：保留项目约定、技术决策，以及上次排查到哪一步。
- **研究助手**：按主题整理阶段结论、出处和需要复核的推断。
- **创作与陪伴 Agent**：维护用户偏好、角色设定和长期互动背景。

## 工作原理

### 系统架构

```mermaid
flowchart TD
    subgraph Integration["接入方式"]
        JS["JavaScript 库 · 自建宿主"]
        MCP["MCP Server · 主动调用工具"]
        DSH["DSH 插件 · 工具与自动注入"]
        CLI["CLI · 终端直接调用"]
    end
    subgraph Core["tan-memory 核心引擎"]
        Tools["记忆工具 · 写入、读取与维护"]
        Retrieval["检索 · 分词、别名和评分"]
        Routing["路由 · 索引、匹配和注入控制"]
    end
    Files["本地文件 · Markdown / JSONL / JSON"]

    JS --> Tools
    JS -->|宿主提供注入接口| Routing
    MCP --> Tools
    DSH --> Tools
    DSH --> Routing
    CLI --> Tools
    Tools --> Retrieval
    Tools --> Files
    Retrieval --> Files
    Routing --> Files
```

### 记忆存在哪里

| 记忆类型 | 路径 | 保存内容 |
| --- | --- | --- |
| L1 用户档案 | `l1.md` | 稳定背景和偏好。在支持注入的宿主中进入系统提示。 |
| 事实条目 | `memories.jsonl` | 一条事实一行，可独立检索、软删除和恢复。 |
| 专题卡 | `topics/*.md` | 一段历史讨论的摘要，按 `Domain → Topic → Card` 组织。 |
| Journal 流水账 | `journal/` | 每日记录，用来找回近期进展。 |
| 会话归档 | `archive/` | 可选的会话原文，用来全文检索和查阅细节。 |

`topics.index.md` 提供三级索引，`aliases.json` 处理别名，`retrieval.json` 控制检索和路由。专题卡的 Markdown front matter 可记录 `confidence`、`basis`、`canon`、`volatility` 和 `superseded_by`，用于标注证据、来源、正典归属、结论的稳定性及替代卡。

### 检索与注入

**主动检索。** `memory_search` 查找事实条目和专题卡。检索 v2 使用中文双字切分、拉丁词切分与别名扩展，结合命中覆盖度、类型权重和时效性等因素排序。

假设开发者问「上次缓存迁移为什么回滚？」，一条命中可以用下面几项来解释。这里使用虚构数据演示。

| 结果项 | 示例 |
| --- | --- |
| 记忆 ID | `topic_cache-migration` |
| 相关性分数 | `0.82` |
| 匹配词 `matched_terms` | `缓存`、`回滚` |
| 命中片段 `span` | 缓存切换后错误率升高，因此回滚到旧实现。 |

拿到 ID 后，可用 `memory_get` 读取整张卡。如果已经归档会话原文，可通过 `session_search` 定位历史记录，再用 `session_get` 查阅对应片段。

**自动注入。** 在支持注入的宿主中，当前消息命中主题关键词时，路由会按规则选择要带入上下文的卡片。排除词可过滤误触发，冷却可减少重复注入，Sticky 让已触发的专题短暂延续，注入预算限制带入的内容量。推断卡（`confidence: inferred`）不参与自动注入。标记为已被替代的卡只在明确询问旧版时放行。

#### 它做不到什么

| 做不到 | 说明 |
| --- | --- |
| 语义理解 | 换个说法、词不重合，就可能不触发 |
| 开箱即准 | 刚装好的系统对你的说话方式一无所知 |
| 自动维护 | 触发词要人补，没有自我学习 |
| 理解比喻和绕弯 | 「你懂我意思吧」这类表达它接不住 |

**一句话**：这套系统靠关键词匹配，不是语义理解。

#### 它会成长

它**不是**「装上就聪明」——刚装好时，它对你的说话方式一无所知。

它成长的方式只有一个：**关键词**。卡片上配了哪些词，它才认哪些说法；词表里没有的，它一律沉默。所以「让它懂你」不是等它自己变聪明，而是每次漏了就补一个词——这个动作做了，它才会变。

但它会记住你怎么说话：

- 你说「灰度」，它就知道你指灰度发布流程
- 你说「主库」，它下次就知道你指生产数据库
- 每次你说「这个没记住」，它就多一个触发词

**用得越久，它越懂你。** 三个月后的它，和今天不是同一个东西。

#### 怎么让它成长

- 它漏了 → 说「这个没记住」→ 补一个触发词
- 它串了 → 说「这个不该出现」→ 加进泛词黑名单
- 每次修正都只需要一句话

记忆卡片的 `strong_words` 参数就是干这个的（写卡时顺手给，或事后只传 id 补词）：

```js
memory_summarize({ id: "topic_xxx", strong_words: ["灰度发布"] })
```

### 记忆能追到哪一层

| 记忆类型 | 追得到什么 | 怎么追 |
| --- | --- | --- |
| 事实条目 | 创建时间、分域 | `memory_search` 返回 `id` 与 `created_at` |
| 专题卡 | 出处、证据强度、正典归属 | front matter 的 `basis` / `confidence` / `canon` |
| 会话原文 | 具体会话与消息位置 | `session_search` 定位 → `session_get` 读回 |
| 原文没被动过 | **尚未实现** | 计划：归档时写入 SHA-256，引用时校验 |

最后一行是故意列出来的。目前「可追溯」靠的是文件系统权限，不是密码学证明——把差距写清楚，比假装做到更可信。

### 记忆生命周期

```mermaid
flowchart TD
    Input["对话或人工整理"]
    Facts["事实条目 · memory_add"]
    Topics["专题卡 · memory_summarize"]
    JW["收尾流水账 · journal_write"]
    Journal["近期记录 · Journal"]
    Archive["会话原文 · session_sync"]
    Logs["宿主提供会话日志"]

    Input --> Facts
    Input --> Topics
    Input --> Journal
    Input --> JW
    Journal --> Recent["回顾近期进展"]
    Logs --> Archive
    Facts --> Search["找出相关记忆 · memory_search"]
    Topics --> Search
    Search --> Read["按 ID 读正文 · memory_get"]
    Topics --> Route["匹配时由宿主注入"]
    Archive --> History["查阅历史 · session_search / session_get"]
    Facts --> Manage["软删除或恢复 · memory_forget / memory_restore"]
    Topics --> Revise["人工编辑或标记替代卡"]
```

跨会话延续依赖接入端使用同一个记忆目录。原文归档需要宿主提供会话日志源。

## 接入与快速开始

下面的接入方式共用同一套核心引擎，支持 **Node.js 20 或更高版本**。同步 DSH 压缩会话还需要 Node.js 提供 `zstdDecompressSync`（22.x 从 22.15 起，23.x 从 23.8 起）。旧运行时仍可读写记忆并检索已导入的归档。

| 接入方式 | 适合 | 取用方式 |
| --- | --- | --- |
| JavaScript 库 | 自建 Node.js Agent 或宿主 | 注册后调用记忆工具。宿主实现相应接口后，可接入 L1 和专题路由。 |
| MCP Server（stdio） | 任何支持 stdio MCP 的客户端 | `npx -y tan-memory mcp`，客户端主动调用 `memory_search`、`memory_get` 等工具。 |
| MCP Server（HTTP） | ChatGPT 连接器、远程客户端 | `tan-memory serve`，需要 `MCP_HTTP_TOKEN` 与公网 HTTPS 端点。见 [docs/chatgpt.md](docs/chatgpt.md)。 |
| Claude Code 钩子 | Claude Code | `tan-memory hook` 挂到 `UserPromptSubmit`，命中即自动注入。见 [docs/claude-code.md](docs/claude-code.md)。 |
| DSH 插件（桌面端） | DSH 桌面应用（cordis bundle） | 装 `dsh-plugin/`，在**设置 → 记忆**里管理；含自动注入。 |
| DSH 插件（Android 侧载） | DeepHand / DSH on Android | 把 `android-plugin/` 打出的 tgz 放进 `/sdcard/DSH/plugins/` 后重启；管理页为 `/memory`。 |
| 命令行（CLI） | 终端与脚本 | 直接执行检索、写入、统计等命令。 |

### JavaScript 库

```bash
npm install tan-memory
```

（不想经过 npm，也可以从仓库源码装：`npm install /path/to/tan-memory`。）

仓库自带一个自检示例，可在仓库根目录运行。

```bash
node examples/smoke.mjs
```

把下面的示例保存为 `.mjs` 文件。`setHome` 收绝对路径，也收 `~/` 开头（引擎会展开到 home）。

```js
import { mount, setHome } from 'tan-memory'

setHome('~/.tan-memory')

const tools = []
mount({
  systemPrompt: { section: () => () => {} },
  tools: { register: (tool) => tools.push(tool) },
  on: () => {},
  get: () => undefined,
  inject: () => {},
  effect: () => {},
}, { http: false })

const add = tools.find((tool) => tool.name === 'memory_add')
await add.execute({ text: '用户住在示例城市', scope: '个人' })
```

这个最小宿主只演示工具注册和写入。`http: false` 会关闭本地管理页。

### MCP Server

**任何支持 stdio MCP 的客户端都可以接入**（Claude Desktop、Cursor、Continue、自建客户端等）。装好之后配一段就够：

```json
{
  "mcpServers": {
    "tan-memory": {
      "command": "npx",
      "args": ["-y", "tan-memory", "mcp"],
      "env": { "TAN_MEMORY_HOME": "~/.tan-memory" }
    }
  }
}
```

`TAN_MEMORY_HOME` 指向记忆库目录，`~/` 会展开到 home；不设则用 `~/.dsh/memory`。

**Google Antigravity** 用同一份配置，只是文件位置不同：全局放 `~/.gemini/config/mcp_config.json`，只对某个工作区生效就放 `.agents/mcp_config.json`。它同时支持远程 MCP，所以需要走 HTTP 的场合（见下一节）也能接。

> Antigravity 的 `hooks.json` 有 `PreInvocation` 这类逐轮事件，但输出只支持 `{"decision":"allow"}` / `{"decision":"deny","reason":"..."}` / `{"decision":"ask"}`，**契约里没有 `additionalContext` 一类的注入字段**（能拦、能放行、能改写工具参数，但不能往里塞话）。所以它拿不到 Claude Code 那种自动注入，只能手动调工具。

不想经过 npm，也可以直接从源码启动适配器。

```bash
TAN_MEMORY_HOME=~/.tan-memory node adapters/mcp.js
```

> **限制**：MCP 只是把工具暴露出去，模型得自己想起来调 `memory_search`。
> L1 常驻档案和专题卡的自动注入需要宿主提供提示词接口（DSH 插件有），
> 纯 MCP 客户端拿不到——这也是它和「插件」形态的主要差别。

### MCP over HTTP（远程客户端）

ChatGPT、以及任何跑在别处的客户端连不到你本机的 stdio 进程，它们需要的是一个 **HTTPS 端点**：

```bash
MCP_HTTP_TOKEN=<随机令牌> TAN_MEMORY_HOME=~/gpt-memory tan-memory serve
```

单端点 `/mcp`，Streamable HTTP 传输，Bearer 鉴权；**没设令牌会拒绝启动**——公网端点裸奔等于公开记忆库。部署到 VPS / NAS、反代自动签证书的完整步骤见 [docs/chatgpt.md](docs/chatgpt.md)。

### Claude Code：把这件事自动化

Claude Code 可以用 `UserPromptSubmit` 钩子补上「自动注入」：每轮提交前跑一次路由，命中专题卡就把摘要注入上下文，模型不用自己想起来查。

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command", "command": "npx -y tan-memory hook" } ] }
    ]
  }
}
```

比 DSH 插件少了冷却与 Sticky（钩子是每轮一个新进程，进程内状态留不住），细节、验证方法和这个降级都写在 [docs/claude-code.md](docs/claude-code.md)。

### DeepSeek Harness 插件

把本包放进 DSH profile 的 `node_modules`，在插件入口导出适配器。

**三个包分开取。** 仓库根目录是核心引擎（引擎、适配器与 CLI）；桌面端插件在 `dsh-plugin/`（含设置里的「记忆」管理页），Android 侧载插件在 `android-plugin/`。核心包走 npm（`npm install tan-memory`）或仓库源码；两个插件用各自目录里的 `pack.sh` 打包，或下载 [Releases](https://github.com/heenljy/tan-memory/releases) 里预打包的 tgz。

```js
export { apply } from 'tan-memory/dsh'
```

已有配置可以在 `cordis.patch.yml` 中继续使用 `dsh-memory`。适配器将引擎接到 cordis 的 `ctx.systemPrompt.section`、`ctx.tools.register` 和 `ctx.on` 等接口。

### 命令行（CLI）

不接任何客户端也能直接读写记忆。在仓库根目录运行：

```bash
node bin/tan-memory.js search "缓存迁移"
node bin/tan-memory.js add "项目统一用 pnpm 安装依赖" --scope 项目 --kind decision
node bin/tan-memory.js stats
```

子命令共 12 个：`search`、`add`、`get`、`forget`、`stats`、`sync`、`l1`、`route`、`paths`、`mcp`（stdio MCP 服务）、`serve`（HTTP MCP 服务）、`hook`（Claude Code 钩子）。存储根按 `--home` → `$TAN_MEMORY_HOME` → `$DSH_HOME/memory` 的顺序解析。

## 技术参考

### 工具

| 工具 | 用途 |
| --- | --- |
| `memory_recall` | 一次查四个源（卡 / 条目 / journal / 原文）并分组返回，附带该看哪一组的建议。 |
| `memory_add` | 写入一条事实，最多 200 字。 |
| `memory_summarize` | 将一段对话整理为专题卡。 |
| `memory_retag` | 改条目归属（`routes`）。收束前发现分类错了用它改；清空 routes 退回未归属池。改归属不刷 `updated_at`。 |
| `memory_group` | 按归属看条目。不给 `routes` 时列出所有组的条目数/卡数与未归属数；给了就返回该组条目，用来判断有没有归错。 |
| `memory_search` | 检索事实条目与专题卡，返回命中片段和得分。 |
| `memory_get` | 按 ID 读取完整正文。 |
| `memory_forget` | 把一条事实条目**软删除**（进回收站，可用 `memory_restore` 恢复）。只作用于事实条目；专题卡与原文归档要改文件或换新卡。 |
| `memory_restore` | 把 `memory_forget` 删掉的事实条目恢复回来，ID 不变，旧引用继续有效。对没被删过的条目调用是空操作（`restored: false`）。 |
| `memory_stats` | 查看条目数、分域分布、7 日增长与会话数。 |
| `session_sync` | 把宿主会话日志同步进归档（L3），供 `session_search` / `session_get` 查原文。只认 DSH 的 `session.v4.jsonl.zstd`，其它宿主归档会是空的；已删会话会一并清理。 |
| `session_search` | 全文检索归档会话。 |
| `session_get` | 按会话 ID 读取原文片段。 |
| `journal_write` | 追加收尾记录到跨窗口流水账，一次可写多条。 |
| `journal_recall` | 按日期 / 窗口 / 状态 / 关键词结构化查流水账，不做内容排序。 |
| `reminder_write` | 维护催办清单；只有用户明确说「提醒我」才写，带回 2-5 个触发词。 |
| `workspace_write` | **仅当宿主调了 `setWorkspace()` 时才注册**。在指定目录内写纯文本文件，越界路径一律拒绝；给没有 `write`/`edit` 工具的宿主（如 Android 对话模式）用。 |

会话工具依赖宿主日志或已同步的归档。没有可用会话数据时，会话工具返回空结果。

默认是 **16 个工具**；只有显式设置了工作区的宿主（`android-plugin/index.js`）会多出
`workspace_write`，共 17 个。

### 配置与文件布局

| 配置 | 作用 |
| --- | --- |
| `setHome(path)` | 在库模式中显式指定记忆目录。 |
| `TAN_MEMORY_HOME` | 首选的存储目录环境变量。 |
| `DSH_HOME` | 兼容 DSH 布局，使用 `$DSH_HOME/memory` 作为备用存储目录。 |
| `DSH_MEMORY_HTTP=0` | 关闭本地管理页。 |
| `DSH_MEMORY_PORT` | 设置回环管理页端口，默认 `37346`。 |

`retrieval.json` 支持配置 `searchV2`、`retrieval.recency`、`globalNotKeys`、`routeNotKeys`、`routeCooldown`、`routeSticky`、`routeFallback` 和 `routeBudget`。

```text
memory/
├── l1.md
├── memories.jsonl
├── memories-trash.jsonl
├── topics/
├── topics.index.md
├── aliases.json
├── retrieval.json
├── journal/
├── reminders.md
└── archive/
```

### 备份与迁移

管理页的「导出记忆」分两档：**轻量版**只含 L1、事实条目、专题卡与路由索引；**完整版**额外带上 `journal/`、`reminders.md`、`archive/` 原始会话和三份配置文件。导入完整版会一并还原，走 staging + `rename`，旧数据先进 `backups/`，中途失败可回滚。

也可以直接用 `tar` 打包整个记忆目录——数据全是明文文件，没有隐藏状态。

### 安全边界

| 面 | 现状 | 含义 |
| --- | --- | --- |
| 管理页 | 只监听 `127.0.0.1`，有同源校验但**没有 token**；含 `PUT /memory/api/l1`、`PATCH`/`DELETE /memory/api/entries`、`POST /memory/api/import` 等写接口 | 浏览器跨站请求会被拒绝；同一台机器上的其他进程若知道地址仍可读写删除记忆。不需要管理页时请设 `DSH_MEMORY_HTTP=0` 关闭 |
| MCP over HTTP | `tan-memory serve` 默认只绑 `127.0.0.1`，**必须**设 `MCP_HTTP_TOKEN`（没设就拒绝启动），并校验 `Origin` 防 DNS rebinding | 这个端点是给远程客户端用的，一旦对外，**不需要鉴权的配置就是公开你的记忆库**。令牌换取后请 `systemctl restart` 让它立刻失效 |
| 记忆文件 | 明文 Markdown / JSONL / JSON | 只依赖文件系统权限；不要把记忆目录放在共享或同步位置 |
| 工作区写入 | 只允许写 `setWorkspace()` 给的根目录之内。先按字面路径判一次，再逐段解析真实路径，链接指向根外一律拒绝；打开文件后核对 inode 才写 | 构造一个指向根外的符号链接，也引不走写入 |
| 备份导入 | 文件名的每个路径段都过白名单：拒绝 `..`、反斜线、`<>:"\|?*`、控制字符、段尾的点和空格，以及 Windows 保留设备名 | 恶意备份包无法把文件写到暂存树外面 |
| 会话归档 | `archive/` 是宿主会话原文的**明文副本** | 清理记忆目录时一并删除 |
| 注入内容 | L1 与专题卡会进入系统提示 | 记忆内容应按**不可信输入**对待：来自网页、粘贴内容或第三方会话的记录可能携带指令 |

### 测试与设计取舍

在仓库根目录运行测试。测试使用临时目录，MCP 用例会启动子进程验证 stdio 通信。

```bash
npm test
```

预期 **156 项**。有 Git 的环境是 155 通过、1 跳过（跳过的是需要 `@deepseek-ai/dsh-tools` 的 DSH 适配器用例）；没装 Git 的环境会多一项失败——「打包时间戳」那条用例要调 `git` 验证提交时间，缺 Git 时会报 `spawnSync git ENOENT`。

| 设计选择 | 集成时需要考虑 |
| --- | --- |
| 本地文件存储 | 便于手工编辑、备份和查看差异。同一台机器上的引擎进程通过 `.entry-locks/` 协调事实条目的追加、更新和压缩。其他文件的编辑仍应串行进行。 |
| 关键词检索与专题路由 | 适合术语和别名可维护、需要明确触发规则的记忆库。依赖语义相似度召回的场景可单独接入向量检索。 |
| 进程内路由状态 | 冷却和 Sticky 状态由当前进程维护。 |
| 存储与推理各由对应组件处理 | 记忆文件位于本地。宿主使用远程模型时，交给模型的上下文可能包含检索或注入的记忆。 |

## 已知限制

这一节按实际测试与使用情况写，不回避问题。

**检索**

- **闲聊会命中低置信候选**：`memory_search` 查「今天天气」会返回 1 条、查「随便聊聊」1 条、查「晚饭吃什么」「量子计算」为 0 条；命中的那条都带 `low_confidence: true` 并在 `hint` 里标明「相关度低于门槛」。自动注入时由硬路由的 `globalNotKeys` 拦在注入层外（实测这两类查询零注入）。
- **journal 不进检索索引**：卡片回答「是什么」，journal 回答「上次聊到哪」，两者职责分开；`memory_search` 搜不到流水账内容，要用 `journal_recall` 或 `memory_recall`。
- **原文粗筛有区分度门槛**：`memory_recall` 的原文组用单字位图圈候选；候选超过全库 30% 时直接跳过原文（锚词太常见，读了也没区分度），并在 `hint` 里提示改用 `session_search`。这是刻意取舍，不是缺陷。
- **仓库内没有真实库基准**：`bench/aggregation-baseline.md` 的正例数字需要你自己的记忆库才能复现；仓库测试用的是合成夹具，只能验证行为、验证不了召回质量。

**存储与运行**

- **归档没有完整性校验**：`archive/` 是会话原文的明文副本，用户、同步工具或宿主升级都可能改动它，目前不记录内容哈希。所以引用的可靠性来自「文件没被动过」这个假设，不来自密码学证明。
- **会话归档只认 DSH 格式**：`session.v4.jsonl.zstd` 逐帧 zstd 解压；其他宿主的会话源需要自己写 provider 适配。
- **路由状态只在进程内**：冷却与 Sticky 不会跨进程共享，多进程各看各的。事实条目的追加、更新与压缩由 `.entry-locks/` 协调，多进程写条目是安全的；手工编辑文件仍应串行。
- **关键词要人工维护**：硬路由的效果取决于 `topics.index.md` 里的关键词和别名写得准不准，没有自动学习。
- **同一件事换个说法可能不触发**：`鉴权` 与 `认证` 没有共同字，除非把变体写进 `strong_words` 或索引词表，否则召不回来。
- **太常见的单字会被防呆拒绝**：单字触发有虚词黑名单和字频上限（>80 不用），所以像「记」这样的字不参与触发；只有「栈」这类在目标语境稳定出现的低频字才放得开。
- **泛词会误触发**：章节名如「边界」「当前状态」会勾出无关卡，已维护 `ROUTE_GENERIC_HEADINGS` 黑名单，但新的泛词仍会出现，需要持续补。
- **跨窗口接续弱**：窗口之间只靠一条 journal 流水账接续，没有跨窗口的会话状态。
- **短查询、口语表述召回不如长查询**：关键词打分对字面重合敏感，一句话说得越具体、术语越多，命中越稳。
- **催办不会自动过期**：`reminders.md` 只在用户说「结了」时删除，不会按时间自动清理。

**安全**

- **管理页无鉴权**：只绑回环 + 同源校验，没有 token。见上面「安全边界」，同机进程可访问，敏感环境请设置 `DSH_MEMORY_HTTP=0`。

**测试**

- **真实宿主验证只在两个组合上做过**：**Android + DSH 插件**（侧载 17 工具、541 项套件、导出两档）和 **Windows + DSH 桌面插件**（16 工具、条目倒序、两档导出、体检）。MCP over stdio、MCP over Streamable HTTP、Claude Code 钩子、JavaScript 库这几条接入路径只有沙盒单元测试，没有在真实宿主里跑通过。**测试覆盖不足，不保证这些接口没有问题**——用它们之前请先小范围试，别直接接到生产记忆库上。
- **装配层测试未纳入仓库**：仓库内 27 个测试文件、156 项（跳过 1 项）；另有 sticky / cooldown / wiring / confidence / routing-fix 五个装配层脚本依赖真实记忆库当夹具，目前只在开发环境跑，共约 16 个脚本、400 项断言。

## 将来

现在的实现刻意不依赖任何模型：零安装、零资源占用、数据不出设备。

将来如果条件允许，可以加一个 **可选的** 向量增强层——只用来「找相似」，不用来替代关键词匹配。不装它系统照常用，装了只是更准一点。

架构上没有堵死这条路：路由已经是多通道（关键词 / 标题 / 章节名 / 单字），向量可以作为其中一条补充通道接进来。

## 来源与许可

tan-memory 由 [**heenljy**](https://github.com/heenljy) 独立设计、开发并持续维护。

项目最初以作者自研的 DeepSeek Harness 插件 `dsh-memory` 形式运行。随着功能与架构逐步完善，核心记忆引擎从宿主适配层中独立出来，并扩展出 MCP、CLI、DSH 桌面端和 Android 侧载插件等接入方式，逐步发展为可独立使用、可跨客户端集成的 AI Agent 长期记忆引擎。

### 许可证

本项目采用 **GNU Affero General Public License v3.0（AGPL-3.0-only）**，并提供独立商业授权。

**你可以自由使用、研究、修改和分发本项目，包括个人使用、商业工作及企业内部部署。** 使用和分发时须遵守 AGPL-3.0 的相应条款。

需要注意：

- **分发软件：** 分发本项目或其修改版本时，须按照 AGPL-3.0 提供相应的源代码，并保留规定的版权及许可证声明。
- **网络服务：** 如果你修改了本项目，并通过网络向用户提供可远程交互的服务，须按照 AGPL-3.0 第 13 条，向这些用户提供免费获取该修改版本对应源代码的途径。
- **企业内部使用：** 允许企业在内部部署、运行和修改，包括供员工使用，但仍须遵守适用的 AGPL 条款。

### 商业授权

如果你希望将 tan-memory 的代码或运行时嵌入、链接或捆绑进自己的闭源 App、软件产品或商业解决方案，并且不希望承担 AGPL-3.0 对相关作品规定的源码提供义务，可以联系作者申请独立商业授权。

商业授权可根据具体集成方式和使用场景另行协商。

**联系方式**：GitHub [@heenljy](https://github.com/heenljy) —— 通过 [Issues](https://github.com/heenljy/tan-memory/issues) 或仓库主页的联系方式沟通需求，说明你的集成方式与使用场景即可。

**简单来说：个人和企业都可以自由使用 tan-memory，包括商业用途；希望在闭源产品中集成和分发 tan-memory 的厂商，可以选择遵守 AGPL-3.0，或向作者申请商业授权。**

**反馈**：遇到问题、想要新能力，或想讨论设计，欢迎到 [GitHub Issues](https://github.com/heenljy/tan-memory/issues) 提一条。
