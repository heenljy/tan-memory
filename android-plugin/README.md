# android-plugin —— DSH 插件（Android 侧载）

这是一个 **DSH（DeepSeek Harness）插件**，把 `tan-memory` 作为 profile 插件装进 DeepHand / DSH on Android。
它不是独立应用，也不是运行时；插件本身约 80 KB，装到宿主里调用。

## 和 dsh-plugin 的区别

| | `android-plugin/`（本目录） | `dsh-plugin/` |
| --- | --- | --- |
| 形态 | profile 插件（侧载 tgz） | bundle（带 cordis.patch.yml） |
| 包名 | `dsh-memory`（沿用旧名，配置不用改） | `tan-memory-dsh` |
| 管理页 | 引擎自带的 `/memory` 页面 | 设置里的「记忆」页（React） |
| 安装 | 放进 `/sdcard/DSH/plugins/` 后重启 App | 插件 → 添加插件 → 本地目录 |

两者内嵌同一份引擎核心，数据格式相同，可以互换迁移。

## 打包

```bash
bash android-plugin/pack.sh            # 默认输出到 ../dist
bash android-plugin/pack.sh /some/dir  # 指定输出目录
```

产物 `dsh-memory-<version>.tgz`，结构为 `package/...`（DSH 侧载安装器要求），
内含 `vendor/tan-memory/` 引擎副本，安装即自包含。

## 安装

1. 把 tgz 推到手机：`adb push dsh-memory-0.6.0.tgz /sdcard/DSH/plugins/`
2. 重启 App（或等下次启动），安装器按版本比较后升级；
3. 日志里应出现 `installed plugin dsh-memory 0.6.0`。

## 引擎来源：与手机端同一份

本目录的构建使用仓库根目录的 `src/engine.js`。**0.2.1 起源码层面已合一**，
不存在「仓库版 / 手机自维护版」两套引擎。

工具数 **15 个**（含 `workspace_write`）。这个工具默认不注册——引擎要求宿主先调
`setWorkspace(dir)` 给出白名单根目录；本目录的 `index.js` 会自动传
`/storage/emulated/0/DSH`（`config.workspace` 可覆盖）。核心库、MCP、CLI 不设工作区，
所以那边仍是 **14 个**工具。

> **注意区分「源码合一」和「运行时合一」。** 源码只有一个；但如果手机上装的是自己
> 手工打的扁平包（例如 `plugins/dsh-memory-0.5.0.tgz`，只有 5 个文件、不含 `ui.html`），
> 那台设备上跑的就还是那份旧副本——管理页会退回内置兜底页正是这个原因。
> 装上本目录 `pack.sh` 产出的 tgz 之后，运行时才与仓库一致。

> 早期版本这里写过「仓库构建缺 `workspace_write` / 会话 id 注入 / `~` 补丁，
> 别把本目录的 tgz 覆盖装到手机上」——0.2.1 合并后这条警告已作废，两边行为一致。

## 版本策略

- 包名固定 `dsh-memory`，版本号必须**大于**已装版本才会升级；
- 引擎在 `tan-memory/` 里更新后，重跑 `pack.sh` 并 bump 本目录的 `package.json` 版本；
- 0.2.1 起仓库构建与手机端安装的是同一份引擎，版本号即内容版本，不再需要确认 tgz 来源。
