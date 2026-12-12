---
id: demo-core1
title: 缓存迁移（第一轮）
scope: 项目
created_at: 2026-11-10T10:00:00.000Z
updated_at: 2026-11-10T10:00:00.000Z
canon: 项目
confidence: quote
basis: 测试夹具
volatility: stable
sync: manual
---
## 背景
旧缓存分片键设计不支持在线扩容，高峰时段命中率掉到 60% 以下。

## 关键
迁移分两轮：第一轮只读双写，验证读路径一致后再切写。

## 结尾
第一轮结束后观察了三天，回源压力回到基线。
