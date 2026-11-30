# `session-dock` 升级需求文档索引与规范基准

> 需求号：`SD-001` ｜ 视角：单仓主设计（含 1 项跨仓外置守护脚本协同）｜ 模板基线：`v2.0` ｜ 当前状态：`InReview`（`v1.3` 子 Agent 监工扩展）

本文档集用于驱动 `/Users/didi/paseo-plugins/subagent-dock` 升级并重命名为 `/Users/didi/paseo-plugins/session-dock`（统一会话状态坞：单卡片零叠层，融合主会话及直属子 Agent 零 Token 规则监工、服务端小模型进度摘要、手动/自动 Steer 纠偏与子 Agent 列表）。核心 7 项产品与技术决策已由用户拍板锁定，当前 `v1.3` 基于用户拍板将 HUD 规则监工、小模型进度摘要与手动 Steer 扩展至合格直属子 Agent（自动 Steer 与 Dock/胶囊渲染仍仅限顶层主会话），同步更新 `01`、`03`、`04` 及索引版本号。

## 阅读路径与门禁状态

| 阶段 | 文档 | 核心职责 | 版本 / 状态 | 完成与门禁判据 |
| --- | --- | --- | --- | --- |
| 业务对齐 | [01 · 产品需求文档](01-prd.md) | 业务目标、7 项锁定决策、规则与折叠状态机、量化 NFR、AC（含 `REQ/AC-SD001-08`） | `v1.3` / `InReview` | Gate 1：`v1.3` 同步子 Agent 监工、摘要与手动 Steer 范围 |
| 影响识别 | [02 · 影响范围与风险分析](02-impact-analysis.md) | 基线证据、重命名迁移、跨仓 `PASEO_HOME` 适配、FMEA | `v1.2` / `Approved` | Gate 2：已闭合 `P1-02` 已投递未回写重载分支与 `P1-05` 环境变量/失败安全交接顺序，已放行 |
| 技术设计 | [03 · 技术方案与服务契约](03-tech-spec.md) | 单卡片 DOM、子 Agent 订阅槽、`subagentSummaries`、手动 Steer 准入、UI 汇总与已知限制 | `v1.3` / `InReview` | Gate 3：`v1.3` 补充子 Agent 监控/摘要/手动 Steer 契约与已知限制 |
| 独立测试设计 | [04 · 独立测试方案与用例设计](04-test-plan.md) | 测试策略、TC（含 `TC-SD001-20..22` 与阶段 A 服务端用例）、Mock/DATA、E2E 隔离 | `v1.3` / `InReview` | Gate 4：`v1.3` 新增子 Agent 客户端与服务端用例 |

## 共用元数据、状态与评审口径

- **状态枚举**：仅使用 `Draft` / `InReview` / `ChangesRequested` / `Approved`；当前 `README.md` 与 `01–04` 均已 `Approved`（Gate 1–4 放行，拆票见 [05 拆票索引](05-tickets.md)）。
- **追溯命名空间**：统一采用 `REQ-SD001-*`、`AC-SD001-*`、`IMP-SD001-*`、`RISK-SD001-*`、`CONTRACT-SD001-*`、`DEC-SD001-*`、`EVID-SD001-*`。
- **证据分级**：区分 `静态核查`（源码/SDK 类型签名/配置静态扫描）、`实跑观测`（本机 CLI 与现有状态文件实测）与 `未验证`（新代码尚待实现与实跑）。

```mermaid
flowchart LR
    R["需求 REQ-SD001 与 AC-SD001 (v1.2)"] --> I["影响 IMP-SD001 与 RISK-SD001 (v1.2)"]
    I --> C["契约 CONTRACT-SD001 与 DEC-SD001 (v1.2)"]
    C --> T["04 测试用例 TC (v1.2, Approved)"]
    R --> T
    T --> E["实施与独立验证证据 EVID"]
```

## 评审记录（汇总占位，分文档保留各自评审表）

| 文档 | 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `01-prd.md` | `v1.0` | `SD-001` / `e4a2778` | `fe`（起草） | `reviewer-codex-sol`（独立只读 CR） | `2026-11-29` | `ChangesRequested` | [CR 报告](/tmp/opencode/session-dock-docs-cr.md) 提出 `P1-01`、`P1-02`、`P1-06`、`P1-07`、`P2` | 未审批（已超期被 `v1.1` 替代） |
| `02-impact-analysis.md` | `v1.0` | `01 v1.0` / `e4a2778` | `fe`（起草） | `reviewer-codex-sol`（独立只读 CR） | `2026-11-29` | `ChangesRequested` | [CR 报告](/tmp/opencode/session-dock-docs-cr.md) 提出 `P1-02`、`P1-05`、`P1-06`、`P2` | 未审批（已超期被 `v1.1` 替代） |
| `03-tech-spec.md` | `v1.0` | `01/02 v1.0` / `e4a2778` | `fe`（起草） | `reviewer-codex-sol`（独立只读 CR） | `2026-11-29` | `ChangesRequested` | [CR 报告](/tmp/opencode/session-dock-docs-cr.md) 提出 `P1-01..P1-07`、`P2` | 未审批（已超期被 `v1.1` 替代） |
| `04-test-plan.md` | `v1.0` | `01–03 v1.0` / `e4a2778` | `qa`（独立起草） | `reviewer-codex-sol`（独立只读 CR） | `2026-11-29` | `ChangesRequested` | [CR 报告](/tmp/opencode/session-dock-docs-cr.md) 提出 `P1-01..P1-08`（待 QA 另行同步） | 未审批 |
| `01-prd.md` | `v1.1` | `SD-001` / `e4a2778` | `fe`（修订） | `reviewer-codex-sol`（独立只读 CR） | `2026-11-29` | `ChangesRequested` | [增量 CR 报告](/tmp/opencode/session-dock-docs-cr-v1.1.md) 提出 `P1-01`、`P1-03` | 未审批（被 `v1.2` 替代） |
| `02-impact-analysis.md` | `v1.1` | `01 v1.1` / `e4a2778` | `fe`（修订） | `reviewer-codex-sol`（独立只读 CR） | `2026-11-29` | `ChangesRequested` | [增量 CR 报告](/tmp/opencode/session-dock-docs-cr-v1.1.md) 提出 `P1-02`、`P1-05` | 未审批（被 `v1.2` 替代） |
| `03-tech-spec.md` | `v1.1` | `01/02 v1.1` / `e4a2778` | `fe`（修订） | `reviewer-codex-sol`（独立只读 CR） | `2026-11-29` | `ChangesRequested` | [增量 CR 报告](/tmp/opencode/session-dock-docs-cr-v1.1.md) 提出 `P1-01..P1-05`、`P1-07` | 未审批（被 `v1.2` 替代） |
| `README.md` + `01–04` | `v1.2` | `SD-001` / `e4a2778` | `fe` / `qa` | `led (主控核验，基于 reviewer-codex-sol 首轮+v1.1 增量复审报告逐条关闭 P1-01..P1-08)` | `2026-11-29` | `Approved` | `P1-01..P1-08` 逐条闭合，Gate 1–4 放行 | `2f867e7125e6ba7e49cbe2cd1c3f181d3110749c4d0662215ec5af4ee7e5fd6d` |
| `README.md` + `01,03,04` | `v1.3` | `SD-001` / `e4a2778` | `rd` | 待主控核验 | `2026-11-30` | `InReview` | 同步子 Agent HUD 监工、`subagentSummaries`、手动 Steer 准入与 UI 汇总（`REQ/AC-SD001-08`、`TC-SD001-20..22`） | 待核验 |

## 官方参考与适配索引（S01–S14，核查基线 2026-11-10）

保留团队前置文档模板标准来源索引，仅启用与本需求相关的标准条目，其余标记不适用范围：

| 编号 | 官方一手来源 | 核实的版本/年份 | 本需求适配章节与边界 |
| --- | --- | --- | --- |
| S01 | [ISO 29148](https://www.iso.org/standard/72089.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/64315)；[IEEE 同标准条目](https://standards.ieee.org/ieee/29148/6937/) | ISO/IEC/IEEE 29148:2018，第 2 版 | 01 需求来源、业务规则、可验证 AC、量化 NFR 与追溯 |
| S02 | [ISO 29119-3](https://www.iso.org/standard/79429.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71834) | ISO/IEC/IEEE 29119-3:2021，第 2 版 | 已适配至独立 QA `04-test-plan.md` |
| S03 | [ISO 29119-2](https://www.iso.org/standard/79428.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71833) | ISO/IEC/IEEE 29119-2:2021，第 2 版 | 预留给后续 QA 测试执行与完成判据 |
| S04 | [IEC 60812](https://webstore.iec.ch/en/publication/26359) | IEC 60812:2018，第 3.0 版 | 02 失效模式、触发机制、控制与残余风险分析（定性优先） |
| S05 | [C4 diagrams](https://c4model.com/diagrams) | 官方滚动文档（2026-11-10 快照） | 03 系统上下文、容器与组件近似视图（按单插件边界裁剪） |
| S06 | [arc42 overview](https://arc42.org/overview) | 官方滚动概览（2026-11-10 快照） | 03 构建块、运行时、决策、质量与风险组织方式 |
| S07 | [OpenAPI Specification](https://spec.openapis.org/oas/v3.1.1.html) | OAS 3.1.1（2024-10-24） | N/A：本插件对外无独立 HTTP API，采用 Paseo `PluginRpcContract` + Zod Schema |
| S08 | [Playwright mock](https://playwright.dev/docs/mock)；[BrowserContext.route](https://playwright.dev/docs/api/class-browsercontext#browser-context-route) | 官方滚动 API 文档 | 已适配至 `04-test-plan.md` 真浏览器 E2E 验收 |
| S09 | [WireMock faults](https://wiremock.org/docs/simulating-faults/)；[matching](https://wiremock.org/docs/request-matching/) | 官方 OSS 滚动文档 | N/A：本需求无 Java/HTTP WireMock 桩依赖 |
| S10 | [WireMock verifying](https://wiremock.org/docs/verifying/)；[stubbing/removing](https://wiremock.org/docs/stubbing/#removing-stubs) | 官方 OSS 滚动文档 | N/A：同 S09 |
| S11 | [Spring 6.2 Bean Overriding](https://docs.spring.io/spring-framework/reference/6.2/testing/testcontext-framework/bean-overriding.html) | Spring 6.2 | N/A：Node.js/TypeScript 插件工程 |
| S12 | [Testcontainers for Java](https://java.testcontainers.org/features/creating_container/) | 官方滚动文档 | N/A：无容器依赖 |
| S13 | [Java SE 25 Networking Properties](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/net/doc-files/net-properties.html) | Java SE/JDK 25 | N/A：非 JVM 项目 |
| S14 | [Node CLI --import](https://nodejs.org/api/cli.html#--importmodule) | Node 官方滚动文档 | 03/04 测试运行命令沿用 `node --import tsx --test tests/*.test.ts` |
