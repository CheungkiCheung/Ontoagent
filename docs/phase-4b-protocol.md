# Phase 4b 预注册：能探索数据的 schema-only baseline

冻结日期：2026-12-18（北京时间）。本协议在任何 Phase 4b 模型调用和新 holdout 题生成之前写入。

## 为什么再做一轮

Phase 4 的 [首轮结果](measurements/2026-12-18-phase-4-retail-v1.md) 在真实 UCI Online Retail II 上给出了方向性 GO：holdout 可答题 OntoAgent 12/12，schema-only baseline 7/12。但这个对照有明显弱点。

1. Baseline 只看到 schema 和前 3 行样例行，不能自己查数据。样例没展示取消发票的负数量，也没有展示 `is_cancellation` 与数量的关系。
2. OntoAgent 在两个 split 都达到 100%，题目可能偏易。
3. 只有 12 条独立可答 holdout 题，按问题级配对 5 比 0，exact two-sided McNemar p≈0.0625。

所以这一轮不增加产品功能，也不改 OntoAgent。只加强对照，再用一份从未看过的 holdout 复核。

## 要检验的假设

即使 baseline 可以用只读 SQL 探索真实数据，OntoAgent 的审核本体、指标定义与 typed compiler 仍在可答题上保持实际优势。

## 不变的部分

- 数据、归一化 SQLite、工作区 `ws-55ad4f3cd1`、本体 v1 及其 sha256 不变。
- Treatment 仍走 `ctx.agent.ask()`：DeepSeek `deepseek-v4-pro`、temperature 0、thinking disabled、strict grounding、max 1200 output tokens、60 秒、最多 2 次 API 重试、`deepseek-query-plan-v1`。
- 同一评分器：可答题按 SQL 结果值比较，列数/列顺序必须一致，数值保留 6 位小数；`orderSensitive` 控制是否要求行顺序；应澄清题只有澄清才算正确。
- 原 dev 18 条（`retail-v1-dev`）仍只用于调试 baseline 与验证流程。旧 holdout 18 条不再用于本轮结果。

## 新对照：Schema-only SQL exploration baseline

Baseline 仍然没有 ontology 的业务字典、指标定义、同义词或关系方向注释。它拿到与 Phase 4 相同的 schema 提示：表、列、声明类型、主键、外键、每表 3 行样例。

区别是它可以在给出最终答案前读取数据。每道题最多 4 次只读探索查询和 1 次最终回答，即最多 5 次模型调用。每次模型调用沿用 temperature 0、thinking disabled、max 1200 output tokens、60 秒。

模型每轮返回一个 JSON 对象：

```json
{"kind":"query","sql":"<single read-only SELECT or WITH ... SELECT>"}
```

或最终答案：

```json
{"kind":"sql","sql":"<final read-only SELECT or WITH ... SELECT>"}
{"kind":"clarification","reason":"..."}
```

`query` 不直接计分；只读执行后，把截断到最多 30 行的结果预览（含总行数）和是否还有查询额度反馈给模型。探索查询同样经过静态只读 SQL 门禁，在单独只读连接执行；错误、禁用的 SQL 或空结果也消耗一次额度并反馈。额度耗尽后，下一次模型调用只能返回最终的 `sql` 或 `clarification`。

最终答案的评分与 treatment 完全一致。Baseline 可以得到更高 token 与调用预算；这会全部报告。若它仍然明显落后，OntoAgent 的优势不能用「baseline 看不到取消单」来解释。

## 新 holdout

- 新文件：`.ontoagent-private/phase4/holdout-v2.json`，被 Git 忽略。
- 24 条：16 可答、8 应澄清。
- 独立上下文的作者只根据冻结本体与归一化数据出题，不读实现对话、不读 Phase 4 旧 holdout，也不看本轮模型结果。作者可以看公开 dev 题以避免重复，但不得照抄。
- 新 holdout 首次模型调用前写入、计算 sha256；lead 不看题面，只通过 harness 读聚合结果。
- 类别覆盖与原 dev 类似，可答题仍必须能被一个 typed QueryPlan 表达。
- 旧 holdout 已消费，不用于本轮主判定；仅保留作历史记录。

## 指标与门槛

同一 holdout 上，每个臂每題 2 轮，trial 奇偶交替先跑哪个臂。两个臂用同一题面。

- 主要终点：可答题精确正确率。
- **门槛**：OntoAgent 可答正确率必须仍比 SQL-exploration baseline 至少高 **10 个百分点**；OntoAgent 错答率不得更高。
- 次要指标：正确澄清率、错答数、执行错误、p50/p95 延迟、prompt/completion tokens、API 调用/重试次数、baseline 实际使用的探索次数。
- 样本只有 16 条可答 holdout 题。统计区间与配对 McNemar 仅作解释，不替换预注册门槛。

## 通过/不通过解释

- **通过**：本体 + typed compiler 对即使能查数据的 schema-only baseline 仍保留 ≥10pp 可答题优势，且错答不更差。可以进入更大的问题集或客户试点。
- **不通过或差小于 10pp**：上一轮 41.67pp 的大差距不能继续归因于本体。需要重写价值命题，优先分析强 baseline 答对而 OntoAgent 答错的机制；不能改同一份新 holdout 后重报。
- 观察到的探索次数、token、延迟写进结果。Baseline 使用更多模型调用是设计的一部分，不能隐藏。

## 运行规则

1. 冻结本协议 → 建 exploration baseline → 用旧 dev 调试 → 冻结实现与采样参数。
2. 独立作者生成新 holdout v2 → 记 sha256。
3. 盲测前复核数据、本体、prompt 预算和评分未变。
4. 新 holdout 只运行一次 main comparison（2 轮/臂）→ 保存逐次结果 → 写报告。
5. 不根据新 holdout 失败修改本体、prompt、评分或门槛。

## 修订

1. 2026-12-18：在旧 dev（18 条）上首次运行探索 baseline v1。Treatment 仍为 24/24 可答、12/12 澄清；探索 baseline 12/24 可答、4/12 澄清，20 次错答。它在探索后开始为缺失概念（gross profit、marketing spend、delivery time 等）编造 SQL，比 schema-only baseline 的 10/12 澄清更差。因此给 baseline 提示词增加「探索不能创造 schema 没有的业务概念，不得用另一个可用数字或列替代缺失概念，也可提前停止探索」，升为 `phase4-schema-explore-v2`。不改变 treatment、评分或门槛。
2. 2026-12-18：探索 baseline v2 在旧 dev 上为 11/24 可答、9/12 澄清、16 次错答；treatment 仍 24/24 可答、12/12 澄清。v2 恢复了部分澄清，但可答没有超过 schema-only baseline。这个结果是在未看新 holdout 的前提下得到的。此后不再修改探索 baseline 的提示、预算或实现，冻结 v2 并对新 holdout 做一次确认。
3. 2026-12-18：首次启动 holdout 运行时，旧 harness 的默认 18 条计数检查在 API 调用前拒绝了 24 条新 holdout；随后使用现有 `--allow-any-count` 重跑，题集、模型、评分、门槛均未改变。holdout v2 已消费，结果与修正见 [Phase 4b 报告](measurements/2026-12-18-phase-4b-retail-v2.md)。
