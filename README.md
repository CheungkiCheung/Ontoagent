# OntoAgent

本体论原生的 DataAgent。这是工作名。

它是一个独立应用，不是 DeepSeek Harness 插件。本仓库创建自己的 Cordis 根 Context，内核固定为 `@deepseek-ai/cordis@4.2.1`。这是 DSH `0.3.0-rc.3` 当前依赖的 Cordis 版本，也是 2026-12-16 时 npm 上 `@deepseek-ai/cordis` 的最新版。DSH 的 agent runtime 只作为参考，没有进入依赖树。

## 当前切片能跑什么

这条竖切片从真实的 SQLite 库出发，走通一次完整闭环，并且全部由行为测试覆盖。

1. 从 SQLite 元数据和有限采样生成本体草稿，包括实体、属性、外键关系和逐项证据。没有给出指标提示时系统自动生成候选指标；演示使用显式复核过的指标定义。发布为 `v1`。
2. 用 `QueryPlan` 表达问题，由确定性编译器生成参数化 SQL，在只读连接上执行。支持指标、维度、值过滤、年份过滤和 Top N。
3. 一个问题无法落地时返回澄清。`2024年各区域的销售额` 在 `v1` 上没有匹配的指标，系统不会猜 SQL。
4. 这个失败问题产生一条带类型的变更，候选在 11 条金问题上前后各评一次。准确数从 `10/11` 升到 `11/11` 且没有回归，候选通过门禁，发布为 `v2`。这 11 条同时用于选型和门禁，还没有留出集。整个过程写入追加式账本，并支持回滚。
5. 重启后从同一 workspace 恢复 `v2`，候选记录、本体版本和账本都在。

`pnpm demo` 的输出覆盖以上五步。`pnpm check` 运行类型检查和 24 个行为测试。当前切片没有性能数字的主张。

## 三个方向现在的真实进度

| 方向 | 这个切片已经有的 | 还不能叫做完成 |
| --- | --- | --- |
| 自进化 | 类型化变更、候选持久化、金问题前后评测、通过才发布的门禁、版本血缘、回滚、账本 | 从线上失败轨迹自动提出变更、更多变更类型、影子评测、审批策略、线上监控 |
| 一键本体 | SQLite 结构、外键、基数、低基数取值采样、证据；无指标提示时自动生成候选指标；演示用显式复核的指标定义 | 从文档和对话抽取业务词义、跨源合并与冲突消解、PostgreSQL 等其他连接器、标准本体导出 |
| 快而准 | 类型化计划、确定性编译、安全的连接路径、指标内置过滤、参数绑定、只读执行、11 条金问题 | 真实 LLM planner、客户数据上的基准、延迟和成本测量、缓存、更大规模评测 |

“完整自进化”是目标，不是当前事实。可验收的定义和推进顺序写在 [docs/product.md](docs/product.md)。当前实现只允许一种低风险变更，即给指标或属性增加同义词。

## 运行

需要 Node 22.5 或更新版本。当前环境使用 Node 23 和内置 `node:sqlite`，测试输出里的 SQLite experimental warning 属正常现象。

```sh
pnpm install
pnpm check
pnpm demo
```

`pnpm demo` 会重建 `.ontoagent/demo` 这一个目录，生成演示用数据库、workspace 和账本。

## 代码地图

| 路径 | 作用 |
| --- | --- |
| [src/domain](src/domain) | 纯类型和值函数：本体、查询计划、变更候选、评测样例 |
| [src/engine](src/engine) | 纯逻辑：本体生成、语义编译、词法 planner、评测、文件 workspace |
| [src/adapters/sqlite-source.ts](src/adapters/sqlite-source.ts) | 只读 SQLite 连接、快照与分析采样 |
| [src/kernel/services.ts](src/kernel/services.ts) | 四个 Cordis 服务：`ontology`、`source`、`agent`、`evolution` |
| [src/kernel/index.ts](src/kernel/index.ts) | 启动自己的 Cordis 应用，不做 DSH 插件 |
| [src/examples/commerce.ts](src/examples/commerce.ts) | 演示数据库、业务词表、指标定义、金问题 |
| [tests](tests) | 24 个行为测试 |
| [scripts/demo.ts](scripts/demo.ts) | 可重复运行的端到端演示 |
| [docs/architecture.md](docs/architecture.md) | 内核边界、服务职责、数据形状和已知限制 |
| [docs/product.md](docs/product.md) | 三个护城河的拆解、指标、路线和证伪条件 |
| [docs/adr/0001-standalone-cordis-kernel.md](docs/adr/0001-standalone-cordis-kernel.md) | 为什么是独立 Cordis 应用，而不是 DSH 插件 |
| [decisions.tsv](decisions.tsv) | 本次构建的决策记录 |

## 下一阶段的三个问题

1. 把 planner 换成 DeepSeek 的结构化输出，同时保持 `QueryPlan` 和编译器的边界不变。金问题要扩到真实的客户问法，包括歧义、时间口语和多轮澄清。
2. 把“一个失败问题”交给失败挖掘流程，自动生成有证据的候选变更，再让现有门禁决定它能不能发布。这是自进化从演示走向产品的关键一步。
3. 选一个真实数据集做基线，测执行准确率、p50 和 p95 延迟、单问成本，以及人工对本体草稿的修改量。没有这些测量，就不能对外说“够快够准”。

## 文档约定

产品文档用中文，代码命名和类型用英文。所有用户可见的回答都保留可追溯的 SQL、参数、本体版本和计划。数值型答案没有可靠评测前，不写进产品宣传。
