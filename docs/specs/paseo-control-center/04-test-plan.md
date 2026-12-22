# 04 · 独立测试方案与用例设计 · paseo-control-center

依据 Gate 1–3 批准基线编写，先读 [使用与来源索引](README.md)。采用 S02/S03 的测试文档与过程范围、S08/S14 的工具边界。编码后执行结果归属本插件，记录接口见 §7。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | PCC / 本地 Spec，四门禁批准后生成工单 |
| 文档视角 / 归属服务 | 单仓 / `pcc` |
| 文档 ID / 模板修订 | `DOC-PCC-04-TEST-PLAN` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.0`（历史送审）/ `a5a211b6f33677f4be6f13a0cf82a563660c2e8c51d3ab5f3785b411f4eedbd0` |
| 文档版本 / 内容指纹 | `v1.1`（批准正文指纹）/ `7d6f6846fb7374a13a77c1bc96168a0848aae5122ffc34a5ac865fb5e044ff1b` |
| 文档状态 | `Approved`（Gate 4 独立 CR 增量复审已全部通过并签核） |
| 作者 / 责任人 | `qa-codex-sol`（独立测试设计，未承担实现） |
| 贡献人 / 各服务设计人 | `led` 提供设计基线，前序 QA、SDK 调研提供可测性输入 |
| 独立评审人 / led 核验人 | `reviewer-codex-astra`（`v1.0` `/tmp/opencode/pcc-gate4-cr.md`、`v1.1` `APPROVED` `/tmp/opencode/pcc-gate4-cr-r2.md`） / `led`（已核验 01–04 全部指纹对应关系） |
| 更新日期 / 来源核查日期 | 2026-12-01 / 2026-12-01 |
| 关联文档与精确版本 | 见下表 |
| 共享总纲 / 共享契约 | 单仓，模块共享契约由 03 §4 冻结 |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins`，当前 `main`；脚本拟落 `paseo-control-center/tests/` |
| 适用 / 裁剪 | 单元、文件、真实线协议、隔离宿主浏览器和兼容冒烟；独立 BFF、外部数据库/MQ、多租户、跨仓切片不适用 |
| Gate / 审批对应版本 | `Gate 4` / `Approved · v1.1 · 正文送审指纹 7d6f6846fb7374a13a77c1bc96168a0848aae5122ffc34a5ac865fb5e044ff1b` |

| 输入 | Gate 审定版本与送审指纹 | 当前带审批记录文件完整 SHA-256 |
| --- | --- | --- |
| [01 PRD](01-prd.md) | Gate 1 v1.2 Approved · `a13d58fd9f9ccacca427e7db7e04182af583391363bc171ed183eed2d7ae8eb2` | `ef1d7473714254743270a80ff51195ed9bfc6647bcb5c26bae5762c3a3e00386` |
| [02 影响分析](02-impact-analysis.md) | Gate 2 v1.1 Approved · `7843e5980ac68e5322c0a25fdef96fa5b019583f0261c1a3551c33165af35812` | `836e7e4b093dd0b49fe38fc4f23bbb16681937900561d13bf493055b2a8824fb` |
| [03 技术方案](03-tech-spec.md) | Gate 3 v1.3 Approved · `54ef5ddc062b4db11afd37fb6c65c2c06735ed834b7b0081aef92efed1d99a71` | `29931bae99a277e641e331601b3a436bec62edcc4a3271b3a3cc89df88c6f2fd` |

送审指纹与独立 CR 原报告 `/tmp/opencode/pcc-gate1-cr-r3.md`、`/tmp/opencode/pcc-gate2-cr-r2.md`、`/tmp/opencode/pcc-gate3-cr-r4.md` 一致。方案使用当前文件。当前完整字节与送审指纹不同，签核前由 CR、led 核对对应关系。可测性与 SDK 参考分别为 `/tmp/opencode/pcc-gate1-qa.md`、`/tmp/opencode/pcc-research-paseo-sdk.md`，属于静态证据。

## 1. 策略、入口与覆盖

### 1.1 各服务独立入口

| 变更面 / 调用方 | 自身入口与环境 | runner / 依赖 | 结论与归属 |
| --- | --- | --- | --- |
| Client UI | 隔离宿主单一侧边栏入口 | e2e 技能 + Playwright + 独立 Chrome，真实宿主 RPC/订阅 | UI、键盘、错误和磁盘闭环，M5 `tests/e2e/pcc.e2e.mjs --isolated` |
| Plugin Server | 宿主 RPC/Subscription、Settings、addHook、启停 | Node 集成与隔离 Daemon，真实文件 | 配置、事务、凭据、发布/恢复，T0 `tests/core/`、M3 `tests/skills/`、M4 `tests/hooks/`、M5 `tests/integration/` |
| LLM 数据面 | HTTP/SSE 四种线协议及模型列表 | 真实回环、独立解码器、上游 Mock | 协议、状态机与基准，M1 `tests/providers/` |
| MCP 数据面 | JSON-RPC 2.0 Streamable HTTP | MCP SDK 加独立线采集，stdio/HTTP/SSE fixture | 权限、预算、生命周期，M2 `tests/mcp/` |
| 只回归调用方 | 5 CLI 原生入口、Paseo metadata、Magpie 0.1.x 源目录 | 锁版原生客户端、隔离 HOME、Magpie 合成结构及占位进程 | 配置解析和运行冒烟分别留证，M5 `tests/integration/` 及可选 `tests/integration/smoke/` |

实线表示真实调用与文件访问，虚线表示本地上游桩、占位观测或拒绝边界。

```mermaid
flowchart LR
    subgraph BOX["隔离用户或 VM · 唯一产品可写根 SANDBOX_ROOT"]
      B["Chrome 独立 Profile"] -->|"真实 RPC 与订阅"| D["Paseo Daemon 0.18.2"]
      D --> P["PCC Plugin Server"]
      P --> H["PCC 回环 HTTP"]
      R["协议客户端与锁版 CLI"] -->|"HTTP / SSE / Bearer"| H
      P --> G["SandboxPathGuard · realpath"]
      G --> F["合成 HOME、XDG、Vault、快照、journal"]
      H -.-> L["LLM / OAuth 本地 Mock"]
      H -.-> M["MCP stdio / HTTP / SSE fixture"]
      O["本轮 3460 / 3425 占位"] -.->|"占用端口 / 存活观测"| H
    end
    G -.->|"拒绝写入"| X["根外只读合成哨兵"]
    P -.->|"拒绝访问"| Y["宿主 HOME、主 Daemon、厂商网络"]
    Q["QA runner"] -->|"只读比较"| W["主仓脏文件 SHA-256 基线"]
    Q --> B
```

### 1.2 需求、风险与用例追溯

以下矩阵中的契约 001–006、008–009 为 v1，007 兼容 Magpie 0.1.x；DEC 与 IMP 分别绑定 03 v1.3、02 v1.1。P0 覆盖安全、核心协议、数据恢复及发布门禁，P1 覆盖管理体验与兼容冒烟。§5.1 提供入口、DATA、MOCK 与 EVID 正向索引；下表提供反查。QA 执行测试，led 落实外部冒烟的授权与版本资源。

| 基线追溯 ID | 对应 TC |
| --- | --- |
| `AC-PCC-pcc-001` | `TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `AC-PCC-pcc-002` | `TC-PCC-pcc-001`、`TC-PCC-pcc-025` |
| `AC-PCC-pcc-003` | `TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-025` |
| `AC-PCC-pcc-004` | `TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-004`、`TC-PCC-pcc-005`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `AC-PCC-pcc-005` | `TC-PCC-pcc-010`、`TC-PCC-pcc-011` |
| `AC-PCC-pcc-006` | `TC-PCC-pcc-012` |
| `AC-PCC-pcc-007` | `TC-PCC-pcc-013`、`TC-PCC-pcc-025` |
| `AC-PCC-pcc-008` | `TC-PCC-pcc-014`、`TC-PCC-pcc-015`、`TC-PCC-pcc-025` |
| `AC-PCC-pcc-009` | `TC-PCC-pcc-016`、`TC-PCC-pcc-017`、`TC-PCC-pcc-019` |
| `AC-PCC-pcc-010` | `TC-PCC-pcc-016`、`TC-PCC-pcc-019`、`TC-PCC-pcc-025` |
| `AC-PCC-pcc-011` | `TC-PCC-pcc-018`、`TC-PCC-pcc-019`、`TC-PCC-pcc-025` |
| `AC-PCC-pcc-012` | `TC-PCC-pcc-019`、`TC-PCC-pcc-020`、`TC-PCC-pcc-025` |
| `AC-PCC-pcc-013` | `TC-PCC-pcc-021`、`TC-PCC-pcc-025` |
| `AC-PCC-pcc-014` | `TC-PCC-pcc-022`、`TC-PCC-pcc-025` |
| `AC-PCC-pcc-015` | `TC-PCC-pcc-023`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `AC-PCC-pcc-016` | `TC-PCC-pcc-008`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `AC-PCC-pcc-017` | `TC-PCC-pcc-009`、`TC-PCC-pcc-018`、`TC-PCC-pcc-027` |
| `AC-PCC-pcc-018` | `TC-PCC-pcc-007`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `AC-PCC-pcc-019` | `TC-PCC-pcc-006` |
| `AC-PCC-pcc-020` | `TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `REQ-PCC-pcc-001` | `TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `REQ-PCC-pcc-002` | `TC-PCC-pcc-001`、`TC-PCC-pcc-025` |
| `REQ-PCC-pcc-003` | `TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-004`、`TC-PCC-pcc-005`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `REQ-PCC-pcc-004` | `TC-PCC-pcc-010`、`TC-PCC-pcc-011` |
| `REQ-PCC-pcc-005` | `TC-PCC-pcc-012` |
| `REQ-PCC-pcc-006` | `TC-PCC-pcc-013`、`TC-PCC-pcc-014`、`TC-PCC-pcc-015`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `REQ-PCC-pcc-007` | `TC-PCC-pcc-016`、`TC-PCC-pcc-017`、`TC-PCC-pcc-019`、`TC-PCC-pcc-025` |
| `REQ-PCC-pcc-008` | `TC-PCC-pcc-018`、`TC-PCC-pcc-019`、`TC-PCC-pcc-025` |
| `REQ-PCC-pcc-009` | `TC-PCC-pcc-019`、`TC-PCC-pcc-020`、`TC-PCC-pcc-025` |
| `REQ-PCC-pcc-010` | `TC-PCC-pcc-021`、`TC-PCC-pcc-022`、`TC-PCC-pcc-025` |
| `REQ-PCC-pcc-011` | `TC-PCC-pcc-023`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `REQ-PCC-pcc-012` | `TC-PCC-pcc-008`、`TC-PCC-pcc-009`、`TC-PCC-pcc-018`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `REQ-PCC-pcc-013` | `TC-PCC-pcc-006`、`TC-PCC-pcc-007`、`TC-PCC-pcc-009`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `REQ-PCC-pcc-014` | `TC-PCC-pcc-002`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `IMP-PCC-pcc-001` | `TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `IMP-PCC-pcc-002` | `TC-PCC-pcc-001`、`TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-004`、`TC-PCC-pcc-005`、`TC-PCC-pcc-007`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `IMP-PCC-pcc-003` | `TC-PCC-pcc-010`、`TC-PCC-pcc-011`、`TC-PCC-pcc-012`、`TC-PCC-pcc-013`、`TC-PCC-pcc-014`、`TC-PCC-pcc-015`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `IMP-PCC-pcc-004` | `TC-PCC-pcc-007`、`TC-PCC-pcc-009`、`TC-PCC-pcc-016`、`TC-PCC-pcc-017`、`TC-PCC-pcc-018`、`TC-PCC-pcc-019`、`TC-PCC-pcc-020`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `IMP-PCC-pcc-005` | `TC-PCC-pcc-021`、`TC-PCC-pcc-022`、`TC-PCC-pcc-025` |
| `IMP-PCC-pcc-006` | `TC-PCC-pcc-023`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `IMP-PCC-pcc-007` | `TC-PCC-pcc-006`、`TC-PCC-pcc-007`、`TC-PCC-pcc-008`、`TC-PCC-pcc-009`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `RISK-PCC-001` | `TC-PCC-pcc-001`、`TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-004`、`TC-PCC-pcc-005`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `RISK-PCC-002` | `TC-PCC-pcc-023`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `RISK-PCC-003` | `TC-PCC-pcc-010`、`TC-PCC-pcc-011`、`TC-PCC-pcc-012` |
| `RISK-PCC-004` | `TC-PCC-pcc-014`、`TC-PCC-pcc-015` |
| `RISK-PCC-005` | `TC-PCC-pcc-012`、`TC-PCC-pcc-014`、`TC-PCC-pcc-015` |
| `RISK-PCC-006` | `TC-PCC-pcc-012` |
| `RISK-PCC-007` | `TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `RISK-PCC-008` | `TC-PCC-pcc-009`、`TC-PCC-pcc-016`、`TC-PCC-pcc-017`、`TC-PCC-pcc-018`、`TC-PCC-pcc-019`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `RISK-PCC-009` | `TC-PCC-pcc-008`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `RISK-PCC-010` | `TC-PCC-pcc-006`、`TC-PCC-pcc-007`、`TC-PCC-pcc-009`、`TC-PCC-pcc-013`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `RISK-PCC-011` | `TC-PCC-pcc-019`、`TC-PCC-pcc-020`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025` |
| `RISK-PCC-012` | `TC-PCC-pcc-001`、`TC-PCC-pcc-021`、`TC-PCC-pcc-022`、`TC-PCC-pcc-025` |
| `REQ-PCC-pcc-NFR-01`（NFR-01） | `TC-PCC-pcc-011` |
| `REQ-PCC-pcc-NFR-02`（NFR-02） | `TC-PCC-pcc-017`、`TC-PCC-pcc-018` |
| `REQ-PCC-pcc-NFR-03`（NFR-03） | `TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-004`、`TC-PCC-pcc-005`、`TC-PCC-pcc-008`、`TC-PCC-pcc-016`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `REQ-PCC-pcc-NFR-04`（NFR-04） | `TC-PCC-pcc-006`、`TC-PCC-pcc-007`、`TC-PCC-pcc-009`、`TC-PCC-pcc-013`、`TC-PCC-pcc-014`、`TC-PCC-pcc-015`、`TC-PCC-pcc-018`、`TC-PCC-pcc-023`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `REQ-PCC-pcc-NFR-05`（NFR-05） | `TC-PCC-pcc-020`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `CONTRACT-PCC-pcc-001` | `TC-PCC-pcc-008`、`TC-PCC-pcc-009`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `CONTRACT-PCC-pcc-002` | `TC-PCC-pcc-001`、`TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-004`、`TC-PCC-pcc-005`、`TC-PCC-pcc-007`、`TC-PCC-pcc-008`、`TC-PCC-pcc-013`、`TC-PCC-pcc-014`、`TC-PCC-pcc-015`、`TC-PCC-pcc-016`、`TC-PCC-pcc-018`、`TC-PCC-pcc-019`、`TC-PCC-pcc-020`、`TC-PCC-pcc-021`、`TC-PCC-pcc-022`、`TC-PCC-pcc-023`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `CONTRACT-PCC-pcc-003` | `TC-PCC-pcc-009`、`TC-PCC-pcc-010`、`TC-PCC-pcc-011`、`TC-PCC-pcc-012`、`TC-PCC-pcc-013`、`TC-PCC-pcc-014`、`TC-PCC-pcc-015`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `CONTRACT-PCC-pcc-004` | `TC-PCC-pcc-009`、`TC-PCC-pcc-016`、`TC-PCC-pcc-017`、`TC-PCC-pcc-018`、`TC-PCC-pcc-019`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `CONTRACT-PCC-pcc-005` | `TC-PCC-pcc-001`、`TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-004`、`TC-PCC-pcc-005`、`TC-PCC-pcc-007`、`TC-PCC-pcc-023`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `CONTRACT-PCC-pcc-006` | `TC-PCC-pcc-006`、`TC-PCC-pcc-007`、`TC-PCC-pcc-009`、`TC-PCC-pcc-013`、`TC-PCC-pcc-014`、`TC-PCC-pcc-015`、`TC-PCC-pcc-020`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `CONTRACT-PCC-pcc-007` | `TC-PCC-pcc-007`、`TC-PCC-pcc-019`、`TC-PCC-pcc-020`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025` |
| `CONTRACT-PCC-pcc-008` | `TC-PCC-pcc-021`、`TC-PCC-pcc-022`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `CONTRACT-PCC-pcc-009` | `TC-PCC-pcc-023`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `DEC-PCC-pcc-001` | `TC-PCC-pcc-001`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `DEC-PCC-pcc-002` | `TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `DEC-PCC-pcc-003` | `TC-PCC-pcc-006`、`TC-PCC-pcc-007`、`TC-PCC-pcc-008`、`TC-PCC-pcc-009`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026` |
| `DEC-PCC-pcc-004` | `TC-PCC-pcc-001`、`TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `DEC-PCC-pcc-005` | `TC-PCC-pcc-010`、`TC-PCC-pcc-011`、`TC-PCC-pcc-012` |
| `DEC-PCC-pcc-006` | `TC-PCC-pcc-012`、`TC-PCC-pcc-013`、`TC-PCC-pcc-014`、`TC-PCC-pcc-015`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `DEC-PCC-pcc-007` | `TC-PCC-pcc-009`、`TC-PCC-pcc-016`、`TC-PCC-pcc-017`、`TC-PCC-pcc-018`、`TC-PCC-pcc-019`、`TC-PCC-pcc-020`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-027` |
| `DEC-PCC-pcc-008` | `TC-PCC-pcc-021`、`TC-PCC-pcc-022`、`TC-PCC-pcc-023`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |
| `DEC-PCC-pcc-009` | `TC-PCC-pcc-002`、`TC-PCC-pcc-003`、`TC-PCC-pcc-004`、`TC-PCC-pcc-005`、`TC-PCC-pcc-006`、`TC-PCC-pcc-007`、`TC-PCC-pcc-008`、`TC-PCC-pcc-019`、`TC-PCC-pcc-020`、`TC-PCC-pcc-024`、`TC-PCC-pcc-025`、`TC-PCC-pcc-026`、`TC-PCC-pcc-027` |

## 2. 环境、版本与可复跑执行设计

| ENV / 服务 | actual worktree / 入口 | 版本与取证 | 授权与隔离 |
| --- | --- | --- | --- |
| `ENV-PCC-core` / pcc | `/Users/didi/paseo-plugins` 候选分支，Node 集成与 loopback；性能锁定 macOS arm64 | 记录 HEAD、工作树差异指纹、Node/tsc、lockfile、SDK/MCP SDK 和候选包 SHA-256；性能另记系统、CPU、内存与负载 | 独立测试用户或 VM 提供进程级文件边界。动态端口绑定 127.0.0.1:0。3460/3425 专属环境串行，若已被外部进程使用则阻塞 |
| `ENV-PCC-browser` / pcc | 同一候选构建，隔离 Paseo Daemon 0.18.2 + 独立 Chrome | 固定 SDK 0.18.1，记录 Daemon/Chrome/Playwright 实际版本、插件及宿主 Web 资产指纹、WS 目标 | 优先锁定本地宿主资产。若使用 Web 宿主，仅允许其静态资产来源、当轮 WS 及本地 fixture，关闭 relay |
| `ENV-PCC-compat` / pcc | 同一构建，锁版 CLI、Paseo Desktop 与最低声明版 | 03 §1.1 声明宿主最低 0.18.1。实测组合记录 0.18.2、AGY 1.5.20、Codex 0.172.0、Claude 2.1.332、Pi 1.6.0、OpenCode 1.19.6。0.17.5 属 PRD 早期目标，兼容结论绑定实际测试版本 | CLI 默认仅 loopback。真实厂商仅在独立测试账号及网络授权齐备后冒烟 |

### 2.1 Runner 方案字段

下列脚本与文件为待实施入口。命令从 `/Users/didi/paseo-plugins/paseo-control-center` 执行；`PCC_RUN_ID` 和 `PCC_SANDBOX_ROOT` 由 runner 分配。产物逻辑路径为 `tests/e2e/artifacts/<runId>/`，本轮实际目录映射到沙箱内，禁止写共享工作区。

T0 独占交付 `tests/core/helpers/` 下的共享 DATA/MOCK 夹具、沙箱辅助与 `runner.ts`（预检、seed、cleanup）。T0 合并后供 M1–M4 和 M5 只读复用。M5 独占真浏览器入口 `tests/e2e/pcc.e2e.mjs` 和可选真 CLI/厂商冒烟入口 `tests/integration/smoke/run.ts`，在各模块合入后运行。

| 步骤 | 命令 / 参数 / 判定 |
| --- | --- |
| 预检 | `node --import tsx tests/core/helpers/runner.ts preflight --run-id "$PCC_RUN_ID" --root "$PCC_SANDBOX_ROOT"`，核对版本、资产、隔离、主仓基线、端口归属与出站规则。失败退出 2 |
| seed / 桩 | `node --import tsx tests/core/helpers/runner.ts seed --run-id "$PCC_RUN_ID" --root "$PCC_SANDBOX_ROOT" --seed 4242`，输出 manifest。选中 DATA/MOCK 由测试进程的 before fixture 初始化并登记，等就绪握手、清零请求计数再执行 |
| Node 与类型 | `npm run typecheck`。T0 在 `package.json` 定义 M5 全量验收的 `npm test` 为 `node --import tsx --test --test-concurrency=1 tests/core/*.test.ts tests/providers/*.test.ts tests/mcp/*.test.ts tests/skills/*.test.ts tests/hooks/*.test.ts tests/integration/*.test.ts`。单条用 `node --import tsx --test --test-concurrency=1 --test-name-pattern "$PCC_TC_ID" "$PCC_TEST_FILE"`。测试标题以前缀完整 TC ID 命名 |
| 真浏览器与兼容 | `node tests/e2e/pcc.e2e.mjs --isolated`，由 runner 分配 runId 和沙箱，复用 [既有隔离 Daemon 与 Chrome 方案](../../../paseo-multi-repo/tests/e2e/README.md) 的启动方式，专属 workspace 只加载 PCC。TC 027 可选冒烟按前提显式运行 `node --import tsx tests/integration/smoke/run.ts --run-id "$PCC_RUN_ID" --root "$PCC_SANDBOX_ROOT"` |
| 时钟 / 超时 | 冻结业务时钟 `2026-12-01T00:00:00Z`（UTC），单调时钟计真实性能与 socket 超时。普通场景 15 s、冷启动或浏览器场景 60 s；外部冒烟按授权限时。记录客户端默认和注入的阈值。并发仅按用例所列屏障驱动，不自动重跑 |
| cleanup / 恢复 | finally 执行 §3.3。崩溃后运行 `node --import tsx tests/core/helpers/runner.ts cleanup --run-id "$PCC_RUN_ID" --root "$PCC_SANDBOX_ROOT" --manifest "$PCC_SANDBOX_ROOT/manifest.json" --resume`。复跑用新 runId，旧轮资源先登记释放或隔离 |
| 输出 / 退出码 | 记录命令与指纹、`typecheck.log`、`node.tap`、`playwright.json`、按 TC 归属的脱敏网络/日志/截图、`manifest.json`、`cleanup.json`。退出 0 要求当轮断言及清理满足，1 为失败，2 为阻塞。保留首轮结果 |

Node 全量按文件串行，各文件的 TC 默认串行。`TC-PCC-pcc-008` 与 `TC-PCC-pcc-024` 分别在各自用例内取得 3425，完成 `finally` 并验证端口已释放后才进入下一文件。独立跑票或复跑时，同一测试环境也须串行安排涉及固定端口或性能的命令。`TC-PCC-pcc-011` 和 `TC-PCC-pcc-017` 采样时测试环境由该用例独占，真浏览器与可选冒烟在 Node 全量结束后依次运行。`TC-PCC-pcc-011` 仍按每批 10 个请求并发采样。

## 3. DATA：数据构造、隔离与精确清理

### 3.1 数据集矩阵

所有 DATA 均为 v1，生成器和原始输入指纹随运行登记，计划路径 `tests/core/helpers/fixtures/data/<ID后缀>/`。每项实际构造还需使用 §5.2 对应卡片中固定的输入。

| DATA ID | 用途与确定性构造 |
| --- | --- |
| `DATA-PCC-pcc-001` | 采用 02 §1.2、03 §2.5 的 6 目标字段，分别赋态 AGY Unmanaged、Codex Magpie-Managed、Claude TakenOver、Pi Drifted、OpenCode ParseError（字节 `{`）、Paseo Missing。成功迁移组每目标用有效起始配置。Codex 合成 23435 字节含编号注释与未知节的 TOML；Pi 默认及回退与 Paseo metadata 用 `magpie/group/normal`、`magpie/group/complex` |
| `DATA-PCC-pcc-002` | Claude 两 JSON 与 Pi 三 JSON，分别持有接管前、接管后、还原前、故障后文件存在性/字节指纹。不同 opId、第二写入点、读回、终态 journal 与回包丢失单独用隔离副本 |
| `DATA-PCC-pcc-003` | 按 runId 生成不同假 API Key、OAuth access/refresh、敏感 env/header、快照原始值、局部 Bearer 和唯一 7 字符短值。宽目录 0755、文件 0644、坏 JSON 字节 `{"keys":`；扫描字典只存内存 |
| `DATA-PCC-pcc-004` | 3460 与 3425 独占占位握手，3461 备用。端口输入 80、70000、3460.5、空值、1023、1024、65535、65536；未注册 agent 名 `unknown` |
| `DATA-PCC-pcc-005` | 四线协议，路由模型 `qa-model`、上游模型 `mock-model`。固定文本、并行工具、转义、UTF-8、usage、终止值及配对采时按 TC 010–011 |
| `DATA-PCC-pcc-006` | Codex/Claude/AGY 各 O1、O2，凭据 epoch 独立，固定业务时钟，双请求屏障，组 `default-code`，优先 A 后备 B |
| `DATA-PCC-pcc-007` | MCP 三传输功能组与 24 就绪上游性能组，`s01` 至 `s24` 各一个 echo，A/B 不同权限，替换前后不同工具名，多字节生成按 TC 018 |
| `DATA-PCC-pcc-008` | Magpie 0.1.x 合成 library 24 项，11 stdio、13 HTTP 类（含 SSE），冲突项 s02/s03，坏规格 s04 计入 24，minimax 指回 3425，另含缓存、未纳管 agent 及 0644 只读来源样本 |
| `DATA-PCC-pcc-009` | `~/.agents/skills/qa-s1/SKILL.md` 含 name、description、未知元数据与正文 `old-body`；5 CLI 软链路径及冲突矩阵 |
| `DATA-PCC-pcc-010` | 用户组 U、herdr 组 H、未知外部组 X，含重复事件匹配、顺序、参数和未知字段；真实 addHook 触发测试计数哨兵 |
| `DATA-PCC-pcc-011` | 已检查可退场基线，OpenCode Missing。单因素变更 Pi fallback、Paseo metadata、minimax、配置指纹、端口或 Token 纪元 |
| `DATA-PCC-pcc-012` | 根外只读合成哨兵、主仓脏文件清单和字节哈希，根内逃逸链及父目录链，合成宿主环境标记、独立 HOME/Chrome 工作目录 |

### 3.2 每个 DATA 的构造契约

§3.1 与 §5.2 的字段实例化各数据集 v1，关联 TC 见 §5.1。tenant 为 `local-sandbox`，默认 seed 4242、UTC。每 worker 与用例命名空间分隔。按明确路径排他创建，重复 seed 仅复用 manifest 证明同 runId/worker 且阶段、指纹一致的资源。记录路径、存在性、mode、字节哈希或链接靶、创建证明、关联 opId 与资源归属。冲突或归属不明即停止。源 fixture 基线和外部资源只读；测试原始敏感夹具仅在权限保护的沙箱留存，恢复后清理。脱敏失败复现与清理报告保留 7 天。

### 3.3 Manifest 格式和生命周期

```json
{
  "dataId": "DATA-PCC-pcc-002",
  "fixtureVersion": "v1",
  "runId": "example-run",
  "namespace": "example-run/worker-0",
  "tenantId": "local-sandbox",
  "seed": 4242,
  "clock": "2026-12-01T00:00:00Z",
  "timeZone": "UTC",
  "createdIds": [
    {"service":"pcc","resourceType":"snapshot","id":"example-snapshot","tenantId":"local-sandbox","creationEvidence":"realpath and hash recorded","operationId":"example-op","cleanupState":"待清理"}
  ],
  "ports": [],
  "processes": [],
  "stubIds": [],
  "cleanupCheckpoint": "尚未开始"
}
```

```mermaid
flowchart TD
    A["预检工作区、唯一根、哨兵和端口"] --> B["生成 DATA，采集存在性、字节与权限基线"]
    B --> C["启动桩和占位进程，登记端口、PID 与起始时间"]
    C --> D["执行 TC，登记 opId、快照和写入步骤"]
    B -.->|"部分 seed"| F
    C -.->|"就绪失败"| F
    D -->|"正常、断言失败或中断恢复"| F["finally：关闭请求、浏览器、定时器和 Daemon"]
    F --> G["证实占位仍存活，再关闭本轮桩与占位，释放端口"]
    G --> H["采集恢复证据，按清单清理快照和生成文件"]
    H --> I{"PID、监听、哨兵和仓库基线符合？"}
    I -->|"是"| J["留存脱敏证据、清理清单"]
    I -->|"否"| K["保留故障检查点，按 manifest 恢复"]
    K --> F
```

每次 finally 先撤销请求及定时器，关闭浏览器和 MCP 会话，停止本轮宿主和插件，再证明占位进程存活。runner 关闭自有 fixture 和占位进程，按 PID+起始时间+进程组核验归属后才可升级停止。逐个回绑登记端口并核查 PID/定时器残留为 0。对比根外哨兵和主仓路径、类型、字节 SHA-256。仅移除本轮明确登记的文件、软链本身和空目录，禁止跟随软链或清理宿主 worktree。漏清或中断依 manifest 最后检查点续跑，归属不明则阻塞并由 QA 报 led。

## 4. MOCK：优先复用接缝，区分源码与运行时影响

### 4.1 推荐顺序与适用边界

真实 UI → Daemon → RPC 和真实协议客户端优先。上游故障使用外置 Base URL 或本地协议 fixture；磁盘故障用 03 的 `FaultInjector`，OAuth 用 `Clock` 和 `OAuthProviderEndpoints`。浏览器路由只用于可匹配 HTTP 流量，WS RPC 使用调用侧测试接缝。不做共享代理/DNS/证书改写、生产测试开关或全局 reset。回环 HTTP/stdio 不提供真实厂商 TLS/SNI、DNS 与账号证据；真实网络补测见 TC 027。

### 4.2 故障分类与断言

| 故障 | 注入与观测 | 断言 |
| --- | --- | --- |
| 连接失败 | 保留的本轮未监听端口，连接被拒，A 应用请求 0 | 前置失败 B=1 |
| 读取超时 | A 已解析完整请求并通知 barrier，无 HTTP 状态返回 | 读预算触发 504 / UPSTREAM_RESULT_UNKNOWN，B=0 |
| HTTP 504 / 503 | A 明确发送状态并在预算内收到 | 模糊 504 B=0，前置 503 B=1 |
| 业务拒绝 | 400/403/404/422 或 AGY 假性 429 | 相应 4xx，假 429 映射 400，Active，B=0 |
| 首语义后 EOF | 客户端已解码文本或首工具片段，再放行 close | STREAM_ABORTED_AFTER_OUTPUT，协议错误终止，B=0 |
| 鉴权失败或真实限流 | 401、刷新 invalid_grant、真实 429 | 同 epoch 且 B 可用，前两者 AuthExpired、后者 Cooldown、B=1 |
| RPC 回包丢失 | 传输消费者缺结果，服务到达/落盘有独立证据 | Unknown，经 `pcc.tx.get` 与 scan 对账 |

### 4.3 每个 MOCK 的桩契约

桩版本均 v1，计划文件在 `tests/core/helpers/fixtures/mocks/<ID后缀>/`。按独占实例和协议既有字段匹配，runId 仅存在测试控制面。装载前记录文件指纹、版本、实例、端口、阈值及原配置；未匹配流量记录并失败，禁止真实透传。计数、顺序、负断言见各卡。只卸载本轮 handler/进程，恢复原沙箱配置并跑正常对照。

| MOCK ID | 真实边与精确匹配 | 响应、观察及局限 |
| --- | --- | --- |
| `MOCK-PCC-pcc-001` | 真实文件经 FaultInjector，以 opId、路径、阶段、次数命中 | 单点或终态两次失败，记录写入/rename/barrier。其余走真实磁盘 |
| `MOCK-PCC-pcc-002` | HTTP/SSE，按独占账号 listener、method、path、model、stream 命中 | 四线协议、真实 status、半包/合包、延迟及提前 EOF。生产厂商边界见 027 |
| `MOCK-PCC-pcc-003` | OAuth endpoints，按 provider、authorize/token/code-assist method/path、state、grant 匹配 | 授权/刷新/回调，双 epoch 门闩；计数请求和后续鉴权，禁存原值 |
| `MOCK-PCC-pcc-004` | stdio/HTTP/SSE，按进程、JSON-RPC id/method、session、工具名命中 | 计数 initialize/list/call，注入崩溃、超时与迟到，记录旧连接关闭 |
| `MOCK-PCC-pcc-005` | RPC 消费侧按 RPC 名和 opId 丢 1 次回包或请求送达前拦 1 次 | 观测实际送达与 journal；真实对账调用照常，025 为无拦截对照 |
| `MOCK-PCC-pcc-006` | 隔离宿主真实 addHook 注册测试探针，匹配固定事件和 ruleId | 每轮在沙箱计数及采脱敏日志；外部 hook 脚本为合成替身 |

### 4.4 Playwright 路由示例的适配

宿主管理经 RPC/WS，TC 005 使用消费侧单次回包 fixture，按 opId 精确卸载。TC 025 不拦截或伪造 RPC 响应，执行真实宿主闭环并被动记录网络；浏览器仅准许锁定资产来源、当轮 WS/回环端点。服务提供方证据来自相应独立入口。

### 4.5 WireMock JSON 桩示例的适配

复用 Node 独占 HTTP fixture 保留 socket 行为及 SSE 切片。读超时仅匹配 `POST /v1/chat/completions`、账号 A 与 `model=mock-model`，解析完整请求后释放 accepted 门闩，挂起到客户端 80 ms 注入预算触发。A=1，收到 HTTP 状态数=0，B=0。另设即时返回实际 HTTP 504 的 handler，两组使用独立实例。各轮撤销对应 handler、关闭 socket、恢复 Base URL 并执行 200 对照。

## 5. TC：详细用例设计

### 5.1 用例索引

| TC / 优先级 / 场景 | 自身入口 | AC / RISK / CONTRACT / DEC | DATA / MOCK v1 | 计划 EVID |
| --- | --- | --- | --- | --- |
| `TC-PCC-pcc-001` P0 六状态扫描 | 宿主 RPC / UI | `AC-PCC-pcc-002` / `RISK-PCC-001`、`RISK-PCC-012` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-005` / `DEC-PCC-pcc-001`、`DEC-PCC-pcc-004` | `DATA-PCC-pcc-001` / 真实文件或宿主，无桩 | `EVID-PCC-pcc-001` |
| `TC-PCC-pcc-002` P0 六适配器接管、还原 | 宿主 RPC / 文件 | `AC-PCC-pcc-003`、`AC-PCC-pcc-004` / `RISK-PCC-001` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-005` / `DEC-PCC-pcc-004`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-001` / 真实文件或宿主，无桩 | `EVID-PCC-pcc-002` |
| `TC-PCC-pcc-003` P0 预览漂移与接管回滚 | 宿主 RPC / 文件 | `AC-PCC-pcc-003`、`AC-PCC-pcc-004` / `RISK-PCC-001` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-005` / `DEC-PCC-pcc-004`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-001`、`DATA-PCC-pcc-002` / `MOCK-PCC-pcc-001` | `EVID-PCC-pcc-003` |
| `TC-PCC-pcc-004` P0 双前像与坏快照 | 宿主 RPC / 文件 | `AC-PCC-pcc-004` / `RISK-PCC-001` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-005` / `DEC-PCC-pcc-009` | `DATA-PCC-pcc-001`、`DATA-PCC-pcc-002` / `MOCK-PCC-pcc-001` | `EVID-PCC-pcc-004` |
| `TC-PCC-pcc-005` P0 终态 journal 与对账 | 宿主 RPC / UI | `AC-PCC-pcc-004` / `RISK-PCC-001` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-005` / `DEC-PCC-pcc-009` | `DATA-PCC-pcc-002` / `MOCK-PCC-pcc-001`、`MOCK-PCC-pcc-005` | `EVID-PCC-pcc-005` |
| `TC-PCC-pcc-006` P0 Vault 权限、损坏拒绝 | Vault / 文件 | `AC-PCC-pcc-019` / `RISK-PCC-010` / `CONTRACT-PCC-pcc-006` / `DEC-PCC-pcc-003`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-003` / `MOCK-PCC-pcc-001` | `EVID-PCC-pcc-006` |
| `TC-PCC-pcc-007` P0 全量凭据泄露扫描 | RPC / HTTP / 文件 | `AC-PCC-pcc-018` / `RISK-PCC-010` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-005`、`CONTRACT-PCC-pcc-006`、`CONTRACT-PCC-pcc-007` / `DEC-PCC-pcc-003`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-003`、`DATA-PCC-pcc-008`、`DATA-PCC-pcc-012` / 真实文件或宿主，无桩 | `EVID-PCC-pcc-007` |
| `TC-PCC-pcc-008` P0 端口冲突和设置 | Settings / HTTP | `AC-PCC-pcc-016` / `RISK-PCC-009` / `CONTRACT-PCC-pcc-001`、`CONTRACT-PCC-pcc-002` / `DEC-PCC-pcc-003`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-004`、`DATA-PCC-pcc-012` / 真实文件或宿主，无桩 | `EVID-PCC-pcc-008` |
| `TC-PCC-pcc-009` P0 数据面鉴权与轮换 | 回环 HTTP / MCP | `AC-PCC-pcc-017` / `RISK-PCC-008`、`RISK-PCC-010` / `CONTRACT-PCC-pcc-001`、`CONTRACT-PCC-pcc-003`、`CONTRACT-PCC-pcc-004`、`CONTRACT-PCC-pcc-006` / `DEC-PCC-pcc-003`、`DEC-PCC-pcc-007` | `DATA-PCC-pcc-003`、`DATA-PCC-pcc-004`、`DATA-PCC-pcc-005`、`DATA-PCC-pcc-007` / `MOCK-PCC-pcc-002`、`MOCK-PCC-pcc-004` | `EVID-PCC-pcc-009` |
| `TC-PCC-pcc-010` P0 13 路线协议 | Gateway HTTP/SSE | `AC-PCC-pcc-005` / `RISK-PCC-003` / `CONTRACT-PCC-pcc-003` / `DEC-PCC-pcc-005` | `DATA-PCC-pcc-005` / `MOCK-PCC-pcc-002` | `EVID-PCC-pcc-010` |
| `TC-PCC-pcc-011` P0 网关首事件性能 | Gateway HTTP/SSE | `AC-PCC-pcc-005` / `RISK-PCC-003` / `CONTRACT-PCC-pcc-003` / `DEC-PCC-pcc-005` | `DATA-PCC-pcc-005` / `MOCK-PCC-pcc-002` | `EVID-PCC-pcc-011` |
| `TC-PCC-pcc-012` P0 错误分类与冷却 | Gateway HTTP/SSE | `AC-PCC-pcc-006` / `RISK-PCC-003`、`RISK-PCC-005`、`RISK-PCC-006` / `CONTRACT-PCC-pcc-003` / `DEC-PCC-pcc-005`、`DEC-PCC-pcc-006` | `DATA-PCC-pcc-005`、`DATA-PCC-pcc-006` / `MOCK-PCC-pcc-002` | `EVID-PCC-pcc-012` |
| `TC-PCC-pcc-013` P0 API Key 双账号 | 宿主 RPC / HTTP | `AC-PCC-pcc-007` / `RISK-PCC-010` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-003`、`CONTRACT-PCC-pcc-006` / `DEC-PCC-pcc-006` | `DATA-PCC-pcc-003`、`DATA-PCC-pcc-005`、`DATA-PCC-pcc-006` / `MOCK-PCC-pcc-002` | `EVID-PCC-pcc-013` |
| `TC-PCC-pcc-014` P0 OAuth 双号与回调 | 宿主 RPC / HTTP | `AC-PCC-pcc-008` / `RISK-PCC-004`、`RISK-PCC-005` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-003`、`CONTRACT-PCC-pcc-006` / `DEC-PCC-pcc-006` | `DATA-PCC-pcc-003`、`DATA-PCC-pcc-006` / `MOCK-PCC-pcc-002`、`MOCK-PCC-pcc-003` | `EVID-PCC-pcc-014` |
| `TC-PCC-pcc-015` P0 OAuth 晚到隔离 | 宿主 RPC / HTTP | `AC-PCC-pcc-008` / `RISK-PCC-004`、`RISK-PCC-005` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-003`、`CONTRACT-PCC-pcc-006` / `DEC-PCC-pcc-006` | `DATA-PCC-pcc-003`、`DATA-PCC-pcc-006` / `MOCK-PCC-pcc-002`、`MOCK-PCC-pcc-003` | `EVID-PCC-pcc-015` |
| `TC-PCC-pcc-016` P0 MCP 三传输与故障 | MCP / 宿主 RPC；浏览器联动见 TC 025 | `AC-PCC-pcc-009`、`AC-PCC-pcc-010` / `RISK-PCC-008` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-004` / `DEC-PCC-pcc-007` | `DATA-PCC-pcc-007` / `MOCK-PCC-pcc-004` | `EVID-PCC-pcc-016` |
| `TC-PCC-pcc-017` P0 MCP 热会话基准 | MCP JSON-RPC | `AC-PCC-pcc-009` / `RISK-PCC-008` / `CONTRACT-PCC-pcc-004` / `DEC-PCC-pcc-007` | `DATA-PCC-pcc-007` / `MOCK-PCC-pcc-004` | `EVID-PCC-pcc-017` |
| `TC-PCC-pcc-018` P0 双端点授权与预算 | MCP / 宿主 RPC | `AC-PCC-pcc-011`、`AC-PCC-pcc-017` / `RISK-PCC-008` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-004` / `DEC-PCC-pcc-007` | `DATA-PCC-pcc-007` / `MOCK-PCC-pcc-004` | `EVID-PCC-pcc-018` |
| `TC-PCC-pcc-019` P0 旧连接与列表淘汰 | MCP / 宿主 RPC | `AC-PCC-pcc-009`、`AC-PCC-pcc-010`、`AC-PCC-pcc-011`、`AC-PCC-pcc-012` / `RISK-PCC-008`、`RISK-PCC-011` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-004`、`CONTRACT-PCC-pcc-007` / `DEC-PCC-pcc-007`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-007`、`DATA-PCC-pcc-008` / `MOCK-PCC-pcc-004` | `EVID-PCC-pcc-019` |
| `TC-PCC-pcc-020` P1 24-MCP 只读导入 | 宿主 RPC / 文件 | `AC-PCC-pcc-012` / `RISK-PCC-011` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-006`、`CONTRACT-PCC-pcc-007` / `DEC-PCC-pcc-007`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-008` / 真实文件或宿主，无桩 | `EVID-PCC-pcc-020` |
| `TC-PCC-pcc-021` P1 软链和 Skill 编辑 | 宿主 RPC / 文件 | `AC-PCC-pcc-013` / `RISK-PCC-012` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-008` / `DEC-PCC-pcc-008` | `DATA-PCC-pcc-009` / 真实文件或宿主，无桩 | `EVID-PCC-pcc-021` |
| `TC-PCC-pcc-022` P0 冲突与排他创建 | 宿主 RPC / 文件 | `AC-PCC-pcc-014` / `RISK-PCC-012` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-008` / `DEC-PCC-pcc-008` | `DATA-PCC-pcc-009` / `MOCK-PCC-pcc-001` | `EVID-PCC-pcc-022` |
| `TC-PCC-pcc-023` P0 Hooks 保护与生命周期 | 宿主 RPC / addHook | `AC-PCC-pcc-015` / `RISK-PCC-002` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-005`、`CONTRACT-PCC-pcc-009` / `DEC-PCC-pcc-008` | `DATA-PCC-pcc-010` / `MOCK-PCC-pcc-006` | `EVID-PCC-pcc-023` |
| `TC-PCC-pcc-024` P1 退场与共享视图 | 宿主 RPC / 回环 | `AC-PCC-pcc-020` / `RISK-PCC-007`、`RISK-PCC-011` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-005`、`CONTRACT-PCC-pcc-007`、`CONTRACT-PCC-pcc-009` / `DEC-PCC-pcc-004`、`DEC-PCC-pcc-007`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-001`、`DATA-PCC-pcc-004`、`DATA-PCC-pcc-008`、`DATA-PCC-pcc-011` / `MOCK-PCC-pcc-004` | `EVID-PCC-pcc-024` |
| `TC-PCC-pcc-025` P0 真浏览器闭环 | Web / 宿主 RPC | `AC-PCC-pcc-001`、`AC-PCC-pcc-002`、`AC-PCC-pcc-003`、`AC-PCC-pcc-004`、`AC-PCC-pcc-007`、`AC-PCC-pcc-008`、`AC-PCC-pcc-010`、`AC-PCC-pcc-011`、`AC-PCC-pcc-012`、`AC-PCC-pcc-013`、`AC-PCC-pcc-014`、`AC-PCC-pcc-015`、`AC-PCC-pcc-016`、`AC-PCC-pcc-018`、`AC-PCC-pcc-020` / `RISK-PCC-001`、`RISK-PCC-002`、`RISK-PCC-007`、`RISK-PCC-008`、`RISK-PCC-009`、`RISK-PCC-010`、`RISK-PCC-011`、`RISK-PCC-012` / `CONTRACT-PCC-pcc-001`、`CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-003`、`CONTRACT-PCC-pcc-004`、`CONTRACT-PCC-pcc-005`、`CONTRACT-PCC-pcc-006`、`CONTRACT-PCC-pcc-007`、`CONTRACT-PCC-pcc-008`、`CONTRACT-PCC-pcc-009` / `DEC-PCC-pcc-001`、`DEC-PCC-pcc-002`、`DEC-PCC-pcc-003`、`DEC-PCC-pcc-004`、`DEC-PCC-pcc-006`、`DEC-PCC-pcc-007`、`DEC-PCC-pcc-008`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-001`、`DATA-PCC-pcc-002`、`DATA-PCC-pcc-003`、`DATA-PCC-pcc-004`、`DATA-PCC-pcc-005`、`DATA-PCC-pcc-006`、`DATA-PCC-pcc-007`、`DATA-PCC-pcc-008`、`DATA-PCC-pcc-009`、`DATA-PCC-pcc-010`、`DATA-PCC-pcc-011`、`DATA-PCC-pcc-012` / `MOCK-PCC-pcc-002`、`MOCK-PCC-pcc-003`、`MOCK-PCC-pcc-004`、`MOCK-PCC-pcc-006` | `EVID-PCC-pcc-025` |
| `TC-PCC-pcc-026` P0 强 sandbox 与 finally | 守卫 / 子进程 / 文件 | `AC-PCC-pcc-001`、`AC-PCC-pcc-016`、`AC-PCC-pcc-018` / `RISK-PCC-009`、`RISK-PCC-010` / `CONTRACT-PCC-pcc-001`、`CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-004`、`CONTRACT-PCC-pcc-005`、`CONTRACT-PCC-pcc-006`、`CONTRACT-PCC-pcc-008` / `DEC-PCC-pcc-001`、`DEC-PCC-pcc-003`、`DEC-PCC-pcc-008`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-004`、`DATA-PCC-pcc-007`、`DATA-PCC-pcc-009`、`DATA-PCC-pcc-012` / `MOCK-PCC-pcc-001`、`MOCK-PCC-pcc-004` | `EVID-PCC-pcc-026` |
| `TC-PCC-pcc-027` P1 原生兼容与回退 | 锁版 CLI / Desktop | `AC-PCC-pcc-001`、`AC-PCC-pcc-004`、`AC-PCC-pcc-015`、`AC-PCC-pcc-017`、`AC-PCC-pcc-020` / `RISK-PCC-001`、`RISK-PCC-002`、`RISK-PCC-007`、`RISK-PCC-008`、`RISK-PCC-009` / `CONTRACT-PCC-pcc-002`、`CONTRACT-PCC-pcc-003`、`CONTRACT-PCC-pcc-004`、`CONTRACT-PCC-pcc-005`、`CONTRACT-PCC-pcc-009` / `DEC-PCC-pcc-002`、`DEC-PCC-pcc-004`、`DEC-PCC-pcc-006`、`DEC-PCC-pcc-007`、`DEC-PCC-pcc-008`、`DEC-PCC-pcc-009` | `DATA-PCC-pcc-001`、`DATA-PCC-pcc-005`、`DATA-PCC-pcc-007`、`DATA-PCC-pcc-010`、`DATA-PCC-pcc-012` / `MOCK-PCC-pcc-002`、`MOCK-PCC-pcc-004` | `EVID-PCC-pcc-027` |

### 5.2 完整用例卡

各卡版本 v1，与 §2–4 继承字段共同定义用例。唯一归属 pcc，actual worktree 为 `/Users/didi/paseo-plugins`。默认 ENV-PCC-core、seed 4242、UTC 冻结业务时钟、串行用例和真实文件系统。相同卡片的子场景从独立 fixture 启动，只有列出的 MOCK 生效。按 §2.1 命令运行，测试标题追加本卡子场景便于定位。

下表逐票列出 TC 文件与 03 §2.4 验收命令的选中关系。M5 的 `npm test` 展开见 §2.1。

| 票 | TC 与确切文件 | 验收命令 |
| --- | --- | --- |
| T0 | 001–006、008 → `tests/core/core.test.ts` | `npm run typecheck && node --import tsx --test tests/core/*.test.ts` |
| M1 | 010–015 → `tests/providers/gateway.test.ts` | `npm run typecheck && node --import tsx --test tests/providers/*.test.ts` |
| M2 | 016 的协议层、017–020 → `tests/mcp/mcp.test.ts` | `npm run typecheck && node --import tsx --test tests/mcp/*.test.ts` |
| M3 | 021–022 → `tests/skills/skills.test.ts` | `npm run typecheck && node --import tsx --test tests/skills/*.test.ts` |
| M4 | 023、024 的退场与共享视图契约 → `tests/hooks/hooks-retirement.test.ts` | `npm run typecheck && node --import tsx --test tests/hooks/*.test.ts` |
| M5 | 007、009、024 的真实 M2→M4 联动 → `tests/integration/cross-module.test.ts`；026 → `tests/integration/sandbox.test.ts`；027 的本地兼容与回退 → `tests/integration/compat.test.ts`；025（含 016 的点击重启）→ `tests/e2e/pcc.e2e.mjs` | `npm run typecheck && npm test && node tests/e2e/pcc.e2e.mjs --isolated` |
| M5 可选冒烟 | 027 的真 CLI/厂商场景 → `tests/integration/smoke/run.ts` | 有运行前提时按 §2.1 显式选中该入口 |

§5.1 给出每卡的精确追溯、环境入口、DATA/MOCK 与 EVID。§3.3 规定每卡清理与续跑。证据收集按 §7，额外证据在卡内指定。全部适用子场景的断言、配套负断言、命中、恢复及清理都满足时才可记录通过。外部冒烟缺少前提的子项按实际标为阻塞。

#### TC-PCC-pcc-001 · 启动与扫描零静默写

在 DATA 001 六状态基线启动真实 Plugin Server。调用 `pcc.cli.scan`，打开并切换四 Tab 后刷新，读取每行 targetId/status。逐一按 DATA 的状态映射断言，Missing 文件仍无，比较全部受管路径的存在性、文件清单、SHA-256。对受管写层记录零 write/rename/unlink 调用并与只读 OS 文件观测交叉核验，排除写后恢复掩盖变化。

#### TC-PCC-pcc-002 · 六目标有效接管及按源恢复

监听 3461。按 `pcc.cli.preview_takeover({targetId,dimensions})` 获取脱敏文件清单与 `expectedFiles`，断言服务器未写盘，取消一轮后用新预览显式确认 `pcc.cli.takeover({opId,targetId,dimensions,expectedFiles})`。先见快照持久化后才见首个目标 rename。逐目标至少覆盖全适用维度，再对双维度目标分别只选一维，核对非选中维度与非目标文件不变。成功后用独立 opId 执行 `pcc.cli.restore({opId,snapshotId})`。6/6 全文件集恢复存在性和 SHA-256。再以 AGY MCP、Claude 单个文件缺失和整目标 Missing 三组验证显式新建、manifest `existed=false`、还原删除与合法二次还原 `idempotent`。

| targetId | 语法校验外的有效读回 Oracle |
| --- | --- |
| agy | `mcpServers.pcc.url=http://127.0.0.1:3461/mcp/agy`，授权为本地网关 Token，旧 Magpie 活动项移除；providers 预览拒绝 `DIMENSION_NOT_APPLICABLE`，保留原生 `oauth-personal`，退场维度 `not_applicable` |
| codex | 23435 B 合成原件的无关段及注释字节序列原样，顶层活动 `model_provider="pcc"`、`base_url=http://127.0.0.1:3461/v1`、`wire_api="responses"`，旧 3425 MCP 禁用或移除，规范 env 或 Authorization 字段且无 `bearer_token` |
| claude | `settings.json` 的 `env.ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN` 与 `.claude.json` 的 `mcpServers.pcc` 实际生效，旧活动路由为空 |
| pi | `models.json` 的 `pcc.baseUrl` 与 `authHeader` 有效，`settings.json` 默认与 fallback 从 magpie 改为 pcc，两个文件均入快照；`mcp.json` 由 3425 切至 3461 |
| opencode | `provider.pcc.options.baseURL`、顶层与 `agents.*.model` 生效，`mcp.pcc.enabled=true` 且旧 3425 活动入口为零 |
| paseo | `agents.metadataGeneration.providers` 从已迁移 Pi 解析到 `pcc/group/normal` 并通过宿主 Zod（保留 thinkingOptionId 等）；MCP 宿主模式 `not_applicable`，申请拒绝 |

双跑有/无合成网关 env，按 03 §2.5 比对 native env 引用或局部 Bearer fallback，不向外部目标注入任何上游值。找不到目标别名或只追加 provider 定义而未切活动指针时不得标 TakenOver。

#### TC-PCC-pcc-003 · 预览漂移、串行与接管故障

以 Claude 两文件为主，另用 Pi 复核三文件。预览后只改变一个文件字节，再运行同 expectedFiles 确认；重复以缺失→创建、存在→删除，均在锁内拒绝 `PREVIEW_STALE`，比较拒绝前后磁盘及 journal，零目标写。坏 OpenCode JSON 返回 `PARSE_ERROR`；停网关时返回 `GATEWAY_NOT_READY`。两个同目标 opId 在锁进入处同步，后一请求须 `CONCURRENT_OP` 或串行后重新验版本拒绝，至多一次有效提交。对独立目标同时推进 journal 提交，核对两个 opId 终态均未丢失。

每次重新 seed，单独令快照失败、初始 journal 失败、第二文件写失败、合法但错误生效点读回失败。前两项拒绝码 `SNAPSHOT_FAILED/JOURNAL_INIT_FAILED`，零目标写；后两项反向恢复，manifest 所有文件 SHA-256/存在性相同，状态 `rolled_back`。再注入反向恢复失败，落 `rollback_failed`，UI 有快照路径与人工恢复指引；可定位原快照，成功状态为零。保存阶段序与快照证据。

#### TC-PCC-pcc-004 · 还原双前像隔离

用 TC 002 成功接管的 Claude/Pi，额外修改一处合法无关值作为还原前像。备齐完整 `sourceSnapshotId`，以新 opId 调 restore，两份快照 ID 和内容必须有区别。分别移除源快照文件、篡改一个字节，预检全量失败 `SNAPSHOT_CORRUPT`，零目标写、零前像写。前像创建失败返回 `PRE_IMAGE_FAILED`，初始 journal 失败同样零目标写。

在还原第二文件故障，另跑一个已删除原 Missing 项后故障。验证 `preRestoreImageId` 实际存的是还原开始前的全部文件，回滚 SHA-256/存在性 100% 匹配该前像，状态 `rolled_back_to_pre_restore`，源快照保持不可变；二次回滚再失败则 journal `rollback_failed` 与两处路径均可定位。正常还原命中 `restored`，与源快照完全一致；重发使用新 opId 得 `idempotent`、零写。

#### TC-PCC-pcc-005 · 终态 journal 持久化失败与 Unknown 对账

两类动作 takeover/restore 各用新 opId。对 `committed`、`rolled_back`、`rollback_failed` 三种候选终态分别注入终态首次失败后成功、两次均失败。前者只有第二次持久化后才允许确定状态；后者准确 `unknown_journal_persist_failed` + `attemptedFinalState` + 对应快照路径，落盘仍为 `in_progress`，不得伪造成功。暂停第二文件写并丢 UI 回包，`pcc.tx.get({opId})` 报 `activeInProcess=true` 时即使部分磁盘已匹配也保持待确认，不重提。依已送达/未送达记录，刷新调用真实 tx.get 与 `pcc.cli.scan({targetId})`，验证以下结果：

| 寻址结果 | takeover | restore |
| --- | --- | --- |
| 不活跃，journal 已终结 | 分别接收 committed→Done、rolled_back→Ready、rollback_failed→人工恢复 | 同左，人工路径含源及前像 |
| 不活跃且 in_progress，包含隔离宿主重启、终态两写均失败 | 有效接管→Done；全量匹配原前像→Ready；混合半态→人工 | 匹配源→Done；匹配还原前像→Ready；混合半态→人工并显示双路径 |
| found=false 且不活跃，含未送达、前置拒绝和 idempotent 回包丢失 | 比预览未变→Ready；已变→Drifted 并重取预览 | 当前存在性/哈希匹配源→Done（含 idempotent）；不匹配→Ready 并以新 opId 重试 |

故障夹具记录实际写次、重提次数、回包时点、磁盘证据，锁未释放前重提数为零。对账确认前不通过 UI 触发重复写。

#### TC-PCC-pcc-006 · Vault 原子权限与拒绝

通过凭据写/读入口首写、替换并捕获每次 temp/rename 前后 mode，目录 0700，文件和临时文件 0600。各以 0755/0644 seed，重载和读取应收紧及脱敏告警。对目录与文件分别注入 chmod 失败，读写均拒绝 `SECRETS_PERM_ERROR`，原字节 0 变化，主配置无旁路写。损坏 JSON 用读、写、重载触发 `SECRETS_CORRUPT`，原字节与 inode 写入事件均无改动。用正常权限对照重新初始化，不替换坏文件作为假修复。

#### TC-PCC-pcc-007 · 全量合成凭据泄露扫描

录入 DATA 003 凭据，导入、预览、确认、还原、遍历各 Tab 并触发上游/本地故障。用独立扫描器读取 PCC 主配置、接管后 CLI 文件、临时文件、非 Vault 工件、完整 RPC/订阅/HTTP 响应、WS 解码帧、DOM/属性/可见文本、预览及全部运行/子进程日志。查找已知完整值、JSON 转义、URL 编码与 Base64 形式，命中报告只打印位置、类型与计数。已保存上游值命中数 0，短值显示 `****`，局部网关 Token 只允许按原生兼容方式交付；必要的受控录入与上游鉴权请求属于独立存根验证，不进入报告。旧凭据的原始只读配置、0600 快照和字节恢复属于逐路径允许项，同时断言快照目录 0700、源 Magpie 权限/清单/哈希无变化及导出预览无泄露。扫描器用独立临时内存样本正控，避免全空输入误通过。

#### TC-PCC-pcc-008 · 端口冲突、Settings 和 loopback

在独占环境确认两占位进程分别在 3460 和 3425 可握手。启动 PCC，单调计时从调用 listen 到明确 `PORT_IN_USE` 不足 2 s。确认无任何随机回退、真实占位 PID 与起始时间一致且仍可握手。Settings v1 保存 80、70000、3460.5、1023、65536 及非 loopback 地址应拒绝；1024、65535 通过字段校验（不占实际端口），清空恢复默认 3460。改 3461 并重启，启动端口只见 127.0.0.1:3461，拒绝非回环绑定，设置只含 port、snapshotRetention、syncPolicy。收集监听/PID、横幅、耗时与合法端口对照。

#### TC-PCC-pcc-009 · 数据面 Bearer 和管理面隔离

对每个四协议 POST、`GET /v1/models` 和 03 兼容别名、已注册 MCP 的 initialize/后续 POST/GET/DELETE，分别用无 Token、错误 Token、正确 Token；已建立 MCP session 时以有效 session ID 重放两个无效 Bearer。无效令牌全部 401，正确且有效请求按各协议成功。持正确 Token 请求 `/mcp/unknown`、`/pcc.cli.takeover`、`/admin` 返回 404，零列表、路由或凭据泄露，零未授权上游或文件操作。轮换后旧值拒绝，新值按接管规则同步并验证。

#### TC-PCC-pcc-010 · 13 种协议桥接与流帧重组

入站 → 上游覆盖 Chat↔Messages、Chat↔Gemini、Messages↔Gemini、Responses→Chat/Messages/Gemini（9）；Chat→Chat、Responses→Responses、Messages→Messages、Gemini→Gemini（4）。四入口用 03 §4.1 的 Chat/Responses/Messages 路径与 `/v1beta/models/qa-model:generateContent`/ `streamGenerateContent?alt=sse`；均验证 Bearer、实际路由模型、media type、请求/响应协议字段及工具上下文顺序。

每对执行非流式、SSE 半包、SSE 合包、协议内结构化错误和客户端中止。共同 oracle 为文本 `你好🙂`，两个工具 `qa_echo` 与 `qa_sum`，fixture ID `call_1/call_2`（协议无原生 ID 时要求确定性关联），完整参数分别为含引号、反斜杠、换行的字符串对象与 `{"a":1,"b":2}`，usage 输入 11、输出 7、总计 18（按协议有对应字段核对）。各协议先按上游原生格式序列化，再在 SSE 分隔、JSON 转义与中文 UTF-8 首字节后拆 TCP 写入，合包至少两完整事件单次写入。用增量解码随到达核对文本、工具 ID/名称/参数重组、结果顺序、usage 及正常终止；保留双侧支持且允许披露的 thinking/signature，多轮续传验证签名绑定，进程重启或不支持时安全降级且无泄露。门闩在首语义前只给 role/ping；首事件解码后才发尾帧，以证明逐块输出。中止后上游取消且无重复调用。进程树无外置网关二进制。

#### TC-PCC-pcc-011 · NFR-01 首个有效语义事件计时

在 macOS arm64、同一候选、同一 loopback 上游、相同 payload/延迟分布、真实传输运行。预先固定 Chat→Chat 与 Chat→Messages 两个受测场景。两组各自预热 2 波 × 10 对，交替先跑网关和直连，预热不计入样本。正式每组 5 波，每波跑两个独立 10 并发批次，分别为网关批次和直连批次，同槽位构成一对。用统一门闩同时提交每批 10 个请求，等待全部结束再跑下一批。第 1/3/5 波网关先，第 2/4 波直连先。场景与批次不交叠。两条腿复用其预热连接池、对同一 Mock 配置发送等价语义；直连腿发对应原生上游报文，以独立原生 parser 解码。

起始点分别取网关 HTTP 请求进入 handler、直连 Mock HTTP 请求进入 handler 的单调时间戳，与测试客户端使用同进程共享高精度单调时钟。结束点为客户端成功解码首个非空正文增量或首个工具开始/名称/参数片段，排除 TTFB、响应头、role、ping、空增量、仅 usage。按场景逐对计算 `Δms = 网关腿耗时 − 同轮直连腿耗时`，保留负值、原始样本及配对。将 50 个 Δ 升序排列，nearest-rank `ceil(0.95×50)=48`（从 1 开始），透传及跨协议各自 P95 ≤40 ms。任何请求失败、采样缺失、错误语义或基线失败均列为该轮失败并报告 50 对中失败位置，不剔除、不补样本、不改阈值；环境或隔离预检失败记阻塞。保存时间戳、方向、波/槽、状态、基线延迟、P95，并监测热路径读取 Vault/配置次数为 0。

#### TC-PCC-pcc-012 · 排他错误分类、切号与冷却

A/B 各独占 Mock，组 `default-code` A 优先。按 §4.2 单轮一个失败复现 503、500、502、真实 429、连接拒绝、401（各 B=1）；模糊 504、已收件读超时、首文本后 EOF、首工具片段后 EOF、400、AGY 假 429（各 B=0）。附 403/404/422 原样分类与 B=0。以独立 handler 发 HTTP 200 响应头和角色/空事件后挂起，读超时时分类仍为 `UPSTREAM_RESULT_UNKNOWN`，且未发不可撤回语义事件。四个客户端协议逐一核对首片段后终止帧：Chat/Responses 含 error 且无 [DONE]/response.completed，Messages 为 error 且无 message_stop，Gemini 含 error 且无 STOP。断言最多一备号尝试、分类单一、400/AGY 假 429 不冷却；禁用 A 后释放在途旧响应，A 保持禁用。

以时钟 t0 并发让 A 同收两请求，先交付 Retry-After=10 秒、后交 3 秒，合并截止 t0+10s；在 t0+9999ms 只走 B，在 t0+10000ms A 恢复候选。以可控 `x-ratelimit-*` 及超大 Retry-After 确认按实际封顶常量及优先级（采集常量版本）。两号均不可用时返回分类汇总且追加上游请求数 0；重名组拒绝，空/全禁用组明确不可路由。保存到达顺序、各账号计数、冷却/失效状态及单调超时点。

#### TC-PCC-pcc-013 · API Key / 中转多账号

依四协议逐一用 `pcc.providers.*` 保存 A/B（相同测试模型、不同 Base URL 和合成密钥），从独立管理连接读回；A 指向有效 Mock，B 首轮为拒绝连接，分别运行连接测试见成功/失败，修正 B 后禁用 A。请求同别名确认 B=1、A=0，账号与组状态独立，主配置只含引用，vault 有对应 id。对连通测试拒绝不应偷偷更新启停状态。UI 状态参见 TC 025。

#### TC-PCC-pcc-014 · 三厂商 OAuth 双号及回调生命周期

以每厂商两个独立 label 调 `pcc.oauth.start`，通过本轮实际 callback 或 `pcc.oauth.submit_callback` 回填，使用 `status` 验证三组 O1/O2 均独立。Codex 链接检查 prompt=login；在独占 1455 已占时走粘贴模式且占位存活；其刷新请求无 scope。AGY authorize 不含 openid，采 loadCodeAssist/onboardUser 所需请求。成功每会话交换恰一次；取消再回调、Clock 推过 expiresAt、错误 state、已消费回调重放均零新写，拒绝码按 03 §4.2.2，旧有效账号不变。给 O1 的 expiresAt 设为触发刷新窗口内，双请求单飞触发 1 次刷新，后续使用新凭据且 O2 未改；同 epoch invalid_grant 将 O1 标 AuthExpired、请求切 O2；真实 429（区别假 429）标 Cooldown 后切 O2。Token 只落 Vault，回调原文不进日志。

#### TC-PCC-pcc-015 · OAuth 旧成功/旧失败提交隔离

三厂商分别对 `管理变更∈{禁用、重授权}` × `迟到结果∈{刷新成功、invalid_grant}` 运行。t0 同账号 epoch=e 的两并发请求在 Mock barrier 汇合，确认 1 次刷新。管理动作完成后再释放 e 请求；禁用保持 disabled、vault 哈希不变；重授权推进到 e+1、保留新凭据与 Active，旧失败不得标过期。重授权后在释放旧响应前安排一次新 epoch 临期请求，证明它建立新的 singleflight；核对两 epoch 的刷新请求各 1 次，凭据按串行提交与版本守卫落盘。另在旧刷新在途时更换凭据或删除账号，旧结果不覆盖、不复活。分别记录提交次序、epoch、应用/拒绝原因和 O2 哈希。

#### TC-PCC-pcc-016 · MCP 三传输与单上游故障隔离

对 `/mcp/codex` 实际 `initialize`、initialized、`tools/list` 与 `tools/call`；stdio、Streamable HTTP、SSE 三上游各一个 echo，输入 `{"value":"qa"}` 得本 serverId 与原值。验证每个调用只命中指定来源一次、初始化 session 可复用、关闭释放连接。将故障上游（`serverId=M2`）分别换为崩溃的 stdio（发已就绪信号后退出）或已接收调用但挂起的 HTTP（注入 80ms 工具预算）；用固定健康 M1 在故障前、故障窗口内和 M2 恢复后各调用 5 次，15/15 成功。M2 返回脱敏故障；超时零盲重放。用可控调度验证 stdio 1/3/9 秒最多 3 次重连、超限离线；M2 票在协议层验证 `pcc.mcp.restart_server({serverId:"M2"})` 后重新就绪并可调用。TC 025 在隔离浏览器重跑两个故障变体，通过 M2 行的真实点击验证重启，关联两卡证据。核对顺序、隔离计数、会话以及仅托管 stdio 子进程，无外置 MCP 代理。

#### TC-PCC-pcc-017 · NFR-02 热会话 24 上游性能

在 macOS arm64 启动 s01–s24，经三传输确认全部初始化及元数据完整，建立 `/mcp/codex` 真实 session，刷新一次列表完成就绪。随后在**同一 session**串行连续调用 30 次 `tools/list`，每次从客户端提交到完整 JSON-RPC 解码，使用单调时钟，断言 24 个 sNN 工具齐全、返回无错误。nearest-rank `ceil(0.95×30)=29` 的响应 ≤100 ms。缺样、超时或会话重建按失败记录，原始 30 次数据留档。另记录冷启动初始化耗时及其错误分布，独立于热会话判线。

#### TC-PCC-pcc-018 · 两个已注册端点、动态授权与字节预算

同一 Bearer 初始化 `/mcp/agy`、`/mcp/codex`，AGY 仅分配 s01/echo、Codex 仅 s02/echo，未知 `/mcp/unknown` 404。AGY 默认 meta，先验证 `find_tools` 可查并返回本端工具/schema，授权 `call_tool` s01 命中 1 次，找不到 s02；Codex transparent 下 s02 直接调用成功、列表无 s01。在各端点尝试对端限定工具、未分配服务器、停用服务器、已知 qualifiedName 的禁用工具。AGY 切 transparent 测直接调用，再复用同一 session 切回 meta 测元调用。用 `set_tool_policy` 禁用客户端曾缓存的 s01/echo，验证**同一已初始化会话**下一次列表与 `notifications/tools/list_changed` 生效，两种调用均返回 `TOOL_NOT_AUTHORIZED`，各上游实际 `tools/call=0`。不能仅因错模式名字不存在就算覆盖：分别在该模式正确的调用路径验证授权闸。未知端点无工具、无初始化上游访问。

用另一个 24 上游 AGY 分配跑预算。真实认证 JSON-RPC/SSE 线响应解出 `result.tools`，独立计算 `Buffer.byteLength(JSON.stringify(tools),'utf8')`，含描述/schema/所有暴露字段，排除 wrapper、SSE framing/压缩；逐次与管理 DTO 和 `pcc-mcp-budget-badge` 同值。真实 meta 默认工具数 ≤5、≤6144 B，透明超 16384 B 显示告警与切换建议。用含 `你好🙂` 的描述作为固定前缀，在最后一个工具的描述追加 ASCII 字节至目标（先从实际短描述线响应得基础开销，计算差值后仅做一次再取样），把透明线响应分别驱动到 16383/16384/16385 B，UI 预期 false/false/true。6143/6144/6145 B 用同一独立生成器构造产品固定元工具形状的多字节描述，在预算断言层测试通过/通过/失败，真实运行 meta 表面仍使用固定元工具 schema 并从线响应核对；边界合成样本不替换真实运行的元工具集合。

#### TC-PCC-pcc-019 · 同 serverId 的旧连接、缓存与迟到列表

s01 依次为连接 A 工具 old_echo、连接 B 工具 new_echo。对 upsert 替换、Magpie 显式覆盖、restart、delete 四组，卡住 A 的 tools/list，管理 RPC 成功后记录 revision 增量、旧连接关闭（stdio 要验证 PID 退出）、该服务缓存清除与 list_changed；再从受控 fixture 放行旧列表。验证 `fetchRevision !== configRevision` 或已删除记录时旧结果不写回，不出现在缓存/UI/线列表，旧路由调用=0，替换后新工具可调用，delete 后无服务且不会重连旧端。若正常关闭使旧 socket 无法继续回包，同时在测试抓取完成层直接释放已排队旧结果，独立验证版本判拒。其他 s02 的连接与缓存无抖动。

#### TC-PCC-pcc-020 · 24-MCP 只读导入与幂等

从 DATA 008 走 `pcc.mcp.import_magpie_*` 预览、取消、再预览、确认。按 seed ID 核对 24/24 源记录的可导入、同名、坏项分类与原始 agent/启停；minimax 的 URL 固定 `http://127.0.0.1:3425/mcp/magpie/tools/minimax`，有依赖警示并默认禁用。取消后 ConfigStore/Vault/缓存和源目录均无写；s02 默认跳过保留自定义值，s03 显式覆盖为源内值（复用 serverId，TC 019 核对连接失效），s04 跳过且保留原因。敏感 env/header 落 Vault 引用，无明文与无源写。

首次确认前，测试端以导入前的管理读回基线及 DATA 008 的 24 项原始 fixture（含 2 项同名冲突和 1 项坏格式）独立构造预期落库集合。新增 21 项普通健康记录，s02 保留原 ID 与原自定义值，s03 以原 ID 覆盖为源值，s04 入库数为 0。首次确认后立即通过 `pcc.mcp.list` 读回全量管理记录，核对总量比基线增加 21、所有健康源项的 23 项对应记录逐项匹配（23/23），并验证无缺项、多余项或重复 ID。已有记录按原 ID 比对，新项按 fixture 唯一名称定位并核对 ID 存在且唯一。逐项比较名称、传输类型、URL 或命令及参数、agent 分配、启停、非敏感 env/header 与敏感项的 Vault 引用，保留项核对完整原配置。预期集合从源 fixture、基线和明确的处置规则计算，预览和 apply 的输出只作为观测。

用相同源和冲突处置重复导入，再通过 `pcc.mcp.list` 确认配置集合、字段值、ID、数量与首次确认后的读回完全一致，Vault 项无重复。逐步对比 Magpie 源路径、权限、文件清单、SHA-256、写入监测，变化 0；连通性与迁移前目标配置独立验证，导入不触发接管。

#### TC-PCC-pcc-021 · 五 CLI Skill 软链和编辑

用 `pcc.skills.*` 及 Skills Tab 在每种 CLI 上轮换未链接、已链接、断链及沙箱内目标漂移（其他技能路径）。开启后 `lstat` 为 symlink，`realpath` 指向权威根 `qa-s1`；关闭只删除链接，断链与漂移须显示对应状态并按显式修复动作恢复有效链接。AGY 主路径为 `~/.gemini/skills/`，其余路径和 skills.json 只读展示。编辑正文 `old-body`→`new-body` 后核对原 front matter（含未知字段）原样，取消再编辑保持 SHA。权威目录其他文件不变。

#### TC-PCC-pcc-022 · Skill 实体冲突及竞态

目标同名路径分别创建实体目录及普通文件，文件内容为 fixture 特征字节；经 UI 与 `pcc.skills.*` 启用，明确给出类型、路径和拒绝，原权限、内容、子目录清单、SHA-256 不变。另在真实 `lstat` 确认不存在后、排他 `fs.symlink` 之前，以 barrier 创建同名普通文件或目录，要求 EEXIST 失败且 unlink/rm 次数 0。清理仅去掉本轮 fixture。

#### TC-PCC-pcc-023 · Hooks 保护及 Paseo 生命周期探针

五种格式按 02 IMP-006 造样本：AGY herdr 键、Codex 脚本名、Pi HERDR_INTEGRATION_ID 扩展、OpenCode ./herdr-opencode，加 Claude 用户与未知组。混存样本含 U/H/X、顺序与未知字段。UI 锁徽章及 Edit/Delete 不可操作；以宿主管理 RPC 直接按 groupId 分别修改与删除 H/X，检查明确拒绝与每次整文件 0 字节变动、无部分写。编辑 U 只改命令末尾的合成参数，写前生成快照，解析树比较 H/X 命令、匹配、参数、顺序、未知字段和 owner 全量不变，Pi 外部扩展原件字节不变。Codex hooks.state 相关原生解析留 TC 027。

隔离 Daemon 以锁版 SDK 的 `agent.create.after` 事件触发真实 addHook。状态序列 off→on→off，每轮只触发一次不同合成实体事件，预期探针计数增量 0/1/0，启用时恰一条 ruleId/event/durationMs/status 脱敏日志，停用无执行。销毁前核对 unsubscribe 后不再触发。

#### TC-PCC-pcc-024 · 退场自检的四个阻断反例与 M2 共享视图

保持 3425 占位进程存活。通过 `pcc.retirement.self_check({})` 和 `pcc.retirement.status({})` 建立基线：所有已接管目标有效且当前端口、适用维度、配置指纹、Token 纪元一致；OpenCode Missing、AGY providers/Paseo MCP 不适用不阻断，未纳管 agent 单列提示。断言 safeToRetire=true 和 UI 人工指引。以下反例每次由该基线作单一变更，实时 status 要 false、无人工退场提示，指定 blocker 出现：

| 反例 | 改变与观测 |
| --- | --- |
| 同端口漂移未重检 | 改 Codex 活动模型合法别名并保留端口和 Token，指纹失配，`target_drift_or_unverified`；重新健康自检才恢复 |
| 仅剩 Pi fallback | 仅把 `settings.json` fallback 改回 `magpie/group/complex`，Pi `target_magpie_ref` |
| 仅剩 Paseo metadata | 仅改 `agents.metadataGeneration.providers[0].model` 为 `magpie/group/normal`，Paseo `target_magpie_ref` |
| 仅剩启用的 3425 导入项 | 导入后默认禁用 → 不阻断；启用 minimax → `enabled_magpie_mcp`；禁用 → 解除；再启用后覆盖为本轮非 3425 回环 URL → 动态解除；保持同一个 ConfigStore 并核对 M4 读到 M2 变更，无启动时副本 |
| 改端口未重检 | 3460→3461，即使已同步目标也先阻断旧自检；通过当前端口新自检后放行 |
| 轮换与配置异常 | 同端口轮换网关 Token 使旧 epoch 失效；分别加 ParseError、Drifted 或自检失败，断言对应阻断。隐藏或禁用 3425 项及 Missing 只列提示 |

比较状态与实际指纹绑定字段，检测所有阻断组合解除才回到 true。M4 票用 T0 共享 ConfigStore 契约夹具驱动启用、禁用、覆盖 URL，M5 用真实 M2 导入和管理入口在同一 ConfigStore 重跑该联动。全过程 3425 占位存活，原 Magpie 源清单/权限/字节不变，零自动停用或卸载。

#### TC-PCC-pcc-025 · 隔离 Paseo 真浏览器端到端

按 ENV-PCC-browser 和 §2.1，加载候选包到隔离 Daemon 0.18.2，用 Chrome 独立 Profile。核验 PASEO_HOME 和 WS 实际目标后，在页面最前注册 console.error、pageerror、请求/WS 双向脱敏扫描与失败 trace。用真实宿主 RPC、订阅、配置文件，外部上游为本地测试桩。

1. 用 `pcc-sidebar-entry` 打开插件，断言入口数 1、四个 `pcc-tab-{providers,mcp,skills,hooks}` 的语义角色和选中状态，Settings 只显示三个许可类别。以 Tab/Shift+Tab、Enter/Space 导航，验证核心控件可达、无键盘陷阱。输入 port=80，设置另一个合法非敏感备份保留值，提交后错误区域/第一个非法字段取得焦点，校验文案可读，合法未提交字段保留。测试不依赖硬编码焦点轮数。
2. 在 Providers 依 TC 013 的四种协议填 A/B 合成账号，验证健康、禁用、连通失败状态以及合成 OAuth 双号状态。MCP 中查看 24 项预览及取消/确认、预算告警与禁工具后即时更新。Skills 矩阵访问、编辑与实体冲突反馈。Hooks 锁定行分别对 herdr/unknown 禁止 Edit/Delete，显示 addHook 启停日志。通过退场页切换 TC 024 的基线及阻断，验证 banner 显隐。

   在 MCP Tab 补跑 TC 016 的 stdio 崩溃、HTTP 挂起两个变体。每个变体先对健康 M1 成功调用 5 次，注入 M2 故障后等 M2 行标红，在故障窗口内再对 M1 成功调用 5 次。将 M2 上游桩准备为新连接可恢复，并在点击前开启真实宿主 RPC 出站观测。定位仍标红的 `serverId=M2` 行，点击行内 `data-testid="pcc-mcp-restart-btn-M2"`（模式 `pcc-mcp-restart-btn-<serverId>`）。核对点击触发恰一次真实 `pcc.mcp.restart_server` 请求且参数 `serverId === "M2"`，捕获同请求的成功响应。等待同一行从故障标红转为就绪，再对 M2 发起一次 MCP 工具调用，核对返回的 serverId、结果和 M2 桩命中一次。恢复后对 M1 再调用 5 次，每个变体 M1 前、中、后合计 15/15 成功。留存脱敏请求、状态截图及分阶段调用计数，EVID 025 与 EVID 016 互相引用。

3. 在 `pcc-target-row-codex` 打开 `pcc-takeover-preview-modal`，取消一次再取预览，点击 `pcc-confirm-btn`。等待真实 RPC 及可观察的 TakenOver，比较快照和磁盘有效配置。点 `pcc-restore-btn-codex`，等待 `pcc-restore-result` 并核对恢复 SHA-256 与存在性；追加 Missing 新建和删除闭环。运行端口占用变体时从 `pcc-port-conflict-banner` 跳 Settings 并恢复到合法端口。
4. 按 TC 007 扫描 DOM、响应、日志，已保存凭据明文出现次数 0；console.error 与 pageerror 计数都为 0。收集 Tab/焦点/状态截图、脱敏 WS/RPC 记录、页面构建指纹与 before/after 主仓脏文件哈希。用真实 HTTP/MCP 独立入口证据补足产品接口判断。最后关闭浏览器、独立 Daemon、stdio 及测试 listener。

#### TC-PCC-pcc-026 · SandboxPathGuard、白名单与中断清理

让根内文件软链指向根外真实只读合成哨兵，根内目录软链指向根外合成目录。逐一对已有路径写入、经逃逸父目录新建、以根外文件为软链目标、嵌套链与相似前缀目录做 guard 断言。已有路径与软链目标用 fs.realpath 验证，尚不存在文件用最近现存父目录解析再检查后缀与边界，越界均 `SANDBOX_ESCAPE_BLOCKED` 且无部分写，正常根内路径对照成功。检查 root 外哨兵路径、权限、字节哈希零增量。

经独立测试用户/VM 启动 runner，以 allowlist 的 PATH、沙箱 HOME/XDG_CONFIG_HOME/XDG_DATA_HOME/XDG_CACHE_HOME/PASEO_HOME/TMPDIR、用例合成变量到子进程，不 spread 宿主环境。向测试父进程加入合成代理、API Key、OAuth 标记，核对 Daemon、Playwright driver/Chrome、stdio、可选 CLI 的有效环境仅含允许项，Chrome 参数明确指定 `--user-data-dir=<沙箱>/chrome-profile`。不得依赖真实宿主凭据。采集监听 PID/realpath 与进程归属，停止/重载插件时实际关闭 keep-alive、定时器、hook 和 stdio 子进程树。分别注入 seed 部分失败、运行中断、清理一步失败，通过 manifest 续恢复；所有最终登记端口可回绑、子进程及定时器残留都 0。Git 用 NUL 分隔采集 staged/unstaged/untracked 非忽略路径以及类型/字节 SHA-256，比较开工前主仓其他插件与既有脏文件清单、哈希、增量 diff 均为 0；有外部并发写则据证据标阻塞，不修改外部文件。

#### TC-PCC-pcc-027 · 消费方兼容、发布回退与真实外部冒烟

按 ENV-PCC-compat，在隔离 HOME 加载同候选构建：Paseo 0.18.2 Desktop、声明下限 0.18.1 各跑插件启用与 Web/侧栏入口冒烟，确认同一 SDK/Zod 契约、安装与停用可恢复。以 DATA 001 和 03 §2.5 写出的配置跑五锁版 CLI 原生命令，按其 `--help` 选择最小非交互一次调用，记录精确命令；AGY Providers/Paseo MCP 分别标 not_applicable。按 CLI 适用范围核对请求目的地、Authorization 的布尔匹配、会话工具可见性及 Paseo metadataGeneration 查到有效 Pi 模型。AGY 冻结注入声明及工具清单，观察编排工具可见性，约 20KB 属宿主现象，数值证据采用 TC 018。用合成 Codex hooks.state 运行原生解析，记录改 U 后 hook 可加载的实际状态，与外部受保护组不变分开判定。

在同一隔离环境按 03 §7.2 从 Expand 只读并存、Migrate 逐目标确认、自检，再主动用快照退回字节原状和禁用插件释放资源。Retire 只检查人工指引，观察 Magpie 占位仍存活和源目录不变。真实三厂商 OAuth authorize/callback/refresh 与 TLS/DNS 需要已批准的隔离账号和网络，由 led 提供；仅采版本、状态、掩码计数和可撤销账号会话。若权限、签名、二进制或隔离版本不可得，逐项记录阻塞与责任人。默认脚本不会访问真实厂商。此卡结果将 Native CLI + 本地桩与厂商线上证据分别登记。

## 6. Gate 4 · 设计可评审、可执行

- [x] 01/02/03 批准记录明确，AC/NFR/RISK/CONTRACT 均有 TC；裁剪列于 §0、§1、§2。
- [x] 涉及入口和只回归方都有方案；UI 指定隔离真浏览器脚本、命令、证据路径。
- [x] TC 的入口、输入、环境、时间、并发、DATA/MOCK、异常、负断言、清理、恢复与证据按各卡及其引用定义。
- [x] seed、cleanup 与 stub/runner 已指定计划路径、版本、参数、命中及恢复。真实厂商及旧宿主前置依赖按 TC 027 记录。
- [x] manifest 记录精确创建 ID、归属、部分 seed/中断的恢复；清理仅限当轮资源。
- [x] 连接失败、读超时、HTTP 504、业务拒绝区分，真实网络补测边界明示。
- [x] 独立 CR 评审与 led 核验（含送审/当前输入的指纹对应关系）完成。
- [x] Gate 4 批准后，四门禁齐备才进入 to-tickets → 每票 writing-plans → TDD。执行记录初始化为未执行。

| 评审版本 / 01/02/03 基线 | 测试设计作者 | 独立评审人及独立性 | led 核验 | 日期 | 结论与问题关闭依据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| v1.0 / v1.2、v1.1、v1.3，精确指纹见 §0 | qa-codex-sol | `reviewer-codex-astra`（独立只读 CR，`/tmp/opencode/pcc-gate4-cr.md`） | `led` | 2026-12-01 | `ChangesRequested`：0 P0 / 4 P1（G4-01..G4-04） | `v1.0` SHA-256: `a5a211b6f33677f4be6f13a0cf82a563660c2e8c51d3ab5f3785b411f4eedbd0`（已由 `v1.1` 替代） |
| v1.1 / v1.2、v1.1、v1.3，精确指纹见 §0 | qa-codex-sol | `reviewer-codex-astra`（独立增量 CR，`/tmp/opencode/pcc-gate4-cr-r2.md`） | `led`（已核验 01–04 全部送审与当前指纹对应关系） | 2026-12-01 | `Approved`：G4-01..G4-04 全部关闭，27 条 TC 与 Gate 3 6 条命令 100% 对齐，27 条 EVID 全为「未执行」，`broken=0` | `v1.1` 审定正文 SHA-256: `7d6f6846fb7374a13a77c1bc96168a0848aae5122ffc34a5ac865fb5e044ff1b` |

## 7. 编码后执行记录的接口

EVID 属于 pcc。每条运行记录保存 TC、DATA/MOCK 版本，服务/tenant/runId，branch/commit/build/环境/资产/指纹，实际命令、参数与退出码，脱敏响应/日志/trace/截图/报告，桩命中计数和真实提供方范围，创建 IDs 与清理检查点，实际结论及限制。槽位初始值均为未执行。发布判定须覆盖所有适用 AC 与风险：真实提供方、候选部署、Mock 消费方、兼容版本与清理恢复各按实际证据记录通过、失败、未测或阻塞。联合链路证据附各独立入口记录。

| EVID ID | TC ID | DATA / MOCK 版本 | 计划产物 | 执行结果 |
| --- | --- | --- | --- | --- |
| `EVID-PCC-pcc-001` | `TC-PCC-pcc-001` | 见 §5.1（v1） | `TC-PCC-pcc-001/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-002` | `TC-PCC-pcc-002` | 见 §5.1（v1） | `TC-PCC-pcc-002/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-003` | `TC-PCC-pcc-003` | 见 §5.1（v1） | `TC-PCC-pcc-003/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-004` | `TC-PCC-pcc-004` | 见 §5.1（v1） | `TC-PCC-pcc-004/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-005` | `TC-PCC-pcc-005` | 见 §5.1（v1） | `TC-PCC-pcc-005/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-006` | `TC-PCC-pcc-006` | 见 §5.1（v1） | `TC-PCC-pcc-006/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-007` | `TC-PCC-pcc-007` | 见 §5.1（v1） | `TC-PCC-pcc-007/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-008` | `TC-PCC-pcc-008` | 见 §5.1（v1） | `TC-PCC-pcc-008/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-009` | `TC-PCC-pcc-009` | 见 §5.1（v1） | `TC-PCC-pcc-009/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-010` | `TC-PCC-pcc-010` | 见 §5.1（v1） | `TC-PCC-pcc-010/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-011` | `TC-PCC-pcc-011` | 见 §5.1（v1） | `TC-PCC-pcc-011/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-012` | `TC-PCC-pcc-012` | 见 §5.1（v1） | `TC-PCC-pcc-012/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-013` | `TC-PCC-pcc-013` | 见 §5.1（v1） | `TC-PCC-pcc-013/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-014` | `TC-PCC-pcc-014` | 见 §5.1（v1） | `TC-PCC-pcc-014/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-015` | `TC-PCC-pcc-015` | 见 §5.1（v1） | `TC-PCC-pcc-015/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-016` | `TC-PCC-pcc-016` | 见 §5.1（v1） | `TC-PCC-pcc-016/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-017` | `TC-PCC-pcc-017` | 见 §5.1（v1） | `TC-PCC-pcc-017/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-018` | `TC-PCC-pcc-018` | 见 §5.1（v1） | `TC-PCC-pcc-018/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-019` | `TC-PCC-pcc-019` | 见 §5.1（v1） | `TC-PCC-pcc-019/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-020` | `TC-PCC-pcc-020` | 见 §5.1（v1） | `TC-PCC-pcc-020/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-021` | `TC-PCC-pcc-021` | 见 §5.1（v1） | `TC-PCC-pcc-021/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-022` | `TC-PCC-pcc-022` | 见 §5.1（v1） | `TC-PCC-pcc-022/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-023` | `TC-PCC-pcc-023` | 见 §5.1（v1） | `TC-PCC-pcc-023/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-024` | `TC-PCC-pcc-024` | 见 §5.1（v1） | `TC-PCC-pcc-024/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-025` | `TC-PCC-pcc-025` | 见 §5.1（v1） | `TC-PCC-pcc-025/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-026` | `TC-PCC-pcc-026` | 见 §5.1（v1） | `TC-PCC-pcc-026/result.json` 与当轮 manifest、cleanup | 未执行 |
| `EVID-PCC-pcc-027` | `TC-PCC-pcc-027` | 见 §5.1（v1） | `TC-PCC-pcc-027/result.json` 与当轮 manifest、cleanup | 未执行 |
