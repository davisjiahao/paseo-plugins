# 04 · 独立测试方案与用例设计：`paseo-multi-repo` 空多仓工作区会话规划与侧栏状态徽标

> 本文是**代码前的独立测试设计**（Gate 4）。依据 [01-prd.md](01-prd.md)（`v1.5`）、[02-impact-analysis.md](02-impact-analysis.md)（`v1.4`）与 [03-tech-spec.md](03-tech-spec.md)（`v1.3`）及用户拍板 `D1-A / D2-A / D3-A`、方案 `C-1` 独立编写，遵循 [MRA-002 规范索引](README.md)（`v1.6`）与 [CODING_STANDARDS.md](../../../paseo-multi-repo/CODING_STANDARDS.md)。参考 S02（ISO/IEC/IEEE 29119-3:2021）、S03（ISO/IEC/IEEE 29119-2:2021）、S08–S10、S14 作单插件裁剪适配。本文不填写虚构执行结果，所有执行记录均初始化为 `未执行`。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MRA-002` / 本地规划（无外部 Tracker；承接并升级 `MRA-001`） |
| 文档视角 / 归属服务 | 单仓单插件：`paseo-multi-repo`（Client UI + Shared Zod/RPC + Plugin Server/AgentBridge + `context-handoff` 隔离协调与 `session-dock` 回归） |
| 文档 ID / 模板修订 | `DOC-MRA002-04` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / 代码基线 `main@397fe0c2967859b3940b0903b02be72375447583`（本版 SHA-256 于落盘后生成并随 Gate 4 报告绑定） |
| 文档状态 | `InReview` |
| 作者 / 责任人 | `qa`（独立测试设计；未参与 `01`/`02`/`03` 起草与 `paseo-multi-repo` 源码编写） / `qa` |
| 贡献人 / 各服务设计人 | `fe`（提供 [02](02-impact-analysis.md) `v1.4`、[03](03-tech-spec.md) `v1.3` 接缝与 [e2e/README.md](../../../paseo-multi-repo/tests/e2e/README.md) 入口事实）；`led`（提供 [01](01-prd.md) `v1.5`） |
| 独立评审人 / led 核验人 | `reviewer`（待 Gate 4 独立只读 CR，非本文作者） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [README.md](README.md) `v1.6`（SHA-256 `8cce673185e3a1afd04fbcffa1b7d41048ee3bbd43f7c41c843105bfbdf39742`）；[01-prd.md](01-prd.md) `v1.5`（SHA-256 `0275597c62a11c3dab3b0d70dda90916703ae71f90823baed87c8e0cfa30b3e5`）；[02-impact-analysis.md](02-impact-analysis.md) `v1.4`（SHA-256 `647867a153e3a8e35a853aec56be1beb1c93d0de691cbec6d204fc1803b1840`）；[03-tech-spec.md](03-tech-spec.md) `v1.3`（SHA-256 `3ff7b246f74b5d7dc0ebbc62f9ccb9413dfc3f40ce325cc06990a740938109fa`） |
| 共享总纲 / 共享契约 | N/A（单插件改造，跨插件仅涉及 `context-handoff` 隔离标签识别；宿主 SDK 为 `@getpaseo/plugin@0.18.1`、`@getpaseo/client@0.18.1`、`@getpaseo/protocol@0.18.1`） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo`（repo root `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning`，branch `feat/mra002-workspace-session-planning`） |
| 适用 / 裁剪 | 1) 无外部 BFF、SQL/NoSQL 或 MQ，BFF 行裁剪为 N/A；2) Java/Spring 专属章节（S11–S13）裁剪为 N/A，采用 Node `tsx --test` + 本地临时 `git init --bare` + Playwright 真实浏览器双视口 E2E；3) 遵循 `paseo-multi-repo/CODING_STANDARDS.md` 四项不变量 |
| Gate / 审批对应版本 | `Gate 4` / `v1.3`（已对齐 `01 v1.5`/`02 v1.4`/`03 v1.3`/`README v1.6` 与 `D1-A/D2-A/D3-A`，待独立 CR 与 `led` 核验） |

## 1. 策略、入口与覆盖

### 1.1 各服务独立入口

`paseo-multi-repo` 为前后端同包插件，测试分层严格区分**服务端/纯模型单元与集成层**与**真实浏览器双视口 E2E 层**；单测、Mock 或编译通过绝不替代真实浏览器 E2E，浏览器路由桩用例绝不替代真实 Daemon + Git 全链路。

| 服务 / 变更性质 | 自身验收入口与环境 | 层级与工具版本 / runner | 使用真实依赖还是哪些 MOCK | 可得结论 / 不覆盖范围 | 脚本与证据计划位置 |
| --- | --- | --- | --- | --- | --- |
| `paseo-multi-repo`（Shared + Server：Schema/RPC/Provisioner/AgentBridge/Hydrator/GitEngine/Watcher） | `npm run check`（含 `tsc --noEmit` + E2E `.mjs` 语法校验 + `node --import tsx --test`）；隔离临时目录与本地裸仓 | 单元与集成测试：Node `v23.10.0`、`tsx ^4.21.0`、`typescript ^5.9.3`、`zod ^4.4.3` | **真实依赖**：本机 `git` CLI（`git init --bare`、worktree、分支、文件锁）；**隔离桩**：`MOCK-MRA002-01`（DI `ProvisionerPaseoApi`）、`MOCK-MRA002-02`（只读/无只读 Profile 表）、`MOCK-MRA002-03`（外部读写 MCP 桩）、`MOCK-MRA002-04`（本地 `http://` 测试 Git 上游，仅 DI `allowLoopbackHttpForTest`） | 证明 Zod 契约、锁互斥、WAL + `BatchAttachTxn` 先复原三副本再拆资源补偿、D1-A 全程只读存档、D2-A 去重与 11 载体脱敏；**不能证明**真实 Host Daemon IPC 与真实浏览器 UI 渲染 | `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo/tests/*.test.ts` |
| `paseo-multi-repo`（Client UI + 插件热加载联调：Wizard / Sidebar 方案 C-1 / Changes 三态面板 / Timeline 卡片 / `/approve-plan` / `ArchiveConfirmModal`） | 真实运行态 Paseo Web UI（`https://app.paseo.sh`）连接隔离临时 Paseo Daemon（`127.0.0.1:16767–16899`）或授权主 Daemon（`127.0.0.1:6767`） | **真实浏览器双视口 E2E**：Google Chrome `158.0.8127.88` + Playwright `1.58.2`（桌面 `1440×900` + 紧凑 `390×844`），按 `paseo-multi-repo/tests/e2e/README.md` 入口执行 | **真实网络对照**：真实临时 Paseo Daemon + 真实临时裸仓/worktree（`DATA-MRA002-*`）；**浏览器路由桩**：`MOCK-MRA002-05`（断连/结果未知认领前端交互）、`MOCK-MRA002-06`（可控 LLM/Agent 提案与报错桩） | 证明双视口渲染、`shared/layout.ts` 双门禁、`targetHostId === currentHostId` 面板边界、方案 C-1 几何（`36px` 行高、`>=36×36px` 触控区、零重叠）、焦点回落、切区/reload/重启留存、P95 `<=3000ms` 与实体 ID 绑定一致性；路由桩用例不证明真实后端 | `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo/tests/e2e/` |
| 协调与只回归调用方（`context-handoff`、`session-dock`、`multiRepoContracts` 10 项旧 RPC、`RepoSetsScreen`、`MRS-001` 手动 1-repo、`BO-01`/`BO-02`、`git-engine-watcher`） | `context-handoff` / `session-dock` / `paseo-multi-repo` 各自 `npm run typecheck` & `npm test` + Playwright E2E 回归套件 | `tsx --test` + Playwright E2E（`mrs001-cases.mjs` / `mrp2001-cases.mjs` / `sidebar-model.test.ts` / `git-engine-watcher.test.ts`） | 真实本地裸仓 + 真实受管 Bots 路径夹具 + `planning-readonly` 标签夹具 | 证明 `context-handoff` 跳过 `planning-readonly` 且不阻断 `devLeadSession`、`session-dock` 胶囊与清理无误、1-repo 单仓分组、0 仓摘要、历史无字段零写回与 `BO-01`/`BO-02` 100% 无回归 | 同上 `tests/` 与兄弟插件 `tests/` |
| BFF / 独立后端服务 / 移动端原生 | N/A | N/A | N/A | 单仓单插件无独立 BFF；移动端仅覆盖 Web 紧凑视口 `390×844`、`shared/layout.ts` 缺失 `layout` 默认紧凑与非 Web DOM 双门禁（原生移动端超出本单仓 Web E2E 范围） | N/A |

```mermaid
flowchart TB
    U["Server/Shared 单元与集成 (npm run check / tsx --test)"] --> G1["真实本机 git init --bare + WAL + 原子三副本磁盘"]
    U --> M1["DI 隔离桩: PaseoApi / MCP写桩 / allowLoopbackHttpForTest"]
    U --> A1["证明: 短锁CAS、D1-A/D2-A/D3-A、BatchAttachTxn先复原再拆资源、11载体脱敏"]

    B["真实浏览器双视口 E2E (Chrome 158 + Playwright 1.58.2)"] --> V["1440×900 桌面 & 390×844 紧凑视口"]
    V --> N{"网络与依赖模式"}
    N -->|真实隔离 Daemon + 真实临时裸仓| T["证明: 3s内秒建、方案C-1几何、三端确认、切区/重启留存、P95、BO-01/02与MRS-001回归"]
    N -->|Playwright context.route 断连桩| M2["仅证明前端「结果待认领」与不重发行为"]
```

### 1.2 需求、风险与用例追溯（对齐 `03-tech-spec.md v1.3` §8.2）

全部 `REQ-MRA002-01..06`、`AC-MRA002-01..12`、`NFR-MRA002-01..04`、`IMP-MRA002-01..07`、`RISK-MRA002-01..09`、`CONTRACT-MRA002-01..11` 与 `DEC-MRA002-01..07` 均已 1:1 映射至 `TC-MRA002-01..13`，无遗漏项；`TC-MRA002-13` 专责夹具/Manifest 部分失败与清理恢复校验。

| `REQ` / `AC` / `NFR` | `IMP` / `RISK` | `CONTRACT` / `DEC` | 服务入口 | `TC` 清单及优先级依据 | `DATA` / `MOCK` / 真实依赖 | 遗漏或裁剪理由 / 责任人 |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-01` / `AC-MRA002-01` / `NFR-MRA002-01` | `IMP-01` / `RISK-01` | `CONTRACT-01,09` / `DEC-01` | Wizard UI + `startAiSessionPlanningRpc` | `TC-MRA002-01` (**P0**：主入口秒建、`targetHostId === currentHostId`、5 样本 `max <= 3000ms`、边界拒绝零残留) | `DATA-01,03` / 真实隔离 Daemon + 裸仓 | 无遗漏；`qa` |
| `REQ-02` / `AC-MRA002-02` / `NFR-MRA002-02` | `IMP-02,04` / `RISK-01` | `CONTRACT-02,08,10` / `DEC-01,06` | Sidebar + ChangesPanel + `watchPlanningProgressSubscription` | `TC-MRA002-02` (**P0**：切区/reload/重启 100% 留存、断连不中止会话与落盘、跨 Host 面板阻断) | `DATA-01,06` / 真实隔离 Daemon + `MOCK-06` | 无遗漏；`qa` |
| `REQ-03` / `AC-MRA002-03` | `IMP-02,04` / `RISK-04` | `CONTRACT-03,10` / `DEC-07` | `multi_repo_submit_plan` + `updatePendingPlanRpc` + Panel | `TC-MRA002-03` (**P0**：纯外链两类分流、`manualScopeOverride` 仅面板可设且改仓即清、纯校验先于 `R-05` 探测) | `DATA-01,03` / 真实裸仓 + `MOCK-01` | 无遗漏；`qa` |
| `REQ-03,04` / `AC-MRA002-04` / `NFR-MRA002-03` | `IMP-02,03` / `RISK-07` | `CONTRACT-03,09,10` / `DEC-07` | 4 入口（提案/面板/设置/最终落盘）+ `fetchRepoOrigin` | `TC-MRA002-04` (**P0**：收紧 `ssh://` `userinfo`、移除 `NODE_ENV=test` 分支、硬锁 `GIT_TERMINAL_PROMPT=0`、11 类载体 0 泄漏) | `DATA-03` / `MOCK-04`（仅 DI `allowLoopbackHttpForTest` 对照） | 豁免用户在原生聊天框手打明文（见 `01` `NFR-03`）；`qa` |
| `REQ-04` / `AC-MRA002-05` / `NFR-MRA002-02` | `IMP-03` / `RISK-02` | `CONTRACT-02,05,06,08` / `DEC-05` | `approveAndCommitPlanRpc` + `batchAttachToWorkspace` + `retryDevLeadSessionRpc` | `TC-MRA002-05` (**P0**：混合挂仓/1 仓保留/锁内抢建冲突/提交点前后取消补偿/`ready` 后新建 `devLeadSession` 含失败不回滚单步重试) | `DATA-01,07` / 真实裸仓 + `MOCK-01` + 真实 Daemon E2E | 无遗漏；`qa` |
| `REQ-05,06` / `AC-MRA002-06` / `NFR-MRA002-04` | `IMP-05,06,07` / `RISK-05` | `CONTRACT-09` / `DEC-06` | `sidebar-model` + `MultiRepoMetaSchema` + `attachRepo`/`detachRepo` + `git-engine`/`watcher` | `TC-MRA002-06` (**P0**：5 类身份、历史磁盘 SHA-256 不变、首仓三副本转 `ready`、末仓硬拒、`mrs001` 与 `git-engine-watcher` 0 仓回归) | `DATA-02,03` / 真实裸仓 + 真实 FS | 无遗漏；`qa` |
| `REQ-06` / `AC-MRA002-07` | `IMP-06,07` / `RISK-06` | `CONTRACT-04,07` / `DEC-04` | `abandonEmptyWorkspaceRpc` + `archiveMultiRepoWorkspaceRpc` + `workspace.archive.after` + `withWorkspaceLock` | `TC-MRA002-07` (**P0**：D3-A 插件内事前冻结+受管文件哈希核对+外部绕过 `after` 中止补偿、写锁 3 组并发对决、半成功重试) | `DATA-04,06,07` / `MOCK-01` + 并发栅栏 | 无遗漏；`qa` |
| `REQ-03` / `AC-MRA002-08` / `NFR-MRA002-03` | `IMP-02,04` / `RISK-03,04` | `CONTRACT-03,05,10,11` / `DEC-03,04` | Panel + Timeline 确认卡 + `/approve-plan vN` + `approveAndCommitPlanRpc` | `TC-MRA002-08` (**P0**：D2-A 三可信端直调、`consumedClientActionIds` 锁内去重、自由文本不触发、Agent 无落盘工具、并发互斥) | `DATA-05,06` / `MOCK-01` + Timeline E2E | 无遗漏；`qa` |
| `REQ-02,03` / `AC-MRA002-09` / `NFR-MRA002-03` | `IMP-02,07` / `RISK-03,09` | `CONTRACT-01,10` / `DEC-02` | `resolvePlanningReadonlyProfile` + `agent.open.before` + Bridge + `context-handoff` | `TC-MRA002-09` (**P0**：D1-A 规划 Lead 4 层只读且 `ready` 后**永不解锁**、`context-handoff` 跳过 `planning-readonly`、`devLeadSession` 可写) | `DATA-04` / `MOCK-02,03` + 隔离业务仓 | 无遗漏；`qa` |
| `REQ-01,02,04` / `AC-MRA002-10` / `NFR-MRA002-02` | `IMP-01,03` / `RISK-01` | `CONTRACT-01,02,08` / `DEC-01` | `claimAiSessionPlanningRpc` + `retryPlanningSessionRpc` + `retryDevLeadSessionRpc` | `TC-MRA002-10` (**P0**：建区/建规划与开发会话/投递/落盘断连重入、全分页 `workspaces`/`agents`/`timeline` 核对、绝不建第二个同类 Lead) | `DATA-07` / `MOCK-01,05` | 无遗漏；`qa` |
| `REQ-05` / `AC-MRA002-11` / `NFR-MRA002-04` | `IMP-04,05,07` / `RISK-05,08` | `CONTRACT-09,11` / `DEC-06` | `shared/layout.ts` + `MultiRepoSidebar` + `MultiRepoChangesPanel` + `session-dock` | `TC-MRA002-11` (**P0**：`shared/layout.ts` 双门禁、`!isCurrentHost` 边界、`BO-01`/`BO-02` + `session-dock` 回归 + 方案 C-1 双视口 36px/`>=36×36`/焦点回落) | `DATA-02,03` / 真实双视口 Chrome 158 E2E | 原生移动端非本 Web 端；`qa` |
| `REQ-04` / `AC-MRA002-12` / `NFR-MRA002-02,03` | `IMP-03` / `RISK-02,07` | `CONTRACT-06,08` / `DEC-05` | `ensureReconciled(paseo)` + `retryBatchRollbackRpc` + `fetchRepoOrigin` | `TC-MRA002-12` (**P0**：WAL `plannedResources[]`、Host `committed` 唯一权威两副本冲突 fail-closed、`BatchAttachTxn` A–G 恢复、E1/E2 双检查点、11 载体 0 泄漏) | `DATA-03,07` / 真实裸仓 + 原子副本故障桩 | 无遗漏；`qa` |
| 清理与恢复控制面 | 清理控制面 / `IMP-07` / `RISK-02,06` | `CONTRACT-07` / `DEC-05` | Seed/Cleanup runner & Manifest | `TC-MRA002-13` (**P1**：部分 Seed、用例崩溃、Cleanup 失败后按 Manifest 逆序续清理) | `DATA-07` / 临时目录 + Manifest | 专责保障隔离零残留；`qa` |

## 2. 环境、版本与可复跑执行设计

| ENV ID / 服务 | actual worktree / 需求分支 | 计划环境、入口与访问前提 | 部署版本/包/build/前端资产指纹取证方法 | 客户端/浏览器/时区/依赖版本 | 授权范围与隔离限制 |
| --- | --- | --- | --- | --- | --- |
| `ENV-MRA002-UNIT` / `paseo-multi-repo` | `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` / `feat/mra002-workspace-session-planning` | 本机 Node 测试环境，临时目录 `/tmp/paseo-mra002-unit-<runId>/` | `git rev-parse HEAD`、`shasum -a 256 package.json package-lock.json`、构建期记录 `tsc --noEmit` 退出码 | Node `v23.10.0`、`tsx ^4.21.0`、`@getpaseo/plugin@0.18.1`、`@getpaseo/client@0.18.1`、`git` CLI、时区 `UTC` / `Asia/Shanghai` | 严禁读写 `~/.paseo/` 生产目录与用户业务仓；所有 bare repo 与 worktree 仅建于 `/tmp/paseo-mra002-unit-<runId>/` |
| `ENV-MRA002-E2E-ISOLATED` / `paseo-multi-repo`（桌面 1440×900） | 同上 | 独立无密码临时 Paseo Daemon（回环端口 `16767–16899`，`PASEO_E2E_ISOLATED=1`）+ `https://app.paseo.sh` | 执行前运行 `node tests/e2e/capability-preflight.mjs` 记录 `sharedConfigSha256Before`、`git rev-parse HEAD`、插件 `paseo-plugin.json` 版本与 `artifacts/<runId>/run.json` | Google Chrome `158.0.8127.88`、Playwright `1.58.2`、视口 `1440×900`、`TZ=Asia/Shanghai` | 零弹窗、零触碰 `~/.paseo/config.json`；`workspaceBaseDir` 锁定 `/private/tmp/paseo-e2e-home-<runId>` |
| `ENV-MRA002-E2E-COMPACT` / `paseo-multi-repo`（紧凑 390×844） | 同上 | 同 `ENV-MRA002-E2E-ISOLATED`，显式切换浏览器视口 `390×844` 并触发 `layout.compact === true` | 同上，附加 `getBoundingClientRect()` 几何快照与双视口截图 | 同上，视口 `390×844`、`hasTouch: true` | 同上；禁止污染主 Daemon 工作区 |
| `ENV-MRA002-E2E-MAIN-DAEMON` / `paseo-multi-repo`（可选真实宿主对照） | 同上 | 本机主 Paseo Daemon（`127.0.0.1:6767`），仅当需要验证真实宿主热加载与桌面通知时经 `osascript` 弹窗或内存环境变量授权 | `paseo plugin ls`、插件包目录文件哈希、`sharedConfigSha256Before/After` | 同上 | **严禁**把密码/Token/Pairing URL 写入文件、日志或回显；**严禁**修改或删除非本轮 `runId` 工作区 |

### 2.1 Runner 方案字段

| 字段 | Server / Shared 单元与集成 Runner | 真实浏览器双视口 E2E Runner |
| --- | --- | --- |
| runner 脚本 / 版本 / 工作目录 | `paseo-multi-repo/package.json`（`npm run check` & `node --import tsx --test`），cwd `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` | `paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs`（新增 `mra002-cases.mjs` 分模块，与 `mrs001-cases.mjs` 共用隔离 Daemon 底座），cwd 同左 |
| 预检命令与判定 | `node -v && git --version && npm run typecheck`；任一失败或 worktree 缺依赖未链接即停止 | 依据 `tests/e2e/README.md`：`--isolated` 启动临时 Daemon，执行 `paseo plugin ls` 10s 超时探活 + 5s MCP/能力 preflight（`create_agent`/`list_agents`/`send_agent_prompt`）与 `sharedConfigSha256Before` 校验；缺失报 `BLOCKED(env)` 退出码 `2` |
| seed 命令及输入 | 测试内 `createTempMra002Fixture({ runId, seed, clock })` 构造 `/tmp/paseo-mra002-unit-<runId>/` 裸仓与 JSON 快照，写入 `manifest.json` | E2E `setupMra002Fixtures({ runId, tmpHome, reposRoot })` 注册受管 Bots 夹具、历史 5 类工作区夹具与 `svc-a`/`svc-b` 临时裸仓，输出 `artifacts/mra002/<runId>/manifest.json` |
| stub 安装/验证命令 | 测试上下文注入 `ProvisionerPaseoApi`、`verifiedProviderModes`、本地 `http.createServer` Git 测试上游（仅 DI `allowLoopbackHttpForTest: true`） | `page.context().route(...)` 按 `runId`/可控业务字段挂载（`serviceWorkers: 'block'`），校验 `hits` 计数；真实网络对照用例不安装任何 `route` |
| 用例执行命令 | `cd paseo-multi-repo && npm run check`；定向复跑 `node --import tsx --test tests/<file>.test.ts` | `node paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs --isolated --suite mra002`（含 `1440×900` 与 `390×844` 双视口） |
| 超时/并发/重试策略 | `tsx --test --test-concurrency=2`，单测默认 `30s` 超时；**禁止自动重试掩盖失败** | 单用例 `60s`（P95 建区计时间隔 `<= 3000ms`）；串行执行不并发，不设自动重跑 |
| cleanup 与恢复命令 | `afterEach`/`try-finally` 读取 `manifest.json` 逆序 `worktree remove` → 删临时目录；若失败保留 `manifest.json` 供 `node tests/helpers/cleanup-mra002.mjs --manifest <path>` 续清理 | `try/finally` 逆序清理本轮 `createdIds`（`archive` 本轮 `agentId`/`workspaceId` → 删除临时 `repoSet`/`project` → `kill` 临时 Daemon → 核验端口释放与 `sharedConfigSha256After === sharedConfigSha256Before`） |
| 输出/退出码 | stdout TAP/JSON 报告落盘 `$BB_THREAD_STORAGE/mra002-unit.log`；全绿 `0`、失败 `1` | 报告、trace、双视口截图与 `run.json` 落盘 `paseo-multi-repo/tests/e2e/artifacts/mra002/<runId>/`；全绿 `0`、断言失败 `1`、环境阻塞 `2` |
| 复跑判定 | 同 `seed` 产同 `slug`/分支冲突序列；新 `runId` 完全隔离；旧 `runId` 残留需先跑 manifest 续清理 | 同上 |

## 3. DATA：数据构造、隔离与精确清理

### 3.1 数据集矩阵

| DATA ID | 用途 / AC 或 RISK | 构造来源与方法 | 必须精确定义的特征值 | 归属服务 / 隔离边界 | TC / 清理方式 |
| --- | --- | --- | --- | --- | --- |
| `DATA-MRA002-01` | 正向 AI 规划全链路数据集（`AC-01,02,03,05`） | 本地 `git init --bare` 建 `order-svc.git`、`pay-svc.git`、`notify-svc.git`；1 个已注册、1 个未注册本地仓、1 个同源复用+1 个异源既有目录 | `main` 基线提交、`feat/pay-base`（供 `checkout-branch`）、空白目标 `feat/mra002-new`（供 `branch-off`）、真实可读 `requirementText`（86 字符） | `/tmp/paseo-mra002-<runId>/repos/`；仅本轮 `runId` | `TC-01,02,03,05`；按 `manifest.json` 逆序归档并删目录 |
| `DATA-MRA002-02` | 历史 5 类身份与 `BO-01`/`BO-02` 混合侧栏集（`AC-06,11`, `RISK-05`） | 隔离 Daemon / FS 中合成 5 类工作区 + 受管 Bots 目录 `~/.paseo/plugin-data/paseo-bots/shared/Bots/`（临时 HOME 下）+ 同名普通目录 + 自由对话 | 1) 原生单仓；2) 历史手动 1-repo（无 `planningOrigin`）；3) 历史无字段 `repos>=2`；4) 历史无字段异常 `repos=[]`；5) AI `0/1/多仓`；记录历史文件初始 `sha256` | 临时 HOME `/private/tmp/paseo-e2e-home-<runId>/` | `TC-06,11`；校验历史文件 `sha256` 零变更后随临时 HOME 销毁 |
| `DATA-MRA002-03` | 边界、非法枚举与合成凭据安全矩阵（`AC-01,04,06,12`, `RISK-07`） | 确定性生成器输出边界字符串与含合成凭据样本 | 需求长度 `0, 1, 20000, 20001`；标题 `0(""), 1, 80, 81`；非法 `planningPhase: "unknown"`；8 类非法 URL（`https://u:p@h/a.git`、`ssh://git:pw@h/a.git`、`ssh://tok$1@h/a.git`、`http://h/a.git`、`file:///tmp/r`、`ext::sh`、`-u`、`a\nb`） | 纯入参构造或临时目录，非法用例 0 持久化写入 | `TC-01,03,04,06,12`；核对 0 生成 ID 与 11 类载体 0 泄漏 |
| `DATA-MRA002-04` | 权限、只读 Profile 与快捷放弃护栏集（`AC-07,09`, `RISK-03,06`） | 1) 支持/不支持只读的 Profile 夹具；2) 5 种 0 仓工作区变体 | A) 纯空受管 AI 0 仓（受管文件哈希匹配）；B) 含未追踪 `notes.txt` 非受管文件；C) 含非规划 `member` 会话；D) 成员列表第 2 页抛错夹具；E) 受管 `.multi-repo.json` 或 `AGENTS.md` 被用户改写（哈希不匹配） | 临时工作区与 DI `ProvisionerPaseoApi` | `TC-07,09`；保留 B/C/D/E 未被删除证据后随 `runId` 清理 |
| `DATA-MRA002-05` | 三端可信确认、版本过期与 `consumedClientActionIds` 去重集（`AC-08`, `RISK-03,04`） | 固定 `clock = 2026-12-02T10:00:00.000Z` 生成 `pendingPlan(v2, updatedAt)` 与 Timeline/Slash 样本 | 1) 聊天自由文本 `"确认"`/`"确认 v2"` 与 `role: "assistant"` 转述 `"v2"`；2) 越权调用不存在的 `multi_repo_commit_plan`；3) 过期 `expectedPlanVersion: 2`（后台已 `v3`）；4) 跨 `hostId` 请求；5) 重复 `clientActionId`（含回滚后重放）；6) 合法三端（`panel`/`timeline_card`/`slash_command` `/approve-plan v2`） | DI `ProvisionerPaseoApi` + 隔离时间函数 | `TC-08`；测试上下文销毁 |
| `DATA-MRA002-06` | 工作区级写锁并发与竞争屏障集（`AC-07,08`, `RISK-04,06`） | `Promise` 双重异步屏障（Deferred Gate）精准控制锁先后顺序 | 对决 1：`attachRepo` vs `abandonEmptyWorkspace`；对决 2：`attachRepo` vs `approveAndCommitPlan`；对决 3：`archiveMultiRepoWorkspace` / `cleanupArchivedMultiRepo` vs `updatePendingPlan`；对决 4：面板 `panel` vs Timeline `timeline_card` / Slash `slash_command` 同 `v2` | 同一 `workspaceId` 隔离锁实例 | `TC-02,07,08`；释放屏障后逆序清理 |
| `DATA-MRA002-07` | 7 类建区重入、`BatchAttachTxn` A–G 崩溃、外部绕过归档与清理恢复集（`AC-05,07,10,12`, `RISK-01,02`） | 构造 `preTxnSnapshot` + WAL `plannedResources[]` + 注入各步原子故障/重启两副本冲突与归档半成功/外部绕过状态 | 注入点 A（A 建 B 未建）、B（半克隆+有效克隆注册失败）、C1/C2（3 副本局部写失败）、D（`committed` 写失败）、E1/E2（用户脏改/三副本还原自身失败）、F（`committed` 后未广播/未建 `devLeadSession` 重启）、G（复用仓实际 `origin` 非法）+ 宿主 `running` vs 磁盘 `committed` 冲突 + `workspace.archive.after` 外部绕过 | `/tmp/paseo-mra002-recovery-<runId>/` | `TC-05,07,10,12,13`；先解锁权限/只读文件再按 Manifest 清理 |

### 3.2 每个 DATA 的构造契约

| 字段 | `DATA-MRA002-01` & `02`（正向与 5 类身份 E2E/集成） | `DATA-MRA002-03` & `04` & `05`（边界、安全、权限、版本防伪） | `DATA-MRA002-06` & `07`（并发锁、崩溃恢复与 Manifest 控制面） |
| --- | --- | --- | --- |
| DATA ID / 版本 / 关联 TC | `DATA-MRA002-01` (`v1.0`, `TC-01,02,03,05`)；`DATA-MRA002-02` (`v1.0`, `TC-06,11`) | `DATA-MRA002-03` (`TC-01,03,04,06,12`)；`DATA-MRA002-04` (`TC-07,09`)；`DATA-MRA002-05` (`TC-08`) | `DATA-MRA002-06` (`TC-02,07,08`)；`DATA-MRA002-07` (`TC-05,10,12,13`) |
| runId / namespace / tenant | `runId = mra002-<utcCompact>-<rand4>`；单用户本地 Host，无多租户 RBAC（`hostId = "local-isolated-" + runId`） | 同左；跨 Host 负例额外构造 `hostId_B = "remote-mock-" + runId` | 同左；并发单测每条 `TC` 独占 `workspaceId = "wks_" + runId + "_" + caseNo` |
| seed / 固定时钟 / 时区 | `seed = "mra002-20261202"`；`TZ = "Asia/Shanghai"`；E2E P95 计时使用 `performance.now()` 单调时钟 | `clock = "2026-12-02T10:00:00.000Z"`（DI `now()` 注入）；时区 `UTC` | 并发屏障固定 2 协程入锁顺序，不依赖 `setTimeout` 竞态 |
| 历史语义 / 边界与权限 | `DATA-02` 明确不含 `planningOrigin`/`planningPhase` 磁盘字段，构造后立即计算 `.multi-repo.json` SHA-256 基线 | 边界值取自 `01-prd.md §4.2 R-01..R-05`；合成凭据严格使用虚假占位串 `fake_tok_mra002_do_not_leak` | `DATA-07` 模拟用户未提交修改（向已建 worktree 写入未提交文件 `dirty-user.ts`）以验证补偿保护 |
| 前置依赖与只读基线 | 临时裸仓 `git init --bare`；测试过程绝不读取 `~/.paseo/config.json` 或宿主真实工作区 | 无外部网络依赖；`MOCK-04` 测试 HTTP 上游仅绑定 `127.0.0.1:0` 临时端口 | 依赖本地可写 `/tmp` 与可撤销 `chmod`（若模拟写失败，优先用 DI FS 故障桩，避免残留不可删权限目录） |
| seed 脚本/入口与命令 | `tests/helpers/mra002-fixtures.ts` (`seedMra002Repos`) / `tests/e2e/mra002-cases.mjs` (`setupMra002E2e`) | 纯内存/临时目录工厂 `buildMra002SecurityFixtures(runId)` | `buildCrashRecoveryTxnFixture(runId, injectionPoint)` |
| 幂等 seed 行为 | 同 `runId` 复调读取 `manifest.json` 核验 `workspaceId`/`bareRepoPaths` 归属后复用；发现非本轮 ID 立即 abort | 纯确定性生成，同 `runId` 输出相同对象 | 若 `manifest.json` 已存在且 `cleanupState !== "已完成"`，拒绝新建并先触发恢复清理 |
| 创建 ID 清单 | 即时写入 `manifest.createdIds[]`：`bareRepo`、`projectId`、`workspaceId`、`agentId`、`worktreePath`、`txnId` | 记录 `workspaceId`、`agentId`、`planVersion`；负例断言 `createdIds` 保持空 | 额外记录 `preTxnSnapshot` 路径与注入故障句柄 ID |
| 清理顺序及命令 | 1) 停 E2E 浏览器与订阅；2) 逆序 `archive` `agentId` → `workspaceId`；3) `worktree remove`；4) 删临时目录；5) 停临时 Daemon 并验证端口关闭 | 卸载 MCP/Profile 桩 → 关闭 `127.0.0.1` HTTP 测试 Git 上游 → 删临时目录 | 若模拟 E1/E2 清理失败，先解除注入故障，调用 `retryBatchRollback` 完成清理后再删临时目录 |
| 失败/中断恢复 | `try/finally` 落盘 `cleanupCheckpoint`，未完成时保留 `manifest.json`，可通过 `cleanup-mra002.mjs --manifest` 续跑 | 临时端口在 `finally` 强制 `server.closeAllConnections()` | 专设 `TC-MRA002-13` 验证部分 Seed 与清理失败后的 Manifest 续清理幂等性 |
| 恢复校验 | 核验 `createdIds` 在 Daemon `workspaces.list` 不存在、临时目录不存在、端口已释放、历史文件 SHA-256 未变 | 扫描临时日志与目录确认无 `fake_tok_mra002_do_not_leak` 明文 | 确认无残留 `git` 子进程与临时锁文件 |
| 脱敏与保留 | `manifest.json` 与失败日志存 `artifacts/mra002/<runId>/` 保留 7 天，禁止含任何真实凭据 | 同左 | 同左 |

### 3.3 Manifest 格式示例（待实例化，非已创建数据）

```json
{
  "dataId": "DATA-MRA002-01",
  "fixtureVersion": "1.0.0",
  "runId": "mra002-20261202T170000-a1b2",
  "namespace": "mra002-isolated-a1b2",
  "tenantId": "local-single-user",
  "seed": "mra002-20261202",
  "clock": "2026-12-02T10:00:00.000Z",
  "timeZone": "Asia/Shanghai",
  "createdIds": [
    {
      "service": "paseo-multi-repo",
      "resourceType": "workspace",
      "id": "wks_mra002_a1b2_01",
      "tenantId": "local-single-user",
      "creationEvidence": "start_ai_session_planning response + manifest",
      "operationId": "req_mra002_a1b2_01",
      "cleanupState": "待清理"
    }
  ],
  "stubIds": ["MOCK-MRA002-01"],
  "cleanupCheckpoint": "尚未开始"
}
```

```mermaid
flowchart LR
    P["预检隔离端口、临时目录与基线SHA-256"] --> S["按runId与seed构造裸仓/夹具"]
    S --> M["即时记录workspaceId/agentId/txnId至manifest"]
    M --> T["执行单测或双视口E2E并采集实体ID证据"]
    T --> C["按manifest逆序归档会话/工作区/临时目录/停Daemon"]
    C --> V{"恢复校验: 0残留且端口释放"}
    V -->|是| E["归档EVID与manifest"]
    V -->|否| R["保留cleanupCheckpoint并执行TC-13续清理"]
    S -.->|部分Seed失败| R
    R --> C
```

## 4. MOCK：优先复用接缝，区分源码与运行时影响

严禁在生产源码中暗加 `NODE_ENV === "test"`、`isTest` 分支或硬编码桩路由；本地 `http://` 测试 Git 上游仅允许通过显式 DI 参数 `allowLoopbackHttpForTest: true` 激活，生产白名单默认拒绝 `http://`。

### 4.1 推荐顺序与适用边界

| 顺位 / 方案 | 先决条件、版本与协议 | TLS/DNS/客户端/运行时影响 | 可测 / 不可测 | 命中验证 | 恢复与桩版本 |
| --- | --- | --- | --- | --- | --- |
| 1 浏览器 Playwright `route`（`MOCK-05`） | Playwright `1.58.2` + Chrome 158，`serviceWorkers: 'block'`，仅限隔离测试 `context` | 仅拦截特定 RPC/HTTP 断连响应，不影响真实 Daemon WebSocket 正常用例；真实网络与缓存用例不挂 `route` | 可测前端「结果待认领」与不重复新建行为；**不可测**真实服务端超时 | 记录 `hits` 计数、请求 `clientRequestId` 与 UI 断言 | `finally` 执行 `context.unroute(endpoint, handler)` |
| 2 本地测试 HTTP Git 上游（`MOCK-04`） | Node `http.createServer` + `git-http-backend` 或轻量只读 git smart-http 响应，绑定 `127.0.0.1:0`，仅在单测 DI `allowLoopbackHttpForTest: true` 时启用 | 不触及公网 DNS/TLS；证明带测试开关的克隆路径，但**不能**覆盖生产 `https://` 白名单校验（生产禁止 `http://` 需另设负例） | 可测 `git clone`/`fetch` 超时、鉴权失败（`401` 配合 `GIT_TERMINAL_PROMPT=0` 不挂起）与 `504` | 服务端请求计数与 `execFile` 参数/环境变量快照 | `finally` `server.closeAllConnections()` 释放端口 |
| 3 DI 接缝依赖替换（`MOCK-01,02,03,06`，仅限 `tests/`） | 遵循 `03-tech-spec.md v1.3` §8.1 既有 DI 接缝（`ProvisionerPaseoApi`、`classifyProviderMode`、`agent.create.before`/`agent.open.before`、外部 MCP 工具列表、`clientRequestLedger` 与副本写拦截器） | 绕过真实 Daemon IPC 与真实 LLM 推理，不改变生产模块加载；夹具类型受 `@getpaseo/*@0.18.1` `.d.ts` 约束 | 可测 `clientRequestLedger` 幂等与补写、4 层只读硬门禁、两层锁、写锁并发与 `BatchAttachTxn` A–G 崩溃恢复；**不替代**真实 Daemon E2E | 校验 stub 调用计数（如写桩 `writeCalls === 0`、无授权/非法态 Git 调用 `=== 0`）与参数 | 测试上下文结束即销毁，源码 diff 仅含 `tests/` |

### 4.2 故障分类与断言

| 故障 | 构造前提与注入位置 | 应观察的证据 | 与其他故障的区别 / 不能推出 |
| --- | --- | --- | --- |
| 连接失败 | `MOCK-01` 让 `workspaces.create` 抛出 `ECONNREFUSED`，或 `MOCK-05` 执行 `route.abort('connectionrefused')` | 建区阶段立即报错；`claim` 返回 `unknown`；前端保持「结果待认领」且 `clientRequestId` 未变 | 不同于读取超时（可能已建区）；不能推出远端未建 |
| 读取超时 | `MOCK-01` 模拟 `workspaces.create` 已落盘但响应延迟超过客户端预算后断连；或 `MOCK-04` 响应延迟 `> gitTimeoutMs` | 断连后 `claim` 命中已建 `workspaceId` 并复用；Git 读超时触发 `BatchAttachTxn` 提交前同步回滚 | 桩延迟不会自动变 `HTTP 504`；必须分别验证已建与未建分支 |
| HTTP 504 | `MOCK-04` 立即返回 `status: 504`（延迟 `< 100ms`） | `git clone` 立即失败进入 `ERR-04` 先复原三副本再拆资源补偿，返回 `rolled_back` 回 `proposal_ready` | 明确 HTTP 响应，不等于客户端读超时 |
| 业务拒绝 | `multi_repo_submit_plan` / `approveAndCommitPlanRpc` / `abandonEmptyWorkspaceRpc` / `attachServiceTool` 锁内返回结构化错误码 | 明确返回 `CREDENTIAL_IN_GIT_URL`、`PLANNING_READONLY_UNSUPPORTED`、`PLANNING_READONLY_BLOCKED`、`PLANNING_READONLY_BREACHED`、`APPROVAL_SESSION_MISMATCH`、`MANUAL_OVERRIDE_STALE`、`FREEZE_PERSIST_FAILED`、`PLAN_VERSION_STALE`、`DUPLICATE_CLIENT_ACTION`、`HOST_MISMATCH`、`ABANDON_GUARD_BLOCKED`，且 Git/写桩调用 `=== 0` | 业务拒绝必须附带 `0 副作用` 硬断言 |

### 4.3 每个 MOCK 的桩契约

| MOCK ID / 路径 | TC / AC / CONTRACT | 流量边与挂载方式 | 精确匹配与响应/故障类型 | 命中验证与负断言 | 恢复与真实补测 |
| --- | --- | --- | --- | --- | --- |
| `MOCK-MRA002-01` (`tests/helpers/mock-paseo-api.ts`) | `TC-03,05,07,08,10,12` / `AC-05,07,08,10,12` / `CONTRACT-01..07` | Server → DI `ProvisionerPaseoApi` | 支持注入 `workspaces.create` 断连、`agents.create` 失败、`agents.list` 分页第 2 页抛错、`timeline.refetch` 向后分页查重、副本写失败与两副本冲突 | 校验各接口调用次数；负例断言 `workspaces.create` 未二次调用、`agents.create` 仅 1 次 | 每用例新建实例并销毁；真实 Daemon IPC 由 `TC-01,02,05,11` E2E 补测 |
| `MOCK-MRA002-02` (`tests/agent-bridge.test.ts`) | `TC-09` / `AC-09` / `CONTRACT-01,10` | `ai-planner.ts` → DI `classifyProviderMode` | 构造 `classifyProviderMode().verified === true` 正例（含 `antigravity/plan`、`claude/plan`、`codex/plan` 等 5 组默认可启动正例，含 `enforcesPermissionGate === false` 分支）与 `verified !== true` 负例 | 断言 `verified !== true` 触发 `PLANNING_READONLY_UNSUPPORTED` 且 `workspaces.create === 0`；`verified === true` 正常拉起 | 随测试上下文销毁；真实 Profile 列表由 E2E 预检核实 |
| `MOCK-MRA002-03` (`tests/agent-bridge.test.ts`) | `TC-09` / `AC-09` / `CONTRACT-10` | `agent.create.before` + `agent.open.before` + 状态订阅 + 工具 `execute()` | 注入外部只读 MCP（`read_doc`）与混合读写外部 MCP（`write_file`/`run_shell`/`mixed_rw`）及宿主写桩 | 规划期（`multiRepo.role="planning-readonly"`）`enforcesPermissionGate === false` 时剥离全部混合读写外部 MCP、`agent.create.before` 同步拦截、模式漂移即刻 `abort` 回合并置 `planningReadonlyBreached: true` + `archive()`、`attachServiceTool` 抛 `PLANNING_READONLY_BLOCKED`、写桩 `calls === 0`；**`ready` 前先归档封存原 `planningAgentId`（永不解锁）**，新 `devLeadSession` 可写 | 随测试上下文销毁；真实模型遵循率不以单测代替，E2E 补验 |
| `MOCK-MRA002-04` (`tests/helpers/http-git-stub.ts`) | `TC-04,05,12` / `AC-04,05,12` / `CONTRACT-05` | `git-clone.ts` → `127.0.0.1:0`（仅 DI `allowLoopbackHttpForTest: true`） | 仅匹配本轮 `runId` 路径 `/<runId>/*.git`；支持正常 `200`、鉴权 `401`、`504` 与延迟超时 | 核对服务端 `hits`、参数固定含 `-c protocol.file.allow=never -c protocol.ext.allow=never -c http.followRedirects=false` 及环境 `GIT_TERMINAL_PROMPT=0`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=/dev/null`；生产模式（无 DI 开关）必须直接拒 `http://` 且 `hits === 0` | `server.closeAllConnections()` 释放端口 |
| `MOCK-MRA002-05` (`tests/e2e/mra002-cases.mjs`) | `TC-10` / `AC-10` / `CONTRACT-01,02` | Browser `context.route`（`serviceWorkers: 'block'`） | 匹配 `start_ai_session_planning` 且请求体含本轮 `clientRequestId`，首次 `route.abort('failed')` 模拟回包断连，后续 `claim` 透传 | `expect(hits).toBe(1)`；UI 进入「结果待认领」且未生成第二个 `clientRequestId` | `context.unroute` 精确卸载；正常建区由 `TC-01` 真实网络跑通 |
| `MOCK-MRA002-06` (`tests/e2e/mra002-cases.mjs`) | `TC-02,08` / `AC-02,08` / `CONTRACT-10,11` | 隔离 Daemon 测试 Agent / 可控响应桩 | 固定返回可读研究片段、调用 `multi_repo_submit_plan`（含 Timeline 卡片渲染）或在报错回合返回可控 LLM 错误 | 核验同一 `workspaceId`/`agentId`/`planVersion` 卡片渲染与报错后可继续发消息 | 随隔离 Daemon 销毁 |

### 4.4 Playwright 路由断连桩示例（待实例化至 `tests/e2e/mra002-cases.mjs`）

```typescript
// 仅用于 TC-MRA002-10 前端断连认领路径；真实建区与 P95 计时用例严禁挂载此 route。
test.use({ serviceWorkers: 'block' });

test('TC-MRA002-10-E2E：建区回包断连进入结果待认领且不重建', async ({ page, context }) => {
  const runId = 'mra002-e2e-claim';
  const clientRequestId = `req_${runId}_01`;
  let abortHits = 0;
  const endpointPattern = '**/rpc/multi_repo.start_ai_session_planning';

  const handler = async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const body = req.postDataJSON?.() ?? {};
    if (body.clientRequestId !== clientRequestId) return route.continue();
    abortHits += 1;
    await route.abort('failed');
  };

  await context.route(endpointPattern, handler);
  try {
    // 1. 触发 AI 规划提交，断言 abortHits === 1
    // 2. 断言页面展示「结果待认领」且保留同一 clientRequestId，不返回可重复新建态
    // 3. 卸载桩后点击「重新核对」，断言仅认领 1 个 workspaceId 与 1 个 agentId
  } finally {
    await context.unroute(endpointPattern, handler);
  }
});
```

## 5. TC：详细用例设计

### 5.1 用例索引（不能代替完整用例）

| TC ID | 归属服务 / 自身入口 | 场景与优先级依据 | AC / RISK / CONTRACT / DEC | DATA / MOCK 或真实依赖 | 完整用例位置 / 计划 EVID 槽位 |
| --- | --- | --- | --- | --- | --- |
| `TC-MRA002-01` | `paseo-multi-repo`（Wizard + Server） | 边界输入、`targetHostId === currentHostId`、手动草稿往返、三入口秒建与 5 次 `max <= 3000ms`（P0） | `AC-01` / `NFR-01` / `RISK-01` / `CONTRACT-01,09` / `DEC-01` | `DATA-01,03` / 真实隔离 Daemon | §5.2 `TC-MRA002-01` / `EVID-MRA002-01` |
| `TC-MRA002-02` | `paseo-multi-repo`（Sidebar + Panel + Subscription） | `planning`/`proposal_ready`/`provisioning` 切区/reload/重启留存、断连不中止与 `!isCurrentHost` 阻断（P0） | `AC-02` / `NFR-02` / `RISK-01` / `CONTRACT-02,08,10` / `DEC-01,06` | `DATA-01,06` / 真实隔离 Daemon + `MOCK-06` | §5.2 `TC-MRA002-02` / `EVID-MRA002-02` |
| `TC-MRA002-03` | `paseo-multi-repo`（`plan-hydrator` + `agent-bridge` + Panel） | 纯校验先于 `R-05` 探测、外链分流、`manualScopeOverride` 改仓清零与双向校验（P0） | `AC-03` / `RISK-04` / `CONTRACT-03,10` / `DEC-07` | `DATA-01,03` / 真实裸仓 + `MOCK-01` | §5.2 `TC-MRA002-03` / `EVID-MRA002-03` |
| `TC-MRA002-04` | `paseo-multi-repo`（4 入口 + `secret-sanitizer` + `git-clone`） | 收紧 `ssh://` `userinfo`、移除 `NODE_ENV=test`、`GIT_TERMINAL_PROMPT=0` 与 11 载体 0 泄漏（P0） | `AC-04` / `NFR-03` / `RISK-07` / `CONTRACT-03,09,10` / `DEC-07` | `DATA-03` / `MOCK-04`（仅 DI 对照） | §5.2 `TC-MRA002-04` / `EVID-MRA002-04` |
| `TC-MRA002-05` | `paseo-multi-repo`（`ai-provisioner` + Panel + `devLeadSession`） | 混合挂仓、1 仓保留、锁内冲突、提交点前后取消补偿与 `ready` 后新建 `devLeadSession`（含失败不回滚单步重试）（P0） | `AC-05` / `NFR-02` / `RISK-02` / `CONTRACT-02,05,06,08` / `DEC-05` | `DATA-01,07` / 真实裸仓 + 真实 E2E | §5.2 `TC-MRA002-05` / `EVID-MRA002-05` |
| `TC-MRA002-06` | `paseo-multi-repo`（`sidebar-model` + `schema` + `provisioner` + `git-engine`） | 5 类身份、历史 SHA-256 不变、首仓三副本转 `ready`、末仓硬拒与 `mrs001`/`git-engine-watcher` 回归（P0） | `AC-06` / `NFR-04` / `RISK-05` / `CONTRACT-09` / `DEC-06` | `DATA-02,03` / 真实裸仓 + 真实 FS | §5.2 `TC-MRA002-06` / `EVID-MRA002-06` |
| `TC-MRA002-07` | `paseo-multi-repo`（`provisioner` + `ArchiveConfirmModal` + Hook） | D3-A 可控 RPC 事前冻结+哈希核对、外部 `workspace.archive.after` 中止补偿、写锁对决与半成功重试（P0） | `AC-07` / `RISK-06` / `CONTRACT-04,07` / `DEC-04` | `DATA-04,06,07` / `MOCK-01` + 栅栏 | §5.2 `TC-MRA002-07` / `EVID-MRA002-07` |
| `TC-MRA002-08` | `paseo-multi-repo`（Panel + Timeline + `/approve-plan`） | D2-A 三可信端直调 `approveAndCommitPlanRpc`、`consumedClientActionIds` 去重、禁文本扫描与并发互斥（P0） | `AC-08` / `NFR-03` / `RISK-03,04` / `CONTRACT-03,05,10,11` / `DEC-03,04` | `DATA-05,06` / `MOCK-01` + E2E | §5.2 `TC-MRA002-08` / `EVID-MRA002-08` |
| `TC-MRA002-09` | `paseo-multi-repo`（`ai-planner` + `agent-bridge`）+ `context-handoff` | D1-A 规划期 4 层只读且 `ready` 后**永不解锁**、`context-handoff` 跳过 `planning-readonly` 与 `devLeadSession` 可写（P0） | `AC-09` / `NFR-03` / `RISK-03,09` / `CONTRACT-01,10` / `DEC-02` | `DATA-04` / `MOCK-02,03` + 隔离仓 | §5.2 `TC-MRA002-09` / `EVID-MRA002-09` |
| `TC-MRA002-10` | `paseo-multi-repo`（Wizard + `provisioner`） | 建区/建两阶段 Lead/投递/落盘断连重入、全向后分页 `timeline.refetch` 与单 Lead 不变式（P0） | `AC-10` / `NFR-02` / `RISK-01` / `CONTRACT-01,02,08` / `DEC-01` | `DATA-07` / `MOCK-01,05` | §5.2 `TC-MRA002-10` / `EVID-MRA002-10` |
| `TC-MRA002-11` | `paseo-multi-repo`（`shared/layout` + `Sidebar`）+ `session-dock` | `shared/layout.ts` 双门禁、`BO-01`/`BO-02` + `session-dock` 回归与方案 C-1 双视口几何（P0） | `AC-11` / `NFR-04` / `RISK-05,08` / `CONTRACT-09,11` / `DEC-06` | `DATA-02,03` / 双视口 Chrome 158 E2E | §5.2 `TC-MRA002-11` / `EVID-MRA002-11` |
| `TC-MRA002-12` | `paseo-multi-repo`（`ai-provisioner` + `index.server`） | `ensureReconciled`、WAL + 两副本冲突 fail-closed、先复原三副本再拆资源、E1/E2 双检查点、实际 `origin` 与 11 载体脱敏（P0） | `AC-12` / `NFR-02,03` / `RISK-02,07` / `CONTRACT-06,08` / `DEC-05` | `DATA-03,07` / 真实裸仓 + 故障桩 | §5.2 `TC-MRA002-12` / `EVID-MRA002-12` |
| `TC-MRA002-13` | 清理控制面（`helpers/cleanup-mra002.mjs`） | 部分 Seed、用例崩溃、Cleanup 失败后按 Manifest 检查点续清理与端口核验（P1） | `RISK-02,06` / `CONTRACT-07` / `IMP-07` | `DATA-07` / Manifest + 临时目录 | §5.2 `TC-MRA002-13` / `EVID-MRA002-13` |

### 5.2 完整用例卡

#### `TC-MRA002-01`：AI 规划入口边界、手动草稿往返与 5 次秒建 P95 延迟

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-01` / `v1.1` / AI 规划入口边界校验、`targetHostId === currentHostId`、手动配置往返与 5 次连续秒建 P95 `<= 3000ms` |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | `schema.test.ts` + `create-workspace-flow.test.ts`（单元）& `CreateWorkspaceScreen`/侧栏/Command Center（真实浏览器 E2E，真实隔离 Daemon） |
| 优先级及依据 | **P0**（`GOAL-01`、`NFR-MRA002-01` 主入口与性能硬指标） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-01`、`NFR-MRA002-01` / `RISK-MRA002-01` / `CONTRACT-MRA002-01,09` / `DEC-MRA002-01` |
| 环境与前置状态 | `ENV-MRA002-UNIT` 与 `ENV-MRA002-E2E-ISOLATED`；预检确认存在受认证只读 Profile（如 `claude-plan`） |
| 时钟 / seed / 并发条件 | 单调时钟 `performance.now()` 计时；`seed = "mra002-20261202"`；5 次连续顺序提交 |
| DATA 构造 | `DATA-MRA002-01` + `DATA-MRA002-03`（`requirement` 长度 `0, 1, 20000, 20001`、`title` `0(""), 1, 80, 81`、非法 `slug: "../bad"`、非当前 `targetHostId !== currentHostId`、无效 `leadProfileId`、非法 `planningPhase: "invalid"` 与手动模式 `repos: []`） |
| MOCK 桩 | **无 Mock**（E2E 使用真实隔离 Daemon；单测使用真实 Zod Schema） |
| 精确请求或操作 | 1) 单测分别向 `CreateWorkspaceInputSchema`（保持 `repos.min(1)`）与 `StartAiSessionPlanningInputSchema` 提交边界与跨 Host 样本；2) E2E 在「AI 智能生成」输入需求与标题，切去「手动配置」再切回，并执行 1 次普通手动建区；3) 分别从新建页、侧栏 `+` 快捷按钮、Command Center 连续 5 次提交同 `title = "P95 样本"` 合法请求（带独立 `clientRequestId`） |
| 执行命令与步骤 | 1) `npm run check` 执行边界单测；2) `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --case tc01` 记录每次从点击「创建并开始规划」到 URL 跳转至 `workspaceId`、Lead 会话 UI 呈现且 `initialPromptStatus === "sent"` 的耗时数组 `latenciesMs[0..4]` |
| 预期响应/UI | 1) `0`/`20001` 需求、`""`/`81` 标题、非法 `slug`/Profile、`targetHostId !== currentHostId`（`HOST_MISMATCH`）与手动模式 `repos: []` 明确报错；`1`/`20000` 需求与 `1`/`80` 标题通过；2) Tab 往返草稿 100% 保留，手动建区正常；3) 三入口均可用，5 次有序样本第 5 位最大值 `max(latenciesMs) <= 3000ms`，禁止出现旧 `[mcp_reading]` 向导 |
| 预期数据/副作用/负断言 | 负例**断言未生成 `workspaceId` 与 `agentId` 且磁盘 0 目录残留**；5 次正例各自生成唯一 `workspaceId`/`agentId`（带 `labels["multiRepo.role"] = "planning-readonly"`）、`repos: []`、`planningOrigin: "ai-session"`、`planningPhase: "planning"`、完整 `planningSession`、同名 `slug` 自动追加短后缀避冲突、`.multi-repo.json` 含对应 `clientRequestId` |
| 故障与恢复断言 | 无故障注入；若任意次 `> 3000ms` 即判 `FAIL` 并输出分段耗时（建区/写镜像/建 Lead） |
| 清理与恢复 | 按 `manifest.json` 逆序归档 5 个 `agentId`/`workspaceId` 及手动工作区，删除临时目录 |
| 清理失败/中断处置 | 保留 `manifest.json` 交 `TC-MRA002-13` 续清理 |
| 证据计划 / EVID ID | `artifacts/mra002/<runId>/tc01-p95.json`、截图与单测日志 / `EVID-MRA002-01` |
| 判定标准 / 结论边界 | 全部边界负例未生成实体 ID 且 `max(latenciesMs) <= 3000ms`；不含 LLM 首 Token 时间 |

#### `TC-MRA002-02`：多阶段后台留存、跨区切换/刷新/重启、订阅断连不中止与非当前 Host 面板阻断

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-02` / `v1.2` / `planning`/`proposal_ready`/`provisioning` 留存、`watchPlanningProgressSubscription`（`"rolled_back"` / `lastBatchOutcome` / `(txnEpoch, seq)` 去重）、断连不中止与 `!isCurrentHost` 面板阻断 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | 真实浏览器 E2E（`ENV-MRA002-E2E-ISOLATED`）+ 服务端集成测试 |
| 优先级及依据 | **P0**（`GOAL-02`、`NFR-MRA002-02` 核心痛点闭环） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-02`、`NFR-MRA002-02` / `RISK-MRA002-01` / `CONTRACT-MRA002-02,08,10` / `DEC-MRA002-01,06` |
| 环境与前置状态 | `ENV-MRA002-E2E-ISOLATED`；预置 `wks_1`（`planning`, `agentId_1`）、`wks_2`（`proposal_ready`, `planVersion=2`）、另 1 个单仓对照工作区与 1 个远端 Host 模拟工作区（`!isCurrentHost`） |
| 时钟 / seed / 并发条件 | 默认系统时钟；`seed = "mra002-20261202"` |
| DATA 构造 | `DATA-MRA002-01`（含 `wks_1`、`wks_2` 与非当前 Host 夹具） |
| MOCK 桩 | `MOCK-MRA002-06`（注入 1 次规划回合 LLM 报错，及可控延时挂仓以便在 `provisioning` 态切走/断连） |
| 精确请求或操作 | 1) 在 `wks_1` 发起规划后切去单仓工作区 → `page.reload()` → 关闭并重开浏览器 Page 再切回 `wks_1`；2) 在 `wks_1` 触发 `MOCK-06` 报错回合后继续发送纠偏消息；3) 在 `wks_2` 触发确认进入 `provisioning`，主动中止 `watchPlanningProgressSubscription`（校验事件携带 `txnId`/`txnEpoch`/`seq`、支持 `"rolled_back"` 枚举、持久化 `lastBatchOutcome` 与 `(txnEpoch, seq)` 竞态去重且不含 `preTxnSnapshot`）并关闭面板；4) 切至非当前 Host 工作区打开变更面板 |
| 执行命令与步骤 | `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --case tc02` |
| 预期响应/UI | 1) 切回 `wks_1` 与 `wks_2` 后侧栏徽标（「规划中」/「待确认」）与面板 100% 恢复；2) 报错回合后可正常续聊、手动加仓或放弃；3) `provisioning` 订阅断连后服务端继续完成落盘并切 `ready` 且新建 `devLeadSession`；若期间触发回滚则推送 `"rolled_back"` 且 `lastBatchOutcome` 持久化留存、乱序旧 `(txnEpoch, seq)` 事件被丢弃；4) `!isCurrentHost` 明确展示「当前面板仅支持当前已安装插件的主机」并禁用查询与操作 |
| 预期数据/副作用/负断言 | 同一 `workspaceId_1`/`agentId_1` 与 `workspaceId_2`/`planVersion=2` 保持一致；**断言服务端未调用 `agents.archive` 或 `abortController.abort()`**；订阅载荷含 `txnId`/`txnEpoch`/`seq` 且无 `preTxnSnapshot` |
| 故障与恢复断言 | 报错回合保留容器与历史消息不丢失 |
| 清理与恢复 | 按 `manifest.json` 逆序清理 `wks_1`、`wks_2` 与单仓工作区 |
| 清理失败/中断处置 | 交 `TC-MRA002-13` 续清理 |
| 证据计划 / EVID ID | `artifacts/mra002/<runId>/tc02-persistence.json` + Playwright trace / `EVID-MRA002-02` |
| 判定标准 / 结论边界 | 实体 ID 100% 吻合且断连零取消 |

#### `TC-MRA002-03`：提案提交、外链两类分流与 `R-05` 分支模式双向校验

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-03` / `v1.2` / 提案水合预检：两层 Git 调用门禁、外链分流、`originalPromptText` 冻结、`externalRefs` 来源区分、`manualScopeOverride` 改版/改仓先清再写与 `R-05` 双向校验 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | `plan-hydrator.test.ts` + `agent-bridge.test.ts`（集成，真实裸仓）& 面板 E2E |
| 优先级及依据 | **P0**（`R-05` 修复 `NEW-01` 语义冲突核心门禁） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-03` / `RISK-MRA002-04` / `CONTRACT-03,10` / `DEC-07` |
| 环境与前置状态 | `ENV-MRA002-UNIT` + `ENV-MRA002-E2E-ISOLATED`；`wks` 处于 `planning` |
| 时钟 / seed / 并发条件 | 串行；`seed = "mra002-20261202"` |
| DATA 构造 | `DATA-MRA002-01`（`main` 存在、`feat/new-x` 不存在、`feat/existing` 已存在、`feat/occupied` 已被其他 worktree 占用）+ `DATA-MRA002-03` |
| MOCK 桩 | `MOCK-MRA002-01`（模拟外链拉取失败） |
| 精确请求或操作 | 调 `multi_repo_submit_plan(expectedPlanVersion: 0, ...)`（确认入参无 `manualScopeOverride`、校验 `originalPromptText` 创建即冻结不可篡改、`externalRefs` 显式区分 `source: "user_prompt" | "agent_reported"` 与 `fetchStatus: "fetched_by_mcp" | "failed" | "unverified"`）测试 6 场景：A) 纯外链 `"PROJ-123"` 且拉取失败；B) 足够正文 + 外链失败；C) `repos: []` 0 选仓；D) 同输入 `baseBranch: "main", branch: "feat/new-x"` 分别配 `branch-off` 与 `checkout-branch`；E) 含 `unresolved`、别名重复 `"svc-a"`、已存在分支 `"feat/existing"`（配 `branch-off`）与占用分支 `"feat/occupied"`；F) 含非法 URL、无授权或过期 `expectedPlanVersion` 调用 `updatePendingPlanRpc`。场景 A 经面板 RPC `updatePendingPlanRpc` 补仓并设 `manualScopeOverride: true`（绑定 `overrideRepoFingerprint`）后，再改版或改 `repos[]` 增删 1 仓 |
| 执行命令与步骤 | `node --import tsx --test tests/plan-hydrator.test.ts tests/agent-bridge.test.ts` + E2E 面板验证 |
| 预期响应/UI | A 默认硬阻断，面板人工补仓并设 `manualScopeOverride: true` 后解除，**改版或再次改动 `repos[]` 时先清 `manualScopeOverride` 再写新版**（Agent 侧传入 `manualScopeOverride` 一律被拒）；B 显式告警但无仓阻断时允许确认；C 拒绝落盘；D 中 `branch-off` 通过而 `checkout-branch` 硬阻断；E 标红全部阻断项且禁用「确认落盘」；F 无授权/静态非法/已知阻断直接返回错误 |
| 预期数据/副作用/负断言 | **两层 Git 调用断言**：(a) 场景 C/F 等无授权/静态非法/已知阻断 **0 任何 Git 调用**（`ls-remote`/分支探测及写操作均 `=== 0`）；(b) 场景 D/E 等合法水合预检允许只读探测（`ls-remote`/分支检查），但 **0 Git 写副作用**（`clone`/`worktree`/`branch` 写调用 `=== 0`）；`originalPromptText` 与创建时一致；落盘 `planVersion = 1` 切 `proposal_ready`，侧栏显「待确认」，`existingWorkspaceMode: "multi"` 不降级 1 仓；场景 C/F 未更新 `planVersion` |
| 故障与恢复断言 | 存在阻断时 `approveAndCommitPlanRpc` 返回 `PLAN_BLOCKERS_PRESENT` |
| 清理与恢复 | 清理测试 worktree 与 `manifest.json` |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | `mra002-unit.log` + E2E 截图 / `EVID-MRA002-03` |
| 判定标准 / 结论边界 | 6 场景阻断与解除 100% 符合 `R-05` |

#### `TC-MRA002-04`：4 入口安全 URL 拦截与 11 类载体合成凭据 0 泄漏矩阵

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-04` / `v1.3` / 4 入口（含脏持久化提案直调确认 RPC）非法 URL 拦截（`ssh://` 与 `git@` 仅允显式用户名 `git`、禁凭据模式、Git 安全 `-c` 参数与 `GIT_CONFIG_NOSYSTEM=1/GLOBAL=/dev/null`）、11 类载体 0 泄漏与合法编辑升级 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | `schema.test.ts` + `plan-hydrator.test.ts` + `provisioner.test.ts`（安全反例矩阵）+ 面板设置 E2E |
| 优先级及依据 | **P0**（`NFR-MRA002-03` 安全红线） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-04`、`NFR-MRA002-03` / `RISK-MRA002-07` / `CONTRACT-MRA002-03,09,10` / `DEC-MRA002-07` |
| 环境与前置状态 | `ENV-MRA002-UNIT`（生产模式无 `NODE_ENV=test` 后门，默认关闭 `allowLoopbackHttpForTest`）+ `ENV-MRA002-E2E-ISOLATED` |
| 时钟 / seed / 并发条件 | 串行；`seed = "mra002-20261202"` |
| DATA 构造 | `DATA-MRA002-03`（含合成凭据 `fake_tok_mra002_do_not_leak` 的非法 URL 矩阵：`https://u:fake_tok_mra002_do_not_leak@git.example.com/a.git`、`ssh://git:fake_tok_mra002_do_not_leak@git.example.com/a.git`、`ssh://ghp_fake_tok_mra002_do_not_leak@git.example.com/a.git`、`ssh://oauth2@git.example.com/a.git`、`ssh://glpat-x@git.example.com/a.git`、`ssh://x-access-token@git.example.com/a.git`、`ssh://token@git.example.com/a.git`、`ssh://tok$1@git.example.com/a.git`、`http://git.example.com/a.git`、`file:///tmp/r`、`ext::sh -c id`、`-u/tmp/r`、`https://git.example.com/a\nb.git`；外加合法无冒号标准 SSH 用户名 `ssh://git@git.example.com/team/a.git` 正例） |
| MOCK 桩 | `MOCK-MRA002-04`（验证即使设置 `NODE_ENV=test` 但未显式传 DI `allowLoopbackHttpForTest: true` 时 `http://` 请求计数 `=== 0`） |
| 精确请求或操作 | 分别向 `AC-MRA002-04` 规定的 4 个入口注入非法 URL：1) `multi_repo_submit_plan`；2) 面板 `updatePendingPlanRpc`；3) 插件设置 `MultiRepoSettingsSchema.ai`；4) **脏持久化提案直调确认 RPC（`approveAndCommitPlanRpc`）**。同时校验合规 `git clone`/`fetch`/`ls-remote` 参数数组固定附加 `-c protocol.file.allow=never -c protocol.ext.allow=never -c http.followRedirects=false` 且 `buildGitChildEnv` 在 caller 传入 `{ GIT_TERMINAL_PROMPT: "1" }` 时仍硬锁为 `"0"` 并固定设置 `GIT_CONFIG_NOSYSTEM: "1"`、`GIT_CONFIG_GLOBAL: "/dev/null"`。随后改用合法 `https://git.example.com/team/a.git` 与 `ssh://git@git.example.com/team/a.git` 编辑分支并提交 |
| 执行命令与步骤 | `node --import tsx --test tests/schema.test.ts tests/plan-hydrator.test.ts tests/provisioner.test.ts` |
| 预期响应/UI | 4 入口 100% 拦截上述非法 URL 与凭据模式（先验丢弃原值仅回传脱敏 `sanitizedDiagnostic`，返回 `CREDENTIAL_IN_GIT_URL`/`INVALID_GIT_URL`），`ssh://git@...` 合法放行；合法编辑后 `planVersion` 递增（`v -> v+1`）且阻断清零后「确认落盘」点亮 |
| 预期数据/副作用/负断言 | **全 11 类载体扫描断言**（对照 `03 v1.3` §5.2）：1) 插件设置持久层；2) 结构化提案；3) Host `metadata` & `preTxnSnapshot`；4) `.multi-repo.json`；5) `AGENTS.md`；6) AgentBridge 工具入参/出参；7) 宿主事件/`watchPlanningProgress`/`watchTopology`；8) 规划首条 Prompt 与开发交接 Prompt；9) Timeline 卡片/RPC 回执；10) Client UI 展示与 Toast；11) 服务端日志与 Git 子进程配置/stderr 中 `fake_tok_mra002_do_not_leak` 出现次数 **`=== 0`**；非法用例 `git` CLI 调用次数 **`=== 0`**（0 任何 Git 调用与 0 网络副作用）；合规 Git 命令均携带 `-c protocol.file.allow=never -c protocol.ext.allow=never -c http.followRedirects=false` 且 `buildGitChildEnv()` 硬锁 `GIT_TERMINAL_PROMPT === "0"`、`GIT_CONFIG_NOSYSTEM === "1"`、`GIT_CONFIG_GLOBAL === "/dev/null"` |
| 故障与恢复断言 | 无持久化脏写入 |
| 清理与恢复 | 销毁临时测试目录 |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | 全 11 类载体扫描断言 JSON 报告 / `EVID-MRA002-04` |
| 判定标准 / 结论边界 | 4 入口 × 8 非法 URL 全拦截，11 载体 0 泄漏；不含用户在原生聊天框手工键入的明文 |

#### `TC-MRA002-05`：确定性批量挂仓、1 仓保留、锁内抢建冲突、提交点前后取消与新建开发 Lead

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-05` / `v1.3` / `BatchAttachTxn` 两层短锁与锁外只读探测、混合挂仓、1 仓保留、锁内分支漂移拒绝、取消（锁内先升世代 `txnEpoch+1` 写 `rolling_back` + 冻结文件再 `abort()` 并 `await` 子进程退出收敛）与 `ready` 前先归档规划会话再建 `devLeadSession`（含失败不回滚单步重试） |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | `ai-provisioner.test.ts`（集成，真实裸仓）+ `mra002-cases.mjs`（真实隔离 Daemon E2E） |
| 优先级及依据 | **P0**（`GOAL-03`、`REQ-MRA002-04` 核心落盘引擎与 `D1-A`/`D2-A` 交付闭环） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-05` / `RISK-MRA002-02` / `CONTRACT-MRA002-02,05,06,08` / `DEC-02,03,05,07` |
| 环境与前置状态 | `ENV-MRA002-UNIT` + `ENV-MRA002-E2E-ISOLATED` |
| 时钟 / seed / 并发条件 | 串行；`fetch` 并发 `<= 4` |
| DATA 构造 | `DATA-MRA002-01` + `DATA-MRA002-07`（覆盖 A: 已注册+未注册+远端同源复用/异源既有目录；B: 仅 1 仓；C: 外部抢建同名分支；D: 第 2 仓失败/提交前取消；E: `committed` 后取消；F: 越过 `committed` 后注入 `devLeadSession` `agents.create` 或首条交接消息发送失败） |
| MOCK 桩 | `MOCK-MRA002-01` + `MOCK-MRA002-04`（仅测试远端克隆用 DI `allowLoopbackHttpForTest: true`；E2E 主链路用真实本地 bare remote） |
| 精确请求或操作 | 分别经面板「确认落盘 (vN)」、Timeline 确认卡片按钮与 `/approve-plan vN` 直调 `approveAndCommitPlanRpc` 触发 A–F 6 组事务（校验两层短锁路径：第一短锁读快照 `<100ms` → 锁外只读探测 `<=15s` → 二次短锁 CAS 原子记 `consumedClientActionIds` 与 `BatchAttachTxn(running)` → 未启动步骤与写 `committed` 前均检 `!signal.aborted` 且写 `committed` 前短锁复检 `state === "running" && txnEpoch === expectedEpoch && !cancelRequested && !archiving`；D 组 `cancelBatchAttachRpc({ hostId, workspaceId, txnId })` 先获 `withWorkspaceLock` 核验 `txnId && state === "running"`，在锁内递增 `txnEpoch + 1` 原子写 `rolling_back` 与 `.multi-repo-freeze.json` 再释锁，随后 `abort()` 并 `await` 已启动 Git 子进程退出收敛），记录并追踪同一 `workspaceId`/`txnId`/`txnEpoch`/`planningAgentId`/`devLeadSession.agentId` |
| 执行命令与步骤 | `node --import tsx --test tests/ai-provisioner.test.ts` & `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --case tc05` |
| 预期响应/UI | 落盘中侧栏显示「落盘中」，面板展示逐仓进度；A) 写全三副本后置 Host `committed`、**先只读归档封存原 `planning-readonly` 会话**再切 `ready`、异源既有目录完好、**原规划 `planningAgentId` 保持只读存档永不解锁**，自动在同一工作区新建常规可写 `devLeadSession`（携带脱敏交接摘要）；B) 仅 1 仓保留 `planningOrigin: "ai-session"` 多仓身份，子仓 `git status`/受追踪文件 0 变更；C) 锁内 `withRepoLock` 复检拒绝不覆盖既有分支；D) **锁内先升世代写 `rolling_back` + `.multi-repo-freeze.json`，再 `abort()` 并 `await` 已启动 Git 子进程退出收敛，再还原三副本并核验零残留引用**，然后按 `txnId` 所有权标记逆序清自建 worktree/分支、保留已完整克隆公共仓，重水合回 `proposal_ready`（推送 `"rolled_back"` 与含 `seq` 的 `lastBatchOutcome`）；E) 返回 `post_commit_kept_ready` 保持 `ready`；F) **绝不回滚已就绪工作区与子仓**，面板顶部展示「重试创建开发会话 / 重发开发交接消息」按钮，调 `retryDevLeadSessionRpc` 单步补齐唯一 `devLeadSession` |
| 预期数据/副作用/负断言 | 核对三副本（宿主 `metadata`、`.multi-repo.json`、`AGENTS.md`）一致脱敏；负例 C/D 绝不留悬空 worktree 引用；场景 F 绝不回滚 `repos[]` 且绝不建第二个开发 Lead |
| 故障与恢复断言 | 提交点前取消均先复原三副本再拆资源回 `proposal_ready`；`devLeadSession` 失败不回滚 `ready` |
| 清理与恢复 | 按 `manifest.json` 逆序清理 |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | `mra002-unit.log` + `artifacts/mra002/<runId>/tc05-txn.json` / `EVID-MRA002-05` |
| 判定标准 / 结论边界 | A–F 全部分支三副本一致、两阶段会话隔离且实体 `txnId`/`workspaceId`/`agentId` 吻合 |

#### `TC-MRA002-06`：5 类工作区身份隔离、历史文件 SHA-256 零写回、末仓硬拒绝与 `mrs001`/`git-engine-watcher` 回归

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-06` / `v1.2` / 5 类工作区身份分类、历史文件零篡改、手动首仓部分成功重启与转 `ready`、`ready` 拆末仓硬拒绝、统一回退阻断门禁与 0 仓/1 仓回归 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | `sidebar-model.test.ts` + `schema.test.ts` + `provisioner.test.ts` + `git-engine-watcher.test.ts` + `mrs001-cases.mjs` E2E |
| 优先级及依据 | **P0**（`RISK-MRA002-05` 防止回归 `MRS-001` 与损坏存量文件） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-06`、`NFR-MRA002-04` / `RISK-MRA002-05` / `CONTRACT-MRA002-09` / `DEC-MRA002-06` |
| 环境与前置状态 | `ENV-MRA002-UNIT` + `ENV-MRA002-E2E-ISOLATED` |
| 时钟 / seed / 并发条件 | 串行；记录加载前历史 `.multi-repo.json` SHA-256 |
| DATA 构造 | `DATA-MRA002-02`（原生单仓、历史手动 1-repo、历史无字段多仓 `>=2`、历史无字段异常 `0` 仓、AI `planning`/`proposal_ready`/`provisioning`/`ready` 1 仓）+ `DATA-MRA002-03`（`planningPhase: "unknown"` 与残缺 `ai-session`） |
| MOCK 桩 | **无 Mock**（真实模型函数、真实 FS 与真实隔离 Daemon） |
| 精确请求或操作 | 1) 调用 `splitMultiAndSingleWorkspaces`、`buildUnifiedSidebarModel` 与 `MultiRepoMetaSchema.safeParse`（含 `MultiRepoMetaSchema` 阶段联合不变量）；2) 读取历史文件后对比磁盘 SHA-256；3) 对 AI `planning`/`proposal_ready` 0 仓分别执行失败、**部分成功重启**与成功的 `attachRepo`；4) 对 `ready`(1 仓) 调用 `detachRepo` 拆最后一仓；5) 对 `repos: []` 0 仓调 `getWorkspaceSummary` / `watchWorkspace`（`git-engine-watcher.test.ts`），并执行 `mrs001-cases.mjs` 手动 1-repo 回归；6) **校验统一回退阻断门禁**：存在任意未迁移 AI 工作区（AI `ready` ≥2 仓、AI 1 仓、AI 0 仓、任何未清事务或 `archiving`/混态，含已归档态）时执行旧版 `MRA-001` 回退准入检查 |
| 执行命令与步骤 | `node --import tsx --test tests/sidebar-model.test.ts tests/schema.test.ts tests/provisioner.test.ts tests/git-engine-watcher.test.ts` + `mrs001-cases.mjs` |
| 预期响应/UI | 仅 AI `0/1` 仓与 `>=2` 仓归多仓组；原生单仓与历史手动 1-repo 归单仓组；历史无字段仅内存按 `ready` 展示（无徽标、不可快捷放弃）；非法 `planningPhase` 与残缺 `ai-session` 被 Schema 拒绝；手动首仓失败保原态与 `pendingPlan`，部分成功重启可按三副本恢复收敛，成功写全三副本切 `ready`、失效旧提案并创建 `devLeadSession`；`ready` 拆末仓硬拒绝并引导常规安全归档；`getWorkspaceSummary`/`watchWorkspace` 安全返回 0 仓空摘要且 `mrs001` 全绿；**存在上述任意未迁移 AI 工作区（不因已归档绕过）一律阻断回退旧版 `MRA-001`** |
| 预期数据/副作用/负断言 | **历史磁盘文件 SHA-256 100% 不变**；`ready` 拆末仓后 `repos.length === 1`、会话与多仓分组保留 |
| 故障与恢复断言 | 无 |
| 清理与恢复 | 销毁临时目录与隔离 Daemon |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | 历史文件前后 SHA-256 对比记录 + 单测与回归日志 / `EVID-MRA002-06` |
| 判定标准 / 结论边界 | 5 类身份 100% 精确分流、零磁盘写回且 `mrs001` / `git-engine-watcher` 零回归 |

#### `TC-MRA002-07`：`D3-A` 可控归档冻结与哈希核对、外部绕过中止补偿及写锁并发对决

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-07` / `v1.3` / `D3-A` 双路径受控归档（0 仓 `abandonEmptyWorkspaceRpc` vs 常规非空 `archiveMultiRepoWorkspaceRpc` 全成员会话与 worktree 清理）、`workspace.archive.after` 立即中止与写锁并发对决 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | `provisioner.test.ts`（并发栅栏集成）+ `ArchiveConfirmModal` E2E |
| 优先级及依据 | **P0**（`RISK-MRA002-06` 用户文件、全归档边界与并发安全红线） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-07` / `RISK-MRA002-06` / `CONTRACT-MRA002-04,07` / `DEC-MRA002-04` |
| 环境与前置状态 | `ENV-MRA002-UNIT` + `ENV-MRA002-E2E-ISOLATED` |
| 时钟 / seed / 并发条件 | `DATA-MRA002-06` 双重异步 Promise 栅栏控制锁竞争顺序 |
| DATA 构造 | `DATA-MRA002-04`（A 纯空且受管文件哈希匹配、B 含 `notes.txt`、C 含非规划 `member` 会话、D 第 2 页成员查询失败、E 用户改写受管 `.multi-repo.json`/`AGENTS.md`）+ `DATA-MRA002-06` + `DATA-MRA002-07`（归档半成功与外部 `workspace.archive.after` 绕过） |
| MOCK 桩 | `MOCK-MRA002-01`（模拟成员分页失败与归档半成功：会话已归档但工作区归档失败） |
| 精确请求或操作 | 1) 对 A/B/C/D/E 及 `provisioning`/`rollback_incomplete` 调 `abandonEmptyWorkspaceRpc`（验证仅限 0 仓空工作区：受管文件 SHA-256 核对、归档规划会话、清理空根与宿主未知全分页续跑）；2) 通过 `ArchiveConfirmModal` 对常规非空/任意多仓（含规划存档、开发 Lead 与子仓会话及已挂载子仓 worktree）调 `archiveMultiRepoWorkspaceRpc`（验证 `provisioning`/`rollback_incomplete` 硬拒，允许态锁内先置 `archiving: true` 与 `archiveProgress` 冻结，冻结期间全元数据写入口一律拒写，遍历全分页 `agents.list` 归档全部关联会话，复用 `provisioner` 安全归档清理全部已挂载子仓 worktree 与聚合根目录，持久化 `archiveProgress` 支持半成功幂等重入）；3) 锁内并发对决：「`attachRepo` vs `abandonEmptyWorkspaceRpc`」「`attachRepo` vs `approveAndCommitPlanRpc`」「`archiveMultiRepoWorkspaceRpc` vs `updatePendingPlanRpc`」；4) 注入归档半成功（如会话已归档或部分 worktree 已删但工作区归档失败）置 `archiving: true` 与 `archiveProgress`，期间发起加仓与晚到提案后再分别重调 `abandonEmptyWorkspaceRpc` / `archiveMultiRepoWorkspaceRpc`；5) **在 `provisioning` 期间模拟宿主原生菜单/CLI 外部绕过归档触发 `workspace.archive.after`**（以及 `ready` 已 `committed` 态外部归档仅常规清理） |
| 执行命令与步骤 | `node --import tsx --test tests/provisioner.test.ts` + E2E |
| 预期响应/UI | 1) A 成功归档；B/C/D/E 一律硬拒绝 `ABANDON_GUARD_BLOCKED` 并引导 `archiveMultiRepoWorkspaceRpc`；`provisioning`/`rollback_incomplete` 硬拒；2) `ArchiveConfirmModal` 走 `archiveMultiRepoWorkspaceRpc` 事前冻结，冻结期间全写入口返回 `WORKSPACE_FROZEN`，全部关联会话（含规划存档、开发 Lead 与子仓会话）及已挂载子仓 worktree 均安全归档清理；3) 3 组并发对决均仅先获锁者胜出，败者明确被拒且 0 副作用；4) 半成功期间加仓与晚到提案均被拒（0 副作用），重试按 `archiveProgress` 与全分页续跑幂等完成；5) **外部绕过触发 `workspace.archive.after` 立即查 `activeTxnAbortControllers` 中止在途事务（绝不先 `await ensureReconciled`）并 `await` 已启动 Git 子进程退出收敛再按分支 B 补偿，保护完整公共仓与用户改动**；已 `committed` 态仅常规清理 |
| 预期数据/副作用/负断言 | B/C/D/E `notes.txt`、改写文件与会话 0 删除；败者未生成仓、事务或归档；外部绕过补偿后 0 悬空 worktree |
| 故障与恢复断言 | 半成功保持 `archiving: true` 与 `archiveProgress` 断点 |
| 清理与恢复 | 释放栅栏并按 `manifest.json` 清理 |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | 并发对决胜负、哈希核对与外部绕过补偿日志 / `EVID-MRA002-07` |
| 判定标准 / 结论边界 | 全部竞争仅单一胜出者，0 误删、0 半成品污染 |

#### `TC-MRA002-08`：`D2-A` 三可信端直调、`consumedClientActionIds` 去重、禁文本扫描与并发互斥

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-08` / `v1.3` / `D2-A` 三可信端按通道判别联合核验 `sourceSessionId`（`APPROVAL_SESSION_MISMATCH`）、确认时锁内重算 `overrideRepoFingerprint`（`MANUAL_OVERRIDE_STALE`）、`consumedClientActionIds` CAS 原子写入与并发互斥 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | `agent-bridge.test.ts` + `provisioner.test.ts` + Timeline/Slash E2E |
| 优先级及依据 | **P0**（`RISK-MRA002-03,04` 杜绝 Lead 幻觉或聊天文本误触落盘） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-08`、`NFR-MRA002-03` / `RISK-MRA002-03,04` / `CONTRACT-MRA002-03,05,10,11` / `DEC-03,04` |
| 环境与前置状态 | `ENV-MRA002-UNIT` + `ENV-MRA002-E2E-ISOLATED`；`wks` 处于 `proposal_ready`（`planVersion = 2`） |
| 时钟 / seed / 并发条件 | 固定时钟 `DATA-MRA002-05` + 双通道并发 Promise 栅栏 |
| DATA 构造 | `DATA-MRA002-05` + `DATA-MRA002-06` |
| MOCK 桩 | `MOCK-MRA002-01` + `MOCK-MRA002-06` |
| 精确请求或操作 | 执行 9 组测试：1) 核验 `MULTI_REPO_TOOL_NAMES` 与 `createMultiRepoTools` 中**不存在 `multi_repo_commit_plan` 工具**（Agent 无落盘权限）；2) 开发者在聊天发送纯文本 `"确认"` / `"确认 v2"` 或 `role: "assistant"` 转述 `"v2"`；3) 执行 `/approve-plan`（缺版本号）或 `/approve-plan v1`（错版）；4) 面板 `v2` 或 Timeline `multi_repo_plan_proposal` 卡片 `v2` 过期提交（后台已更新至 `v3`）；5) **按通道判别联合校验 `sourceSessionId`**：`channel === "timeline_card" \| "slash_command"` 缺失 `sourceSessionId`（空串/未传）、或传非本工作区/非 `meta.planningSession?.agentId` 的伪造 `sourceSessionId`，以及跨 `hostId` 调用 `approveAndCommitPlanRpc`（`channel === "panel"` 时 `sourceSessionId` 可选）；6) **确认时重算指纹**：`manualScopeOverride: true` 绑定旧 `overrideRepoFingerprint` 后，模拟 `pendingPlan.repos` 与指纹不一致再调 `approveAndCommitPlanRpc`；7) 使用同一 `clientActionId` 并发/重放（含锁外探测失败后不消费、以及二次短锁 CAS 原子写入后回滚不抹除 `consumedClientActionIds`）；8) **同 `planVersion` 连续消耗多条不同 `clientActionId`（验证同版本不截断，达到上限后返回 `PLAN_VERSION_BUMP_REQUIRED` 要求升版，改版后清空）**；9) 面板按钮（`channel: "panel"`）、Timeline 确认卡片按钮（`channel: "timeline_card"` + 合法 `sourceSessionId`）与 `/approve-plan v2`（`channel: "slash_command"` + 合法 `sourceSessionId`）各自合法提交与并发触发同一 `v2` |
| 执行命令与步骤 | `node --import tsx --test tests/agent-bridge.test.ts tests/provisioner.test.ts` + E2E Timeline 确认卡/Slash `/approve-plan` 测试 |
| 预期响应/UI | 1–2) Agent 无落盘工具、聊天自由文本扫描已移除（0 触发）；3) 客户端严格正则 `/^v?([1-9]\d*)$/` 拦截或返 `PLAN_VERSION_STALE`；4) 返回 `PLAN_VERSION_STALE`；5) `timeline_card`/`slash_command` 缺 `sourceSessionId` 或错配一律返回 **`APPROVAL_SESSION_MISMATCH`**，跨 Host 返回 `HOST_MISMATCH`；6) 锁内重算 `computeRepoScopeFingerprint(pendingPlan.repos)` 不匹配一律返回 **`MANUAL_OVERRIDE_STALE`**；7) 锁外探测失败前不登记消费，二次短锁 CAS 成功后与 `BatchAttachTxn(running)` 同次原子落盘，回滚后同 ID 重放返回 `DUPLICATE_CLIENT_ACTION`；8) 同版不截断、超限返 `PLAN_VERSION_BUMP_REQUIRED`、改版清空；9) 三可信端均直调 `approveAndCommitPlanRpc` 成功；并发触发仅 1 次进入 `provisioning`，另 1 次返回 `PROVISIONING_IN_PROGRESS` |
| 预期数据/副作用/负断言 | 1–8 阻断分支）`clone`/`register`/`fetch`/`worktree`/`ls-remote` 调用次数 **`=== 0`**（0 任何 Git 调用与 0 副作用），未生成 `txnId`；9) 仅生成 1 个 `txnId` |
| 故障与恢复断言 | 无 |
| 清理与恢复 | 释放栅栏并清理临时目录 |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | `agent-bridge` 拒绝码、Timeline Transformer/Renderer 与 Git 0 调用断言日志 / `EVID-MRA002-08` |
| 判定标准 / 结论边界 | 全部伪确认与自由文本 0 触发，三可信端直调与去重互斥 100% 生效 |

#### `TC-MRA002-09`：`D1-A` 规划期四层只读永不解锁、`context-handoff` 隔离与新建可写开发 Lead

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-09` / `v1.3` / `D1-A` 规划期四层只读、运行期状态订阅漂移即刻 `abort + planningReadonlyBreached + archive()`、进入 `ready` 前只读归档原规划会话、`RISK-03` 宿主边界与 `devLeadSession` 可写 |
| 归属服务 / actual worktree | `paseo-multi-repo` + `context-handoff` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning` |
| 入口 / 测试层级 / 网络模式 | `ai-planner.test.ts` + `agent-bridge.test.ts` + `context-handoff` 单测（隔离业务 Git 仓 + 读写桩） |
| 优先级及依据 | **P0**（`RISK-MRA002-03,09` 核心只读安全防线与 `D1-A` 硬隔离） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-09`、`NFR-MRA002-03` / `RISK-MRA002-03,09` / `CONTRACT-MRA002-01,10` / `DEC-MRA002-02` |
| 环境与前置状态 | `ENV-MRA002-UNIT`；隔离业务 Git 仓干净 `git status`；`planning`/`proposal_ready`/`provisioning`/`rollback_incomplete` 工作区 |
| 时钟 / seed / 并发条件 | 串行 |
| DATA 构造 | `DATA-MRA002-04` |
| MOCK 桩 | `MOCK-MRA002-02`（无只读模式 Profile）+ `MOCK-MRA002-03`（外部读写 MCP 桩 + 宿主写桩） |
| 精确请求或操作 | 1) 选 `verified !== true` Profile 与 `antigravity/plan` 等 5 组 `classifyProviderMode().verified === true`（含 `enforcesPermissionGate === false`）调 `startAiSessionPlanningRpc`；2) 触发真实同步钩子 `agent.create.before` 与 `agent.open.before`，在非 `ready` 4 个阶段分别执行：只读检索、调 `multi_repo_attach_service`/`detach`/`spawn`/`terminal`、调宿主通用写桩、改插件设置、跨工作区写、调混合读写外部 MCP 写桩；**并模拟运行期状态订阅侦测规划会话 `modeId` 离开白名单**（验证即刻 `abort` 活跃回合、置 `planningReadonlyBreached: true`、调 `paseo.agents.ref(planningAgentId).archive()`，随后再尝试 `multi_repo_submit_plan` 或 `approveAndCommitPlanRpc`）；3) 对带 `labels["multiRepo.role"] = "planning-readonly"` 的规划会话触发 `context-handoff` `agent.turn.after`（`isIgnoredHelperAgent`）；4) 事务 `committed` 进入 `ready` 前，核验对原 `planning-readonly` 会话执行只读归档封存（`paseo.agents.ref(planningAgentId).archive()`），随后分别用**原规划 `planningAgentId`** 与**新建 `devLeadSession.agentId`** 调 `multi_repo_attach_service` 及 `context-handoff` |
| 执行命令与步骤 | `node --import tsx --test tests/ai-planner.test.ts tests/agent-bridge.test.ts` & `cd context-handoff && npm test` |
| 预期响应/UI | 1) `verified !== true` 硬拒 `PLANNING_READONLY_UNSUPPORTED`（绝不静默拉起可写 Lead），5 组 `verified === true` 正例正常启动；2) 只读检索成功，`enforcesPermissionGate === false` 时 `agent.open.before` 剥离全部混合读写外部 MCP、`agent.create.before` 同步拦截非法创建、全部禁止写动作返回 `PLANNING_READONLY_BLOCKED`；**运行期模式漂移立即 `abort` 活跃回合、置 `planningReadonlyBreached: true` 并强制 `archive()` 原规划会话（提示重发起），后续提案提交与确认均返回 `PLANNING_READONLY_BREACHED`**；3) `context-handoff` 跳过 `planning-readonly`（不自动建可写接力）；4) **进入 `ready` 建 `devLeadSession` 前已归档封存原 `planningAgentId` 且原会话仍永不解锁**（继续硬拒 `PLANNING_READONLY_BLOCKED`、混合读写外部 MCP 仍被剥离），而新建 `devLeadSession.agentId`（无 `planning-readonly` 标签）可正常调用 `multi_repo_attach_service` 并正常参与 `context-handoff` |
| 预期数据/副作用/负断言 | 1) **未生成 `workspaceId` 与 `agentId`**；2–3) 业务仓 `git status`、插件设置、跨区元数据与外部写桩计数 **`=== 0`**，无接力会话；4) `devLeadSession.agentId !== planningAgentId`；**诚实标注 `RISK-03` 宿主边界**：`@getpaseo/plugin@0.18.1` 无 `mode.change.before` 拦截钩子，本防线属「运行期状态订阅即刻止损 + `agent.open.before` + 工具/提交硬拦截」组合边界 |
| 故障与恢复断言 | 无 |
| 清理与恢复 | 销毁隔离仓与测试桩 |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | 写桩 0 调用计数、`context-handoff` 跳过记录与两阶段 `agentId` 隔离记录 / `EVID-MRA002-09` |
| 判定标准 / 结论边界 | 4 层只读 0 副作用，`planningAgentId` 永不解锁，`devLeadSession` 正常可写 |

#### `TC-MRA002-10`：建区/建两阶段会话/投递/落盘 7 类故障重入与单 Lead 不变式

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-10` / `v1.3` / 严格只读 `claimAiSessionPlanningRpc` + 独立幂等 `repairAiPlanningWorkspaceRpc`、`in_flight` 同 `idempotencyKey` 接管与 7 类故障重入单 Lead 不变式 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | `provisioner.test.ts` + `ai-workspace-model.test.ts` + E2E `MOCK-05` |
| 优先级及依据 | **P0**（`RISK-01`、`ERR-01` 幂等重入） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-10`、`NFR-MRA002-02` / `RISK-MRA002-01` / `CONTRACT-MRA002-01,02,08` / `DEC-MRA002-01` |
| 环境与前置状态 | `ENV-MRA002-UNIT` + `ENV-MRA002-E2E-ISOLATED` |
| 时钟 / seed / 并发条件 | 串行 |
| DATA 构造 | `DATA-MRA002-07` |
| MOCK 桩 | `MOCK-MRA002-01`（含 `timeline.refetch` 多页向后分页）+ `MOCK-MRA002-05`（Playwright `route.abort` 断连桩） |
| 精确请求或操作 | 注入 7 类故障并依次调用严格只读 `claimAiSessionPlanningRpc`（绝不写盘）、独立幂等 `repairAiPlanningWorkspaceRpc({ hostId, workspaceId, clientRequestId })`、`retryPlanningSessionRpc` / `retryDevLeadSessionRpc`（覆盖持久化 `clientRequestLedger` 状态 `in_flight`/`created`/`failed` + `mirrorComplete`）：1) 建区明确失败；2) 建区实际成功但回包断连（含**镜像/AGENTS 写失败** `mirrorComplete === false`）；3) 未建且断连；4) 在途/重启时 `clientRequestLedger` 处于 `in_flight`（且 Host 尚未返回匹配）或 Host 失联/`workspaces.list` 分页出错；5) 建区成功但 `agents.create` 失败（含规划 Lead 与 `ready` 后开发 Lead）；6) `agents.create` 成功但首条/交接消息投递失败或**已入列回包丢失**实际送达第 2 页历史（`timeline.refetch` 全向后分页查 `clientMessageId`）；7) 确认落盘后断连重连 |
| 执行命令与步骤 | `node --import tsx --test tests/ai-workspace-model.test.ts tests/provisioner.test.ts` + E2E `--case tc10` |
| 预期响应/UI | 1) 留表单保草稿 0 残留（`failed` 允许同参数重试）；2) `claimAiSessionPlanningRpc` 严格只读返回 `{ status: "found", workspaceId, mirrorComplete: false, sessionState }`（**调用 `claim` 期间写盘计数 `=== 0`**），随后 UI 调独立幂等 `repairAiPlanningWorkspaceRpc` 补写 `.multi-repo.json` 与 `AGENTS.md` 后置 `mirrorComplete: true`；3) 仅全分页成功且无匹配返 `{ status: "not_found" }` 后同 `clientRequestId` 重试成功；4) `in_flight` 返回 `{ status: "in_flight", clientRequestId }` 并以同一 `idempotencyKey = clientRequestId` 再调 `paseo.workspaces.create({ idempotencyKey })` 幂等接管；分页失败/失联返 `{ status: "unknown" }` 保持「结果待认领」；5) 单步重试建唯一规划/开发 `agentId`（开发 Lead 失败不回滚 `ready`）；6) 复用同一 `agentId` 补发或按全向后分页 `timeline.refetch` 认领已入列送达消息；7) 重连恢复 `provisioning` 或 `ready` |
| 预期数据/副作用/负断言 | **`claimAiSessionPlanningRpc` 全分支磁盘/metadata 写调用 `=== 0`**；场景 1/3/4 **未生成多余 `workspaceId`**；场景 5/6 **绝不建第二个同类 `agentId`、不重复发送已送达消息** |
| 故障与恢复断言 | 7 类均收敛至唯一态 |
| 清理与恢复 | 卸载 `MOCK-05` 并按 `manifest.json` 清理 |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | 7 分支 `clientRequestId`/`workspaceId`/`agentId` 对账表 / `EVID-MRA002-10` |
| 判定标准 / 结论边界 | 全 7 类 0 重复建区、0 重复同类 Lead、0 重复消息 |

#### `TC-MRA002-11`：`shared/layout.ts` 双门禁、`BO-01`/`BO-02` + `session-dock` 回归与方案 C-1 双视口几何

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-11` / `v1.1` / `shared/layout.ts` 双门禁、`BO-01`/`BO-02` + `session-dock` 回归、方案 C-1 双视口几何与焦点回落 |
| 归属服务 / actual worktree | `paseo-multi-repo` + `session-dock` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning` |
| 入口 / 测试层级 / 网络模式 | `sidebar-model.test.ts` + `layout-and-header.test.ts` + `session-dock` 单测 + **真实浏览器双视口 E2E**（Chrome 158 `1440×900` 桌面 + `390×844` 紧凑） |
| 优先级及依据 | **P0**（`NFR-MRA002-04`、`RISK-05,08` 与用户 `@2x` 拍板方案 C-1 验收） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-11`、`NFR-MRA002-04` / `RISK-MRA002-05,08` / `CONTRACT-MRA002-09,11` / `DEC-MRA002-06` |
| 环境与前置状态 | `ENV-MRA002-E2E-ISOLATED`（1440×900）+ `ENV-MRA002-E2E-COMPACT`（390×844）+ `shared/layout.ts` 单元测试 |
| 时钟 / seed / 并发条件 | 串行；切换视口后等待布局稳定 |
| DATA 构造 | `DATA-MRA002-02`（受管 Bots、同名普通目录、普通后台工作区/Agent、自由对话、4 态 AI 多仓、只读规划会话 + 可写开发 Lead） |
| MOCK 桩 | **无 Mock**（真实双视口浏览器渲染） |
| 精确请求或操作 | 1) 单测校验 `shared/layout.ts` 双门禁：`isMobileOrCompact`（`!layout \|\| layout.platform !== "web" \|\| layout.compact === true`）与 `hasWebDom`（`platform === "web" && typeof document !== "undefined"`，裸 `typeof window` 不误判）；2) `1440×900` 验证受管 Bots 放行与真名、同名普通目录不误认、普通后台不放宽、搜索态临时展开时 Bots/自由对话折叠按钮禁用且清空恢复原折叠态、自由对话保专属新建入口；3) 测量方案 C-1 行高、徽标、`0 仓`、行尾「放弃并归档」按钮 `getBoundingClientRect()`；4) `390×844` 验证窄屏唯一创建入口（`CreateMultiRepoSidebarHeaderItem`）、优先跳转 Explorer 面板或模态 fallback、单主菜单「归档会话」与「安全归档工作区」分别命中对应 ID、关闭菜单焦点回落触发源、切回 `1440×900` 恢复折叠偏好；5) 回归 `session-dock` 在 0 仓放弃与双阶段 Lead 共存下的胶囊与清理 |
| 执行命令与步骤 | `node --import tsx --test tests/sidebar-model.test.ts tests/layout-and-header.test.ts` & `cd session-dock && npm test` & `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --case tc11` |
| 预期响应/UI | 方案 C-1 行高 `36px`（容差 `±1px`）、行尾各按钮热区 `>= 36×36px` 且水平间距 `>= 4px` 零重叠、标题 `numberOfLines=1` 无溢出；菜单关闭后 `document.activeElement` 为原触发按钮；`session-dock` 胶囊显示与清理正常 |
| 预期数据/副作用/负断言 | 搜索态点击禁用折叠按钮不改写持久化折叠状态；归档会话不误归档工作区；同名普通目录不显示为 Bot |
| 故障与恢复断言 | 无 |
| 清理与恢复 | 恢复默认视口并随临时 HOME 清理 |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | 双视口全页与局部截图 + `rect` 几何断言 JSON / `EVID-MRA002-11` |
| 判定标准 / 结论边界 | 桌面+紧凑双视口几何、`shared/layout.ts`、`session-dock` 与 `BO-01`/`BO-02` 全部通过 |

#### `TC-MRA002-12`：WAL + 先复原三副本再拆资源、`AC-MRA002-12` E1/E2 双检查点、两副本裁定与 11 载体脱敏

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-12` / `v1.3` / `ensureReconciled` 单飞栅栏（优先查 `.multi-repo-freeze.json`、`batchAttachTxn` vs `manualAttachTxn` 隔离裁定不凭有仓盲判 `ready`、`lastBatchOutcome.seq`）、WAL `paseo-txn-owner`/`branch.<name>.paseoTxnId` 所有权缺标记冻结、晚到提交 `txnEpoch+1` CAS、冻结写失败 `FREEZE_PERSIST_FAILED`、`fetchRepoOrigin` 校验与 11 载体 0 泄漏 |
| 归属服务 / actual worktree | `paseo-multi-repo` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | `ai-provisioner.test.ts` + `provisioner.test.ts`（崩溃注入与 `ensureReconciled(paseo)` 重启裁定） |
| 优先级及依据 | **P0**（`RISK-MRA002-02,07` 数据一致性与安全底线） |
| AC / RISK / CONTRACT / DEC | `AC-MRA002-12`、`NFR-MRA002-02,03` / `RISK-MRA002-02,07` / `CONTRACT-MRA002-06,08` / `DEC-MRA002-05` |
| 环境与前置状态 | `ENV-MRA002-UNIT`；隔离裸仓与三权威副本 |
| 时钟 / seed / 并发条件 | 串行；每次重启模拟清空内存 `AiJobRegistry` 后经 `ensureReconciled(paseo)` 单飞栅栏重入（**栅栏内禁调 `agents.create`，纯元数据与文件系统恢复，`devLeadSession` 补建移至栅栏外异步调度，确认 `readWorkspaceMultiRepoMeta` 无自锁不死锁**） |
| DATA 构造 | `DATA-MRA002-07`（注入点 A, B, C1, C2, D, E1, E2, F, G, H, I + **WAL 4 步所有权标记矩阵**：`<worktreeDir>/.git-paseo-txn-owner` / `.git/worktrees/<id>/paseo-txn-owner` / `.multi-repo-txn-owners.json` 与 `git config branch.<name>.paseoTxnId`，含缺标记外部抢占负例 + **独立冻结文件 `.multi-repo-freeze.json` 写失败/清理日志写失败** + **三态提交裁定矩阵**：Host `committed` / `running`\|`rolling_back` / 写 `committed` 回包未知后读回仍 `running` 晚到提交 / 无匹配权威记录、Host `running` vs 磁盘 `committed` 混态、**`manualAttachTxn`（`running` vs `committed`）隔离裁定**、Host 失联）+ `DATA-MRA002-03`（合成凭据样本） |
| MOCK 桩 | `MOCK-MRA002-01`（注入宿主 metadata 写失败/失联/重启、`registerProject` 回包未知与 `projects.list` 按 `canonicalPath` 认领）+ 磁盘镜像/AGENTS/`.multi-repo-freeze.json`/清理日志写故障桩 + `MOCK-MRA002-04`（含 DI `allowLoopbackHttpForTest: true` 仅用于克隆子仓） |
| 精确请求或操作 | 依次执行 10 组崩溃/故障注入并触发 `ensureReconciled(paseo)`：A) WAL 4 步写前记录预期结果与前置所有权断言，建 worktree/分支后立即写入 `paseo-txn-owner` 与 `branch.<name>.paseoTxnId`，另构造同路径/同名但**缺少本 `txnId` 标记**的外部抢占 worktree/分支，仓 A 已建、仓 B 未建时重启；B) 半克隆确定性 `.tmp-*` 与 **`registerProject` 回包未知但已注册公共主仓**；C1) 宿主 `metadata` 写失败；C2) 宿主已写但 `.multi-repo.json` 或 `AGENTS.md` 写失败（含 Host `running` vs 磁盘 `committed` 混态与无匹配权威记录）；D) `committed` 写失败或**写 `committed` 回包未知后读回仍为同世代 `running`**（同时模拟旧世代晚到 `committed` 写竞争），以及**`.multi-repo-freeze.json` 写失败**；E1) worktree 含用户 `dirty-user.ts` 或清理日志写失败（核验 `.multi-repo-freeze.json` 保持未删）；E2) 三副本还原自身失败；F) **Host 已 `committed`、尚未建开发 Lead（`devLeadSession` 缺失）时重启**；G) **已复用仓或本地仓实际 `origin` 含 `http://`、非 `git` SSH 用户名、内嵌凭据或与已批准规范化 URL 不一致时调 `fetchRepoOrigin`**；H) Host 失联；I) **`ai-session && repos.length >= 1` 但 `batchAttachTxn` 仍 `running` 或 `manualAttachTxn` 分别为 `running`/`committed` 时重启**。对 E1/E2 解除故障后调 `retryBatchRollbackRpc`。全过程扫描 11 类载体合成凭据 |
| 执行命令与步骤 | `node --import tsx --test tests/ai-provisioner.test.ts tests/provisioner.test.ts` |
| 预期响应/UI | A/C1/C2/D) 三态裁定与混态 fail-closed：**仅匹配 `committed` 补齐就绪**（写含单调递增 `seq` 与 `txnEpoch` 的 `lastBatchOutcome` 并移除 `paseo-txn-owner`/`paseoTxnId`）；写 `committed` 回包未知后读回仍 `running` 时，短锁内递增 **`txnEpoch + 1` CAS 写 `state: "rolling_back"`**（旧世代晚到 `committed` 写被拒无法翻盘）；补偿前先原子写 **`.multi-repo-freeze.json`**（若该文件自身写失败则**立即中止补偿、保持内存冻结并拒绝新写返回 `FREEZE_PERSIST_FAILED`**）；随后同步还原三副本并读回核验零残留引用，再按 `txnId` 所有权标记逆序拆本次自建资源——**缺少本 `txnId` 标记的同路径 worktree/分支一律冻结保留不删并转 `remainingCleanup[]` 与 `rollback_incomplete`**；重水合回 `proposal_ready`（写 `lastBatchOutcome` 含 `seq`）成功后方删 `.multi-repo-freeze.json`；B) 清半克隆 `.tmp-*`，**`registerProject` 按 `canonicalPath` 查 `projects.list` 认领并保留公共主仓**；E1/E2) **首次失败当下检查点**：置 `batchAttachTxn.state === "rollback_incomplete"`，保留 `.multi-repo-freeze.json`（含清理日志写失败场景），冻结一切确认/加仓/快捷放弃/开发消费、列残余与未恢复清单、保护 `dirty-user.ts`、**对尚未还原副本的 worktree 不强行删除**；**故障解除 `retryBatchRollbackRpc` 完成检查点**：三权威副本与磁盘实际 worktree/分支均同步还原至 `preTxnSnapshot` 且**零悬空 worktree 引用**，写日志后删 `.multi-repo-freeze.json` 并回 `proposal_ready`；F) **栅栏内 `agents.create` 调用次数 `=== 0`**，识别唯一权威 Host `committed` 同步补齐镜像切 `ready` 后，**栅栏外先归档原规划会话再异步调度补建唯一 `devLeadSession`（无自等待死锁）**；G) `fetchRepoOrigin` 校验 `remote.origin.url` 精确匹配已批准规范化 URL，执行前拦截非法/漂移 `origin`（**0 任何 Git 调用**）；H) 转 `UNKNOWN_FREEZE`；I) **严禁凭 `ai-session && repos >= 1` 盲判 `ready`**：`batchAttachTxn === "running"` 即使已有 `repos[]` 仍执行补偿回滚；`manualAttachTxn === "running"` 回滚恢复 `repos: []`，仅 `manualAttachTxn === "committed"` 才切 `ready` 并补齐开发 Lead |
| 预期数据/副作用/负断言 | 同一 `workspaceId`/`txnId`/`txnEpoch` 与 `lastBatchOutcome.seq` 全程单调对齐；11 类载体合成凭据泄漏 **`=== 0`**；合规 Git 命令均为参数数组且固定附加 `-c protocol.file.allow=never -c protocol.ext.allow=never -c http.followRedirects=false` 与 `GIT_TERMINAL_PROMPT=0`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=/dev/null` |
| 故障与恢复断言 | 重启后绝不永久卡死 `provisioning` |
| 清理与恢复 | 解除故障桩后按 `manifest.json` 清理 |
| 清理失败/中断处置 | 交 `TC-MRA002-13` |
| 证据计划 / EVID ID | A–H 9 组三副本 diff、E1/E2 双检查点与 `txnId` 状态转移记录 / `EVID-MRA002-12` |
| 判定标准 / 结论边界 | A–H 全部裁定正确、`dirty-user.ts` 完好、0 悬空引用、11 类载体 0 泄漏 |

#### `TC-MRA002-13`：部分 Seed、用例崩溃与 Cleanup 失败后的 Manifest 幂等续清理

| 字段 | 设计内容 |
| --- | --- |
| TC ID / 版本 / 标题 | `TC-MRA002-13` / `v1.0` / 部分 Seed、用例中断与 Cleanup 失败后凭 `manifest.json` 精确续清理 |
| 归属服务 / actual worktree | `paseo-multi-repo` 清理控制面 / `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` |
| 入口 / 测试层级 / 网络模式 | 控制面脚本集成测试（`tests/helpers/cleanup-mra002.mjs`） |
| 优先级及依据 | **P1**（保障多轮复跑隔离与零残留） |
| AC / RISK / CONTRACT / DEC | `RISK-MRA002-02,06` / `CONTRACT-MRA002-07` |
| 环境与前置状态 | `ENV-MRA002-UNIT`；另造 1 个非本轮 `runId` 的只读对照目录（绝不可被误删） |
| 时钟 / seed / 并发条件 | 串行 |
| DATA 构造 | `DATA-MRA002-07`（人工截断 `cleanupCheckpoint` 停在第 2 项资源） |
| MOCK 桩 | **无 Mock** |
| 精确请求或操作 | 运行 `cleanup-mra002.mjs --manifest artifacts/mra002/<runId>/manifest.json` 两次（模拟首次第 1 步失败后解除故障再续跑） |
| 执行命令与步骤 | `node tests/helpers/cleanup-mra002.mjs --manifest <path>` |
| 预期响应/UI | 仅按 `manifest.createdIds` 精确 ID 逆序续清理，退出码 `0` |
| 预期数据/副作用/负断言 | 本轮目录/worktree 100% 清除，**非本轮只读对照目录 100% 完好未被模糊匹配误删** |
| 故障与恢复断言 | 首次清理失败保留检查点，二次续跑幂等成功 |
| 清理与恢复 | 清除本次测试自身 Manifest 与对照目录 |
| 清理失败/中断处置 | 人工按检查点删除对应 `/tmp` 路径 |
| 证据计划 / EVID ID | 续清理前后目录列表对比 / `EVID-MRA002-13` |
| 判定标准 / 结论边界 | 精确 ID 清理，0 误删外部目录 |

## 6. Gate 4：设计可评审、可执行

- [x] `01-prd.md` (`v1.5`)、`02-impact-analysis.md` (`v1.4`)、`03-tech-spec.md` (`v1.3`) 与 `README.md` (`v1.6`) 版本及 SHA-256 精确对齐；全部 `REQ-MRA002-01..06`、`AC-MRA002-01..12`、`NFR-MRA002-01..04`、`IMP-MRA002-01..07`、`RISK-MRA002-01..09`、`CONTRACT-MRA002-01..11` 与 `DEC-MRA002-01..07` 均有对应 `TC`，裁剪有依据。
- [x] 已明确区分单元/集成（`npm run check` / `tsx --test` + 真实本地 `git init --bare` + DI 桩）与**真实浏览器双视口 E2E**（Playwright 1440×900 & 390×844，按 `tests/e2e/README.md` 真实入口）。
- [x] 每个 `TC` 的环境、精确输入、预期、时钟/seed、`DATA`、`MOCK`、清理、恢复、实体 ID 绑定及负例“预期未生成”硬断言完整。
- [x] 已完整覆盖用户拍板 `D1-A`（`classifyProviderMode().verified === true`、混合读写 MCP 剥离、`agent.create.before` 同步拦截、漂移即刻 `abort + planningReadonlyBreached + archive()`、进 `ready` 前归档封存原规划会话、`RISK-03` 宿主边界、`context-handoff` 隔离 + `devLeadSession` 可写）、`D2-A`（三可信端按通道判别联合核验 `sourceSessionId` 拒 `APPROVAL_SESSION_MISMATCH`、确认时锁内重算 `overrideRepoFingerprint` 拒 `MANUAL_OVERRIDE_STALE`、`consumedClientActionIds` 二次短锁 CAS 原子写入且同版不截断）、`D3-A`（0 仓 `abandonEmptyWorkspaceRpc` vs 常规非空 `archiveMultiRepoWorkspaceRpc` 全成员会话与 worktree 清理 + 外部 `workspace.archive.after` 立即中止补偿）、两层 Git 调用门禁、严格只读 `claimAiSessionPlanningRpc` + 独立幂等 `repairAiPlanningWorkspaceRpc` + `in_flight` 同键接管、WAL `paseo-txn-owner`/`branch.<name>.paseoTxnId` 所有权缺标记冻结、晚到提交 `txnEpoch+1` CAS、`.multi-repo-freeze.json` 写失败 `FREEZE_PERSIST_FAILED`、取消锁内先升世代写 `rolling_back`、SSH 仅允显式 `git@` 与 `GIT_CONFIG_NOSYSTEM=1/GLOBAL=/dev/null`、`manualAttachTxn` 隔离裁定不凭有仓盲判 `ready`、`lastBatchOutcome.seq`、统一回退阻断门禁、`AC-MRA002-12` E1/E2 双检查点、11 类载体脱敏、`shared/layout.ts` 双门禁、`targetHostId === currentHostId` 与 `session-dock`/`git-engine-watcher`/`mrs001` 回归。
- [x] `qa` 独立对齐更新已完成，文档状态设为 `InReview`、执行记录全部为 `未执行`，未修改任何 `01`/`02`/`03`/`README` 或 `paseo-multi-repo/` 源码/测试文件。
- [ ] 待非本文作者的独立 `reviewer` 完成 Gate 4 只读 CR，并由 `led` 核验放行后进入 `to-tickets → 每票 writing-plans → TDD`。

| 评审版本 / 01·02·03 基线 | 测试设计作者 | 独立评审人及独立性依据 | led 核验人 | 日期 | 结论与问题关闭依据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` / `01 v1.3`, `02 v1.1`, `03 v1.0` | `qa`（独立测试设计，未参与 01–03 与源码编写） | — | — | `2026-12-02` | `Draft`（已被 `v1.1` 替代） | `201d0356eac1ce338a2b746be81dba534ebaa06ef993b43725b56eec6280733e` |
| `v1.1` / `01 v1.4`, `02 v1.2`, `03 v1.1` | `qa`（独立测试设计，未参与 01–03 与源码编写） | — | — | `2026-12-02` | `InReview`（已被 `v1.2` 替代） | `bb5b636b05a5a20e90c974d1e452324a60487f57c27536114e50c744c610a563` |
| `v1.2` / `01 v1.5`, `02 v1.3`, `03 v1.2` | `qa`（独立测试设计，未参与 01–03 与源码编写） | — | — | `2026-12-02` | `InReview`（已被 `v1.3` 替代） | `4c17bb8ba6bddec79c7c1cbb112a05fa22219b3d61a1238ae524b1cc0f32a43e` |
| `v1.3` / `01 v1.5`, `02 v1.4`, `03 v1.3` | `qa`（独立测试设计，未参与 01–03 与源码编写） | 待独立 `reviewer` 评审（非本文作者） | 待 `led` 核验 | `2026-12-02` | `InReview`（已同步对齐 `01 v1.5`/`02 v1.4`/`03 v1.3`/`README v1.6`） | 外部实算 SHA-256 见 `/tmp/opencode/mra002-qa-gate4-v13-report.md` |

## 7. 编码后执行记录的接口（本文不代填执行报告）

各阶段执行时在 `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo` 记录真实证据，本文全部初始化为 `未执行`。

| EVID ID / TC / DATA / MOCK 版本 | 服务 / runId / 隔离范围 | branch / commit / 环境 / 资产指纹 | 实际命令、参数文件与退出码 | 请求/响应、日志、trace、截图/报告路径 | Mock 命中 / 真实提供方范围 | 清理恢复证据 | 实际结论及限制 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `EVID-MRA002-01` / `TC-01` / `DATA-01,03` / 无 | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `artifacts/mra002/<runId>/tc01-p95.json` | 真实隔离 Daemon + 真实裸仓 | 待执行时记录 | `未执行` |
| `EVID-MRA002-02` / `TC-02` / `DATA-01,06` / `MOCK-06` | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `artifacts/mra002/<runId>/tc02-persistence.json` | 真实隔离 Daemon + `MOCK-06` | 待执行时记录 | `未执行` |
| `EVID-MRA002-03` / `TC-03` / `DATA-01,03` / `MOCK-01` | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `$BB_THREAD_STORAGE/mra002-unit.log` | 真实裸仓 + `MOCK-01` | 待执行时记录 | `未执行` |
| `EVID-MRA002-04` / `TC-04` / `DATA-03` / `MOCK-04` | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `$BB_THREAD_STORAGE/mra002-unit.log` | `MOCK-04` 仅对照测试开关 | 待执行时记录 | `未执行` |
| `EVID-MRA002-05` / `TC-05` / `DATA-01,07` / `MOCK-01,04` | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `artifacts/mra002/<runId>/tc05-txn.json` | 真实裸仓 + 真实隔离 Daemon | 待执行时记录 | `未执行` |
| `EVID-MRA002-06` / `TC-06` / `DATA-02,03` / 无 | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `$BB_THREAD_STORAGE/mra002-unit.log` | 真实 FS + 真实裸仓 + 真实 E2E | 待执行时记录 | `未执行` |
| `EVID-MRA002-07` / `TC-07` / `DATA-04,06,07` / `MOCK-01` | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `$BB_THREAD_STORAGE/mra002-unit.log` | `MOCK-01` + 真实 FS | 待执行时记录 | `未执行` |
| `EVID-MRA002-08` / `TC-08` / `DATA-05,06` / `MOCK-01,06` | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `$BB_THREAD_STORAGE/mra002-unit.log` + E2E | `MOCK-01,06` + 真实 E2E 面板 | 待执行时记录 | `未执行` |
| `EVID-MRA002-09` / `TC-09` / `DATA-04` / `MOCK-02,03` | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `$BB_THREAD_STORAGE/mra002-unit.log` | `MOCK-02,03` + 真实业务仓 | 待执行时记录 | `未执行` |
| `EVID-MRA002-10` / `TC-10` / `DATA-07` / `MOCK-01,05` | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `artifacts/mra002/<runId>/tc10-claim.json` | `MOCK-01,05` | 待执行时记录 | `未执行` |
| `EVID-MRA002-11` / `TC-11` / `DATA-02,03` / 无 | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `artifacts/mra002/<runId>/tc11-viewport-rect.json` | 真实双视口 Chrome 158 E2E | 待执行时记录 | `未执行` |
| `EVID-MRA002-12` / `TC-12` / `DATA-03,07` / `MOCK-01,04` | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `$BB_THREAD_STORAGE/mra002-unit.log` | 真实裸仓 + 原子故障桩 | 待执行时记录 | `未执行` |
| `EVID-MRA002-13` / `TC-13` / `DATA-07` / 无 | `paseo-multi-repo` | 待执行时取证 | 待执行时记录 | `artifacts/mra002/<runId>/cleanup-verify.log` | 真实 FS + Manifest | 待执行时记录 | `未执行` |
