# DeepSeek planner 实测

日期：2026-12-16。对象：`deepseek-v4-pro` 与 `deepseek-flash`。可用模型列表来自 `GET /models`。API 请求走 `https://api.deepseek.com/chat/completions`，见 [Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/)。

## 目的

验证真实模型能否在既有 `QueryPlan` 边界内完成规划。模型只返回结构化计划或澄清，SQL 仍由 [semantic-compiler.ts](../../src/engine/semantic-compiler.ts) 生成。

## 配置

- 题库：`commerceCases` 的 11 条，`v1` 本体。这一组题同时用于开发和门禁，没有盲留出集。
- 模型模式：`thinking: disabled`，`temperature: 0`，`max_tokens: 1200`，`response_format: json_object`。
- Prompt：`deepseek-query-plan-v1`，包含完整本体视图、严格字段引用规则、日期规则和输出格式。
- 默认 grounding：`strict`。模型选中的指标必须有已复核的 name、label 或 synonym 出现在问题原文中。
- 环境：单进程，串行，无并发。测得的耗时是 `ctx.agent.ask()` 的端到端墙钟时间，包含模型请求、编译和 SQLite 执行。
- API key 只存在于未跟踪的 `.env.local`（文件模式 600），没有进入仓库或测量输出。

## 3 轮严格模式结果

每个模型 3 轮，每轮 11 条，共 33 次运行。

| 模型 | 通过 | 通过率 | answered | clarification | error |
| --- | --- | --- | --- | --- | --- |
| deepseek-v4-pro | 30/33 | 90.9% | 30 | 3 | 0 |
| deepseek-flash | 30/33 | 90.9% | 30 | 3 | 0 |

两个模型的 3 次失败都是 `sales-overview`（“2024年各区域的销售额”），返回 `NO_METRIC`。`v1` 没有“销售额”这个已复核同义词，严格模式拒绝模型用世界知识补出的同义关系。这是当前 `v1` 的预期结果，不是网络或格式错误。

| 模型 | p50 耗时 | p95 耗时 | 最小 | 最大 | 输入 token | 缓存命中 | 输出 token | 总 token |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| deepseek-v4-pro | 1662.89 ms | 1994.41 ms | 1151.22 ms | 2273.19 ms | 57255 | 54912 | 3454 | 60709 |
| deepseek-flash | 604.21 ms | 1053.10 ms | 393.86 ms | 1111.48 ms | 57354 | 50688 | 2277 | 59631 |

按 2026-12-16 [DeepSeek 定价文档](https://api-docs.deepseek.com/quick_start/pricing) 的低峰价估算，33 次运行的成本约为：

| 模型 | 估算成本 | 每次平均 |
| --- | --- | --- |
| deepseek-v4-pro | 0.009593 USD | 0.000291 USD |
| deepseek-flash | 0.002518 USD | 0.000076 USD |

成本按 `usage` 返回的缓存命中、缓存未命中和输出 token 计算，是文档价格下的估算，不是账单。运行发生在 UTC 15:34 到 15:36 左右，属于该文档定义的低峰时段。

## 语义 grounding 对照

在 `--grounding=semantic` 的对照里，每个模型单轮都是 11/11。两个模型都把“销售额”映射成 `revenue`，计划字段和结果都正确，但违反了 prompt 的“只能使用已列入的名称、标签或同义词”规则。这不是答案错误，说明仅靠 prompt 约束不住本体边界。语义对照记录是在严格检查加入之后取得的，使用同一个 prompt；最早的探索运行也见过同样的 11/11，但没有单独提交原始记录。

所以现在默认启用确定性的指标 grounding 检查，模型若选了没有原文依据的指标，规划结果会变成 `NO_METRIC`。`--grounding=semantic` 可显式关闭该检查，用来测试模型的语义补全能力。严格模式只检查指标词项，维度、过滤字段的 grounding 还没有同等检查。

## 单次波动

第一次严格模式单轮中，`deepseek-v4-pro` 得到 9/11。它和 3 轮结果一样对 `sales-overview` 返回 `NO_METRIC`，另外在 `units-by-category` 上漏掉了 2024 年过滤，返回全年结果。随后 3 轮没有复现这个行为。温度为 0 不保证输出稳定，单次结果不能替代重复测量。

## 判断与限制

- 在这 11 条题上，两个模型严格模式都达到 10/11，唯一失败是预期中的缺失同义词。
- 这组串行观察里 `deepseek-flash` 的端到端等待更低，成本估算也更低。两模型不是交错运行的，样本只有 11 条题，所以这不能作为正式性能基准。
- 没有盲留出集，没有多轮，没有相对日期，也没有 thinking 模式的实测。不能据此声称“够准”或“更快”。
- 下一步需要先冻结新的留出题，再做交错重复测量，并把标注、评分和失败分类固定下来。

## 复现

```sh
pnpm llm:eval --model=deepseek-v4-pro --rounds=3 --grounding=strict \
  --out=/tmp/deepseek-v4-pro-strict-3r.json
pnpm llm:eval --model=deepseek-flash --rounds=3 --grounding=strict \
  --out=/tmp/deepseek-flash-strict-3r.json
```

原始结果在 [raw](raw) 目录：[v4-pro 严格 3 轮](raw/2026-12-16-deepseek-v4-pro-strict-3r.json)、[flash 严格 3 轮](raw/2026-12-16-deepseek-flash-strict-3r.json)、[v4-pro 语义对照](raw/2026-12-16-deepseek-v4-pro-semantic-1r.json)、[flash 语义对照](raw/2026-12-16-deepseek-flash-semantic-1r.json)、[v4-pro 严格首轮波动](raw/2026-12-16-deepseek-v4-pro-strict-pilot.json)。
