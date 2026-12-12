---
id: demo-core2
title: 灰度与回滚
scope: 项目
created_at: 2026-11-11T10:00:00.000Z
updated_at: 2026-11-11T10:00:00.000Z
canon: 规格
confidence: observed
basis: 测试夹具
volatility: stage
sync: manual
---
## 过程
灰度比例按 1% → 10% → 50% 推进，每档观察错误率和 P99 延迟。

## 结果
10% 档发现写路径有重复提交，回滚到全量旧实现。
