# NOTICE — tan-memory

本文件记录本项目与上游的关系、来源与许可边界。

## 来源

`tan-memory` 是从 **DSH 插件 `dsh-memory` 0.2.6** 拆出来的独立记忆引擎。

| 项 | 内容 |
|---|---|
| 拆出时间 | 2026-11-26 |
| 拆出时的上游 | `dsh-memory` 0.2.6（DSH 的 profile 插件，单文件 `index.js`，约 3,500 行） |
| 上游宿主 | DeepSeek Harness（MIT，© DeepSeek） —— **本项目不再依赖它** |
| 本项目 | `tan-memory` 0.3.0，AGPL-3.0-only |
| 作者 | heenljy（https://github.com/heenljy） |

### 拆分时改了什么

1. **去掉宿主的工具框架依赖**：引擎不再 `import @deepseek-ai/dsh-tools`，
   工具定义改为返回纯描述符；DSH 适配器 `adapters/dsh.js` 负责把描述符转成真正的 tool（保留 schema 校验）。
2. **入口从 `apply(ctx)` 改为 `mount(host, opts)`**：宿主只需实现七个接口
   （`systemPrompt.section` / `tools.register` / `on` / `get` / `inject` / `effect` / `opts.http`）。
   MCP 与 CLI 用空实现即可运行。
3. **存储根从模块级常量改为 `resolveStorePaths()` + `setHome()`**：
   原实现有四个路径在模块加载时就固定，切换存储根不生效。
4. **管理页 HTTP 加总闸**：`http: false` 时不起回环端口，否则 MCP 进程不退出。

### 检索修复（同批交付）

`makeIdf` 在 `df = 0` 时算出 6.13（全库最高权重），导致中文 2-gram 切分产生的
跨词碎片拿最高权重却永不命中，稀释长问句覆盖率。改为：疑问/语气成分进停用表；
`df = 0` 的碎片权重降到 0.7（**不剔除** —— 剔除会使分母塌缩、负例增多）。

## 许可

| 内容 | 许可 |
|---|---|
| 本项目代码与文档 | **GNU Affero General Public License v3.0**（`AGPL-3.0-only`，见 `LICENSE`） |
| 本项目版权 | © 2026 heenljy（https://github.com/heenljy） |
| 上游 `dsh-memory` 插件 | 同一作者的作品，本项目为其衍生物 |
| DeepSeek Harness | MIT，© DeepSeek —— 本项目**不包含**其源码，运行时也不需要它 |

> AGPL-3.0 **允许商业使用**（含企业内部部署），但分发或通过网络提供服务时
> 必须以 AGPL-3.0 开放对应源码。需要把代码嵌入闭源产品且不愿承担该义务的，
> 可联系作者取得商业授权（详见 README 的「商业授权」一节）。
>
> 本仓库的**所有版本**均按 AGPL-3.0-only 授权，不存在采用其它许可证的历史版本；
> 首个公开发布 v0.2.0 即为该许可。

## 依赖

本包**零运行时依赖**。`package.json` 中唯一声明的 peer 依赖
`@deepseek-ai/dsh-tools` 是**可选**的，只在作为 DSH 插件挂载时使用；
干净环境下相关测试会自动跳过。

## 未随仓库提供的内容

- 真实记忆库（用户数据），测试用的是 `test/fixtures/memory/` 里的合成夹具；
- 真实库的检索召回基准（人工跑）：`bench/aggregation-baseline.md`；
- DSH 装配层测试（sticky / cooldown / wiring / confidence / routing-fix），依赖真实记忆库当夹具，未纳入。
