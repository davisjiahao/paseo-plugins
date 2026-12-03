# MRA-002 规范索引与官方来源说明：`paseo-multi-repo` 空多仓工作区会话规划与侧栏状态徽标

本目录维护单插件需求 **`MRA-002`**（承接并升级前序 `MRA-001`）的四份强制前置规范文档，遵循 [共用原则](/Users/didi/AGENTS.md) 与 [开发工作流手册](/Users/didi/.agents/workflow/dev-workflow.md)（§2.1–§2.4）。当前索引版本：`v1.15`。

## 1. 需求目录清单与实时状态

- **归属插件 / 实际工作区**：`/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo`
- **隔离分支 / 代码基线**：`feat/mra002-workspace-session-planning`（基线 `main@397fe0c2967859b3940b0903b02be72375447583`）
- **命名空间裁剪说明**：单仓单插件需求，`REQ/AC/NFR/IMP/RISK/CONTRACT/DEC/TC` 采用 `{{TYPE}}-MRA002-{{NN}}`（服务固定为 `paseo-multi-repo`）。

| 文档 | 作用 | 当前版本 | 当前状态 | 关联门禁 | 说明 |
| --- | --- | --- | --- | --- | --- |
| [01-prd.md](01-prd.md) | 业务需求、规则、状态机、异常与 AC | `v1.8` | `Approved` | `Gate 1` | **Gate 1 已 PASS**（复核报告 `/tmp/opencode/mra002-gate3-v19-verdict.md` 正式放行并锁定 SHA-256 `ced69b0c2c6f52cb6b70f0ca437540c47eecb07b8fc82a931625286267d60274` 原封不动） |
| [02-impact-analysis.md](02-impact-analysis.md) | 现状影响证据、依赖拓扑、未知项与 FMEA 风险 | `v1.5` | `Approved` | `Gate 2` | **Gate 2 已 PASS**（复核报告 `/tmp/opencode/mra002-gate2-3-final-verdict.md` 放行并锁定 SHA-256 `4a19915af28a24226e8e0a5c969b6288ca8fa3fb46731bb1796a76aa779d35e2` 原封不动） |
| [03-tech-spec.md](03-tech-spec.md) | 架构、契约、事务与发布回滚方案 | `v1.11` | `Approved` | `Gate 3` | **Gate 3 已 PASS**（复核报告 `/tmp/opencode/mra002-gate3-v111-verdict.md` 正式放行并锁定 SHA-256 `dc38d8e0c655a013a347b3289d43fca018ecbc101c33daabad7fbaf1bbcf6d39` 原封不动） |
| [04-test-plan.md](04-test-plan.md) | 独立 QA 测试方案、DATA/MOCK 与可复跑策略 | `v1.3` | `InReview` | `Gate 4` | 由独立 `qa` 维护（当前正文版本 `v1.3`，对齐前序版本）；Gate 1–3 已全数 PASS，现由独立 `qa` 对齐 `01 v1.8` / `02 v1.5` / `03 v1.11` 升版后送独立 CR |

## 2. 状态枚举与门禁规则

四份文档状态严格使用：`Draft` / `InReview` / `ChangesRequested` / `Approved`（设计状态与后续测试执行结果 `未执行 / 通过 / 失败 / 阻塞` 分离）。审批绑定文档版本与正文 SHA-256 指纹（Gate 3 PASS 裁决 `/tmp/opencode/mra002-gate3-v111-verdict.md`，`v1.11` 核验单 `/tmp/opencode/mra002-gate3-v111.md`，前序报告 `/tmp/opencode/mra002-gate3-v110-verdict.md`、`/tmp/opencode/mra002-gate3-v110.md`、`/tmp/opencode/mra002-gate3-v19-verdict.md`、`/tmp/opencode/mra002-gate3-v19.md`、 `/tmp/opencode/mra002-gate3-v18-verdict.md`、`/tmp/opencode/mra002-gate3-v18.md`、`/tmp/opencode/mra002-gate3-v17-verdict.md`、`/tmp/opencode/mra002-gate3-v17.md`、`/tmp/opencode/mra002-gate3-v16-verdict.md`、`/tmp/opencode/mra002-gate3-v16.md`、`/tmp/opencode/mra002-gate3-pass-verdict.md`、`/tmp/opencode/mra002-gate3-final5.md`、`/tmp/opencode/mra002-docs-final-7.md`、`/tmp/opencode/mra002-docs-final-surgery.md`、`/tmp/opencode/mra002-docs-r2-closure.md` 与 `/tmp/opencode/mra002-docs-closure-report.md`，不内嵌自校验）。

| 门禁 | 主责与输入 | 判定与权限边界 |
| --- | --- | --- |
| Gate 1 | `led` 主导 `01-prd.md`；`easy`/`fe` 提供现状；独立 `cr` 只读评审 | 用户确认业务含义、范围、C-1 `@2x` 高保真对比图与 `D1-A/D2-A/D3-A` SDK 取舍 |
| Gate 2 | `fe` 提供现状基线证据，独立 `cr` 只读评审，`led` 核验 | 评审当前基线影响识别、未知项与风险处置；阻碍设计的未知项须先解决 |
| Gate 3 | `led` + `fe` 完成技术契约与事务恢复设计，独立 `cr` 评审，`led` 核验 | 新增公共契约或不可逆取舍交用户决策 |
| Gate 4 | 独立 `qa` 编写/对齐 `04-test-plan.md`，独立 `cr` 只读复核，`led` 核验 | 覆盖全部 AC/NFR/RISK/CONTRACT，DATA/MOCK 可复跑 |

## 3. 可追溯 ID 与证据口径

追溯链：`REQ/NFR/AC (01) → IMP/RISK (02) → CONTRACT/DEC (03) → TC/DATA/MOCK (04) → EVID (执行记录)`。

- 证据标为 `静态核查 / 实跑观测 / 未验证`，并标明版本；静态源码或 Mock 命中不升级为真实提供方通过。
- 运行期断言须绑定同一实体 ID（`workspaceId`、`agentId`、`planVersion`、`txnId`、`txnEpoch`、`clientRequestId`、`clientActionId`），核验动作、状态、徽标、面板与导航目标的一致性；合法拒绝负例须显式断言未生成预期外实体。

## 4. 官方参考与适配（继承自规范模板 v2.0）

下列公开一手来源均于 **2026-11-10** 核查，仅作团队规范参考与裁剪适配，不宣称全面符合任一标准全文。

| 编号 | 官方一手来源 | 核实的版本/年份 | 适配章节与边界 |
| --- | --- | --- | --- |
| S01 | [ISO 29148](https://www.iso.org/standard/72089.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/64315)；[IEEE 同标准条目](https://standards.ieee.org/ieee/29148/6937/) | ISO/IEC/IEEE 29148:2018，第 2 版，2018-11 | 01 需求来源、业务规则、可验证 AC、NFR 与追溯 |
| S02 | [ISO 29119-3](https://www.iso.org/standard/79429.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71834) | ISO/IEC/IEEE 29119-3:2021，第 2 版，2021-10 | 04 测试计划、设计、用例、数据与执行记录分离 |
| S03 | [ISO 29119-2](https://www.iso.org/standard/79428.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71833) | ISO/IEC/IEEE 29119-2:2021，第 2 版，2021-10 | 04 计划、准备、执行与完成判据 |
| S04 | [IEC 60812](https://webstore.iec.ch/en/publication/26359) | IEC 60812:2018，第 3.0 版，2018-08-10 | 02 失效模式、原因、影响、控制与残余风险 |
| S05 | [C4 diagrams](https://c4model.com/diagrams) | 官方滚动文档，核查快照 2026-11-10 | 03 近似上下文/容器/组件视图 |
| S06 | [arc42 overview](https://arc42.org/overview) | 官方滚动概览，核查快照 2026-11-10 | 03 架构构建块、运行时、决策与风险组织 |
| S07 | [OpenAPI Specification](https://spec.openapis.org/oas/v3.1.1.html) | OAS 3.1.1，2024-10-24 | 03 RPC/Schema 契约与安全约束参考 |
| S08 | [Playwright mock](https://playwright.dev/docs/mock)；[BrowserContext.route](https://playwright.dev/docs/api/class-browsercontext#browser-context-route) | 官方滚动文档，核查 2026-11-10 | 04 浏览器网络拦截、命中验证与真实网络对照 |
| S09 | [WireMock faults](https://wiremock.org/docs/simulating-faults/)；[matching](https://wiremock.org/docs/request-matching/) | 官方 OSS 滚动文档，核查 2026-11-10 | 04 故障/超时桩边界参考 |
| S10 | [WireMock verifying](https://wiremock.org/docs/verifying/)；[stubbing/removing](https://wiremock.org/docs/stubbing/#removing-stubs) | 官方 OSS 滚动文档，核查 2026-11-10 | 04 桩调用校验与清理隔离 |
| S11 | [Spring 6.2 Bean Overriding in Tests](https://docs.spring.io/spring-framework/reference/6.2/testing/testcontext-framework/bean-overriding.html) | 6.2（v6.2.19），核查 2026-11-10 | 仅保留索引（本单仓 TS 插件不适用） |
| S12 | [Testcontainers for Java](https://java.testcontainers.org/features/creating_container/) | 官方滚动文档，核查 2026-11-10 | 仅保留索引（本单仓 TS 插件不适用） |
| S13 | [Java SE 25 Networking Properties](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/net/doc-files/net-properties.html) | Java SE 25，核查 2026-11-10 | 仅保留索引（本单仓 TS 插件不适用） |
| S14 | [Node CLI --import](https://nodejs.org/api/cli.html#--importmodule) | Node v26.13.0，核查 2026-11-10 | 04 Node/TS 测试加载与隔离边界 |
