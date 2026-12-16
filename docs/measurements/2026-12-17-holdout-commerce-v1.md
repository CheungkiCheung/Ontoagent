# 首轮盲留出集

日期：2026-12-17（北京时间）。运行代码提交：`c2df5112544128e636e13cf149fd0ce38036507f`。这是一次冻结后的盲留出测量，题目没有用于改 prompt，也没有进入开发集或候选门禁。

## 题集

- 名称：`commerce-holdout-v1`，版本 1。
- 文件：`.ontoagent-private/commerce-holdout-v1.json`，在工作区的私有目录中，文件模式 600，被 `.gitignore` 排除，不进入 Git。没有把它放到工作区外，因为当前沙箱不允许写用户主目录；读取器支持任意路径。
- 24 条，其中 18 条可回答、6 条期待澄清。类别：time_filter 4、numeric_range 4、string_filter 3、grouping 2、top_n 3、count 1、distinct_count 1、unanswerable 6。
- 文件 sha256：`fa935f7f62edd5536d68f60429dc6eeae4c365f5efa5f3f6cf875289aee11edb`。
- 与公开开发集的标准化题干重合数为 0。
- 题面由另一个上下文的作者根据当前 v2 本体和 SQLite 数据库生成。作者回报了数量、类别和哈希，没有向实现对话展示题面或预期值。

这是一份对**实现调参者**隐藏的题集。作者能访问数据库、本体和公开开发题，且使用同一模型供应商。因此它不能证明模型或作者没受影响，也不能代表未见的客户分布。

## 配置

| 项 | 值 |
| --- | --- |
| 本体版本 | v2 |
| Planner | DeepSeek |
| 模型 | deepseek-v4-pro |
| 指标 grounding | strict |
| thinking | disabled |
| Prompt 版本 | deepseek-query-plan-v1 |
| 评分版本 | holdout-v1 |
| 提交 | c2df511，工作区干净 |

运行命令：

```sh
pnpm holdout:eval \
  --file=.ontoagent-private/commerce-holdout-v1.json \
  --out=docs/measurements/2026-12-17-holdout-commerce-v1.json
```

## 结果

| 口径 | 通过 | 总数 |
| --- | --- | --- |
| 总通过 | 24 | 24 |
| 可答题（结果行精确匹配） | 18 | 18 |
| 不可答题（正确澄清） | 6 | 6 |
| 执行错误 | 0 | — |

类别汇总全部通过：time_filter 4/4、numeric_range 4/4、string_filter 3/3、grouping 2/2、top_n 3/3、count 1/1、distinct_count 1/1、unanswerable 6/6。

聚合 manifest 在 [2026-12-17-holdout-commerce-v1.json](2026-12-17-holdout-commerce-v1.json)。它只包含聚合、文件哈希和运行配置，不包含题面、expected 或逐题结果。

之后又在配置了同一 holdout 的本地平台里点击了一次“运行盲留出集”，作为界面验证。结果同样是 24/24（可答题 18/18、正确澄清 6/6、执行错误 0），页面只展示汇总，控制台无错误。这次界面验证没有用于调整 prompt。

## 解释与限制

- 这是单次、24 条、单个数据集的结果，不是重复测量，也没有比较基线。它不能支持“模型在任意客户数据上 24/24”。
- 题集由同一模型供应商在另一上下文生成，不是第三方独立题库。题目也可能比真实客户问题更容易。
- 没有测危险查询拦截率、多轮、相对日期、thinking 模式、延迟或成本。这里只记录执行正确性与正确澄清。
- 题目和逐题结果没有向实现对话展示。后续如果需要修 prompt，应换新的 holdout 版本，不能拿这份题集做迭代。
