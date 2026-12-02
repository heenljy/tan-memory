# 架构

## 一句话

`src/engine.js` 是全部记忆逻辑，只依赖 Node 内置模块；`adapters/` 里的每个文件只负责把宿主的能力翻译成引擎要的形状。

## 宿主接口

引擎通过 `mount(host, opts)` 与外界接触，`host` 是一个很小的对象：

```js
{
  systemPrompt: { section({ name, order, text, interpolate }) -> dispose },
  tools: { register(descriptor) },
  on(event, handler, options),
  get(serviceName) -> service | undefined,
  inject(dependencies, callback),
  effect(callback),
}
```

- `systemPrompt.section` 用来注入 L1（order 200）与专题路由（order 201）。`text` 可以是函数，在每次组装提示词时求值，这样路由才知道本轮用户说了什么。0.2.1 起 L1 段也用函数形态：每轮现算会话头（窗口 id）与「最近收尾」。
- `tools.register` 收到的是**纯描述符**：`{ name, description, parameters, output, execute }`。JSON Schema 校验与展示层由宿主负责。
- `on('agent/inbox/claimed')` 接到本轮用户消息；`on('system-prompt/assemble')` 在组装完成后再做预算分配。
- `get`/`inject` 用来拿 webServer，起管理页；`opts.http === false` 时整块跳过。

### `setWorkspace(dir)`

独立的导出（不走 `opts`），必须在 `mount()` **之前**调用，用来指定 `workspace_write`
的白名单根目录。

存在的理由：没有 `write` / `edit` 工具的宿主（Android 对话模式）需要一条受控口子把文本
落到用户能取走的地方。不调用它**就不会注册** `workspace_write`，所以核心库 / MCP / CLI
是 14 个工具，只有显式设置了工作区的宿主（`android-plugin/index.js`）才是 15 个。
写入路径会被 `path.resolve` 规范化后校验必须在根目录之内，`../` 与绝对路径越界一律拒绝。

适配器要做的事：

| 适配器 | systemPrompt | tools.register | 路由/注入 |
|---|---|---|---|
| `adapters/dsh.js` | 真 section | `defineTool` 包装后注册 | 生效 |
| `adapters/mcp.js` | 空实现 | 收集为数组，暴露 `tools/list` | 不生效 |
| `bin/tan-memory.js` | 空实现 | 收集后命令行调用 | 不生效（`route` 子命令手动看） |

## 存储

所有路径由 `resolveStorePaths()` 统一计算，`setHome()` 可以整体换根并清空缓存，这是测试与 CLI 能在临时目录里跑的前提。

模块级状态：

- `routeIndexCache` / `journalCache` —— 按 mtime 失效的文件缓存
- `DOC_CACHE` / `DF_CACHE` —— archive 全文与 idf 缓存
- `routeCooldownMap` / `routePending` / sticky —— 会话级状态，单进程单实例

## 检索

`searchV2`：中文按 2-gram + 拉丁词切分，算覆盖度与信息量（log 长度），再乘类型权重、证据强度、时效衰减；专题卡命中后以命中位置为中心开窗，返回 `span` / `matched_terms`，保证「搜到了什么、凭什么排在前面」可解释。

### 打分里的两个坑（2026-11-26 修复）

中文 2-gram 会把词切成跨边界的碎片，比如「改造遇到了」→ `造遇` `遇到` `到了`。这类碎片在库里 `df = 0`，而 idf 公式 `log((N+1)/(df+0.5)) + 0.5` 在 `df = 0` 时给出**全库最高权重**。后果是长问句的覆盖率被一堆永远不可能命中的 token 稀释，整张专题卡被门槛 `MIN_COVERAGE = 0.34` 切掉——同一件事，短关键词查得到，自然语言问句查不到。

两处修法：

1. **疑问/语气成分不进 token**：`什么 / 问题 / 怎么 / 为什么 / 是否 / 吗 / 呢 …`（`QUERY_STOPWORDS`）。
2. **`df = 0` 的碎片给中等权重 0.7**，不给最高、也不剔除。剔除会让分母塌缩：查询只剩一两个有效 token 时，偶然命中一个就成了 100% 覆盖，假阳性反而变多。

修完实测：`检索准确率下降的原因是什么` 从「3 条条目、0 张卡」变成「8 条、专题卡排第一」，负例基本持平。基准记录见 `bench/aggregation-baseline.md`。

## 路由

`routeMatch(userText)`：

1. 全局否定词（`globalNotKeys`）命中 → 整轮零注入
2. 遍历索引的 Domain → Topic，topic 的 `not_keywords` 命中则整组排除
3. keyword / 标题 / 卡内 strong_words 打分
4. 按 `routeCooldown` 跳过刚注入过的卡；`routeSticky` 决定命中卡要不要黏几轮
5. 组装成 ≤`routeBudget.capChars` 的注入文本

## 未完成

- DSH 侧原有的装配层测试（section 参数、冷却、sticky 边界）还没搬进本仓库，目前只在 DSH 仓库里跑。
- 会话归档目前认 DSH 的 `session.v4.jsonl.zstd`（逐帧 zstd）；其他宿主的会话源需要用 provider 适配。
