# OntoAgent

本体论原生的 DataAgent。这是工作名。

它是一个独立应用，不是 DeepSeek Harness 插件。本仓库创建自己的 Cordis 根 Context，内核固定为 `@deepseek-ai/cordis@4.2.1`。这是 DSH `0.3.0-rc.3` 当前依赖的 Cordis 版本，也是 2026-12-16 时 npm 上 `@deepseek-ai/cordis` 的最新版。DSH 的 agent runtime 只作为参考，没有进入依赖树。

## 当前切片能跑什么

这条竖切片从真实的 SQLite 库出发，走通一次完整闭环，并且全部由行为测试覆盖。

1. 从 SQLite 元数据和有限采样生成本体草稿，包括实体、属性、外键关系和逐项证据。没有给出指标提示时系统自动生成候选指标；演示使用显式复核过的指标定义。发布为 `v1`。
2. 用 `QueryPlan` 表达问题，由确定性编译器生成参数化 SQL，在只读连接上执行。支持指标、维度、值过滤、年份过滤和 Top N。
3. 一个问题无法落地时返回澄清。`2024年各区域的销售额` 在 `v1` 上没有匹配的指标，系统不会猜 SQL。
4. 这个失败问题产生一条带类型的变更，候选在 11 条金问题上前后各评一次。准确数从 `10/11` 升到 `11/11` 且没有回归，候选通过门禁，发布为 `v2`。这 11 条是开发集和门禁集；不用于调参的盲留出集另见下文。整个过程写入追加式账本，并支持回滚。
5. 重启后从同一 workspace 恢复 `v2`，候选记录、本体版本和账本都在。

`pnpm demo` 的输出覆盖以上五步。`pnpm check` 运行类型检查和 56 个行为测试。

## DeepSeek planner

真实模型已经接在同一个 `QueryPlan` 边界后面，见 [src/adapters/deepseek-planner.ts](src/adapters/deepseek-planner.ts)。它用 JSON 模式和 DeepSeek Chat Completions 生成 `QueryPlan` 或澄清，仍有边界校验、重试、超时和 trace；SQL 只会由确定性编译器生成。

默认开启 `strict` 指标 grounding。模型选中的指标必须在问题里找到已复核的 name、label 或 synonym，否则返回 `NO_METRIC`。实测发现两个模型都会用世界知识把未登记的“销售额”映射到 `revenue`，只靠 prompt 约束不住这个边界，所以加了这个代码检查。`--grounding=semantic` 可以显式关闭它做对照。

```sh
cp .env.example .env.local
# 在 .env.local 里填写 DEEPSEEK_API_KEY，文件已被 .gitignore 忽略
pnpm llm:eval --model=deepseek-flash --rounds=3 --grounding=strict
```

同机串行、无并发的实测结果：

- `deepseek-v4-pro` 与 `deepseek-flash` 各 3 轮共 33 次，严格模式都通过 30/33，即每轮 10/11。3 次失败都是 `v1` 缺少“销售额”同义词所返回的 `NO_METRIC`。
- 这组串行观察里，v4-pro 的 p50 为 1662.89 ms，flash 为 604.21 ms。两模型不是交错运行，样本内且 n 很小，不能当正式延迟基准。
- 作为对照，`--grounding=semantic` 每个模型单轮都是 11/11，两个模型都忽略了“不得凭常识补同义词”的 prompt 规则。这说明了为什么要有代码级 grounding。
- 第一次严格单轮里 v4-pro 曾得到 9/11（漏了 2024 年时间过滤），随后 3 轮未复现。温度为 0 不保证输出稳定。

完整上下文、token 统计、按文档价格估算的成本、复现命令和原始 JSON 在 [docs/measurements/2026-12-16-deepseek-planner.md](docs/measurements/2026-12-16-deepseek-planner.md)。

## Phase 4 对照 harness

[scripts/phase4-compare.ts](scripts/phase4-compare.ts) 是 Phase 4 的双臂测量 harness。它用同一个 DeepSeek 模型和同样的请求预算跑两臂：treatment 调当前发布的 OntoAgent 本体，baseline 只看 SQLite 表/列、声明类型、主键/外键和每表 3 行样例，返回一条只读 SQL 或澄清。baseline 提示词版本是 `phase4-schema-sql-v1`，不含本体业务词表；模型 SQL 经过独立静态门禁后，在单独的只读连接执行。评分是确定性的值比较，运行器按 trial 奇偶交替两臂顺序，holdout 输出不保存题面和 SQL。设计与阈值见 [docs/phase-4-protocol.md](docs/phase-4-protocol.md)。

首轮真实零售数据结果见 [Phase 4 报告](docs/measurements/2026-12-18-phase-4-retail-v1.md)。UCI Online Retail II 的 18 条盲留出集两轮结果相同：OntoAgent 可答 12/12、正确澄清 6/6；schema-only baseline 可答 7/12、正确澄清 6/6。按预注册的 +10pp 门槛当时判 Go，但样本只有 12 条可答题且 treatment 触顶。

随后 [Phase 4b](docs/measurements/2026-12-18-phase-4b-retail-v2.md) 让 baseline 最多只读探索 4 次，并用全新的 24 条 holdout v2 复核：OntoAgent 可答 26/32（81.25%），exploration baseline 30/32（93.75%），treatment 低 12.5pp，按预注册门槛判 **NO-GO**。第一轮 GO 不再当作本体优势的证据。

```sh
pnpm phase4:compare --split=dev --trials=2 --out=.ontoagent-private/phase4/results-dev-r1.json
```

Phase 4b 用同一比较器增加更强的 schema-only 对照：`--baseline=explore`。它仍然只看到同一份 schema、声明类型、主外键、行数和每表 3 行样例，不知道本体的业务词表；区别是可在最终答案前最多发 4 条只读探索 SQL，每次收到最多 30 行的结果预览、总行数和剩余额度，然后只允许 1 次最终 `sql` 或澄清（最多 5 个模型回合，调用参数不变）。探索查询经过同一静态只读门禁，在只读连接执行；被拒绝或执行失败的查询仍消耗额度并反馈错误。`--baseline=schema` 仍是默认值，保持原 Phase 4 行为。探索模式的报告 config 记录 `baselineMode`、`baselinePromptVersion` 和 `baselineExplorationBudget`，baseline 结果的 `attempts` 统计该题所有模型 API 调用，`explorationQueries` 记录实际消耗的探索次数，并在 arm 汇总中聚合。协议见 [docs/phase-4b-protocol.md](docs/phase-4b-protocol.md)，结果见 [Phase 4b 报告](docs/measurements/2026-12-18-phase-4b-retail-v2.md)。

```sh
pnpm phase4:compare --split=dev --baseline=explore --trials=2 --out=.ontoagent-private/phase4/results-dev-explore.json
```

## 本地平台

第一阶段的 Web 工作台已经可以启动。它把同一个 Cordis 内核包装成浏览器可用的产品入口，默认把 workspace 存在 `.ontoagent/platform`，首次启动会从 commerce 演示库生成本体 `v1`。

```sh
pnpm start
# 打开 http://127.0.0.1:4320
```

`pnpm start` 先构建 React UI，再启动本地服务。配置了 `DEEPSEEK_API_KEY` 时工作台使用 DeepSeek planner；没有 key 时自动退回离线词法 planner。`pnpm platform` 只启动 API 和静态文件。开发时先在另一个终端运行 `pnpm platform`，再运行带 API 代理的 `pnpm web:dev`。

盲留出集不放进仓库。在「评测」页把 JSON 文件上传到当前工作区，服务端会校验结构并记录 sha256；工作台只显示名称、版本、题数和哈希，不显示题面或逐题结果。也可以在启动时用环境变量或参数为 demo 指定默认文件：

```sh
ONTOAGENT_HOLDOUT_FILE=/path/outside/repo/holdout.json pnpm platform
pnpm holdout:eval --file=/path/outside/repo/holdout.json --out=docs/measurements/<record>.json
```

首轮 `commerce-holdout-v1` 的 24 条题（18 可答、6 需澄清）测得 24/24，其中可答 18/18、正确澄清 6/6、执行错误 0。这是单次、单数据集、由同供应商模型在另一上下文生成的题，不能用来说明泛化。配置、文件哈希和限制见 [盲留出集记录](docs/measurements/2026-12-17-holdout-commerce-v1.md)。

上传的「库存样例」工作区也有独立盲留出集 `inventory-holdout-v1`：20 条（14 可答、6 需澄清）单次测得 20/20，与两条开发题没有重合；配置和限制见 [库存样例盲留出集记录](docs/measurements/2026-12-17-inventory-holdout-v1.md)。它同样不是外部第三方或真实客户基线。

![库存样例的独立盲留出集结果](docs/screenshots/phase2/inventory-holdout-result.png)

在浏览器里走通的路径：

- 概览：上手进度、本体规模、最近提问、下一步和评测状态。
- 数据源：上传 `.sqlite` 后生成未发布草稿，审核后发布为 v1；可以在多个本地工作区之间切换或删除不需要的工作区。草稿可展开实体查看字段类型、角色和证据，也能看关系与指标证据。
- 提问：业务语言输入，结果表或单值答案；可展开指标、过滤、SQL、参数和计划。无依据的词会返回需要澄清。
- 本体：指标、实体、关系三个视图，带业务名、同义词、内置口径和证据；可以查看历史版本并恢复。
- 改进：失败收件箱收集澄清、执行失败和人工标记的错误回答；对缺少指标（`NO_METRIC`）且问题中出现实体词的失败，给出“给指标加同义词”的确定性建议并自动生成候选。候选回答可先预览；用户确认后才把预览结果固定为开发题并重新评测。候选通过后仍需人确认发布，发布后可回滚；也可手动登记同义词。
- 评测：运行开发集并逐题查看；配置一个不进入 Git 的私有 holdout 文件后，可以运行盲留出集并只看汇总。
- 审计：把现有账本、开发集评测历史和源结构认证读成一条只读时间线；显示当前源认证状态、事件计数，并区分账本与开发集历史来源。
- 设置：数据源、当前 planner、模型和系统边界。

最近 8 条提问、最近一次开发集结果和最近一次盲留出集汇总会按工作区原子写入 `platform-memory.json`，重启后恢复。每次开发集/盲留出集运行的配置与分数追加到 `eval-history.jsonl`，评测页展示历史（开发集保留逐题结果，盲留出集只留汇总）。草稿审核已经可以修改实体/字段/指标的业务名、描述、同义词，以及指标的聚合方式和指标字段，修改会生成人工审核证据。每个工作区可以把自己的问答或澄清固定成开发题，并上传自己的盲留出集；开发题或盲留出集变化会让旧候选评测或旧盲留结果失效。草稿仍不能改表列结构、关系，也不能改 where 或 scale；这些指标定义变更可以在「改进」页通过 `set-metric-definition` 候选修改并经过门禁。账号权限仍是下一阶段工作。WAL 模式的 SQLite 会被明确拒绝，需要先 checkpoint 并关闭写入连接；上传上限是 8 MB。没有这些能力的地方在界面里明确标出。第一阶段的完整范围与验收标准在 [docs/phase-1-prd.md](docs/phase-1-prd.md)，评测集的分层规则在 [docs/eval-design.md](docs/eval-design.md)。

Phase 3 的“可信知识资产”已实现 M1–M3：每个工作区会为源 SQLite 的结构形状留存已认证指纹。源结构变化后，页面顶部会显示漂移 `banner`、变化表和使用中的兼容性检查，并阻止提问、评测和候选发布；结构仍兼容时要人工重新认证，不兼容时必须从当前源重建草稿、审核后发布。只改数据行不算结构漂移。设置页可以导出可独立校验的证据包：包含本体、开发题、评测历史、候选、失败与 ledger，盲留出集只有哈希与聚合、不含题面；`pnpm evidence:verify --file=<文件>` 可离线重算检查。`#/audit` 审计页与 `GET /api/audit` 把现有账本、评测历史中的开发集运行和源认证投影为一条只读时间线，不创建第二个事件存储；账本类型都有中文说明，未知类型安全落入 `other`，盲留出集只显示聚合且只从账本取一次。`schema/recertified` 与 `schema/redraft_from_source` 账本事件记录 `operator: "local-admin"`，重新认证保留人工备注。漂移检测本身在读取 state 时现算、不写账本，只有重新认证与重建草稿才会留痕。详见 [Phase 3 计划](docs/phase-3-plan.md) 与 [证据包格式](docs/evidence-bundle.md)。

![工作台概览](docs/screenshots/phase1/overview.png)

![数据源与本体的未发布草稿](docs/screenshots/phase1/onboarding-draft.png)

![这个工作区自己的开发题](docs/screenshots/phase2/dev-cases.png)

![工作区盲留出集绑定界面 smoke](docs/screenshots/phase2/holdout-bound.png)

截图里用 3 条临时 smoke 题验证了绑定、运行和更换流程，不把它当作盲测结论。

![失败收件箱](docs/screenshots/phase2/failure-inbox.png)

![候选回答预览](docs/screenshots/phase2/failure-preview.png)

![评测历史与冻结配置](docs/screenshots/phase2/eval-history.png)

![源结构漂移导致认证失效](docs/screenshots/phase3-schema-drift-incompatible.png)

![设置页导出可校验证据包](docs/screenshots/phase3-evidence-export.png)

![审计时间线：账本、开发集评测与源认证](docs/screenshots/phase3-audit-timeline.png)

更多界面截图在 [docs/screenshots/phase1](docs/screenshots/phase1)。`pnpm ui:smoke` 会启动无头 Chrome、走一遍主要页面并发起一次真实提问；需要先运行 `pnpm start`。

## 三个方向现在的真实进度

| 方向 | 这个切片已经有的 | 还不能叫做完成 |
| --- | --- | --- |
| 自进化 | 类型化变更、候选持久化、金问题前后评测、通过才发布的门禁、版本血缘、回滚、账本 | 从线上失败轨迹自动提出变更、更多变更类型、影子评测、审批策略、线上监控 |
| 一键本体 | SQLite 上传、结构快照、外键、基数、低基数取值采样、证据、无提示时的自动候选指标；草稿审核后发布；多个本地工作区 | 字段级编辑与口径修改、从文档和对话抽取业务词义、跨源合并与冲突消解、PostgreSQL 等其他连接器、标准本体导出 |
| 快而准 | 类型化计划、确定性编译、安全连接、参数绑定、只读执行、11 条开发题、DeepSeek planner、严格指标 grounding、盲留出集运行器；首轮 24 条盲留出为 24/24（单次） | 更多盲集与真实客户数据基准、交错延迟与成本测量、多轮、缓存、更大规模评测 |

“完整自进化”是目标，不是当前事实。可验收的定义和推进顺序写在 [docs/product.md](docs/product.md)。当前实现支持给指标或属性增加同义词，以及在类型化定义上修改一个指标的聚合方式、字段、where 过滤、scale 和 unit；这些变更都要经过同一道开发集门禁。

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
| [src/adapters/deepseek-planner.ts](src/adapters/deepseek-planner.ts) | DeepSeek JSON planner、grounding、重试和 trace |
| [src/kernel/services.ts](src/kernel/services.ts) | 四个 Cordis 服务：`ontology`、`source`、`agent`、`evolution` |
| [src/kernel/index.ts](src/kernel/index.ts) | 启动自己的 Cordis 应用，不做 DSH 插件 |
| [src/examples/commerce.ts](src/examples/commerce.ts) | 演示数据库、业务词表、指标定义、金问题 |
| [tests](tests) | 56 个行为测试（模型实测在 `llm:eval`） |
| [scripts/demo.ts](scripts/demo.ts) | 可重复运行的端到端演示 |
| [scripts/llm-eval.ts](scripts/llm-eval.ts) | 真实模型对 11 条金问题的测量脚本 |
| [scripts/holdout-eval.ts](scripts/holdout-eval.ts) | 读取私有盲留出集并输出聚合结果 |
| [scripts/phase4-compare.ts](scripts/phase4-compare.ts) | Phase 4 两臂对比测量 CLI |
| [src/eval/schema-baseline.ts](src/eval/schema-baseline.ts) | schema-only baseline 提示词、调用、只读 SQL 门禁与确定性评分 |
| [src/eval/schema-exploration-baseline.ts](src/eval/schema-exploration-baseline.ts) | 有界只读 SQL 探索 baseline：4 次查询、30 行预览、最终 sql/澄清 |
| [src/eval/phase4-runner.ts](src/eval/phase4-runner.ts) | Phase 4 题集校验、交替运行器与双臂汇总 |
| [scripts/platform.ts](scripts/platform.ts) | 启动本地工作台和 Cordis 服务 |
| [src/platform/server.ts](src/platform/server.ts) | HTTP API、静态文件与工作台状态 |
| [src/platform/memory.ts](src/platform/memory.ts) | 按工作区原子持久化最近提问与最近评测 |
| [src/platform/dev-cases.ts](src/platform/dev-cases.ts) | 工作区开发题、澄清预期、持久化和候选失效 |
| [src/platform/failures.ts](src/platform/failures.ts) | 失败收件箱、确定性同义词建议和候选证据链接 |
| [src/platform/eval-history.ts](src/platform/eval-history.ts) | 只追加的评测历史、题集哈希和运行配置 |
| [src/platform/schema-certification.ts](src/platform/schema-certification.ts) | 源结构认证文件、指纹健康检查和重新认证 |
| [src/platform/audit.ts](src/platform/audit.ts) | 只读审计时间线：投影账本、开发集评测历史与源结构认证 |
| [src/engine/schema-drift.ts](src/engine/schema-drift.ts) | 结构形状指纹、表级差异与本体/源兼容性检查 |
| [src/platform/evidence.ts](src/platform/evidence.ts) | 自包含证据包的构建、摘要与离线校验 |
| [src/platform/workspaces.ts](src/platform/workspaces.ts) | 多工作区、SQLite 上传、草稿和发布 |
| [web/src/pages/OnboardingPage.tsx](web/src/pages/OnboardingPage.tsx) | 数据源上传、草稿审核与工作区切换 |
| [web/src/pages/AuditPage.tsx](web/src/pages/AuditPage.tsx) | 只读审计时间线与当前源认证状态 |
| [src/engine/draft.ts](src/engine/draft.ts) | 草稿业务名、同义词与指标口径编辑及校验 |
| [web](web) | React 工作台界面 |
| [docs/architecture.md](docs/architecture.md) | 内核边界、服务职责、数据形状和已知限制 |
| [docs/product.md](docs/product.md) | 三个护城河的拆解、指标、路线和证伪条件 |
| [docs/phase-2-plan.md](docs/phase-2-plan.md) | Phase 2 的护城河判断与工作顺序 |
| [docs/phase-3-plan.md](docs/phase-3-plan.md) | Phase 3 的可信知识资产设计与验收 |
| [docs/evidence-bundle.md](docs/evidence-bundle.md) | 证据包格式、CLI 与校验边界 |
| [docs/research/phase-2-oss-comparison.md](docs/research/phase-2-oss-comparison.md) | 2026 NVIDIA / 阿里 OSS 源码对照 |
| [docs/adr/0001-standalone-cordis-kernel.md](docs/adr/0001-standalone-cordis-kernel.md) | 为什么是独立 Cordis 应用，而不是 DSH 插件 |
| [decisions.tsv](decisions.tsv) | 本次构建的决策记录 |

## 下一阶段的三个问题

1. 第一阶段平台还差草稿的结构级编辑和账号权限；评测历史已经按工作区持久化。补完后再扩真实客户问法、做模型交错测量和 thinking 模式对比。
2. 把“一个失败问题”交给失败挖掘流程，自动生成有证据的候选变更，再让现有门禁决定它能不能发布。这是自进化从演示走向产品的关键一步。
3. 选一个真实数据集做基线，测执行准确率、p50 和 p95 延迟、单问成本，以及人工对本体草稿的修改量。没有这些测量，就不能对外说“够快够准”。

## 文档约定

产品文档用中文，代码命名和类型用英文。所有用户可见的回答都保留可追溯的 SQL、参数、本体版本和计划。数值型答案没有可靠评测前，不写进产品宣传。
