# 排查手册

装了跑不通的时候看这里。每条都给出**怎么确认**和**怎么修**，不确定的会写「没验证」。

先跑这三条，把结果贴到 issue 里，大部分问题一眼就能定位：

```bash
node -v
npx -y tan-memory paths
npx -y tan-memory mcp      # 应该不打印任何东西、也不退出（等 stdin）
```

---

## 1. `npx tan-memory` 报 `E404` / `not found`

**确认**

```bash
npm view tan-memory version
```

- 有输出（`0.2.4` 之类）→ npm 正常，问题在本地网络或镜像。
- 报 404 → 包确实不存在，或者你用了内网镜像还没同步。

**修**

- 换官方源：`npm config set registry https://registry.npmjs.org`
- 国内网络慢可以先用镜像，同步通常几分钟内完成。
- 公司内网拿不到 npm 时，直接用源码：`git clone` 后 `node bin/tan-memory.js`。

---

## 2. `npx tan-memory mcp` 立刻退出 / 没有任何输出

**先分清两件事**：MCP 服务是**长期驻留**的，它读 stdin、往 stdout 写 JSON-RPC。
在普通终端里跑它，会看起来「什么都不发生」——那是正常的，它在等客户端发消息。

**确认**：手动喂一条 initialize 进去。

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"me","version":"0"}}}' | npx -y tan-memory mcp
```

应该看到一行 `{"jsonrpc":"2.0","id":1,"result":{...}}`。

**如果它报错退出**，看下面几条：

- **Node 版本 < 20**：`node -v` 检查。包声明了 `engines: node >=20`，低版本会在解析语法时直接失败。
- **不是 `tan-memory` 包**：DSH 的 Android 插件叫 `dsh-memory`，桌面插件叫 `tan-memory-dsh`，三个是不同包。MCP 入口只在 `tan-memory` 里。

---

## 3. MCP 客户端连上了，但工具列表是空的

**确认**：在终端跑第 2 条里的 initialize 命令。如果终端能返回工具，说明服务端没问题，是客户端配置写错了。

**常见配置错误**

| 症状 | 原因 |
|---|---|
| 客户端日志里有 `spawn npx ENOENT` | 客户端找不到 `npx`。改成绝对路径，或先确认 `which npx` / `where npx` |
| Windows 下完全没有输出 | 有些客户端直接用 `command: npx` 起不来，改成 `command: cmd`、`args: ["/c", "npx", "-y", "tan-memory", "mcp"]` |
| 一直挂起 | 客户端把 stdout 的**所有**输出都当 JSON-RPC 解析，而服务端往 stdout 打了别的东西（正常不会，见第 6 条） |

---

## 4. 「记忆没了」/ 换了个客户端读不到之前的记忆

**这是最常见的真问题**，根因几乎都是存储目录不一致。

**确认**

```bash
npx -y tan-memory paths
```

看输出里的 `dir`。两次在不同目录下运行，`dir` 应该一样。

**三种原因**

1. **`TAN_MEMORY_HOME` 里用了 `~`，但版本低于 0.2.4**
   0.2.4 之前不展开 `~`，会把 `~/.tan-memory` 当成字面相对路径，在**启动目录**下建一个名叫 `~` 的文件夹。
   换个客户端（启动目录不同）就读到另一份空的。
   → 升级到 0.2.4+，或用绝对路径。

2. **没设 `TAN_MEMORY_HOME`**
   默认落在 `~/.dsh/memory`。如果两个客户端跑在不同用户下，就是两个不同的 home。

3. **客户端以服务/容器身份运行**
   某些客户端会用系统服务账号起子进程，home 目录和你登录的账号不是同一个。
   → 显式写绝对路径最稳，例如 `TAN_MEMORY_HOME=/home/you/.tan-memory`。

---

## 5. `session_search` 永远是空的

**这是已知限制，不是 bug。**

`session_sync` 只会解析 DSH 的 `session.v4.jsonl.zstd`（多帧 zstd）。其他客户端（Claude Code、Cursor、ChatGPT）的会话记录格式不同，**目前没有 provider 适配**，所以 `archive/` 是空的，原文层用不了。

**能做的是**：`memory_add` / `memory_summarize` / `journal_write` 这三层完全可用——它们是主动写入，不依赖会话源。

> 通用 JSONL provider 在计划里，还没实现。见 README「已知限制」。

---

## 6. 客户端日志里出现 `[tan-memory] ...`，然后连接断了

服务端的诊断日志走 **stderr**，stdout 只放 JSON-RPC。如果你看到这些日志出现在 stdout，说明客户端把两个流合并了。

**怎么判断**：正常运行时 stderr 会有类似

```
[tan-memory] store ready at /home/you/.dsh/memory
[tan-memory] tools registered: memory_search, memory_get, ...
```

这些**不应该**让连接失败。如果客户端因此断开，把它配置成只解析 stdout。

---

## 7. 管理页打不开

管理页（`/memory`）只在**库/DSH 插件**形态下起，MCP 形态是 `http: false`，**没有**管理页。

- DSH 插件：页面地址写在 `$DSH_HOME/memory/server.json` 里，壳层读它导航。
- 端口被占：默认 `37346`，被占用时自动退到随机端口，同样看 `server.json`。
- 不想要管理页：设 `DSH_MEMORY_HTTP=0`。

---

## 8. 检索搜不到明明写过的东西

按顺序排查：

1. **关键词没写进索引**：专题卡靠 `topics.index.md` 里的 `keywords` 命中，卡正文里的词不参与路由。查「部署」「发布」这类元词时，要把它们写进 `keywords`。
2. **journal 不进检索索引**：流水账要用 `journal_recall` 或 `memory_recall`，`memory_search` 搜不到。
3. **低置信被过滤**：闲聊类查询（「今天天气」）会返回 `low_confidence: true` 的弱命中。这是刻意的。
4. **别名没配**：同一概念的多种写法写进 `aliases.json`。

---

## 9. 装完发现用的是 AGPL，能商用吗

能。AGPL-3.0 允许商业使用，义务在**分发**时：你把修改版发给别人、或作为网络服务提供给别人用，要按 AGPL 提供源码。

不想承担这个义务（比如闭源 App 内嵌），可以申请商业授权，见 README 的「商业授权」一节。

---

## 还是不行

开 issue 时请贴：

```bash
node -v
npm ls tan-memory
npx -y tan-memory paths
```

外加：客户端名称与版本、操作系统、完整报错、以及你用的 `TAN_MEMORY_HOME`（**贴路径结构就行，别贴真实记忆内容**）。
