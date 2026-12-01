# `paseo-multi-repo` Phase 2（多仓 Git 写操作、已阅追踪与 Fix comments）文档索引

> 需求号：`MRP2-001` ｜ 视角：单仓单插件（Client UI + Plugin Server RPC）｜ 模板基线：`v2.0` ｜ 文档索引版本：`v1.2` ｜ 当前状态：`Draft`（Gate 1–4 CR R2 修订中，尚未批准）

本文档集用于驱动 `/Users/didi/paseo-plugins/paseo-multi-repo` 从 Phase 1 的只读 Diff 预览演进至 Phase 2 完整多仓 Git & Review 工作台，闭环以下三项核心能力：
1. **多仓 Git 写操作**：文件级与 Hunk 级 Stage/Unstage、带安全护栏的 Discard、单仓 Commit/Push/未推 Amend、跨仓逐仓独立批量 Commit 及对比基准 Base Branch 切换；
2. **Diff 已阅追踪**：激活 `MultiRepoMeta.reviewedHashes` 实现跨端持久化已阅态、仅 Stage/Unstage 不误失效、代码变更自动失效与 Commit 后自动清理；
3. **行级 Review 批注与 Fix comments 派修**：单行批注草稿编辑与本地持久化、按子仓自动路由及适配 Paseo 0.18.1 SDK 边界的发送前确认弹窗投递。

## 阅读路径与门禁状态

| 阶段 | 文档 | 核心职责 | 版本 / 状态 | 完成与门禁判据 |
| --- | --- | --- | --- | --- |
| 业务对齐 | [01 · 产品需求文档](01-prd.md) | 业务问题、范围与非目标、领域术语、业务旅程、字段/异常规则与可判定 AC | `v1.3` / `Draft`（R2 `ChangesRequested`，已修订待增量复审） | Gate 1：用户确认方案 + QA 可测性输入 + 独立 CR 批准 |
| 影响识别 | [02 · 影响范围与风险分析](02-impact-analysis.md) | 现状源码与 Paseo 0.18.1 SDK 证据、未知项登记与核查、文件影响面与 FMEA | `v1.2` / `Draft`（R2 `ChangesRequested`，已修订待增量复审） | Gate 2：FE 提供基线证据 + 独立 CR 批准 + led 核验 |
| 技术设计 | [03 · 技术方案与服务契约](03-tech-spec.md) | 新增 RPC/Zod 契约、stdin 执行器与仓级锁、UI 架构、SDK 投递适配与回滚策略 | `v1.3` / `Draft`（R2 `ChangesRequested`，已修订待增量复审） | Gate 3：独立 CR 批准 + QA 可测性输入 + led 核验 |
| 独立测试设计 | [04 · 独立测试方案与用例设计](04-test-plan.md) | 独立 QA 用例矩阵、单测/临时 Git 仓集成测试与真浏览器 E2E、DATA/MOCK 与清理 | `v1.2` / `Draft`（已同步 R2 残余项，待 Gate 4 `P1-10` 复核） | Gate 4：独立 QA 编写 + 独立 CR 复核 + led 核验 |
| 工单拆解 | `05-tickets.md`（Gate 4 后产出） | 四门禁通过后的垂直切片工单（T1–T4）与依赖拓扑 | `待拆解` | 四门禁全部 `Approved` 后执行 `to-spec` → `to-tickets` |

## 共用元数据、状态与追溯口径

- **状态枚举**：仅使用 `Draft` / `InReview` / `ChangesRequested` / `Approved`；执行记录另记 `未执行 / 通过 / 失败 / 阻塞`。
- **追溯命名空间**：统一采用 `REQ-MRP2001-*`、`AC-MRP2001-*`、`IMP-MRP2001-*`、`RISK-MRP2001-*`、`CONTRACT-MRP2001-*`、`DEC-MRP2001-*`、`TC-MRP2001-*`、`DATA-MRP2001-*`、`MOCK-MRP2001-*`、`EVID-MRP2001-*`。
- **证据分级**：区分 `静态核查`、`实跑观测` 与 `未验证`，并注明对应基线版本。
- **开发隔离说明**：当前主工作区 `/Users/didi/paseo-plugins` 仍保留 `MSG-001` 与 `MRW-001` 未提交改动；Phase 2 四文档在本目录顺序起草与评审，编码阶段须在清理/提交前序改动或独立 `git worktree` 隔离环境中实施。

```mermaid
flowchart LR
    R["01 需求 REQ-MRP2001 与 AC-MRP2001"] --> I["02 影响 IMP-MRP2001 与 RISK-MRP2001"]
    I --> C["03 契约 CONTRACT-MRP2001 与 DEC-MRP2001"]
    C --> T["04 测试用例 TC-MRP2001"]
    R --> T
    T --> D["测试数据 DATA-MRP2001 与替身 MOCK-MRP2001"]
    T --> E["05 工单实施与验证证据 EVID-MRP2001"]
    D --> E
```

## 评审记录汇总

> 最终送审与审批指纹以外部独立 CR 报告及 `04-test-plan.md` 只读上游引用为准，各文档正文不写入自身 SHA-256 自引用哈希。

| 文档 | 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `01-prd.md` | `v1.1` | `MRP2-001` / `2872701` | `led` | `reviewer-codex-astra`（独立只读 CR · R1） | `2026-11-30` | `ChangesRequested` | [`/tmp/opencode/mrp2001-docs-cr-r1.md`](file:///tmp/opencode/mrp2001-docs-cr-r1.md)（`P1-01`/`05`/`07`） | 未审批（R1 `1f1e2088`，升级至 `v1.2`） |
| `02-impact-analysis.md` | `v1.0` | `MRP2-001` / `2872701` | `fe` | `reviewer-codex-astra`（独立只读 CR · R1） | `2026-11-30` | `ChangesRequested` | [`/tmp/opencode/mrp2001-docs-cr-r1.md`](file:///tmp/opencode/mrp2001-docs-cr-r1.md)（`P1-01`/`02`/`05`/`06`/`07`） | 未审批（R1 `a8c8b558`，升级至 `v1.1`） |
| `03-tech-spec.md` | `v1.1` | `MRP2-001` / `2872701` | `fe` | `reviewer-codex-astra`（独立只读 CR · R1） | `2026-11-30` | `ChangesRequested` | [`/tmp/opencode/mrp2001-docs-cr-r1.md`](file:///tmp/opencode/mrp2001-docs-cr-r1.md)（`P1-01`~`P1-09`） | 未审批（R1 `4372a7bf`，升级至 `v1.2`） |
| `04-test-plan.md` | `v1.0` | `MRP2-001` / `2872701` | `qa` | `reviewer-codex-astra`（独立只读 CR · R1） | `2026-11-30` | `ChangesRequested` | [`/tmp/opencode/mrp2001-docs-cr-r1.md`](file:///tmp/opencode/mrp2001-docs-cr-r1.md)（`P1-01`~`P1-10`） | 未审批（R1 `6fea2f9f`，升级至 `v1.1`） |
| `01` / `02` / `03` / `04`（R2 送审版） | `01 v1.2` / `02 v1.1` / `03 v1.2` / `04 v1.1` | `MRP2-001` / `2872701` | `led` / `fe` / `qa` | `reviewer-codex-astra`（独立只读增量 CR · R2） | `2026-11-30` | `ChangesRequested`（`BLOCKED`） | [`/tmp/opencode/mrp2001-docs-cr-r2.md`](file:///tmp/opencode/mrp2001-docs-cr-r2.md)（`P1-05`/`07`/`08`/`09` 已关闭；`P1-01`/`02`/`03`/`04`/`06`/`10` 残余阻塞） | 未审批（R2 `716e5431` / `4824f34e` / `07f04f17` / `57829988`） |
| `01` / `02` / `03` / `04`（R3 定向复核） | `01 v1.3` / `02 v1.2` / `03 v1.3` / `04 v1.2` | `MRP2-001` / `2872701` | `led` / `fe` / `qa` | `reviewer-codex-astra`（独立只读定向复核 · R3） | `2026-11-30` | Gate 1–3 `Approved`；Gate 4 `BLOCKED`（仅余 `P1-10` 引用同步） | [`/tmp/opencode/mrp2001-docs-cr-r3-final.md`](file:///tmp/opencode/mrp2001-docs-cr-r3-final.md)（`P1-01`/`02`/`03`/`04`/`06` 全部关闭，已同步 `04 v1.2` 现行引用待 Gate 4 复核） | R3 `082258bf` / `142a3b49` / `96351f12` / `869b756d`（现行引用同步后由最终 CR 报告绑定） |

## 官方参考与适配索引（S01–S14，核查基线 2026-11-10）

> 来源核查方法与边界同全局模板 `/Users/didi/.agents/templates/workflow-specs/README.md`（`v2.0`）；仅作团队裁剪适配，不宣称 ISO 认证或全文合规。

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
| S09 | [WireMock faults](https://wiremock.org/docs/simulating-faults/)；[matching](https://wiremock.org/docs/request-matching/) | 官方 OSS 滚动文档 | N/A：Node.js/TypeScript 本地插件，无 WireMock 桩 |
| S10 | [WireMock verifying](https://wiremock.org/docs/verifying/)；[stubbing/removing](https://wiremock.org/docs/stubbing/#removing-stubs) | 官方 OSS 滚动文档 | N/A：同 S09 |
| S11 | [Spring 6.2 Bean Overriding](https://docs.spring.io/spring-framework/reference/6.2/testing/testcontext-framework/bean-overriding.html) | Spring 6.2 | N/A：非 Spring/JVM 工程 |
| S12 | [Testcontainers for Java](https://java.testcontainers.org/features/creating_container/) | 官方滚动文档 | N/A：使用本机临时 Git 仓与 Paseo isolated daemon，无容器依赖 |
| S13 | [Java SE 25 Networking Properties](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/net/doc-files/net-properties.html) | Java SE/JDK 25 | N/A：非 JVM 工程 |
| S14 | [Node CLI --import](https://nodejs.org/api/cli.html#--importmodule) | Node 官方滚动文档 | 03/04 单测与临时 Git 仓集成测试入口沿用 `node --import tsx --test tests/*.test.ts` |
