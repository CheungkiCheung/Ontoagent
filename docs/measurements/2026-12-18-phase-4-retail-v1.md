# Phase 4：真实公司数据上的本体价值对照

日期：2026-12-18（北京时间）。运行代码：`d71561b`（不含本报告提交）。预注册协议在首次评测调用前写入：[phase-4-protocol.md](../phase-4-protocol.md)。

> 后续更正：Phase 4b 让 baseline 可以只读探索数据，并在全新的 holdout v2 上复核后得到 [NO-GO](2026-12-18-phase-4b-retail-v2.md)。下面这次 GO 只适用于 Phase 4 的 schema-only 弱对照，不能当作本体优势的确认结果。

## 结论

**按预注册门槛，判 GO。** 在 UCI Online Retail II 的冻结 holdout 上，OntoAgent 可答题精确正确率为 **12/12**，schema-only baseline 为 **7/12**；高出 **41.67 个百分点**。OntoAgent 错答 0 次，baseline 错答 5 个问题（各重复两轮，共 10 次）。预注册要求至少 +10 个百分点，且 treatment 错答率不得更高，两项都通过。

这是小样本方向性证据，不是「护城河已证明」。下表解释它支持什么、不支持什么。

## 数据与本体

- 数据：UCI [Online Retail II](https://archive.ics.uci.edu/dataset/502/online+retail+ii)，DOI `10.24432/C5CG6D`，CC BY 4.0。一家英国在线零售商的真实匿名交易，2009-12-01 到 2011-12-09。
- 源数据：1,067,371 行；归一化后 `invoice_lines` 1,067,371 行、`invoices` 53,628 行、`products` 5,305 行、`customers` 5,942 行。外键检查 0 违规。SQLite 76.65 MB，底层 ZIP、xlsx、归一化文件 sha256 都在 [冻结 manifest](2026-12-17-phase-4-retail-manifest.json)。
- 保留真实脏数据：19,494 条取消单行、22,950 条负数量行、243,007 条缺 Customer ID 行、355 个无描述 stock code。
- 本体：4 个实体、3 个 safety relation、13 个审核指标。指标包括 net/gross revenue、net/gross units、invoice count、cancellations、customer count、distinct products sold 等；`isCancellation`、负数数量与 `net`/`gross` 的业务定义明确写入本体。
- 本体正文 sha256：`8f9392879e0d99f566733fec5ed419bcc5c1ab1d3ed00cf0770e75df1e64fb81`。

## 题集与对照

- 36 条题：dev 18（12 可答、6 澄清），holdout 18（12 可答、6 澄清）。题干重复 0。作者在独立上下文完成，用 direct SQLite 和 `compileQuery()` 双重验证 expected，lead 只看计数、哈希和 dev。
- 可答题覆盖 time filter、string filter、numeric filter、grouping、top N、distinct count、取消/负数量、缺 Customer ID。
- 两个臂：同一 `deepseek-v4-pro`，temperature 0，thinking disabled，strict，max 1200 tokens，60 秒超时，最多 2 次协议重试；同一题面、同一列顺序要求。
- Treatment：`ctx.agent.ask()`，使用审核本体、deepseek-query-plan-v1、语义编译器。
- Baseline：只读 schema（表、列、声明类型、主键、外键、每表 3 行样例），phase4-schema-sql-v1，返回一条只读 SELECT/WITH 或 clarification。没有本体词表、指标定义、同义词。
- 每臂每題 2 轮，按 trial 奇偶交替先后。每轮 18 题，两轮共 36 次 arm call；两个臂合计 72 次。无执行错误，无 API 重试。

## Holdout 结果

每轮各 18 条。两轮结果相同。

| 指标 | OntoAgent | schema-only baseline | 差 |
| --- | ---: | ---: | ---: |
| 可答题精确正确 | 12/12（100%） | 7/12（58.3%） | +41.67 个百分点 |
| 应澄清题正确澄清 | 6/6（100%） | 6/6（100%） | 0 |
| 总通过 | 18/18（100%） | 13/18（72.2%） | +27.78 个百分点 |
| 错答 | 0 | 5 | -5 |
| 执行错误 | 0 | 0 | 0 |

两轮合并：可答 **24/24 vs 14/24**；澄清 **12/12 vs 12/12**；总通过 **36/36 vs 26/36**；错答 **0 vs 10**。配对结果：36 个 **(case, trial)** 对中，treatment-only correct 10，baseline-only correct 0，both correct 26，neither correct 0。

基线失败的 5 个可答题目都等于同题两轮失败，涉及 time_filter 2、string_filter 1、top_n 1、distinct_count 1。为了让 holdout 只用于一次测量，holdout 的逐题 SQL 没有保留；失败原因的定性分析来自 dev：baseline 对取消单的正负方向、`net`/`gross` 口径和「gross profit」这种缺少成本数据的指标作出错误假设。不能把这些原因逐条映射到 holdout。

## Dev（仅用于验证流程）

Treatment 可答 24/24、澄清 12/12；baseline 可答 12/24、澄清 10/12；baseline 错答 14 次，执行错误 0。Treatment 和 baseline 的两轮分数各自一致。我们没有用 dev 修改题面、本体或参数；唯一修的是开始前题集 `version` 数字与字符串的 harness 解析。见 pre-registered protocol 的修订记录。

## 成本与延迟

36 次调用合计，holdout：

| 指标 | OntoAgent | baseline |
| --- | ---: | ---: |
| prompt tokens | 81,174 | 66,810 |
| completion tokens | 2,494 | 1,763 |
| total tokens | 83,668 | 68,573 |
| 每次平均 tokens | 2,324 | 1,905 |
| 平均延迟 | 1,639.88 ms | 1,565.29 ms |
| p50 延迟 | 1,539.28 ms | 1,340.10 ms |
| p95 延迟 | 2,467.42 ms | 3,115.78 ms |

OntoAgent 总 token 比 baseline 高 22.0%，p50 延迟高 14.9%，但 p95 更低。没有把 token 换算成钱，因为这里没有同次固定的价格表；报告原始 tokens。两个臂的 `attempts` 都是 mean 1、max 1。

## 决策与限制

**Go**：通过预注册门槛，可以进入下一轮验证（更强 baseline、更大题集、真实客户数据），不能直接宣称护城河成立。

限制：

- **样本小**：只有 12 条可答 holdout 题。每题重复两轮只检验 run variance，不是 24 个独立问题。按问题级配对，5 对 treatment-only、0 对 baseline-only；exact two-sided McNemar p≈0.0625，按常规 0.05 阈值不是显著结果。这与协议一致：协议只要方向性 +10pp，未要求显著性。
- **有 ceiling**：treatment 在两个 split 上都是满分。题目可能太容易，或出题词汇与 ontology 太贴。它们能检验「审核本体是否用得上」，不能估计复杂客户问题的上限。
- **baseline 不是最强控制**：它只得到 schema、每表 3 行前几行样例行，不能自己探索数据。样例恰好没有展示负数量/取消发票，因此 baseline 无法从数据看到该语义。它没有看到 ontology 的业务定义，这正是 treatment 的差异，但也意味着结论应表述为「在无业务语义、无数据探索的 schema-only 对照下」。下次应加入允许 SQL 探索的强 baseline。
- **题目可表达性受限**：可答题都要求能写成一个 typed QueryPlan，没有比率、HAVING、子查询或跨指标运算；baseline 的通用 SQL 能力没有被充分利用。这限制了外部效度。
- **单一数据集、单一模型、单次盲测**：UCI Online Retail II 是已 anonymized、2009–2011 的真实交易，不等于客户今天的数据，也不代表其他公司。
- **评审同源**：出题作者和两个臂使用同一供应商模型；题集不是独立第三方题库。

## 证据

- [预注册协议](../phase-4-protocol.md)
- [数据与题集冻结 manifest](2026-12-17-phase-4-retail-manifest.json)
- [结构化结果 manifest](2026-12-18-phase-4-retail-v1.json)
- 原始逐次结果（Git 忽略，含 case ID、latency、tokens，holdout 不含题面或 SQL）：
  `.ontoagent-private/phase4/results-dev-r1.json`、`.ontoagent-private/phase4/results-holdout-r1.json`
- Harness：[src/eval/schema-baseline.ts](../../src/eval/schema-baseline.ts)、[src/eval/phase4-runner.ts](../../src/eval/phase4-runner.ts)、[scripts/phase4-compare.ts](../../scripts/phase4-compare.ts)
- 数据导入：[scripts/import-retail.ts](../../scripts/import-retail.ts)、[src/examples/retail.ts](../../src/examples/retail.ts)
