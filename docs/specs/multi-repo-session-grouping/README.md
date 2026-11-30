# 多仓侧边栏按子仓挂载会话（`MSG-001`）四文档索引

本目录为需求 `multi-repo-session-grouping`（`MSG-001`）的四份强制前置文档与工单落点，归属仓库 `/Users/didi/paseo-plugins`（核心服务：`paseo-multi-repo` + 本机 CLI 封装 `/Users/didi/.local/bin/paseo-profile-run`）。

> 模板修订：`v2.0`（实例化自 `/Users/didi/.agents/templates/workflow-specs/README.md`，官方来源核查日期 `2026-11-10`）。设计状态仅使用 `Draft / InReview / ChangesRequested / Approved`；执行结果单独记为 `未执行 / 通过 / 失败 / 阻塞`。

## 文档清单与门禁

| 阶段 | 文档 | 主责 | 门禁完成条件 |
| --- | --- | --- | --- |
| 业务对齐（Gate 1） | [01 PRD](01-prd.md) | `led`（主控） | 用户已确认 Q1–Q4 业务范围与 AC，经独立 `cr` 只读评审批准 |
| 影响识别（Gate 2） | [02 影响分析](02-impact-analysis.md) | `easy` 取证 + `led` 核验 | 现状基线、调用方、边界与未知项有据可查，经独立 `cr` 只读评审批准 |
| 技术设计（Gate 3） | [03 技术方案](03-tech-spec.md) | `led` + `fe` | 模型、UI 拓扑、`ui-store`、标题前缀解析与 `--repo` 契约完整，经独立 `cr` 只读评审批准 |
| 独立测试设计（Gate 4） | [04 测试方案](04-test-plan.md) | 独立 `qa`（`qa-codex-sol`） | 单测、CLI 测试与真实浏览器 E2E 覆盖全量 AC/风险，经独立 `cr` 只读复核 + `led` 核验批准 |
| 工单拆解 | [05 工单列表](05-tickets.md) | `led` | Gate 1–4 全部通过后拆为垂直切片工单（含精确文件/行区间/验收命令） |

## 可追溯 ID 规范

本需求统一使用命名空间 `MSG001`：
- `REQ-MSG001-01..06` / `AC-MSG001-01..07`（见 [01-prd.md](01-prd.md)）
- `IMP-MSG001-01..` / `RISK-MSG001-01..`（见 [02-impact-analysis.md](02-impact-analysis.md)）
- `CONTRACT-MSG001-01..` / `DEC-MSG001-01..`（见 [03-tech-spec.md](03-tech-spec.md)）
- `TC-MSG001-01..` / `DATA-MSG001-01..` / `MOCK-MSG001-01..`（见 [04-test-plan.md](04-test-plan.md)）

## 官方参考来源（继承自全局模板 v2.0，核查日期 2026-11-10）

| 编号 | 官方一手来源 | 适用章节与裁剪说明 |
| --- | --- | --- |
| S01 | [ISO/IEC/IEEE 29148:2018](https://www.iso.org/standard/72089.html) | 01 需求来源、业务规则与可验证 AC |
| S02 | [ISO/IEC/IEEE 29119-3:2021](https://www.iso.org/standard/79429.html) | 04 测试计划、用例设计与执行记录分离 |
| S03 | [ISO/IEC/IEEE 29119-2:2021](https://www.iso.org/standard/79428.html) | 04 测试准备、执行与完成判据 |
| S04 | [IEC 60812:2018](https://webstore.iec.ch/en/publication/26359) | 02 失效模式、影响面与残余风险控制 |
| S05 | [C4 diagrams](https://c4model.com/diagrams) | 03 近似组件边界视图 |
| S06 | [arc42 overview](https://arc42.org/overview) | 03 构建块、运行时、决策与质量组织 |
| S08 | [Playwright mock](https://playwright.dev/docs/mock) | 04 真实浏览器 E2E 与真实/Mock 边界对照 |
| S14 | [Node CLI](https://nodejs.org/api/cli.html) | 04 单测 runner 与脚本执行边界 |
