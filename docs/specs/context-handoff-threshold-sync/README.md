# 需求规格索引：`context-handoff` 阈值双向同步

> 本目录维护 `context-handoff` 插件阈值设置页双向同步（自动回写 `~/.agents/env/context-thresholds.env` 并同步 `launchctl`）的精简前置规格基线（01–03）。模板参考 [全局模板索引](/Users/didi/.agents/templates/workflow-specs/README.md)（`v2.0`）。

## 落点与阅读路径

工作流程与跨仓归属的事实源是 [共用原则](/Users/didi/AGENTS.md) 和 [开发工作流手册](/Users/didi/.agents/workflow/dev-workflow.md)。

| 场景 | 文档落点 | 链接与阅读方式 |
| --- | --- | --- |
| 本需求目录（单仓主体 + 本机同步脚本协同） | `/Users/didi/paseo-plugins/docs/specs/context-handoff-threshold-sync/` | 按 01 → 02 → 03 阅读，同目录相对链接可直接使用 |
| 目标仓记忆文件 | `/Users/didi/.agents/projects/paseo-plugins/memory/MEMORY.md` | **当前不存在**（已在 01/02 如实注明） |
| E2E、单测、脚本与报告 | 归属工作区 `/Users/didi/paseo-plugins/context-handoff/tests/` 与 `/Users/didi/.agents/hooks/tests/` | 执行证据按真实测试报告路径登记 |

| 到达的阶段 | 读取与填写 | 完成条件 |
| --- | --- | --- |
| 业务对齐 | [01 PRD](01-prd.md) | 用户确认方案 A 业务含义、范围和 AC-1~AC-8，Gate 1 评审通过 |
| 影响识别 | [02 影响分析](02-impact-analysis.md) | 当前基线、受影响模块/脚本、证据、未知项和风险处置足以支撑设计，Gate 2 完成 |
| 技术设计 | [03 技术方案](03-tech-spec.md) | RPC 契约、原子回写、进程/launchctl 同步、前端状态机、失败恢复与测试接缝完整，Gate 3 完成 |
| 独立测试设计 | [04 测试计划](04-test-plan.md) | QA 独立设计、独立评审及 led 核验完成，Gate 4 完成 |
| 编码准备 | `to-tickets` → [实施工单索引](tickets/README.md) → TDD | 四门禁通过后按票派发实施 |

## 共用元数据、状态与评审

四份文档统一使用以下状态：`Draft` / `InReview` / `ChangesRequested` / `Approved`。当前四份文档（`01@v1.3`、`02@v1.1`、`03@v1.3`、`04@v1.2`）均已处于 **`Approved`**，已产出实施工单 [tickets/README.md](tickets/README.md)。

| 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `01@v1.3, 02@v1.1, 03@v1.3, 04@v1.2` | `[easy]` / `[qa]` | 独立 CR R1 + 独立增量 CR R2（`reviewer-codex-astra`）+ 主控 `led` 逐条亲读核验 | `2026-12-01` | `Approved` | R1/R2 全部 9 项 P1 与 3 项 P2 均已逐条闭合 | `01@v1.3, 02@v1.1, 03@v1.3, 04@v1.2` |

## 可追溯 ID 与证据口径

同一需求命名空间使用 `CHTS`（`context-handoff-threshold-sync`）：

```mermaid
flowchart LR
    R["需求 REQ-CHTS 与 AC-1..8 (01)"] --> I["影响 IMP-CHTS 与 RISK-CHTS (02)"]
    I --> C["契约 CONTRACT-CHTS 与 DEC-CHTS (03)"]
    C --> T["用例 TC-CHTS (04@v1.2)"]
    R --> T
    T --> K["实施工单 T01 / T02 (tickets/)"]
    K --> E["各端执行证据 EVID (实施阶段)"]
```

- 证据分级：`静态核查` / `实跑观测` / `未验证`。

## 官方参考与适配（沿用模板 v2.0，核查日期 2026-11-10）

| 编号 | 官方一手来源 | 核实的版本/年份 | 本规格适配章节与边界 |
| --- | --- | --- | --- |
| S01 | [ISO 29148](https://www.iso.org/standard/72089.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/64315) | ISO/IEC/IEEE 29148:2018 | 01 需求来源、业务规则、可验证 AC 及追溯 |
| S04 | [IEC 60812](https://webstore.iec.ch/en/publication/26359) | IEC 60812:2018 | 02 失效模式、原因、影响、控制和残余风险 |
| S05 | [C4 diagrams](https://c4model.com/diagrams) | 滚动文档（2026-11-10） | 03 容器与组件近似视图 |
| S06 | [arc42 overview](https://arc42.org/overview) | 滚动概览（2026-11-10） | 03 架构边界、运行时与决策组织 |
