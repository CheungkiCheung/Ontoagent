# 证据包格式 v1

证据包是一份 `application/json` 文件，用来把一个工作区当前可审计的知识资产交给另一个人复核。它由运行中的平台 `GET /api/evidence` 生成；设置页有对应的「导出当前工作区证据包」按钮。

## 怎么导出和校验

```sh
# 从正在运行的平台导出当前工作区（需与服务使用同一个环境）
pnpm evidence:export --out=/tmp/ontoagent-evidence.json

# 离线重算并检查
pnpm evidence:verify --file=/tmp/ontoagent-evidence.json
pnpm evidence:verify --file=/tmp/ontoagent-evidence.json --json
```

`evidence:verify` 不需要服务器、API key 或数据库；只读文件。失败时退出码为 1。

## 包里有什么

| 字段 | 内容 |
| --- | --- |
| `format` / `version` | `ontoagent-evidence-bundle`、1 |
| `generatedAt`、`code` | 导出时间；git 提交与是否有已跟踪文件改动（拿不到 git 时为 null） |
| `planner` | 当前 planner 标签、模型、grounding、thinking、prompt 版本 |
| `workspace` | 工作区 id、名称和来源文件名 |
| `source` | 已认证结构指纹及 shape、当前 shape、`schemaHealth`（状态、漂移表、兼容性 issues） |
| `ontology` | 所有本体版本的正文、版本元数据和每个版本的 sha256 |
| `dev` | 开发题的全部问题与预期，以及 `stableStringify` 后的 sha256 |
| `holdout` | **只有**名称、版本、题数、哈希；如果有运行记录，也只是聚合 summary |
| `evalHistory` | 所有显式开发集/盲留出集运行记录（盲留出集条目没有 report） |
| `candidates`、`failures`、`ledger` | 候选、失败记录和只追加 ledger 的完整副本 |
| `integrity` | 本体版本、开发题、评测历史、账本的摘要，以及包摘要 |
| `limits` | `holdoutQuestionsIncluded: false` |

**不会包含**：盲留出集 `cases`、题面、预期行、逐题 outcome 或 `report`。开发题本来就是可见的，包含完整题面。

## 校验器检查什么

- 包格式与版本；
- 每个本体版本正文的 digest、活动版本存在、版本列表摘要；
- 开发题摘要、评测历史摘要、账本摘要；
- 已认证/当前源结构形状指纹，以及漂移表列表、本体兼容性 issues、`recertifiable` 与认证状态是否能由形状重算；
- 盲留出集对象没有题面/预期/逐题字段，其历史没有 report，哈希与最后一次运行一致；
- 去掉 `integrity.bundleDigest` 后，用 canonical JSON 重算的整体摘要。

包摘要和内容哈希只证明**文件内容一致且没被意外改动**，不是数字签名：能重算哈希的人也可以改内容并重算，不能证明是谁发布或持有私有签名密钥。

盲留出集的 sha256 是一个承诺值；校验器没有原始题面文件，所以不能重新计算它，只能检查它与元数据和运行记录一致。要完全验证该承诺，需要之后另行提供原文件给可信第三方。

## 设计边界

- 导出不代表认证：若导出时 `source.health.status` 为 `drifted`，包里会如实记录漂移与兼容性 issues，校验仍可成功但不会再声称当前源已认证。
- 没有加密或脱敏。包内含开发题、失败问题与工作区名称，分享前要按自己的数据政策审查。
- 所有哈希基于 `src/engine/digest.ts` 的 `stableStringify`（对象键排序、数组保持顺序）。
