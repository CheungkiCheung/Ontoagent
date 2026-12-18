# 架构

## 约束

产品是独立应用。根 Context 由 [src/kernel/index.ts](../src/kernel/index.ts) 创建，四个服务由本仓库启动。Cordis 精确固定为 `@deepseek-ai/cordis@4.2.1`，没有 DSH 依赖。内核选择的原因见 [ADR 0001](adr/0001-standalone-cordis-kernel.md)。

领域类型和纯逻辑放在 [src/domain](../src/domain) 与 [src/engine](../src/engine)，不导入 Cordis。适配器使用 SQLite。`src/kernel` 只做组合、依赖注入、生命周期、事件和对外入口。这样引擎可以脱离框架单独评测，将来也能在隔离的 Cordis Context 中加载。

当前切片只做单租户、单进程、SQLite、文件 workspace。它验证内核边界与数据形状，不是生产部署形态。

## 服务拓扑

```text
Context
├─ ontology   OntologyService      版本、激活、账本
├─ source     SqliteSourceService  只读数据库、快照、执行
├─ agent      DataAgentService     inject ontology, source
└─ evolution  EvolutionService     inject ontology, source
```

服务都是 `Service` 子类，通过 `super(ctx, 'name')` 注册到本应用的根 Context。`agent` 和 `evolution` 用静态 `inject` 声明依赖，Cordis 在依赖就绪后才启动它们。`source` 用 `ctx.effect` 注册一个释放器，关闭 SQLite 连接。事件监听器在拥有它的 fiber 释放时自动移除，这一行为有测试覆盖。

`src/kernel` 还对 Cordis 的 `Context` 和 `Events` 接口做了类型扩展，所以 `ctx.ontology`、`ctx.evolution` 以及事件参数都有类型。

## 本体

核心形状在 [src/domain/ontology.ts](../src/domain/ontology.ts)。

```ts
interface OntologyBody {
  sourceId: string
  entities: Record<string, OntologyEntity>
  relations: Record<string, OntologyRelation>
  metrics: Record<string, OntologyMetric>
}

interface Ontology extends OntologyBody {
  version: string
  createdAt: string
  parent?: string
  reason?: string
}
```

实体保留物理表名，属性保留物理列名。面向业务的名字、角色、同义词、值样例和证据也在属性上。属性角色为 `identifier`、`dimension`、`measure`、`time` 之一。

关系只表达安全方向。`from -> to` 的 `many-to-one` 表示 `from` 的每一行最多匹配 `to` 的一行，因此从指标基础实体沿该方向连接不会复制基础行。`one-to-one` 可以双向安全连接。这个方向限制正是“按品类看订单数”不会用订单表直接连订单明细导致重复计数的原因。

复合主键按一组列保存，不伪装成单列主键。快照标记的 `primaryKeyColumns` 可以是多列；只有单列主键才把外键关系升级成 `one-to-one`。否则多对多关联表会产生反向安全边，把两个客户算成三个。`tests/safety.test.ts` 用结果证明了这一条。

指标包含基础实体、聚合、属性、内置过滤、同义词、单位与缩放。缩放用于分转元这类转换。`orders.status = completed` 这类业务口径写在指标里，不交给每次提问重新猜。

证据是带种类的来源指针。当前有 `schema`、`glossary`、`profile`、`feedback`、`eval` 五种枚举，实体、属性、关系和指标都保存证据。当前快照生成主要写入 `schema`，词表与指标提示写入 `glossary`。

已发布版本是不可变文件，版本切换通过 workspace 的 active 指针完成。`OntologyService.publish()` 在内容相同的时候不产生新版本。新版本从旧版本克隆，不原地修改已发布对象。已发布对象在运行时由 `deepFreeze` 冻结，planner 收到的是 `structuredClone` 的副本。planner 试图修改副本不会污染当前版本。

## 一键生成的边界

`bootstrapOntology(snapshot, hints)` 在 [src/engine/bootstrap.ts](../src/engine/bootstrap.ts)。它分两部分。

确定性的部分读取 SQLite 的 `sqlite_master`、`PRAGMA table_info`、`foreign_key_list` 和 `index_list`，推断类型、主键、外键、唯一性、单列基数，并给小表采样低基数值。再由类型与命名规则给出属性角色、自动候选指标和待复核提示。

业务语义目前来自 `OntologyHints`。它提供表和列的业务名、同义词、人工指定的时间角色，以及复核过的指标定义。示例见 [src/examples/commerce.ts](../src/examples/commerce.ts)。这是文档抽取或 LLM 提议将来接入的位置。当前切片没有调用任何模型做抽取，文档和指标提示是显式输入。

`bootstrapOntology` 是纯函数，不写文件也不发布。非法提示在边界抛出 `BootstrapInputError`。产物是草稿，由调用方决定是否发布。

## 问答路径

`DataAgentService.ask(question)` 返回三种结果之一。

| 状态 | 含义 |
| --- | --- |
| `answered` | 有本体版本、计划、SQL、参数、列、行和耗时 |
| `needs-clarification` | planner 缺指标或有歧义，带错误码和可选提示，不执行 SQL |
| `error` | 无本体、planner 抛错、语义编译失败或执行失败，带错误码 |

planner 只输出 [QueryPlan](../src/domain/query.ts)。

```ts
interface QueryPlan {
  metric: string
  dimensions?: FieldRef[]
  filters?: Array<{ field: FieldRef; op: 'eq' | 'in' | 'gte' | 'gt' | 'lte' | 'lt'; value: JsonScalar | JsonScalar[] }>
  orderBy?: { by: 'metric' | FieldRef; direction: 'asc' | 'desc' }
  limit?: number
}
```

当前 planner 是 [LexicalPlanner](../src/engine/lexical-planner.ts)，离线、确定性。它做最长词匹配来选指标，用已复核的词表找维度和值过滤，解析显式的年份和月份，识别最高、最低、前 N。同一字段命中多个采样值时，只有最长值完整包含其他提到才采用最长值，否则返回 `AMBIGUOUS_FILTER`。相对时间如“去年”会返回 `UNSUPPORTED_TIME`，不会被忽略。它不认识任意自然语言，这不是长期方案。LLM planner 的输出应当是同一个 `QueryPlan`，并经过同样校验。planner 抛出的异常变成结构化的 `PLANNER_FAILED` 结果。

另一个 planner 是 [DeepSeekPlanner](../src/adapters/deepseek-planner.ts)，默认关闭，不改变词法基线。它用 DeepSeek Chat Completions 的 JSON 模式，默认 `thinking: disabled`、`temperature: 0`、`max_tokens: 1200`；thinking 模式的 `max_tokens` 默认是 4096。构造选项和 `DEEPSEEK_*` 环境变量可以覆盖模型、thinking、effort、grounding、temperature、max_tokens、超时、尝试次数和重试延迟。请求包含一个系统消息，里面有本体视图、规则和 prompt 版本，用户消息包含 `now` 和问题。模型只返回两种 JSON：`plan` 或 `clarify`。解析器逐字段校验类型，再交给同一个编译器。请求在 429、5xx 或响应体读取失败时重试，默认总尝试次数为 2，超时默认 60 秒。trace 记录耗时、finish reason、token 用量和结果类别，不包含 API key。

DeepSeek 的严格模式会在解析后检查指标名、标签或已列同义词是否真的出现在问题原文里，不在问题里就返回 `NO_METRIC`。这是代码层的检查，因为实测两个模型都无视了 prompt 里的同类规则。`DEEPSEEK_METRIC_GROUNDING=semantic` 可以显式关闭这个检查。严格检查目前只覆盖指标词项，维度和过滤词项还没有同等检查。实测配置、原始 JSON 和限制在 [docs/measurements/2026-12-16-deepseek-planner.md](measurements/2026-12-16-deepseek-planner.md)。

Phase 4 的双臂测量增加了 schema-only 对照。[src/eval/schema-baseline.ts](../src/eval/schema-baseline.ts) 只用快照的列名、声明类型、主键/外键等约束和每表 3 行样例构造提示词与系统规则，要求模型返回 `{kind:"sql"}` 或 `{kind:"clarification"}`，不包含本体业务词表。模型 SQL 先经过独立静态门禁（只允许一条 SELECT 或 WITH ... SELECT；拒绝写语句、PRAGMA、ATTACH/DETACH、load_extension、多语句和注释），再在单独的只读 SQLite 连接执行。值比较忽略列别名但按列顺序和列数比较，数值保留 6 位小数，是否要求行顺序由 `orderSensitive` 决定；澄清评分也逐题确定性判定。[src/eval/phase4-runner.ts](../src/eval/phase4-runner.ts) 与 [scripts/phase4-compare.ts](../scripts/phase4-compare.ts) 按 trial 奇偶交替两臂顺序，从 DeepSeek planner 的 `onTrace` 切出每次调用的 usage 和 attempts。设计与阈值由 [docs/phase-4-protocol.md](phase-4-protocol.md) 冻结；结果与限制在 [Phase 4 报告](measurements/2026-12-18-phase-4-retail-v1.md)。无模型的测试在 [tests/schema-baseline.test.ts](../tests/schema-baseline.test.ts)。

Phase 4b 在同一比较器上增加 `--baseline=explore`（默认仍是 `--baseline=schema`，原对照与 treatment 不变）。[src/eval/schema-exploration-baseline.ts](../src/eval/schema-exploration-baseline.ts) 复用同一 schema 视图、只读 SQL 门禁、只读连接和确定性评分器，但允许模型在最终答案前最多发 4 条 `{kind:"query"}`；每条返回最多 30 行预览和总行数，非法或执行失败的查询也消耗额度并反馈错误。4 次额度用完后只允许最终 `{kind:"sql"}` 或 `{kind:"clarification"}`，共最多 5 个模型回合；传输/协议重试在同一回合内进行，不消耗探索额度。提示词版本是 `phase4-schema-explore-v2`；v2 在 dev 发现探索会诱发过度自信后，加入「探索不能创造 schema 中没有的业务概念、不得用其他指标替代缺失概念」的规则。比较报告 config 增加 `baselineMode`、探索模式的 `baselineExplorationBudget`（4 次查询、30 行预览、5 个模型回合）与对应 `baselinePromptVersion`；`attempts` 是总模型 API 调用数，`explorationQueries` 记录实际消耗的探索次数，汇总只在该字段出现时生成对应聚合。无模型测试在 [tests/schema-exploration-baseline.test.ts](../tests/schema-exploration-baseline.test.ts)。

`compileQuery()` 在 [src/engine/semantic-compiler.ts](../src/engine/semantic-compiler.ts) 完成所有校验与 SQL 生成。

- 指标、属性、排序字段必须在本体里。
- 维度或过滤字段必须能从指标基础实体沿安全关系到达。否则报 `UNREACHABLE_FIELD`。
- 用户过滤不能和指标内置过滤矛盾。冲突报 `CONFLICTING_FILTER`。
- `limit` 必须是 1 到 1000 的整数。有限行数必须带显式排序，否则报 `MISSING_ORDER_BY`。
- SQL 标识符全部来自本体并加引号。过滤值是参数，SQL 文本里没有用户的值和日期。
- 没有显式排序但有维度时，按维度升序排列，输出稳定。

编译产物是 `{ sql, params, columns }`。`SqliteSourceService` 用只读的连接执行它。读连接让写操作不是靠提示词约束，而是由 SQLite 拒绝；测试里验证了写语句会失败。

## 自进化

变更类型 [OntologyMutation](../src/domain/evolution.ts) 是一个可判别联合。当前有 `add-metric-synonym`、`add-property-synonym` 和 `set-metric-definition`。指标定义变更会替换聚合方式、字段、where 过滤、scale 和 unit，`applyMutation` 在克隆的本体身体上应用后立刻用 `compileQuery()` 验证，非法字段、缺失指标字段或非数值聚合会直接被拒绝。对同义词重复应用是空操作。

`EvolutionService` 的状态流是：

```text
proposed ──> passed ──> promoted
    │
    └───────> rejected
```

一次闭环有五个检查。

1. 提议时先应用一次变更，目标不存在就立即失败，账本里不会出现坏候选。
2. 候选保存基础版本和全部评测信息。评测前核对当前版本还是基础版本，否则报 `STALE_CANDIDATE`。
3. 同一个金问题集在本体变更前后各跑一次。每一条都要经过 planner、编译器、执行和行比较。`runEval()` 也给 planner 每条用例一个本体副本，后续编译和比较使用未被 planner 改写的本体。否则一个会改写输入的 planner 可以把基线打成 0/11，再把回归候选误判成净改进。
4. 通过条件是至少一条由失败变通过，且没有一条由通过变失败。只改善期望值但制造回归的候选会被拒绝。
5. 发布前再核对版本。发布生成新的不可变版本，父版本明确指向候选的基础版本。回滚只是激活旧版本，不删除新版本。

候选 ID 由基础版本与变更内容的内容哈希决定。已经发布且仍是当前状态的同一变更再次调用会返回原候选，不产生新版本。回滚后再次提出同一变更会生成新的尝试记录。

候选记录保存在 workspace 的 `candidates/<id>.json`，每次状态变化都会更新。`ledger.jsonl` 只追加，记录 `ontology/published`、`ontology/activated`、`candidate/proposed`、`candidate/evaluated`、`candidate/promoted` 和 `evolution/rolled_back`。进程重启后版本、当前指针、候选和账本都能恢复。

失败收件箱现在会记录 `needs-clarification`、`error` 和人工标记的 `wrong-answer`，并持久化到工作区的 `failures.json`。对 `NO_METRIC` 的澄清失败，如果问题里出现某个实体词，确定性建议器会建议给该实体的指标增加这个同义词；用户可以一键生成候选，候选证据包含 `failure:<id>`，随后仍必须走开发集前后门禁。`POST /api/failures/preview` 会先对候选本体运行同一套 planner/compiler/只读查询（`DataAgentService.askWithOntology()` 不激活候选），展示候选会怎样回答和对应的 SQL；只有用户确认这个答案后，才会把它变成一条带预期结果的开发题，再重新评测候选。这个建议只覆盖一条可审计的窄路径，不包含任意的 LLM 生成变更；其他失败类型由人用同义词表单处理。

## 持久化布局

```text
<dataDir>/
  workspaces.json              # activeId 和工作区列表
  workspaces/<id>/
    source.sqlite
    holdout.json               # 这个工作区的盲留出集题面，权限 600
    workspace/                 # 版本、当前指针、候选与账本
      ontology/v1.json
      state.json
      candidates/c-<hash>.json
      ledger.jsonl
      dev-cases.json          # 这个工作区的开发题、预期结果或预期澄清
      failures.json           # 失败问题、次数、澄清代码和关联候选
      eval-history.jsonl      # 只追加的评测运行记录与冻结配置
      schema-certification.json # 已认证的源结构形状、指纹、认证时间与方式
      platform-memory.json    # 最近 8 条提问、最近一次开发集与盲留出结果
    drafts/onboarding.json     # 未发布的数据源草稿
```

旧布局 `<dataDir>/commerce.sqlite` 与 `<dataDir>/workspace` 会在第一次用新版本启动时迁移为 `workspaces/commerce-demo/`。JSON 写入使用同目录临时文件再重命名，避免读者看到半写入的文件。每个工作区在同一时间只由一个 active Context 写入；多个进程同时写、文件锁和崩溃中的候选恢复还没有实现。演示脚本会重建 `.ontoagent/demo` 这一个固定目录，测试每个用例使用独立临时目录并在结束时删除。

## 本地工作台

[src/platform/workspaces.ts](../src/platform/workspaces.ts) 管理多个本地工作区：每个工作区有独立的 SQLite、workspace 目录和一个从 `bootDataAgentKernel()` 启动的 Cordis Context。`workspaces.json` 保存 activeId。`src/platform/server.ts` 的每个请求从 Host 取当前 runtime，不在领域层之外复制服务逻辑：`/api/ask` 调 `ctx.agent.ask()`，`/api/evolution/*` 调 `ctx.evolution`，`/api/ontology` 读取不可变版本。

数据源页通过 `POST /api/workspaces` 上传 SQLite（JSON 里的 base64，最大 8 MB）。服务检查文件头和大小，拒绝 WAL 模式文件（主文件可能缺未写回的更改），写入该工作区的 `source.sqlite`，读取快照并生成 `drafts/onboarding.json`；这时 `ontology` 仍为空，问答拿不到草稿。审核页可以展开实体看字段、类型、角色和证据，也列出关系与指标证据。`POST /api/onboarding/draft` 允许在发布前修改实体/字段/指标的业务名、描述、同义词，以及指标的聚合方式和指标字段；每次修改都会给条目追加一条 `feedback` 证据，并用 `compileQuery()` 验证指标口径。表列结构、where 过滤、scale 和关系仍未开放编辑。用户在数据源页调用 `POST /api/onboarding/publish`，才把草稿交给 `OntologyService.publish()` 成为 v1。`POST /api/workspaces/activate` 切换 activeId。`POST /api/workspaces/delete` 可在确认后删除非 demo 工作区及其本机目录；Commerce demo 受保护。`bootstrapOntology()` 在没有提示时只按结构推断，因此这个流程得到的是待确认草稿，不是经过业务复核的完整业务本体。

React UI 在 [web](../web)，由 Vite 构建到 `dist/web`，由同一个 Node 服务托管。界面用 hash 路由分为概览、数据源、提问、本体、改进、评测、审计和设置八个区域。浏览器只和 `/api/*` 通信，模型密钥留在服务器进程。第一次打开时，平台根据本地 workspace 的当前状态显示上手进度，不伪造“已完成”的入口。`pnpm ui:smoke` 用无头 Chrome 访问八个页面并发起一次真实提问，截图存到 `.ontoagent/screenshots`。

每个工作区的开发题存在 `<workspace>/dev-cases.json`，通过 `GET/POST /api/dev/cases` 与 `POST /api/dev/cases/delete` 读取、新增和移除。`EvalCase` 既可以是精确结果行，也可以期待某个澄清代码；上传库的“提问 → 固定为开发题”会记录当前结果或当前澄清。新增或移除开发题会清除最近一次开发集运行，并通过 `EvolutionService.invalidatePendingEvaluations()` 把已经 `passed/rejected` 的候选退回 `proposed`，避免用旧题集的门禁结论发布。每次 `/api/evals/dev/run` 和 `/api/evals/holdout/run` 都追加到 `<workspace>/eval-history.jsonl`，记录题集哈希、本体版本、模型、grounding、thinking、prompt 版本、时间与分数；开发集历史保存逐题结果，盲留出集历史只保存 `HoldoutSummary`，不含题面或逐题 outcome。评测页直接读取这个历史（最近 20 次），重启后仍在。`recentAsks` 最近提问列表、最近一次开发集运行结果和最近一次盲留出集汇总在对应工作区的 Node runtime 里，并在每次变化后原子写入 `<workspace>/platform-memory.json`，重启后会恢复。浏览器里的提问历史按工作区 ID 分开存。没有已发布本体时，开发集和盲留出集接口返回结构化的 `NO_ONTOLOGY`；没有开发题时开发集接口返回 `NO_DEV_CASES`，不会用 0 条题冒充评测。平台默认只监听 `127.0.0.1:4320`，没有登录或租户权限，不能直接暴露到公网。变更 API 要求 `content-type: application/json`，并拒绝 `Sec-Fetch-Site: cross-site` 或非本地的 `Origin`。这只挡住浏览器的跨站简单请求，不是用户认证。

源结构认证由 `src/engine/schema-drift.ts` 与 `src/platform/schema-certification.ts` 管理。`SchemaShape` 只纳入表、列、声明类型、nullable、主键、唯一约束和引用；`schemaFingerprint()` 是对这个形状的 sha256，数据行不参与。工作区首次加载或新上传时写 `schema-certification.json`；之后每次 `/api/state` 都把当前 `ctx.source.snapshot()` 的形状与已认证形状比较。若不同，`schemaHealth.status` 为 `drifted`，逐表列差异；本体仍兼容时可以使用 `POST /api/schema/recertify` 由人工复核并写入新认证（ledger 记 `schema/recertified`），不兼容时该接口返回 `409 SCHEMA_INCOMPATIBLE`，必须 `POST /api/schema/redraft` 从当前源重建草稿、在数据源页审核发布。发布时再次用 `ontologySchemaIssues()` 检查草稿。漂移期间 `ask`、候选的 propose/evaluate/promote/rollback、开发集与盲留出运行、失败候选提议返回 `409 SCHEMA_DRIFTED`；UI 全局 banner 显示两端指纹、变化的表和恢复按钮。检测发生在读取 state 时，没有后台轮询。

`GET /api/audit` 由 `src/platform/audit.ts` 的 `buildAuditTimeline(runtime)` 生成只读审计时间线。它读取现有 `ledger.jsonl`、`eval-history.jsonl` 中 `kind === "dev"` 的运行和当前 `schemaHealth`，投影为按时间倒序的 `AuditEvent[]`（类别、语气、中文标题、详情、事实和来源），不写账本，也不创建第二个事件存储。13 种已知账本类型都有可读映射，未知类型落入 `other` 并保留原始类型与字段名。盲留出集只从账本取一次聚合记录，不会经评测历史重复投影，也绝不出现题面或预期。`schema/recertified` 与 `schema/redraft_from_source` 账本事件带 `operator: "local-admin"`，重新认证还记录人工备注（未填写时显示“未填写”）。`web/src/pages/AuditPage.tsx` 的审计页（`#/audit`）展示当前源认证状态卡（已认证/已漂移、当前与已认证指纹前缀、兼容性问题数）、账本/开发集/时间线计数和事件时间线；接口与页面在漂移时仍可读取，因为漂移检测本身只在读取 state 时现算，不写账本，只有重新认证或重建草稿才留痕。

`GET /api/evidence` 由 `src/platform/evidence.ts` 生成自包含证据包；`buildEvidenceBundle(runtime)` 读取版本、源认证、开发题、评测历史、候选、失败和 ledger，绝不把 `runtime.holdout.set.cases` 写进包，只写 holdout 的名称、版本、题数、sha256、最近一次聚合。`verifyEvidenceBundle()` 是离线可用的结构校验：重算每个版本/开发题/评测历史/ledger 和整包的 sha256、从已认证与当前 `SchemaShape` 重算指纹与漂移表、重算本体兼容性 issues 和 `schemaHealth.status`，并检查 holdout 对象及历史中没有题面/预期/report 字段。设置页提供下载，`scripts/evidence-export.ts` 从运行中的平台取包，`scripts/verify-evidence.ts` 独立校验。[evidence-bundle.md](evidence-bundle.md) 说明格式与信任边界：摘要不是数字签名。

盲留出集不再只属于 demo。在「评测」页上传 JSON 会调用 `POST /api/evals/holdout/bind`，`parseHoldoutSet()` 校验结构后原子写入当前工作区的 `holdout.json`（权限 600），state 与 API 只返回名称、版本、题数、sha256 和最近一次汇总，绝不返回题面、expected、逐题 outcome 或原因。`POST /api/evals/holdout/run` 使用同一个 `ctx.agent.ask()` 运行，只把 `HoldoutRunRecord` 聚合写进账本；重新绑定会清空旧汇总并持久化。启动时的 `ONTOAGENT_HOLDOUT_FILE` 或 `--holdout-file` 仍可给 demo 提供默认文件，已有工作区文件优先。CLI [scripts/holdout-eval.ts](../scripts/holdout-eval.ts) 读取同一格式，默认只打印聚合 manifest。

## 已验证的行为

`pnpm check` 运行类型检查和 56 个行为测试，全部通过。测试断言可观察的答案、SQL 结果和状态。编译器测试会锁定生成的 SQL 形状和参数，因为 SQL 本身就是对外返回的可追溯产物。

| 测试文件 | 覆盖 |
| --- | --- |
| [tests/bootstrap.test.ts](../tests/bootstrap.test.ts) | 无提示时的结构推断、外键方向、采样、证据、提示覆盖、非法提示 |
| [tests/compiler.test.ts](../tests/compiler.test.ts) | 参数化 SQL、连接安全、指标过滤、冲突、限制、只读和值注入 |
| [tests/agent.test.ts](../tests/agent.test.ts) | 全部基线金问题、澄清、无本体、Top N、值过滤 |
| [tests/evolution.test.ts](../tests/evolution.test.ts) | 10/11 到 11/11、拒绝回归、过期候选、账本、回滚、重启恢复 |
| [tests/kernel.test.ts](../tests/kernel.test.ts) | 独立 Cordis 启动、四个服务、fiber 释放监听器、根 Context 释放 |
| [tests/safety.test.ts](../tests/safety.test.ts) | 复合主键不放行反向连接、重叠采样值的具体值与澄清、planner 隔离与报错、变更评测的同类隔离 |
| [tests/deepseek-planner.test.ts](../tests/deepseek-planner.test.ts) | JSON 请求、计划解析与编译、澄清、非法输出、重试、密钥不泄露、thinking 请求和严格指标 grounding |
| [tests/platform.test.ts](../tests/platform.test.ts) | 工作台状态、问答 API、变更的提议/评测/发布/回滚、版本历史读取和开发集评测 |
| [tests/audit.test.ts](../tests/audit.test.ts) | 审计投影：账本类型映射、开发集历史、盲留出聚合去重、操作者/备注、未知类型回退与 `/api/audit` |
| [tests/onboarding.test.ts](../tests/onboarding.test.ts) | SQLite 上传、草稿隔离、重复名称拒绝、审核发布和工作区切换 |
| [tests/holdout.test.ts](../tests/holdout.test.ts) | 盲留出集文件校验、可答/澄清计分、按类别汇总和错误计数 |
| [tests/schema-baseline.test.ts](../tests/schema-baseline.test.ts) | Phase 4 schema-only baseline：只读 SQL 门禁、值比较、澄清评分、提示词边界、无效 JSON 重试与注入式双臂运行 |
| [tests/schema-exploration-baseline.test.ts](../tests/schema-exploration-baseline.test.ts) | Phase 4b 探索 baseline：提示词边界、4 次查询与 5 回合上限、30 行预览与总行数、错误消耗额度、重试与 usage/attempts 聚合、CLI 选项 |

演示结果来自 [scripts/demo.ts](../scripts/demo.ts)：从 SQLite 快照发布 `v1`，11 条金问题通过 10 条，增加“销售额”同义指标后通过 11 条，没有回归，发布 `v2`。这 11 条是开发集和门禁集；盲留出集另有 24 条，结果记录在 [首轮盲留出测量](measurements/2026-12-17-holdout-commerce-v1.md)。这不是泛化证据，也不是性能基准。

真实模型测量用 [scripts/llm-eval.ts](../scripts/llm-eval.ts) 单独运行。当前记录是单机串行、每模型 3 轮共 33 次。严格模式两模型都是 30/33，3 次失败都是 `v1` 里预期缺同义词的 `sales-overview`。它仍使用同一批 11 条开发题，不能当留出集结论。

## 已知限制与下一步

- 只有 SQLite。下一连接器应生成同一个 `SourceSnapshot`，编译路径不随数据库品牌分叉。
- 默认内核使用词法 planner；DeepSeek planner 要在 boot 时注入。严格 grounding 只检查指标词项，维度和过滤词项未覆盖；thinking 模式和多轮还没有实测。
- 只支持显式年份和月份的时间过滤，没有同比、环比、时间粒度分组和多轮上下文。
- 支持同义词和 `set-metric-definition`（聚合、字段、where、scale、unit）；还没有新增/删除指标、实体连接或关系基数变更。每种新增变更仍需自己的验证和门禁测试。
- 候选评测每次跑全量金问题，没有缓存、并行或分层。当前 11 条只作为开发集和门禁；盲留出集另存，不用于候选门禁。规模扩大前要拆快速回归集、留出集和客户私有集。
- 模型实测里 `temperature: 0` 仍出现单次漏日期过滤的波动。现在只有小样本串行观察，没有交错或足够重复。
- 本地工作台只服务一个 `127.0.0.1` 进程；没有登录或账号权限。变更接口有本地同源 JSON 校验，但没有用户认证。最近提问、最近一次开发集和盲留出结果，以及评测运行历史都会持久化；历史配置还没有代码提交哈希，只记了模型、prompt 版本和题集哈希。数据源页只支持上传单个不超过 8 MB 的 SQLite 并生成自动草稿；草稿可改业务名、同义词、指标聚合和指标字段，但不能改表列结构、where、scale 或关系；where 与 scale 只能通过「改进」页的 `set-metric-definition` 候选修改并经过门禁。
- `ctx.isolate()` 尚未用于候选影子服务。目前先评测候选本体身体，纯函数使其不污染当前服务。
- 源漂移只比较结构形状；行值、行数、统计分布变化不会触发，也不是数字签名。认证文件和源库都在同一台机器上，不能证明谁改过文件。漂移在 state 读取时检测，没有后台监控。
- 没有鉴权、多租户隔离、审批工作流、连接器密钥管理、部署和可观测性。
- Node 内置 `node:sqlite` 仍标记为 experimental。它适合当前验证，进入生产前要评估替代驱动。
