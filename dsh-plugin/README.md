# dsh-plugin —— DSH 桌面端插件

这是一个 **DSH（DeepSeek Harness）插件**（bundle），把 `tan-memory` 装进 harness（cordis），并在**设置 → 记忆**里提供管理页。它不包含运行时，也不包含应用本体。

## 组成

| 文件 | 作用 |
|---|---|
| `index.js` | Host：把引擎挂到 cordis（工具、L1 段、`/memory` 路由） |
| `client.js` | Client：`settings.section` 槽位里的 React 页面（概览 / 档案 / 条目 / 专题卡 / 导入导出） |
| `cordis.patch.yml` | 插入 `dsh-memory` 这一行 |
| `pack.sh` | 打 tgz，并把仓库根目录的引擎装进包内 |
| `locale/` | 插件标题与描述（中/英） |
| `docs/DETAIL.md` | 插件详情页 |
| `icon.svg` | 插件图标 |

## 引擎只有一份

引擎不在这里复制一份，而是直接使用仓库根目录的 `src/engine.js`。`index.js` 按布局查找：

| 布局 | 解析到的路径 |
|---|---|
| 仓库里（源码目录） | `../src/engine.js`（与根包共用同一份） |
| 打好的 tgz | `./vendor/tan-memory/src/engine.js`（`pack.sh` 打包时生成） |

`vendor/` 不进版本库（见 `.gitignore`），因此不存在「改了一份、跑的是另一份」的问题。

## 安装

**方式一（本地目录）**：DSH 里 **插件 → 添加插件 → 本地目录**，选这个目录。

**方式二（tgz）**：`bash pack.sh` 生成 `tan-memory-dsh-<version>.tgz`，或用 [Releases](https://github.com/heenljy/tan-memory/releases) 里的预打包版本。

安装后：

- **设置 → 记忆**（在「账号与余额」下面）打开管理页；
- 记忆工具（`memory_search` / `memory_add` / `memory_summarize` 等）出现在工具列表里；
- 数据落在 `$DSH_HOME/memory/`（纯文本：`l1.md`、`memories.jsonl`、`topics/`、`journal/`、`archive/`）。

## 打包

```bash
bash pack.sh              # 输出到 ../dist
bash pack.sh /some/dir    # 指定输出目录
```

脚本在临时目录组装 `package/`，并从 `../src/` 复制引擎与 `ui.html`，产物自包含。

## 注意

- Host 侧的 `@deepseek-ai/dsh-tools` 通过安装锚点解析（`createRequire(DSH_INSTALL_DIR/package.json)`），
  因为本包通常以链接方式装进 profile，裸导入解析不到安装目录。
- 引擎改动后重新安装插件（或重启 Harness）即可生效，不需要再手工同步副本。
- `/memory` 这个独立页面仍然存在，与设置页读写同一份数据。
