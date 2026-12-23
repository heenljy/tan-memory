# Changelog

本文件记录用户能感知的行为变化。

## [0.5.2] - 2026-12-23

### Fixed

- 提醒清单改为原子写入：写入过程中进程退出不会清空已有提醒，重试后新旧提醒都在。
  Reminder writes are now atomic: a process exit during a write no longer empties existing reminders, and a retry keeps both old and new entries.
- 文件覆盖写改为原子写入：工作区覆盖写、会话归档、journal 索引重写及状态文件在写入中断时保留旧内容。
  File overwrites are now atomic: workspace overwrites, session archive files, journal index rewrites and state files keep their previous content if a write is interrupted.
- 原子写入会保留已有文件的权限位。
  Atomic writes preserve the permissions of an existing file.

## [0.5.1] - 2026-12-15

### Fixed

- 专题卡补词按行拆分；包含可能改写卡片头部的行时整次拒写，返回 `CARD_WORD`。
  Multiline trigger words are split by line; if any line could rewrite the card header, the whole call is rejected with `CARD_WORD`.
- Sticky 延续时只保留上一轮实际注入的正文，预算紧张时优先保留完整证据句。
  Sticky keeps only the text actually injected in the previous turn and prefers complete evidence sentences when the budget is tight.
- 重复提问、同一张卡更正，以及切换主题或窗口后，Sticky 不再沿用旧内容。
  Sticky no longer reuses stale content after repeated questions, in-place edits to the same card, or topic or window switches.

## [0.5.0] - 2026-12-12

### Added

- 同一主题下的多条事实可以自动归并成一张专题卡；被吸收的来源默认隐藏，按主卡「查看来源」可展开。
- 归并全自动，不再需要用户逐条复核；管理页移除「归并与复核」面板。

### Changed

- 更正不再被静默吞掉：文本完全相同才去重，相似只提示，明确更正会新建记录。
- 写入改为事务化：中途失败不会留下半份数据。
- 单卡写入失败不再连累同一轮的其他卡；多次失败后，被吸收的来源事实恢复可检索。

### Fixed

- 手动修改 `l1.md` 后，下一轮对话即生效（此前要重启 App）。
- 体检不再把「已被新卡取代」的专题卡报成「未进索引」。
- 同一张卡在同一窗口内不再每轮重复全量注入。

### Security

- 修复了若干写入路径的并发与回滚问题。

## [0.4.2] - 2026-12-05

### Added

- npm 发布改由 GitHub Actions 可信发布，包带 provenance 签名。

### Fixed

- 摘要窗口不再截断比窗口更长的命中段。
- 工具注册日志按实际注册结果输出，不再照报已裁掉的工具。
- 检索累加引用不再刷新条目的 `updated_at`。

## [0.4.1] - 2026-12-04

### Security

- 修复备份导入的路径校验问题：畸形文件名无法再写到暂存目录之外。
- `workspace_write` 拒绝指向工作区外的符号链接。

### Fixed

- 多进程同时写条目时，新条目不再被覆盖。
- 完整备份恢复后，`session_search` 能直接搜到会话。
- 空 `journal` / `archive` 不再让完整恢复报错。
- 没有原生压缩支持的环境仍能正常读写（只有会话压缩功能降级）。

## [0.4.0] - 2026-12-02

### Added

- `memory_summarize` 支持写卡时附带触发词，只补词不必重发正文。
- 新增 `memory_retag`（批量改归属）、`memory_group`（按归属分组查看）。
- journal 收尾提醒、收束提醒。
- 事实条目支持归属，与专题卡同一套坐标系。

### Changed

- 路由：降低误触发，常见词不再轻易命中。
- 写入：四个写入工具在入盘前拦结构残留（拒写脏数据，不自动清洗）。
- `journal_write` 正文瘦身为一句话 + 未决。
- 管理页条目按「最近动过」倒序；导出分轻量 / 完整两档。

### Fixed

- 桌面图标启动时 DSH 插件导入失败。
- 没有共享存储时导出报错。
- 体检的「同一窗口」误报。
