# `paseo-multi-repo` 服务动态增删、代理自动编排与单仓升级多仓文档索引

> 需求号：`MRS-001` ｜ 视角：单仓单插件（Client UI + Plugin Server RPC + Agent Tools）｜ 模板基线：`v2.0` ｜ 当前状态：Approved（Gate 1–4 全部放行，`05-tickets.md` `v1.1` 就绪，等待 P0 合入 `CreateSessionModal` 后启动 `T1`）

本文档集用于驱动 `/Users/didi/paseo-plugins/paseo-multi-repo` 工作区服务生命周期演进，解决三大核心场景：
1. **多仓库工作区手动增删服务**：补齐前端移除服务交互、局部状态清理与 Git/活跃进程安全护栏，以及服务端同 `repoRoot` 去重；
2. **代理（Lead Agent）自动增删服务**：仅向 Lead 注入项目发现、挂载与安全卸载工具，支持基于需求范围动态扩容与缩容且不中断当前回合；
3. **单仓库工作区演进为多仓库工作区**：新建隔离 worktree 单仓默认走 1-repo 容器支持原地扩容；存量原生单仓支持新建多仓升级并可选自包含跨工作区上下文 Handoff。

## 阅读路径与门禁状态

| 阶段 | 文档 | 核心职责 | 版本 / 状态 | 完成与门禁判据 |
| --- | --- | --- | --- | --- |
| 业务对齐 | [01 · 产品需求文档](01-prd.md) | 业务痛点、Q1–Q10 锁定决策、术语表、业务旅程与状态图、REQ 与可判定 AC | `v1.1` / `Approved`（`b7f1084e`） | Gate 1：已通过（用户确认 Q1–Q10 + `qa` 审阅闭环 + 首轮独立 CR `Approved`，报告 `/tmp/opencode/mrs001-docs-cr-v1.1.md`） |
| 影响识别 | [02 · 影响范围与风险分析](02-impact-analysis.md) | 现状源码与 SDK U1–U5 证据、文件影响面、并行改动冲突与 FMEA 风险分析 | `v1.2` / `Approved`（`afe7d2b4`） | Gate 2：已通过（独立增量 CR `Approved`，审批指纹 `afe7d2b4`，报告 `/tmp/opencode/mrs001-docs-cr-v1.2.md`） |
| 技术设计 | [03 · 技术方案与服务契约](03-tech-spec.md) | RPC/Subscription/Agent Tool 契约、安全检测算法、1-repo 容器与跨工作区 Handoff | `v1.3` / `Approved`（`f1967ae0`） | Gate 3：已通过（独立定向只读复核 `Approved`，P1-03 顶层冲突校验已闭环，审批指纹 `f1967ae0`，报告 `/tmp/opencode/mrs001-docs-cr-v1.3.md`） |
| 独立测试设计 | [04 · 独立测试方案与用例设计](04-test-plan.md) | 独立 QA 用例矩阵、单测与真浏览器 E2E 方案、DATA/MOCK 与清理 | `v1.2` / `Approved`（`b92b3521`） | Gate 4：已通过（独立增量 CR `Approved`，设计审批指纹 `b92b3521`，所有用例执行态仍为 `未执行`，报告 `/tmp/opencode/mrs001-docs-cr-v1.2.md`） |
| 工单拆解 | [05 · 实施工单索引](05-tickets.md) | 四门禁通过后的垂直切片工单（`P0` + `T1–T5`）、依赖拓扑、`MRP2-001` 衔接约束与 25 TC 覆盖对账 | `v1.1` / 就绪 | 编码准入前置已就绪（按用户方案 B 暂缓 `T1`，待本地 `CreateSessionModal` 合入 `origin/main` 后建独立 worktree 启动） |

## 共用元数据、状态与追溯口径

- **状态枚举**：仅使用 `Draft` / `InReview` / `ChangesRequested` / `Approved`；执行记录另记 `未执行 / 通过 / 失败 / 阻塞`。
- **追溯命名空间**：统一采用 `REQ-MRS001-*`、`AC-MRS001-*`、`IMP-MRS001-*`、`RISK-MRS001-*`、`CONTRACT-MRS001-*`、`DEC-MRS001-*`、`TC-MRS001-*`、`DATA-MRS001-*`、`MOCK-MRS001-*`、`EVID-MRS001-*`。
- **证据分级**：区分 `静态核查`、`实跑观测` 与 `未验证`。

```mermaid
flowchart LR
    R["01 需求 REQ-MRS001 与 AC-MRS001"] --> I["02 影响 IMP-MRS001 与 RISK-MRS001"]
    I --> C["03 契约 CONTRACT-MRS001 与 DEC-MRS001"]
    C --> T["04 测试用例 TC-MRS001"]
    R --> T
    T --> E["05 工单实施与验证证据 EVID-MRS001"]
```

## 评审记录汇总

| 文档 | 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `README.md` + `01-prd.md` | `v1.0` | `MRS-001` / `main` | `led`（`easy` 起草，`fe` 校准） | 待 `qa` 可测性审阅与独立 CR 评审 | `2026-11-30` | `Draft` | 依据用户 Q1–Q10 与 U1–U5 实证完成 3 处精准校准 | 待审批 |
| `02-impact-analysis.md` | `v1.0` | `01-prd.md` `v1.0` / `main@2872701` | `fe`（基于只读取证报告起草） | 待 `qa` 风险审阅与独立 CR 评审 | `2026-11-30` | `Draft` | 完整收敛 U1–U5 证据、`IMP-MRS001-01..16` 与 `RISK-MRS001-01..08` | 待审批 |
| `03-tech-spec.md` | `v1.0` | `01/02` `v1.0` / `main@2872701` | `fe`（起草），`led`（待核验） | 待 `qa` 可测性审阅与独立 CR 评审 | `2026-11-30` | `Draft` | 冻结 RPC/Tool 契约、核心算法、1-repo 适配与 Handoff 解耦设计 | 待审批 |
| `01/02/03` QA 审阅输入 | `v1.0` 审阅 | `01–03` `v1.0` / `main@2872701` | `qa-codex-sol` | `qa-codex-sol`（独立 QA，非 01–03 起草人） | `2026-11-30` | `ChangesRequested` | 产出 `/tmp/opencode/mrs001-qa-input.md`：提出 B1（升级预检/提交双权威）、B2（UI 确认与终端已验证分离+`.strict()` 拒 `force`）、B3（Handoff 归属与持久化幂等）及建议项 | 对应 `v1.0` |
| `README.md` + `01/02/03` | `v1.1` | `MRS-001` / `main@2872701` | `fe`（按 QA 审阅意见收口） | `qa-codex-sol` 可测性审阅已闭环，待独立只读 CR 评审 | `2026-11-30` | `InReview` | 闭环 B1（新增 `CONTRACT-MRS001-07` `preUpgradeCheckRpc` + `expectedHeadSha` 锁内复验 + 术语/AC 澄清）、B2（拆分 `terminalCheckVerified`/`canDetachClean`/`canDetachWithTerminalWarning`/`canForceDetach` + `.strict()` Schema + `[ACTIVE_AGENT_CHECK_UNAVAILABLE]` + 统一终端子目录口径）、B3（`upgradedFrom.handoff` 持久化幂等 + `[UPGRADE_SOURCE_MISMATCH]` + 精确 `thinkingOptionId` 降级）及通知 nonce、回滚限制与 NFR 口径微调；挂入 `04-test-plan.md` (`v1.0` Draft) | `01:b7f1084e` / `02:1716ac1c` / `03:564cbae0` / `README:e82d96d5` |
| `01/02/03/04` + `README.md` 首轮独立 CR | `v1.1` 评审 | `01–04` `v1.1` / `main@2872701` | 独立只读 CR（非起草人/非 QA） | 独立只读 CR | `2026-11-30` | Gate 1 `Approved`；Gate 2/3/4 `ChangesRequested` | 产出 `/tmp/opencode/mrs001-docs-cr-v1.1.md`：批准 `01-prd.md`（`b7f1084e`）；提出 5 项 P1（P1-01 独立核验领先 `baseBranch` 提交、P1-02 取消 `agents.list` `statuses` 预筛、P1-03 Handoff 首次与重试严格正向源绑定、P1-04 人工删除终端告警确认语义、P1-05 冻结强删先双写后移 worktree 失败补偿序）及 1 项 P2（`README.md` 同步 `04` 版本状态） | `01:b7f1084e` (`Approved`) / `02:1716ac1c` / `03:564cbae0` / `04:b7b13469` / `README:e82d96d5` |
| `README.md` + `02/03/04` | `v1.2` | `01-prd.md` `v1.1`（`Approved` · `b7f1084e`） / `main@2872701` | `fe`（`02`/`03`/`README`）、`qa-codex-sol`（`04` 同步修订） | 待独立增量 CR 复核 | `2026-11-30` | `InReview` | 关闭首轮 CR 全部 P1-01..05 与 P2（`02`/`03`/`README` 与 `04-test-plan.md` `v1.2` 逐字对齐），Gate 2/3/4 保持 `InReview` 待独立增量 CR 核验放行 | 待独立增量 CR 审批 |
| `02/03/04` + `README.md` 独立增量 CR | `v1.2` 评审 | `01-prd.md` `v1.1`（`b7f1084e`） / `main@2872701` | 独立增量 CR（`reviewer-codex-astra`）+ `led` 核验 | `reviewer-codex-astra`（独立只读 CR）+ `led` | `2026-11-30` | Gate 2/4 `Approved`；Gate 3 `ChangesRequested` | Gate 2（`afe7d2b4`）与 Gate 4（`b92b3521`）`Approved`、P1-01/02/04/05/P2 `Closed`，仅 Gate 3（`433efc7b`）因 P1-03 顶层校验留 `ChangesRequested`（报告：`/tmp/opencode/mrs001-docs-cr-v1.2.md`） | `02:afe7d2b4` (`Approved`) / `03:433efc7b` (`ChangesRequested`) / `04:b92b3521` (`Approved`) |
| `03-tech-spec.md` 独立定向只读复核 | `v1.3` 评审 | `01` `v1.1` / `02` `v1.2` / `04` `v1.2` / `main@2872701` | 独立定向只读复核（`reviewer-codex-astra`）+ `led` 核验 | `reviewer-codex-astra`（独立只读 CR）+ `led` | `2026-11-30` | `Approved` | P1-03 顶层冲突校验已闭环（报告：`/tmp/opencode/mrs001-docs-cr-v1.3.md`） | `03:f1967ae0` (`Approved`) |

## 官方参考与适配索引（S01–S14，核查基线 2026-11-10）

| 编号 | 官方一手来源 | 核实的版本/年份 | 本需求适配章节与边界 |
| --- | --- | --- | --- |
| S01 | [ISO 29148](https://www.iso.org/standard/72089.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/64315)；[IEEE 同标准条目](https://standards.ieee.org/ieee/29148/6937/) | ISO/IEC/IEEE 29148:2018，第 2 版 | 01 需求来源、业务规则、可验证 AC、NFR 与追溯 |
| S02 | [ISO 29119-3](https://www.iso.org/standard/79429.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71834) | ISO/IEC/IEEE 29119-3:2021，第 2 版 | 04 测试计划、用例与数据/环境分离设计 |
| S03 | [ISO 29119-2](https://www.iso.org/standard/79428.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71833) | ISO/IEC/IEEE 29119-2:2021，第 2 版 | 04 测试执行与完成判据 |
| S04 | [IEC 60812](https://webstore.iec.ch/en/publication/26359) | IEC 60812:2018，第 3.0 版 | 02 失效模式、根因、影响与控制分析 |
| S05 | [C4 diagrams](https://c4model.com/diagrams) | 官方滚动文档（2026-11-10 快照） | 03 插件 Client/Server 组件近似架构视图 |
| S06 | [arc42 overview](https://arc42.org/overview) | 官方滚动概览（2026-11-10 快照） | 03 构建块、运行时、关键决策与质量风险组织 |
| S07 | [OpenAPI Specification](https://spec.openapis.org/oas/v3.1.1.html) | OAS 3.1.1（2024-10-24） | N/A：本插件采用 Paseo `defineRpc` + Zod Schema 与 `defineAgentTool`，不对外提供独立 HTTP OpenAPI |
| S08 | [Playwright mock](https://playwright.dev/docs/mock)；[BrowserContext.route](https://playwright.dev/docs/api/class-browsercontext#browser-context-route) | 官方滚动 API 文档 | 04 真实浏览器 E2E 验收与 isolated daemon 隔离验证 |
| S09 | [WireMock faults](https://wiremock.org/docs/simulating-faults/)；[matching](https://wiremock.org/docs/request-matching/) | 官方 OSS 滚动文档 | N/A：Node.js/TypeScript 插件，无 WireMock 桩 |
| S10 | [WireMock verifying](https://wiremock.org/docs/verifying/)；[stubbing/removing](https://wiremock.org/docs/stubbing/#removing-stubs) | 官方 OSS 滚动文档 | N/A：同 S09 |
| S11 | [Spring 6.2 Bean Overriding](https://docs.spring.io/spring-framework/reference/6.2/testing/testcontext-framework/bean-overriding.html) | Spring 6.2 | N/A：非 Spring/JVM 工程 |
| S12 | [Testcontainers for Java](https://java.testcontainers.org/features/creating_container/) | 官方滚动文档 | N/A：无容器依赖 |
| S13 | [Java SE 25 Networking Properties](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/net/doc-files/net-properties.html) | Java SE/JDK 25 | N/A：非 JVM 工程 |
| S14 | [Node CLI --import](https://nodejs.org/api/cli.html#--importmodule) | Node 官方滚动文档 | 03/04 单测入口沿用 `node --import tsx --test tests/*.test.ts` |
