# NOTICE — tan-memory

## 来源

`tan-memory` 由 heenljy 独立设计、开发与维护，起源于同一作者的 `dsh-memory` 插件。DeepSeek Harness 是其最初的运行宿主。

记忆核心与宿主适配器分别提供存储、检索和宿主接入能力；核心不依赖宿主运行时。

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
