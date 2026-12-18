# Phase 4b：能查数据的 schema-only baseline 反超

日期：2026-12-18（北京时间）。运行代码：`cd72827`（不含本报告提交）。预注册协议：[phase-4b-protocol.md](../phase-4b-protocol.md)。

## 结论

**按预注册门槛，判 NO-GO。**

在全新的 24 条 holdout v2（16 可答、8 应澄清）上，经过一轮 dev 调提示后的 schema-only SQL exploration baseline 得到 30/32 可答正确（93.75%）；OntoAgent 得到 26/32（81.25%）。OntoAgent 低 **12.5 个百分点**。预注册要求 OntoAgent 至少高 10 个百分点。

这也推翻了把第一轮 41.67pp 差距当作本体优势证据的读法。第一轮 baseline 不能查数据，题目也更难易不均；本轮 baseline 能读数据后反超，说明上一结论不稳健。当前最准确的说法是：**本协议下没有测出 OntoAgent 的价值优势。**

## 对比

| 指标（两轮合计） | OntoAgent | exploration baseline |
| --- | ---: | ---: |
| 可答题精确正确 | 26/32（81.25%） | 30/32（93.75%） |
| 应澄清题正确澄清 | 14/16（87.5%） | 11/16（68.75%） |
| 总通过 | 40/48（83.33%） | 41/48（85.42%） |
| 错答 | 5 | 7 |
| 执行错误 | 3 | 0 |

每轮的比分：treatment 可答 13/16（两轮都是），baseline 15/16（两轮都是）。每轮 24 条，两轮共 48 次 arm call，两个臂共 96 次。

按唯一题目把两轮结果合并：18 条两臂都全对，2 条只有 OntoAgent 全对，2 条只有 baseline 全对，2 条两臂都不全对。上一轮的差值没有在更强 baseline 和新题集上复现。

## 新对照做了什么

Baseline 仍看不到 ontology 的标签、同义词、指标定义与关系语义。它拿到同样的 schema、声明类型、主键、外键、行数和每表 3 行样例；新增最多 4 次只读探索查询和 1 次最终答案。每次探索只返回最多 30 行预览和总行数。所有探索查询同样过只读 SQL 门禁并在独立连接执行，错误也消耗额度。

- 提示版本：`phase4-schema-explore-v2`
- 最多查询：4；最多模型回合：5；每次最多 1200 tokens、60 秒
- 同一模型：`deepseek-v4-pro`，temperature 0，thinking disabled
- 实际探索用量：两轮共 63 条查询，平均每题 1.31 条，最多 4 条；baseline 平均每题 2.31 次模型调用，最多 5 次

Dev 调提示的阶段发现：探索 baseline v1 会为缺失概念（利润、市场花费、交付时间）编造 SQL，澄清从 schema-only baseline 的 10/12 降到 4/12。v2 加了「探索不能创造 schema 没有的业务概念，不得用其他可用列替代缺失概念，可以提前停止探索」的规则。v2 在 dev 上为 11/24 可答、9/12 澄清；treatment 为 24/24 可答、12/12 澄清。v2 在 holdout-v2 之前冻结，此后没有改动。

## 成本

两轮合计 48 次调用每个臂：

| 指标 | OntoAgent | exploration baseline |
| --- | ---: | ---: |
| total tokens | 111,581 | 298,997 |
| 每次平均 tokens | 2,324.6 | 6,229.1 |
| 平均延迟 | 1,106.84 ms | 2,673.98 ms |
| p50 延迟 | 1,083.41 ms | 2,136.27 ms |
| p95 延迟 | 1,815.68 ms | 6,499.46 ms |
| 模型 API 调用总数 | 48 | 111 |

Baseline 花了 2.68 倍 tokens 和约 2.4 倍平均延迟，换来 12.5 个百分点的可答优势。它也没有出现执行错误。OntoAgent 的正确澄清率更高（87.5% 对 68.75%），错答较少（5 对 7），但总体正确率几乎持平，仍在预注册主要终点上失败。

## 失败诊断

以下诊断在 holdout 计分结束后做，未计分、未用于调参。

- **日期范围**：一个 time_filter 可答题在两轮都答错。复问显示 planner 用了 `lte '2011-03-31'`，而 `invoice_date` 是带时分秒的文本，这排除了 3 月 31 日全天的行，应该是 `lt '2011-04-01'`。这是 inclusive 日期终点和文本时间戳之间的边界 bug。
- **过滤条件**：一个 grouping 可答题两轮都 `PLANNER_FAILED`；复问显示它漏了「仅限有 Customer ID 的发票」，把 NULL 客户组也放入结果。另一道 top_n 可答题一次答错、一次 `PLANNER_FAILED`，复问时出现编译器不支持的 `filter.op = neq`。
- **错误回答**：一个应澄清题两轮都被 treatment 回答；计分后复问它又正确澄清。即使 temperature 0，这类行为仍不稳定。
- 另一个应澄清题被 baseline 在两轮中一轮答错，另一轮正确；treatment 两轮都正确。还有一个应澄清题 baseline 两轮都误答，而 treatment 两次澄清正确。
- Baseline 唯一错掉的可答题（两轮都错）里，treatment 一轮答错、一轮 planner error；treatment 没有在这题上占优。

这些是下一轮应修的具体根因：日期终点的字符串比较、customer filter 的语义、unsupported filter op，以及 clarify 行为的不稳定。不能在这份 holdout 上改完重测。

## 解释与下一步

- 按协议，本轮 **negative**。第一轮 GO 只能作为「schema-only 弱对照下的初步信号」，不能宣传为本体优势的确认结果。
- 不能继续把 41.67pp 当作护城河证据。新 baseline 拥有数据探索能力，确实更强；新 holdout 也独立于上一份。
- 下一步先修 treatment 的 planner 失败和日期/过滤语义 bug，再用**新的** holdout 复核。还应加一个「有业务定义但仍然写 SQL」的对照，分离字典语义和 typed compiler 各自的贡献。
- 在此之前不进入客户试点或扩大到更多行业数据。

## 证据

- [Phase 4b 协议](../phase-4b-protocol.md)
- [Phase 4b 数据、本体与题集 manifest](2026-12-18-phase-4b-retail-v2-manifest.json)
- [结构化结果 manifest](2026-12-18-phase-4b-retail-v2.json)
- 原始逐次结果（Git 忽略，holdout 不含题面或 SQL）：`.ontoagent-private/phase4/results-holdout-v2-explore-r1.json`
- 旧 dev 调试记录：`.ontoagent-private/phase4/results-dev-explore-r1.json`、`results-dev-explore-r3.json`
- Harness：[src/eval/schema-exploration-baseline.ts](../../src/eval/schema-exploration-baseline.ts)、[scripts/phase4-compare.ts](../../scripts/phase4-compare.ts)
