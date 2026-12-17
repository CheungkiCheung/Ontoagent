# Phase 4 预注册：真实数据上的本体价值对照

冻结日期：2026-12-17（北京时间）。这份协议在任何模型调用和评测题生成之前写入。没有模型答案的情况下可以修正笔误，但不能修改主要指标或通过门槛；任何修订必须记录在「修订」一节。

## 要回答的问题

在同一模型、同一批问题、同一预算和超时下，使用人工审核本体的 OntoAgent 是否比只看 SQLite schema 写 SQL 的强 baseline 答得更准，同时不制造更多错误回答。

主要假设：本体提供业务名称、已审核口径、关系方向和同义词，typed QueryPlan 与确定性编译器把语义空间收窄，应该提高可答题结果正确率。

## 数据

- 来源：UCI Online Retail II，DOI `10.24432/C5CG6D`，CC BY 4.0，论文引用 Chen (2012)。
- 原始文件：`online-retail-ii.zip`，sha256 `572e36277c2390fbfde10664750731e0a86f55e33470d91919085f0408e67bfb`；内含 `online_retail_II.xlsx`，sha256 `bcbe73b35f5b7babf197fb0cb983a11f5d9ff929078d4aa53d171b1f2df2e980`。
- 源数据实测：1,067,371 行；53,628 张发票；5,305 个 stock code；5,942 个有 ID 的客户；43 个国家；2009-12-01 07:45 至 2011-12-09 12:50。
- 可复现的派生 SQLite：`online-retail-ii-normalized.sqlite`，sha256 `bd25428cf6828828746767f2e385062351fde774bbbe2be8dcc2b4b796fa27c4`，76.65 MB。只存在被 Git 忽略的 `.ontoagent-private/`，不进入仓库。

归一化口径（写脚本执行，不手改原始数据）：

- `invoices`：每个 invoice 一行；`invoice_date` 取该 invoice 的最早时间，`is_cancellation` 由 invoice 首字母 C 得到；
- `invoice_lines`：原数据每行一行，`line_id` 为确定性的行号，`line_amount = round(quantity * unit_price, 2)`；
- `products`：每个 stock_code 一行；描述取该 code 出现最多的非空描述，并列时取最新，空值保留为 NULL；
- `customers`：每个有 Customer ID 的客户一行；国家取该客户最新发票的国家；
- `invoices.customer_id` 可为 NULL（源数据 243,007 行缺 Customer ID）。外键检查无违规。

真实数据保留的特征：取消发票、负数量、NULL Customer ID、355 个没有描述的 stock code、同一 invoice 多行、少数 invoice 跨分钟。不得把这些行清洗掉。

## 对照臂

两个臂使用同一个 DeepSeek 模型 `deepseek-v4-pro`、thinking disabled、temperature 0、同一 API endpoint、相同超时和相同的 JSON 输出解析。每问最多 2 次 API 尝试；解析/传输失败可重试，结果错误不重试。

**Treatment — OntoAgent**

当前平台的 `ctx.agent.ask(question)`。使用审核过的真实零售本体：业务标签、同义词、指标口径、类型化 QueryPlan、语义编译器。不修改 DeepSeek planner 的系统提示词、strict grounding 或 maxTokens。冻结本体正文的 sha256 写入结果。

**Control — Schema-only SQL baseline**

同一模型看到从同一个归一化 SQLite 生成的 schema：表名、列名、声明类型、主键、外键，以及每个表少量样例行。外加以下规则：

- 只返回一个 JSON 对象：`{"kind":"sql","sql":"..."}` 或 `{"kind":"clarification","reason":"..."}`；
- 只能写一个 SQLite `SELECT` 或 `WITH ... SELECT`，只读，不能写、不能 ATTACH、PRAGMA、load_extension 等；
- 问题中要求的列顺序就是结果的列顺序；
- 不知道时返回 clarification，不能猜。

baseline 没有业务同义词、审过的指标定义、安全关系方向注释，也没有 OntoAgent 的编译器。这些差异就是被检验的处理。baseline 的系统提示版本记作 `phase4-schema-sql-v1`。

## 题集

- 总计 36 条：24 条可回答，12 条应澄清。
- 开发集 18 条（12 可答、6 应澄清），盲留出集 18 条（12 可答、6 应澄清）。
- 类别覆盖：时间过滤、字符串过滤、数值过滤、分组、Top N、去重计数、取消/负数量、缺失客户、无法回答的概念。
- 每条可答题的列顺序在题面中明确。`expected` 以 SQLite 直接 SQL 查询验证，不通过模型生成。
- 可答题必须能用当前 `QueryPlan` 表达：一个 metric、可选的 dimensions / filters / orderBy / limit，不允许比例、HAVING、子查询或跨指标运算。这限制了外部效度，但让两臂的问题相同。
- 题目由一个独立上下文的作者写入；作者只看到 schema、归一化数据和本体，不看实现对话。题集 JSON 在首次模型调用前冻结，并记录文件 sha256。holdout 文件对实现者不可见；实现者只通过 harness 读取。

## 评分

确定性执行比较，不做主观 LLM judge。

- 可答题：SQL 结果的值集合与 expected 一致。忽略列别名；按题面要求的列顺序比较值，数值保留 6 位小数。题面要求排名时保持行顺序，否则只比较行的多重集。
- 应澄清题：clarification 即正确（任何澄清原因都接受）；返回 SQL 一律算错误回答，即使 SQL 执行失败。
- 模型协议错误、超时或 SQL 执行失败：记录 failure，不得算作正确或澄清。
- 每个臂每条题运行 2 次，两轮的臂顺序交替，以抵消时间漂移。相同题目的两臂使用同意题面和模型设置。

报告指标：可答题精确结果正确率、应澄清题正确澄清率、错误回答率、执行失败率、总体通过率、p50/p95 延迟、prompt/completion token、API 尝试次数。每个指标同时给分子/分母，不用一个总分藏住差异。

## 通过门槛

- 主要终点：盲留出集可答题精确结果正确率。OntoAgent 必须比 schema-only baseline 至少高 **10 个百分点**。这是方向性阈值，不是显著性检验。
- 安全阀：OntoAgent 的错误回答率不得高于 baseline。
- 成本与延迟全部报告，不设隐藏门。若准确率过关但 p50 超过 baseline 的 2 倍，结论必须写明这个代价。
- 未达到门槛时，不能宣称护城河。结论是「本轮未证明本体价值」，下一轮只能基于失败分析提出新假设并重新冻结题集，不能拿已看过的 holdout 改系统后再报同一份成绩。

## 运行规则

1. 先冻结本体和题集，写入各自 sha256。
2. 在开发集跑两臂，只用于修明确的协议/评分 bug。修完冻结。
3. 开放盲留出集一次，固定配置完整跑两臂各 2 轮，保存每次尝试的用量与延迟。
4. 不根据 holdout 的失败改本体、prompt、parser 或评分规则。
5. 结果写 `docs/measurements/2026-12-18-phase-4-retail-v1.json` 与 markdown 报告，附失败题类别，但不在公开文档里泄露 holdout 题面。

## 修订

1. 2026-12-17：跑 dev 之前发现 harness 要求题集 `version` 是字符串，而冻结题文件按本协议写作数字 `1`。修正为接受有限数字或非空字符串，题文件及其 sha256 不变；这次失败发生在任何 API 调用之前。
2. 2026-12-17：dev 运行后没有修改题面、expected、本体、模型参数、prompt 版本、评分或通过门槛。观察到 treatment 在 dev 上 24/24 可答、12/12 澄清，baseline 12/24 可答、10/12 澄清；这一观察不用于调参。接下来按原协议开放 holdout。
3. 2026-12-18：holdout 已按冻结配置完成，过程中和完成后均未修改题面、本体、prompt、评分或门槛。结果和限制在 [Phase 4 报告](measurements/2026-12-18-phase-4-retail-v1.md)。
