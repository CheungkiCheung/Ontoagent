# 「库存样例」独立盲留出集

日期：2026-12-17（北京时间）。运行代码提交：`bcd5cf673c908236eccf869422729b61aceecbfc`，工作区干净。

这是上传的 SQLite 工作区「库存样例」的第一个非 smoke 盲留出集。此前的 3 条 `inventory-smoke-holdout` 只用于验证绑定界面，不作为测量证据；本文件覆盖它成为新的盲留出集。

## 题集

- 名称：`inventory-holdout-v1`，版本 1。
- 20 条：14 条可回答，6 条应澄清。类别：time_filter 3、numeric_range 2、string_filter 2、grouping 3、top_n 2、distinct_count 1、count 1、unanswerable 6。
- 与这个工作区的 2 条开发题题干重合数为 0。
- 文件 sha256：`227eff4a617cedecca3b13cd53790fa2e76c96e0abd9c230efb2d177a44705ad`。
- 文件放在仓库外路径的 Git 忽略目录 `.ontoagent-private/inventory-holdout-v1.json`，权限 600，不进入 Git。

题面由另一个上下文的作者根据 v3 本体和源 SQLite 写出。作者看到本体、源数据库和公开开发题，没有看到实现对话，也没有调用平台模型算预期答案；预期行由 SQLite 直接 SQL 验证。实现对话没有看到题面或预期值。

## 配置

| 项 | 值 |
| --- | --- |
| 工作区 | 库存样例 |
| 本体版本 | v3 |
| Planner | DeepSeek |
| 模型 | deepseek-v4-pro |
| 指标 grounding | strict |
| thinking | disabled |
| Prompt 版本 | deepseek-query-plan-v1 |
| 评分版本 | holdout-v1 |
| 提交 | bcd5cf6，工作区干净 |

评测通过当前工作区绑定盲集后调用 `POST /api/evals/holdout/run`，结果同时追加到该工作区的 `eval-history.jsonl`；state/API 只返回聚合。

## 结果

| 口径 | 通过 | 总数 |
| --- | --- | --- |
| 总通过 | 20 | 20 |
| 可答题 | 14 | 14 |
| 正确澄清 | 6 | 6 |
| 执行错误 | 0 | — |

类别汇总全部通过：time_filter 3/3、numeric_range 2/2、string_filter 2/2、grouping 3/3、top_n 2/2、distinct_count 1/1、count 1/1、unanswerable 6/6。

聚合 manifest 在 [2026-12-17-inventory-holdout-v1.json](2026-12-17-inventory-holdout-v1.json)。

## 解释与限制

- 这是一次 20 条、单个工作区、单个模型配置的运行，不能说明泛化；没有重复测量。
- 题集由同一供应商模型在另一上下文生成。它没有向实现对话展示，但这不等同于外部第三方盲测。
- 题集是在 v3 本体已形成后生成的，因此它不是“先冻结再开发”的前瞻测试；它只证明在当前实现下没有见过这些问题时的一次汇总表现。
- 运行后没有根据这份题集改 prompt、本体或任何开发题。
- 没有测真实客户数据、延迟、成本或危险查询拦截；库存样例本身也是小型演示数据库。
