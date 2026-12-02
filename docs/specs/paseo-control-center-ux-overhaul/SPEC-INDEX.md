# SPEC-INDEX · PCC 体验重构与 Magpie 路由迁移总索引

> **需求号**：`PCCUX` | **归属插件**：`paseo-control-center`（+ T06 授权本机运行态迁移）
> **隔离 Worktree**：`/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-ux-overhaul`（分支 `feat/pcc-ux-overhaul-and-routing`，基线 `3b71370`）
> **设计方案选型**：方案 A（顶栏 5-Tab + Tab 内二级胶囊分段 + 弹窗/抽屉表单），高保真 `@2x` 确认样例目录：`/tmp/opencode/pcc-ux-audit/mockups/`
> **前序独立评审闭环**：R1（`/tmp/opencode/pcc-ux-overhaul/specs-cr.md`）→ R2（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r2.md`）→ R3（`/tmp/opencode/pcc-ux-overhaul/specs-cr-r3.md`）已由主控 `[led]` 逐条核验闭环，Gate 1–4 全部 `Approved`。

---

## 1. 四文档门禁与 SHA-256 指纹总览

| 文档 | 相对链接 | 版本 | 状态 | Gate 门禁 | 最新 SHA-256 |
| --- | --- | --- | --- | --- | --- |
| 01 · 产品需求文档 | [01-prd.md](01-prd.md) | `v1.0.1` | `Approved` | Gate 1 (`Approved`, 业务范围锁定原 `v1.0`) | `50e6891e6b0b39e39f21e201a4f3dc9e83f7b90fcc8eacfbe38d0c780655307c` |
| 02 · 影响范围与风险分析 | [02-impact-analysis.md](02-impact-analysis.md) | `v1.3` | `Approved` | Gate 2 (`Approved`, R1/R2/R3 全闭环) | `5fa5c1e5f696a47a5e200fbd32ad2950e71f51ed43d6b41b6c7d0a99cd28cf04` |
| 03 · 技术方案与服务契约 | [03-tech-spec.md](03-tech-spec.md) | `v1.3` | `Approved` | Gate 3 (`Approved`, R1/R2/R3 全闭环) | `5a783f7b08b81fcddbb4706da48d2625d7674cb52dd06943a767f48cb0572c6e` |
| 04 · 独立测试方案与用例 | [04-test-plan.md](04-test-plan.md) | `v1.3` | `Approved` | Gate 4 (`Approved`, 含 `04:261` `code:` 对齐) | `4cc5a81ddf8d34da9ff3907b3870fee34bc49c329af1c7d24a4b46b1bdb9878a` |

---

## 2. 工单依赖拓扑与切片总览（to-tickets）

```
T01 [rd] 后端路由组强化 + gateway pcc/ 剥离 + pcc.import.* 扩展 + mcp toolNames
 │
 ▼
T02 [rd] diff.ts + toml-redactor.ts + file-write-lock.ts + takeover-tx.ts + adapters + hooks preview
 │
 ▼
T03 [fe] tokens.ts + styles.tsx + ConfirmModal + DiagnosticsDrawerModal + ControlCenterScreen(5-Tab) + TakeoverTab + TakeoverModal
 ├──▶ T04 [fe] ProvidersTab(3分段+AccountFormModal+RouteGroupModal) + oauth-poller.ts + 删除确认
 └──▶ T05 [fe] McpTab + SkillsTab + HooksTab + QuickImportModal
       │
       ▼ (T04 + T05)
      T06 [qa]/[rd] 全量独立 CR + 真浏览器 E2E QA (pcc.e2e.mjs) + 本机运行态迁移与重载交付
```

| Ticket | 角色 | `blockedBy` | 核心范围 | 关联 TC | 工单链接 |
| --- | --- | --- | --- | --- | --- |
| `T01` | `[rd]` | `[]` | 路由组 `disabled`/原子校验/`test_group` + `gateway.ts` + `pcc.import.*` + `mcp` `toolNames` | `TC-PCCUX-pcc-001`..`003` | [tickets/T01.md](tickets/T01.md) |
| `T02` | `[rd]` | `[T01]` | `diff.ts` + `toml-redactor.ts` + `file-write-lock.ts` + `takeover-tx.ts` + 适配器 + `hooks.preview_cli_group` | `TC-PCCUX-pcc-004`..`007`, `011`(L1) | [tickets/T02.md](tickets/T02.md) |
| `T03` | `[fe]` | `[T02]` | `tokens.ts` + `styles.tsx` + `ConfirmModal` + `DiagnosticsDrawerModal` + 5-Tab 壳层 + `TakeoverTab` + `TakeoverModal` | `TC-PCCUX-pcc-009`(壳层), `011`(前端) | [tickets/T03.md](tickets/T03.md) |
| `T04` | `[fe]` | `[T03]` | `ProvidersTab` 3 分段 + `AccountFormModal` + `RouteGroupModal` + `oauth-poller.ts` + 删账号/路由组确认 | `TC-PCCUX-pcc-008`, `010` | [tickets/T04.md](tickets/T04.md) |
| `T05` | `[fe]` | `[T03]` | `McpTab` + `SkillsTab` + `HooksTab` + `QuickImportModal` | `TC-PCCUX-pcc-012`(对应前端与单测) | [tickets/T05.md](tickets/T05.md) |
| `T06` | `[qa]`/`[rd]` | `[T04, T05]` | 全量独立 CR + 双视口真浏览器 E2E + 本机 `zcode`/`normal`/`simple` 迁移与插件重载 | `TC-PCCUX-pcc-009`..`013` | [tickets/T06.md](tickets/T06.md) |

---

## 3. 全链路追溯矩阵（`REQ → IMP/RISK → CONTRACT/DEC → TC → Ticket`）

| `REQ` / `AC`（`01 v1.0.1`） | `IMP` / `RISK`（`02 v1.3`） | `CONTRACT` / `DEC`（`03 v1.3`） | `TC`（`04 v1.3`） | `Ticket` |
| --- | --- | --- | --- | --- |
| `REQ-PCCUX-pcc-001` / `AC-001` | `IMP-001` / `RISK-004` | `DEC-001`, `DEC-005`, `CONTRACT-007` | `TC-PCCUX-pcc-009` | `T03`, `T06` |
| `REQ-PCCUX-pcc-002` / `AC-002` | `IMP-001` / `RISK-004` | `DEC-001`, `CONTRACT-007` | `TC-PCCUX-pcc-009` | `T03`, `T06` |
| `REQ-PCCUX-pcc-003` / `AC-003` | `IMP-001` / `RISK-005` | `DEC-001`, `DEC-005` | `TC-PCCUX-pcc-009` | `T03`, `T04`, `T06` |
| `REQ-PCCUX-pcc-004` / `AC-004` | `IMP-002` / `RISK-001` | `DEC-002`, `CONTRACT-001`, `002` | `TC-PCCUX-pcc-001`, `010` | `T01`, `T04`, `T06` |
| `REQ-PCCUX-pcc-005` / `AC-005` | `IMP-002` / `RISK-002` | `DEC-002`, `CONTRACT-003` | `TC-PCCUX-pcc-002` | `T01`, `T06` |
| `REQ-PCCUX-pcc-006` / `AC-006` | `IMP-003` / `RISK-003` | `CONTRACT-004` | `TC-PCCUX-pcc-003`, `010` | `T01`, `T05`, `T06` |
| `REQ-PCCUX-pcc-007` / `AC-007` | `IMP-004` / `RISK-006`, `007` | `DEC-003`, `CONTRACT-005`, `006` | `TC-PCCUX-pcc-004`, `005`, `007` | `T02`, `T06` |
| `REQ-PCCUX-pcc-008` / `AC-008` | `IMP-004` / `RISK-006` | `DEC-005`, `CONTRACT-005` | `TC-PCCUX-pcc-011`, `012` | `T03`, `T05`, `T06` |
| `REQ-PCCUX-pcc-009` / `AC-009` | `IMP-004` / `RISK-006` | `CONTRACT-005` | `TC-PCCUX-pcc-011` | `T02`, `T03`, `T06` |
| `REQ-PCCUX-pcc-010` / `AC-010` | `IMP-005` / `RISK-008` | `DEC-004` | `TC-PCCUX-pcc-006` | `T02`, `T06` |
| `REQ-PCCUX-pcc-011` / `AC-011` | `IMP-005` / `RISK-008` | `DEC-004` | `TC-PCCUX-pcc-006` | `T02`, `T06` |
| `REQ-PCCUX-pcc-012` / `AC-012` | `IMP-005` / `RISK-008` | `DEC-004` | `TC-PCCUX-pcc-006` | `T02`, `T06` |
| `REQ-PCCUX-pcc-013` / `AC-013` | `IMP-003`, `005` / `RISK-008` | `03 §7.3` | `TC-PCCUX-pcc-013` | `T06`（编码前禁测） |
| `REQ-PCCUX-pcc-014` / `AC-014` | `IMP-006` / `RISK-005` | `DEC-005` | `TC-PCCUX-pcc-010`, `012` | `T03`, `T04`, `T05`, `T06` |
| `REQ-PCCUX-pcc-015` / `AC-015` | `IMP-006` / `RISK-005` | `DEC-005` | `TC-PCCUX-pcc-008`, `012` | `T04`, `T06` |
| `REQ-PCCUX-pcc-016` / `AC-016` | `IMP-006` / `RISK-005` | `DEC-005`, `CONTRACT-008` | `TC-PCCUX-pcc-012` | `T01`, `T05`, `T06` |
| `REQ-PCCUX-pcc-017` / `AC-017` | `IMP-006` | `DEC-005` | `TC-PCCUX-pcc-012` | `T05`, `T06` |
| `REQ-PCCUX-pcc-018` / `AC-018` | `IMP-004`, `006` / `RISK-009` | `CONTRACT-006`, `DEC-005` | `TC-PCCUX-pcc-007`, `012` | `T02`, `T05`, `T06` |
| `REQ-PCCUX-pcc-019` / `AC-019` | `IMP-006` | `DEC-005` | `TC-PCCUX-pcc-009`, `012` | `T03`, `T04`, `T05`, `T06` |
| `REQ-PCCUX-pcc-020` / `AC-020` | `IMP-007` | 全局工程红线 | CR 只读静态门禁 | `T01`..`T06`（`T06` 全量核验） |
