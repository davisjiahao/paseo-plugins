# `paseo-multi-repo` 新建工作区极简交互重构与现场新增 Project 文档索引

> 需求号：`MRW-001` ｜ 视角：单仓单插件（Client UI + Plugin Server RPC）｜ 模板基线：`v2.0` ｜ 当前状态：`Approved`（Gate 1–4 放行，拆票见 [05-tickets.md](05-tickets.md)）

本文档集用于驱动 `/Users/didi/paseo-plugins/paseo-multi-repo` 新建工作区体验重构，解决用户反馈的两大核心痛点：
1. 新建工作区必填项过多、单仓库场景存在明显冗余字段且缺少本地目录/已有分支直开；
2. 只能选择已注册 Project，无法在选仓现场新增本地 Git 项目。

## 阅读路径与门禁状态

| 阶段 | 文档 | 核心职责 | 版本 / 状态 | 完成与门禁判据 |
| --- | --- | --- | --- | --- |
| 业务对齐 | [01 · 产品需求文档](01-prd.md) | 业务痛点、Q1–Q8 锁定决策、业务旅程、字段与异常规则、可判定 AC | `v1.1` / `Approved` | Gate 1：用户确认 Q1–Q8 + 独立 CR 批准（`f4968ba8...`） |
| 影响识别 | [02 · 影响范围与风险分析](02-impact-analysis.md) | 现状源码与 SDK 证据、未知项实证（U1–U4）、文件影响面、FMEA | `v1.1` / `Approved` | Gate 2：独立 CR 批准（`ff8e4659...`） |
| 技术设计 | [03 · 技术方案与服务契约](03-tech-spec.md) | 新增 RPC 契约、前端组件/状态架构、单多仓命名引擎、安全与回滚 | `v1.1` / `Approved` | Gate 3：独立 CR 批准（`12fd39f5...`） |
| 独立测试设计 | [04 · 独立测试方案与用例设计](04-test-plan.md) | 独立 QA 用例矩阵、单测与真浏览器 E2E 方案、DATA/MOCK 与清理 | `v1.1` / `Approved` | Gate 4：独立 CR 批准（`1ffe43a9...`） |
| 工单拆解 | [05 · 实施工单索引](05-tickets.md) | 四门禁通过后的垂直切片工单与依赖拓扑 | `v1.0` / `Approved` | 已就绪，按 T1 → T2 → T3 串行实施 |

## 共用元数据、状态与追溯口径

- **状态枚举**：仅使用 `Draft` / `InReview` / `ChangesRequested` / `Approved`；执行记录另记 `未执行 / 通过 / 失败 / 阻塞`。
- **追溯命名空间**：统一采用 `REQ-MRW001-*`、`AC-MRW001-*`、`IMP-MRW001-*`、`RISK-MRW001-*`、`CONTRACT-MRW001-*`、`DEC-MRW001-*`、`TC-MRW001-*`、`DATA-MRW001-*`、`MOCK-MRW001-*`、`EVID-MRW001-*`。
- **证据分级**：区分 `静态核查`、`实跑观测` 与 `未验证`。

```mermaid
flowchart LR
    R["01 需求 REQ-MRW001 与 AC-MRW001"] --> I["02 影响 IMP-MRW001 与 RISK-MRW001"]
    I --> C["03 契约 CONTRACT-MRW001 与 DEC-MRW001"]
    C --> T["04 测试用例 TC-MRW001"]
    R --> T
    T --> E["05 工单实施与验证证据 EVID-MRW001"]
```

## 评审记录汇总

| 文档 | 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `01–04` + `README.md` | `v1.0` | `MRW-001` / `0bcd924` | `led` / `fe` / `qa-codex-sol` | `reviewer-codex-astra`（独立只读 CR） | `2026-11-30` | `ChangesRequested` | [首轮 CR 报告](/tmp/opencode/mrw001-docs-cr.md) 提出 `P1-01..04` 与 2 项 `P2` | 未审批（由 `v1.1` 替代） |
| `01–04` + `README.md` | `v1.1` | `MRW-001` / `e6d6a08` | `led`（按 CR 闭环） | `reviewer-codex-astra`（独立增量只读 CR）+ `led` 核验 | `2026-11-30` | `Approved` | [增量 CR 报告](/tmp/opencode/mrw001-docs-cr-v1.1.md) 逐条核验 `P1-01..04` 与 2 项 `P2` 全部关闭 | `01:f4968ba8` / `02:ff8e4659` / `03:12fd39f5` / `04:1ffe43a9` |

## 官方参考与适配索引（S01–S14，核查基线 2026-11-10）

| 编号 | 官方一手来源 | 核实的版本/年份 | 本需求适配章节与边界 |
| --- | --- | --- | --- |
| S01 | [ISO 29148](https://www.iso.org/standard/72089.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/64315)；[IEEE 同标准条目](https://standards.ieee.org/ieee/29148/6937/) | ISO/IEC/IEEE 29148:2018，第 2 版 | 01 需求来源、业务规则、可验证 AC、NFR 与追溯 |
| S02 | [ISO 29119-3](https://www.iso.org/standard/79429.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71834) | ISO/IEC/IEEE 29119-3:2021，第 2 版 | 04 测试计划、用例与数据/环境分离设计 |
| S03 | [ISO 29119-2](https://www.iso.org/standard/79428.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71833) | ISO/IEC/IEEE 29119-2:2021，第 2 版 | 04 测试执行与完成判据 |
| S04 | [IEC 60812](https://webstore.iec.ch/en/publication/26359) | IEC 60812:2018，第 3.0 版 | 02 失效模式、根因、影响与控制分析 |
| S05 | [C4 diagrams](https://c4model.com/diagrams) | 官方滚动文档（2026-11-10 快照） | 03 插件 Client/Server 组件近似架构视图 |
| S06 | [arc42 overview](https://arc42.org/overview) | 官方滚动概览（2026-11-10 快照） | 03 构建块、运行时、关键决策与质量风险组织 |
| S07 | [OpenAPI Specification](https://spec.openapis.org/oas/v3.1.1.html) | OAS 3.1.1（2024-10-24） | N/A：本插件采用 Paseo `defineRpc` + Zod Schema，不对外提供独立 HTTP OpenAPI |
| S08 | [Playwright mock](https://playwright.dev/docs/mock)；[BrowserContext.route](https://playwright.dev/docs/api/class-browsercontext#browser-context-route) | 官方滚动 API 文档 | 04 真实浏览器 E2E 验收与 isolated daemon 隔离验证 |
| S09 | [WireMock faults](https://wiremock.org/docs/simulating-faults/)；[matching](https://wiremock.org/docs/request-matching/) | 官方 OSS 滚动文档 | N/A：Node.js/TypeScript 插件，无 WireMock 桩 |
| S10 | [WireMock verifying](https://wiremock.org/docs/verifying/)；[stubbing/removing](https://wiremock.org/docs/stubbing/#removing-stubs) | 官方 OSS 滚动文档 | N/A：同 S09 |
| S11 | [Spring 6.2 Bean Overriding](https://docs.spring.io/spring-framework/reference/6.2/testing/testcontext-framework/bean-overriding.html) | Spring 6.2 | N/A：非 Spring/JVM 工程 |
| S12 | [Testcontainers for Java](https://java.testcontainers.org/features/creating_container/) | 官方滚动文档 | N/A：无容器依赖 |
| S13 | [Java SE 25 Networking Properties](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/net/doc-files/net-properties.html) | Java SE/JDK 25 | N/A：非 JVM 工程 |
| S14 | [Node CLI --import](https://nodejs.org/api/cli.html#--importmodule) | Node 官方滚动文档 | 03/04 单测入口沿用 `node --import tsx --test tests/*.test.ts` |
