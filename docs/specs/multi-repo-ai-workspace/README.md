# `paseo-multi-repo` 一键智能体生成多仓库工作区文档索引

> 需求号：`MRA-001` ｜ 视角：单仓单插件（`paseo-multi-repo` Client UI + Plugin Server RPC/Subscription）｜ 模板基线：`v2.0` ｜ 当前状态：`Approved`（Gate 1–4 全部放行，工单见 [05-tickets.md](05-tickets.md)）

本文档集用于驱动 `/Users/didi/paseo-plugins/paseo-multi-repo` 新增「输入需求一键通过智能体自动生成多仓库工作区、拉服务仓库与分支」能力（采用方案 A：**后台只读 Planner Agent + 确定性服务端 Provisioner + Subscription 实时进度流**），实现从需求文本/单号/链接到就绪工作区与 Lead 会话的一站式拉起。

## 阅读路径与门禁状态

| 阶段 | 文档 | 核心职责 | 版本 / 状态 | 完成与门禁判据 |
| --- | --- | --- | --- | --- |
| 业务对齐 | [01 · 产品需求文档](01-prd.md) | 业务痛点、Q1–Q11 与方案 A 锁定决策、业务旅程、字段/异常规则、可判定 AC | `v1.2` / `Approved` | Gate 1：用户批准（`df3ae589`，磁盘 `33c7748f`）+ 独立 CR 确认 P1-3 闭环 |
| 影响识别 | [02 · 影响范围与风险分析](02-impact-analysis.md) | 现状源码与 SDK 证据、未知项实证（U1–U5）、文件影响面、FMEA | `v1.2` / `Approved` | Gate 2：独立 CR 定向复核通过（`2157fb9b`） |
| 技术设计 | [03 · 技术方案与服务契约](03-tech-spec.md) | RPC/Subscription 契约、Planner Fail-Closed 护栏、Clone/混合分支 Provisioner、提交分界点与回滚 | `v1.2` / `Approved` | Gate 3：独立 CR 定向复核通过（`a3858ab9`） |
| 独立测试设计 | [04 · 独立测试方案与用例设计](04-test-plan.md) | 独立 QA 用例矩阵（41 TC / 8 DATA / 6 MOCK）、单测与真浏览器 E2E 方案 | `v1.2` / `Approved` | Gate 4：独立 `qa-codex-sol` 编写 + 独立 CR 定向复核通过（`f6b6537d`） |
| 工单拆解 | [05 · 实施工单索引](05-tickets.md) | 四门禁通过后的垂直切片工单与依赖拓扑（T1 → T2 → T3 → T4 → T5） | `v1.0` / `Approved` | 已就绪；进编码前由用户确认 `GAP-MRA001-04` 工作树基线策略 |

## 共用元数据、状态与追溯口径

- **状态枚举**：设计文档仅使用 `Draft` / `InReview` / `ChangesRequested` / `Approved`；执行记录另记 `未执行 / 通过 / 失败 / 阻塞`。
- **追溯命名空间**：统一采用 `REQ-MRA001-*`、`AC-MRA001-*`、`IMP-MRA001-*`、`RISK-MRA001-*`、`CONTRACT-MRA001-*`、`DEC-MRA001-*`、`TC-MRA001-*`、`DATA-MRA001-*`、`MOCK-MRA001-*`、`EVID-MRA001-*`。
- **证据分级**：区分 `静态核查`、`实跑观测` 与 `未验证`。
- **工程基线**：基于 `/Users/didi/paseo-plugins`（`main` @ `2872701` + 当前工作树 `MRW-001`/`MSG-001` 未提交改动，按 Q11 锁定；进入编码前单独确认是否先提交或隔离分支）。

```mermaid
flowchart LR
    R["01 需求 REQ-MRA001 与 AC-MRA001"] --> I["02 影响 IMP-MRA001 与 RISK-MRA001"]
    I --> C["03 契约 CONTRACT-MRA001 与 DEC-MRA001"]
    C --> T["04 测试用例 TC-MRA001"]
    R --> T
    T --> E["05 工单实施与验证证据 EVID-MRA001"]
```

## 评审记录汇总

| 文档 | 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `01-prd.md` + `README.md` | `v1.0` | `MRA-001` / 工作树基线（`2872701` + `MRW-001`/`MSG-001`） | `led` | `reviewer-codex-astra`（独立只读 CR） | `2026-12-01` | `ChangesRequested` | [首轮 CR 报告](/tmp/opencode/mra001-gate1-prd-cr.md) 提出 6 项 P1 与若干 Standards/P2 建议 | 未审批（`01:9ba3b822` / `README:46f7aa8c`，由 `v1.1` 替代） |
| `01-prd.md` + `README.md` | `v1.1` | `MRA-001` / 工作树基线（`2872701` + `MRW-001`/`MSG-001`） | `led`（按 CR 闭环） | `reviewer-codex-astra`（新开独立增量只读 CR） | `2026-12-01` | `ChangesRequested` | [增量 CR 报告](/tmp/opencode/mra001-gate1-prd-cr-v1.1.md) 关闭 5/6 P1 及全部 Standards/P2，仅余 P1-3 一仓切 `multi` 落盘断言 | 未审批（`01:3bf92788` / `README:5546a524`，由 `v1.2` 替代） |
| `01-prd.md` + `README.md` | `v1.2` | `MRA-001` / 工作树基线（`2872701` + `MRW-001`/`MSG-001`） | `led`（按 CR 口径补齐 P1-3） | `led` 核验 + 用户于 `2026-12-01 10:01` 确认批准（P1-3 随 Gate 2–4 CR 顺带复核） | `2026-12-01` | `Approved` | `AC-MRA001-07` 补齐仅选 1 仓切 `multi` 落盘与子仓 `AGENTS.md` 保护断言，Gate 1 放行 | `01 审批正文:df3ae589`（翻 Approved 后文件 `33c7748f`） / `README:e2b03163` |
| `02/03/04` + `README.md` + `01 P1-3` | `v1.0` | `MRA-001` / `01 v1.2`（`df3ae589` / `33c7748f`） | `fe`（02/03） / `qa-codex-sol`（04） | `reviewer-codex-astra`（独立只读 CR） | `2026-12-01` | `01 P1-3 & README Approved；02/03/04 ChangesRequested` | [首轮 CR 报告](/tmp/opencode/mra001-gate234-cr.md) 确认 01 P1-3 与 README 通过；对 02/03/04 提出 0 P0 / 9 P1 及跨文档 P2 | `01:33c7748f`（审批正文 `df3ae589`）；`02:ecfb4e63` / `03:0a94cf13` / `04:a80f7c8c`（由 `v1.1` 替代） |
| `02/03/04` + `README.md` | `v1.1` | `MRA-001` / `01 v1.2`（`33c7748f`） | `fe`（02/03） / `qa-codex-sol`（04） | `reviewer-codex-astra`（新开独立增量只读 CR） | `2026-12-01` | `README Approved；02/03/04 ChangesRequested` | [增量 CR 报告](/tmp/opencode/mra001-gate234-cr-v1.1.md) 关闭 P1-02/03/04/05/09 及全部跨文档 P2，仅余 P1-01/06/07/08 | `02:6b59587e` / `03:cf16527a` / `04:0d28219e`（由 `v1.2` 替代） |
| `02/03/04` + `README.md` | `v1.2` | `MRA-001` / `01 v1.2`（`33c7748f`） | `fe`（02/03） / `qa-codex-sol`（04） | `reviewer-codex-astra`（残余 4 项定向只读复核）+ `led` 核验 | `2026-12-01` | `Approved` | [v1.2 定向复核报告](/tmp/opencode/mra001-gate234-cr-v1.2.md) 确认 P1-01/06/07/08 全部 Closed，Gate 2–4 正式放行 | `02:2157fb9b` / `03:a3858ab9` / `04:f6b6537d` / `README:ff29dddf` |

## 官方参考与适配索引（S01–S14，核查基线 2026-11-10）

| 编号 | 官方一手来源 | 核实的版本/年份 | 本需求适配章节与边界 |
| --- | --- | --- | --- |
| S01 | [ISO 29148](https://www.iso.org/standard/72089.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/64315)；[IEEE 同标准条目](https://standards.ieee.org/ieee/29148/6937/) | ISO/IEC/IEEE 29148:2018，第 2 版 | 01 需求来源、业务规则、可验证 AC、NFR 与追溯 |
| S02 | [ISO 29119-3](https://www.iso.org/standard/79429.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71834) | ISO/IEC/IEEE 29119-3:2021，第 2 版 | 04 测试计划、用例与数据/环境分离设计 |
| S03 | [ISO 29119-2](https://www.iso.org/standard/79428.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71833) | ISO/IEC/IEEE 29119-2:2021，第 2 版 | 04 测试执行与完成判据 |
| S04 | [IEC 60812](https://webstore.iec.ch/en/publication/26359) | IEC 60812:2018，第 3.0 版 | 02 失效模式、根因、影响与控制分析 |
| S05 | [C4 diagrams](https://c4model.com/diagrams) | 官方滚动文档（2026-11-10 快照） | 03 插件 Client/Server 组件近似架构视图 |
| S06 | [arc42 overview](https://arc42.org/overview) | 官方滚动概览（2026-11-10 快照） | 03 构建块、运行时、关键决策与质量风险组织 |
| S07 | [OpenAPI Specification](https://spec.openapis.org/oas/v3.1.1.html) | OAS 3.1.1（2024-10-24） | N/A：本插件采用 Paseo `defineRpc` / `defineSubscription` + Zod Schema，不对外提供独立 HTTP OpenAPI |
| S08 | [Playwright mock](https://playwright.dev/docs/mock)；[BrowserContext.route](https://playwright.dev/docs/api/class-browsercontext#browser-context-route) | 官方滚动 API 文档 | 04 真实浏览器 E2E 验收与 isolated daemon 隔离验证 |
| S09 | [WireMock faults](https://wiremock.org/docs/simulating-faults/)；[matching](https://wiremock.org/docs/request-matching/) | 官方 OSS 滚动文档 | N/A：Node.js/TypeScript 插件，无 WireMock 桩 |
| S10 | [WireMock verifying](https://wiremock.org/docs/verifying/)；[stubbing/removing](https://wiremock.org/docs/stubbing/#removing-stubs) | 官方 OSS 滚动文档 | N/A：同 S09 |
| S11 | [Spring 6.2 Bean Overriding](https://docs.spring.io/spring-framework/reference/6.2/testing/testcontext-framework/bean-overriding.html) | Spring 6.2 | N/A：非 Spring/JVM 工程 |
| S12 | [Testcontainers for Java](https://java.testcontainers.org/features/creating_container/) | 官方滚动文档 | N/A：无容器依赖 |
| S13 | [Java SE 25 Networking Properties](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/net/doc-files/net-properties.html) | Java SE/JDK 25 | N/A：非 JVM 工程 |
| S14 | [Node CLI --import](https://nodejs.org/api/cli.html#--importmodule) | 官方滚动文档 | 03/04 单测入口沿用 `node --import tsx --test tests/*.test.ts` |
