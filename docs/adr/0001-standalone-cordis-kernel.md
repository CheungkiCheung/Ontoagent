# ADR 0001: 用独立 Cordis 4 应用做内核

- 状态：已接受
- 日期：2026-12-16

## 背景

产品需要成为本体论原生的 DataAgent，拥有自进化、客户一键生成本体和快速准确的问答能力。用户明确要求基于 DSH 使用的最新 Cordis 做内核，并明确不是做一个 Cordis 插件。

可选的实现路径有四条。

1. 做成 DSH bundle，在 DSH 的 Cordis 里增加一个插件。
2. 自己写 agent loop 和依赖注入。
3. 用 npm 上的 `cordis` 包。
4. 用 `@deepseek-ai/cordis`，由本产品自己创建根 Context。

## 事实

以下事实来自当前机器在 2026-12-16 的安装与 registry 查询。

| 事实 | 值 |
| --- | --- |
| 运行中的 DSH | `@deepseek-ai/dsh@0.3.0-rc.3` |
| DSH 依赖的 Cordis | `@deepseek-ai/cordis ~4.2.1` |
| `@deepseek-ai/cordis` 在 npm 的 latest | `4.2.1`，发布时间 2026-12-15 |
| npm 上 `cordis` 的 latest | `4.0.0-rc.15` |
| 本仓库固定版本 | `@deepseek-ai/cordis@4.2.1` |

DSH 使用的前缀包比上游 `cordis` 包的版本新。把“最新 Cordis”理解成 DSH 正在使用和维护的这条线，才有意义。

## 决定

本产品是一个独立的 Cordis 应用。仓库自己调用 `new Context()`，启动自己的服务，并管理进程、CLI、存储和未来的 UI。`src/kernel` 中的服务只在本文档描述的根 Context 里加载。

内核依赖精确固定为 `@deepseek-ai/cordis@4.2.1`。不依赖 `@deepseek-ai/dsh`、`@deepseek-ai/dsh-web-app` 或任何 DSH preset。没有 `cordis.patch.yml` 或 DSH bundle 清单。DSH 的 agent runtime 可以作为协议和设计的参考，但不是运行前提。

领域类型与纯引擎放在 `src/domain` 和 `src/engine`。它们不导入 Cordis。Cordis 只负责组合、依赖注入、生命周期、事件与释放。这样同一套编译和评测逻辑可以在其他 Context 中运行。

## 后果

- 我们控制启动顺序、服务注册、数据目录和部署方式。产品不在 DSH 的产品边界内。
- DSH 的功能不会自动出现。模型调用、会话、审批、工具、UI 都要自己实现或另行集成。
- 内核升级由本仓库决定。升级前要跑完整测试和评测。
- Cordis 的 `inject`、`effect`、事件和 fiber 释放已经成为可测试的产品行为。测试验证了四个服务在 boot 后可用，以及监听器随 fiber 释放。依赖未就绪时的等待行为还没有单独测试。
- 候选本体目前由纯函数在两个本体身体上评测，没有用 Cordis 子 Context 做影子服务。`ctx.isolate()` 是后续把候选作为独立服务实例加载的机制，不是当前已完成的功能。

## 被否定的路径

做成 DSH 插件会让产品的根 Context、启动过程和升级节奏受 DSH 决定，与“内核是 Cordis”的要求不符。自己写依赖注入会把精力用在内核而不是本体和评测上。上游 `cordis` 4.0.0-rc.15 比 DSH fork 旧，不能同时满足“最新”和“DSH 使用”这两个条件。

## 复核条件

如果 DSH 发布稳定的独立 agent runtime API，且把 Cordis 作为可替换实现而非内核，本决定需要重新评估。重新评估只改变集成边界，不应改变 `QueryPlan`、本体版本和评测契约。
