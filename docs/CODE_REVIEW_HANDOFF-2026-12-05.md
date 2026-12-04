# tan-memory 审查与修改交接

2026-12-05 · 分支 `main` · 基线提交 `4812e17` · 根包版本 `0.4.0`

两轮审查列出的 **8 个 P1 和 6 个 P2 均已修复**。最终工作树在 Windows 上用 Node.js 20.0.0 和 24.22.3 各跑了一遍全量测试，两个版本均为 0 失败。交接对象是当前工作树，含未提交和未跟踪文件。单独检出基线提交无法取得这些修复；交付时需一并带上新增的适配器、打包脚本和测试文件。

## P1 · 数据完整性、路径边界和运行时兼容

| 原问题 | 当前行为 | 实现与回归 |
|---|---|---|
| 检索更新引用计数时，另一进程成功追加的事实条目可能消失 | 同机引擎进程通过存储目录内的 `.entry-locks/` 协调追加、更新和压缩。引用计数在锁内按最新记录递增。两个真实子进程交错写入后逐条核对 ID。 | [条目写锁](../src/engine.js#L1064) · [并发测试](../test/store-integrity.test.mjs#L12) |
| 换机后首次同步可能删除迁入的会话正文 | 恢复备份时保留归档正文并丢弃旧设备的同步清单。本机首次同步建立自己的清单；对升级前遗留的外部源路径也检查归属。 | [恢复](../src/engine.js#L926) · [同步](../src/engine.js#L1334) · [迁移往返](../test/backup-roundtrip.test.mjs#L83) · [旧清单](../test/sync-safety.test.mjs#L89) |
| 完整备份缺少 `archive/_index.tsv`，恢复成功却搜不到会话 | 导出包含索引；恢复缺索引的旧备份时用正文和已有元数据重建。测试在恢复后直接调用 `session_search`。 | [旧索引重建](../src/engine.js#L831) · [恢复后检索](../test/backup-roundtrip.test.mjs#L67) |
| 空的 `journal` 或 `archive` 会让完整恢复返回 500 | 写文件前先建立暂存子目录。空目录能覆盖目标目录，原内容可在导入备份中找到。 | [导入事务](../src/engine.js#L926) · [空目录往返](../test/backup-roundtrip.test.mjs#L55) |
| Windows 备份文件名可能解析到暂存树以外 | 校验每个路径段，拒绝反斜线、保留设备名等非便携名称；写入前再校验解析后的目标。非法输入在替换存储前返回 400。 | [备份校验](../src/engine.js#L848) · [路径回归](../test/backup-roundtrip.test.mjs#L102) |
| `workspace_write` 只检查字符串前缀，忽略链接的实际目标 | 解析现有父目录和目标文件的真实路径；打开文件后核对身份，再执行覆盖或追加。测试覆盖工作区内的目录链接，以及父目录或文件解析越界时的拒绝。 | [工作区写入](../src/engine.js#L3457) · [链接测试](../test/store-integrity.test.mjs#L82) |
| 给一张旧卡补词会把其他旧卡也移入待归类 | 缺少 frontmatter `routes` 的旧卡沿用 `topics.index.md` 中已有的归属；显式改路由仍生效。回归测试比较补词前后的全库归属。 | [索引重建](../src/engine.js#L369) · [旧卡迁移](../test/store-integrity.test.mjs#L68) |
| Node 20 缺少原生 zstd 导出，连 CLI 和 MCP 都无法加载 | 核心可正常启动、读写和检索。只有同步压缩会话时才检查解压能力；能力缺失时返回 `aborted` 和原因，并保留归档。MCP 从当前包读取握手版本。 | [会话同步](../src/engine.js#L1334) · [无 zstd 回归](../test/store-integrity.test.mjs#L104) · [CLI/MCP 握手](../test/cli-mcp.test.mjs) |

条目写锁覆盖同机引擎进程对事实条目的操作。手工编辑文件和其他类型文件的并发写入仍应串行处理。[存储约定](../README.md)

## P2 · 接入、管理页与交付

| 原问题 | 当前行为 | 实现与回归 |
|---|---|---|
| MCP 数组元素的字段带有无效的 `required: true` | 递归转换数组和对象，把必填字段名放入父对象的 `required` 数组，保留可选字段及 `additionalProperties`。从真实 stdio 的 `tools/list` 检查结果；HTTP 使用同一转换器。 | [Schema 转换](../adapters/mcp-shared.js#L30) · [MCP 回归](../test/mcp.test.mjs#L57) |
| 只补触发词会把专题卡的 `scope` 重置为“杂项” | P1 修复时已补上原分域继承。本轮新增独立用例，覆盖“工作 → 补词 → 显式改为项目 → 再补词”，验证最终仍是“项目”。 | [专题更新](../src/engine.js#L5116) · [分域回归](../test/topic-strong-words.test.mjs#L55) |
| 桌面管理页收到附件后未启动下载 | 页面根据 `Content-Disposition` 处理附件，用原始响应创建下载并释放 Blob URL。Android 的服务端落盘响应仍展示并复制保存路径。 | [导出入口](../src/ui.html#L396) · [两种响应的回归](../test/management.test.mjs#L51) |
| `DSH_MEMORY_HTTP=0` 仍可向宿主注册管理接口 | 挂载时同时检查环境开关和实例选项。只有启用管理页的实例能注册宿主路由或触发回环监听；最后一个启用实例释放时撤销路由。 | [实例开关](../src/engine.js#L3913) · [共享服务生命周期](../src/engine.js#L2292) · [混合挂载回归](../test/management.test.mjs#L21) |
| Docker 检查镜像安装注册表里的旧版本 | 镜像复制构建上下文的清单、引擎、适配器和 CLI。回归测试仅用 Dockerfile 声明复制的文件启动 MCP，核对握手版本与根包版本。 | [Dockerfile](../docker/Dockerfile) · [镜像入口回归](../test/packaging.test.mjs#L11) |
| 插件打包默认从临时目录查 Git 提交时间 | 桌面和 Android 共用的打包脚本从自身所在源码树读取提交时间。显式 `SOURCE_DATE_EPOCH` 优先，无 Git 元数据时回退到 `1767225600`。测试在独立暂存目录发起调用，用真实 Git 提交验证三种情况。 | [打包脚本](../scripts/reproducible-pack.sh) · [时间戳回归](../test/packaging.test.mjs#L37) |

## 最终验证

共 27 个测试文件、156 项测试。两轮分别新增 9 项和 6 项。P1 的 9 项新用例在修复前均失败；P2 的 6 项新用例在本轮修改前有 5 项失败，已随 P1 修复的分域用例通过。

| Windows 运行时 | 总数 | 通过 | 失败 | 跳过 | 跳过原因 |
|---|---:|---:|---:|---:|---|
| Node.js 20.0.0 | 156 | 154 | 0 | 2 | 环境缺少 DSH 宿主包；运行时缺少原生 zstd，跳过需要真实压缩会话的迁移用例 |
| Node.js 24.22.3 | 156 | 155 | 0 | 1 | 环境缺少 DSH 宿主包 |

两版均运行了全部 P2 回归和“缺 zstd 时保护旧归档”的用例。Node 24 另外运行了真实压缩会话的换机同步。测试使用临时记忆库。仓库差异按 Windows 换行约定通过了 `git diff --check` 检查。

### 在 Windows 复跑

在仓库根目录打开独立 PowerShell，分别切换到上述两个 Node 版本，各执行一次。显式展开测试文件，兼容 Node 20.0.0 在 Windows 上的通配符行为。打包时间戳测试需要 Git 和 Bash；若 Bash 不在 PATH，把 `BASH` 环境变量设为可执行文件的完整路径，并让 Bash 能找到 `git` 和 `dirname`。

```powershell
node --version
$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$env:USERPROFILE = Join-Path $testRoot 'profile'
$env:TAN_MEMORY_HOME = Join-Path $testRoot 'memory'
$testFiles = (Get-ChildItem -Path test -Filter '*.test.mjs' -File | Sort-Object Name).FullName
node --test --test-reporter=spec @testFiles
```

### 尚待实机验证

- **DSH 与 Android**：缺少真实宿主包和设备。自动回归覆盖了宿主路由注册与释放，以及管理页处理下载、落盘两种响应；浏览器实际写出下载文件、Android WebView 落盘和侧载安装仍待实测。
- **Docker**：本机没有 Docker CLI。已验证 Dockerfile 对应文件集合能独立完成 MCP 握手，真实镜像构建和容器握手可按[容器验证说明](../docker/README.md)复核。
- **插件发布包**：本轮验证了默认提交时间、显式时间和回退值。正式发布的两个 `.tgz` 仍需在有 GNU tar 和 gzip 的发布环境中各构建两次，对比 SHA-256。[桌面打包入口](../dsh-plugin/pack.sh) · [Android 打包入口](../android-plugin/pack.sh)

## 0.4.1 发布产物验收 · 2026-12-05

**结论：npm 安装及跨进程持久化通过。两个插件在同一环境可重复构建，但默认复建包的 SHA-256 与现有候选包不同。Docker 镜像握手待验。** 本节更新上文“尚待实机验证”的进度。目标为当前工作树及其同级 `dist-release-0.4.1/` 中的三个候选包；原候选文件均保留。

### npm 包与 MCP

使用本机 npm CLI 对工作树执行 `npm pack --offline`，将生成的 tgz 安装到全新的临时目录。另取现有候选 npm 包，安装到第二个干净目录。两次均从安装后的 CLI 启动 stdio MCP，初始化返回 `tan-memory 0.4.1`。对每个包分别写入一个唯一事实，确认 `stored: true`，结束进程，再用同一临时记忆库启动新进程，按原文检索并断言命中原 ID。两包均通过。

| 已测文件 | SHA-256 |
|---|---|
| 本次 npm pack 生成的 tan-memory-0.4.1.tgz | `c741ae51857cb309d8b235abe48b7f1b1106af7988c948ee73b5de19c71435b5` |
| dist-release-0.4.1/tan-memory-0.4.1.tgz | `c5b434402ee113b5e23b1d112271386e7780e85baeac7b27885570a656f84f8f` |

现有候选包的 21 个文件中，两份 README 与验收时的工作树文字有差异；package.json 字节不同，解析后的字段值相同。运行时代码与工作树一致。新包哈希对应写入本节之前的归档；交接文件本身属于 npm 包内容，此后重新打包应为最终文件重新记录哈希。

### 两个插件包的 SHA-256

在 Windows 上使用仓库的两个 pack.sh、GNU tar 1.35 和 gzip，分别向两个空输出目录构建。默认提交时间为 `1795957317`。另用候选包头记录的时间 `SOURCE_DATE_EPOCH=1767225600` 各构建两次。

| 构建条件 | Android · dsh-memory-0.8.2.tgz | 桌面 · tan-memory-dsh-1.2.3.tgz |
|---|---|---|
| 现有发布候选 | `088ad5b0a723b5db822b35c5351f11c55c9cbe1fb95087ca0fbec37f295a2f7c` | `fd51a8ed9fe2a4ec3ccdeaa49c322b96fcb10f105082bbdad767a1c890e18c50` |
| 默认提交时间，两次一致 | `477db93efbe58b3a63d1d713578c67a466c1f4b67ad1358dfee2f874a9ede604` | `37487633bcb0a4f961f1fb85cbfd02abee153f8fa7792eff345c94782d80fda6` |
| 候选包时间，两次一致 | `b2c78448561a1d1295eec4073e1209cb6341e77d49e5a825bc8abae7e87cb20c` | `d1a2e3f1219f80fbba2e92ef0abeddf83fe0155240b990f73db4014ec7d57a16` |

Android 的 9 个普通文件和桌面的 13 个普通文件均与各自源码逐字节一致。统一时间后，候选包的普通文件权限为 `0755`，本机复建产物为 `0644`，tar 成员头及校验和因此仍有差异。发布时应选定最终文件，随包提供对应的摘要；若承诺跨环境复现，还需固定普通文件和目录的归档权限后再次比对。

### Docker 镜像握手

本机没有 Docker CLI、Docker 服务或可用的容器引擎连接，未构建镜像，也没有容器内的握手结果。在具备 Docker 引擎的机器上，从同一工作树根目录运行：

```sh
docker build -t tan-memory:0.4.1 -f docker/Dockerfile .
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"release-check","version":"1"}}}' | docker run --rm -i tan-memory:0.4.1
```

验收条件为 stdout 返回同一请求 ID，且 `result.serverInfo` 的名称和版本分别为 `tan-memory`、`0.4.1`。记录实际镜像 ID 和握手响应后再签收。

### 需要接手人做的真机检查

请使用上表中实际准备发布的 tgz，先核对 SHA-256，再用可恢复的测试记忆库操作。

| 环境 | 操作 | 通过条件 |
|---|---|---|
| Windows 桌面 DSH | 安装或升级桌面插件；搜索升级前的事实，新增一条后重启 DSH；从管理页导出完整版。 | 旧事实和新事实均可检索；下载目录中存在可解析的 JSON，导入单独的测试库后仍能检索。 |
| Android / DeepHand | 侧载或升级 Android 插件，重启宿主；调用一次 memory_recall，在 WebView 导出完整版，到系统文件管理器核对页面显示的路径。 | 插件与动态检索模块均加载成功；新旧事实可检索；对应路径有非空且可解析的备份文件。 |
| Android 换机或独立测试配置 | 导入含已知旧会话的完整备份，在目标端创建一个新会话后执行 session_sync。 | 首次同步后 session_search 仍能找到迁入的旧会话，并能读取新会话。 |

回传宿主版本、插件文件哈希、实际通过或失败的步骤即可，无需提供真实记忆正文。
