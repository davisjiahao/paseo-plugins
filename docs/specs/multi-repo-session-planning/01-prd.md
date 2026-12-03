# 01 · 产品需求文档：`paseo-multi-repo` 空多仓工作区会话规划与侧栏状态徽标

> 先读 [MRA-002 规范索引与官方来源说明](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，现状影响证据、技术契约与测试设计按 Gate 顺序分别进入 [02-impact-analysis.md](02-impact-analysis.md)、[03-tech-spec.md](03-tech-spec.md) 与 `04-test-plan.md`（待 Gate 3 放行后产出）。参考 S01（ISO/IEC/IEEE 29148:2018）作团队裁剪适配。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MRA-002` / 本地规划（无外部 Tracker；承接并升级 `MRA-001`） |
| 文档视角 / 归属服务 | 单仓单插件：`paseo-multi-repo`（Client UI + Plugin Server RPC/Subscription/AgentBridge 工具） |
| 文档 ID / 模板修订 | `DOC-MRA002-01` / `v2.0` |
| 文档版本 / 代码基线 | `v1.8` / 代码基线 `main@397fe0c2967859b3940b0903b02be72375447583`（历史送审指纹见 §8，本版仅按 `/tmp/opencode/mra002-gate3-v18-verdict.md` 同步修正 `L49`/`L186` 手动首仓失败规则与 `L235` 三态 `branchRefStage` 口径，以及元信息/版本记录） |
| 文档状态 | `InReview` |
| 作者 / 责任人 | `led`（主控，会话 `5ebe1cff-b6c9-4aea-aea9-a0325c7145fa`） / `fe`（`v1.8` 定向收口同步） |
| 贡献人 / 各服务设计人 | `easy`（`fast-medium` 现状审计 `/tmp/opencode/mr-ai-planner-ux-audit.md`）；`fe`（`02`、`03` 与 `@2x` 高保真 UI 对比图）；后续 `04` 由独立 `qa` 编写 |
| 独立评审人 / led 核验人 | R1 `reviewer` (`32310e0c`)；R2 `reviewer` (`7a67e923`)；R3 `reviewer` (`29ae3d65`)；联合 Gate 1–3 R1/R2/v1.6/v1.7/v1.8 复核 `reviewer`（`/tmp/opencode/mra002-gate1-2-cr.md`、`/tmp/opencode/mra002-gate3-tech-cr.md`、`/tmp/opencode/mra002-gate1-3-cr-r2.md`、`/tmp/opencode/mra002-gate3-v16-verdict.md`、`/tmp/opencode/mra002-gate3-v17-verdict.md`、`/tmp/opencode/mra002-gate3-v18-verdict.md`） / `led` |
| 更新日期 / 来源核查日期 | `2026-12-02` / `2026-12-02` |
| 关联文档与精确版本 | [README.md](README.md) `v1.12`；[02-impact-analysis.md](02-impact-analysis.md) `v1.5`（Gate 2 PASS，指纹锁定）；[03-tech-spec.md](03-tech-spec.md) `v1.9`；[04-test-plan.md](04-test-plan.md) `v1.3`（`InReview`；待 Gate 1 同步 & Gate 3 放行后由独立 `qa` 对齐最新版本评审） |
| 共享总纲 / 共享契约 | N/A（单插件需求，无跨仓共享契约） |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning/paseo-multi-repo`（repo root `/Users/didi/.paseo/worktrees/3bg7ykgs/mra002-session-planning`，分支 `feat/mra002-workspace-session-planning`） |
| 适用 / 裁剪 | 全部核心章节适用；2.1 按本机/已授权 Paseo Host 单用户上下文裁剪（无多租户 RBAC）；追溯 ID 裁剪服务段为 `{{TYPE}}-MRA002-{{NN}}`（单插件固定归属 `paseo-multi-repo`） |
| Gate / 审批对应版本 | `Gate 1` / `v1.8` `InReview`（在 `v1.7` 基线上仅按 `/tmp/opencode/mra002-gate3-v18-verdict.md` 同步修正 `L49`/`L186` 手动首仓失败规则与 `L235` 三态 `branchRefStage` 口径，待独立 CR 复审签核） |

### 0.1 来源、假设与待决问题

| 来源 ID | 来源链接/文件及版本 | 可核实的业务事实 / 置信依据 | 关联 REQ/NFR/AC | 假设或未确认项 | 适用/裁剪理由 | 责任人/解决条件 |
| --- | --- | --- | --- | --- | --- | --- |
| `SRC-01` | 用户截图与原话（会话 `5ebe1cff-b6c9-4aea-aea9-a0325c7145fa`，`2026-12-02 14:51`） | 「新建工作区 -> AI 智能生成」长期卡在重复 `[mcp_reading] ...(read_file)...` 页面，退出后任务与进度直接丢失；用户提出应先建空多仓工作区开会话规划或提供后台任务看板 | `REQ-MRA002-01..06` | 无 | 核心痛点与需求起源 | `led` |
| `SRC-02` | 只读现状审计（`/tmp/opencode/mr-ai-planner-ux-audit.md`）与 `02-impact-analysis.md v1.2`（静态核查 `main@397fe0c`） | 1) `aiWizardState` 为局部 reducer，卸载断连触发服务端直接 abort 并归档隐藏 `PlannerAgent`；2) `timeline.subscribe` 丢失只读参数造成刷屏；3) `MultiRepoMetaSchema` 允许 `repos: []`，`CreateWorkspaceInputSchema` 强制 `min(1)`；4) `agent-bridge.ts` 已为 `rootDir` Lead 注入可写 `multi_repo_attach_service`；5) `MRS-001` 明确 `detachRepo` 末仓硬拒绝 | `REQ-MRA002-01..06` | 无 | 现状基线事实 | `fe` |
| `SRC-03` | 用户方案拍板（会话 `5ebe1cff-b6c9-4aea-aea9-a0325c7145fa`，`2026-12-02 15:02`） | 选定 **方案 C：空多仓工作区 + 会话规划 + 侧栏状态徽标** | `REQ-MRA002-01..06` | 无 | 锁定总体架构 | 用户已确认 |
| `SRC-04` | 用户 Round 1 决策与 UI 审图确认（会话 `5ebe1cff-b6c9-4aea-aea9-a0325c7145fa`，`2026-12-02 15:04` & `16:47`） | 锁定 **Q1**（直接替换旧版向导）、**Q2**（双通道确认：提案预览微调 + 可信确认后确定性批量落盘）、**Q3**（仅命中 1 仓保留为多仓工作区不强制降级）、**Q4**（侧栏 4 态徽标 + 0 仓快捷归档）、**Q5**（完整复用 `MRA-001` 确定性挂仓引擎）；并于 `16:47` 审阅 3 张 `@2x` 高保真对比图后拍板侧栏采用 **方案 C-1：行内紧凑徽标**，确认新建页与右侧面板三态设计并授权推进 Gate 2–4 | `REQ-MRA002-01..06` | 无 | 锁定全部业务、兼容与 UI 视觉边界 | 用户已确认 |
| `SRC-05` | 前序批准基线 `MRA-001` PRD（`docs/specs/multi-repo-ai-workspace/01-prd.md` `v1.2`，SHA-256 `33c7748f...`）与 `MRS-001` PRD（`docs/specs/multi-repo-service-lifecycle/01-prd.md:153`） | 继承生产 URL 白名单（`https://` 严禁任意 `userinfo`、`ssh://[git@]`、`git@host:path` 严禁口令/Token）、`GIT_TERMINAL_PROMPT=0`、参数数组执行、外链两类分流、按模式分支正反规则、同源复用/异源避冲突、`MRS-001` 末仓硬拒绝与脱敏补偿红线 | `REQ-MRA002-03..06`, `NFR-MRA002-03` | 无 | 安全、分支与生命周期红线严格继承 | `led` / `fe` |
| `SRC-06` | R1–R3 CR 与联合 Gate 1–3 CR（`/tmp/opencode/mra002-gate1-2-cr.md`、`/tmp/opencode/mra002-gate3-tech-cr.md`） | 闭环 `STD-01`（补偿失败当下冻结与重试完零悬空校验）、`STD-05`（跨文档版本同步）及 Gate 2/3 全部 SDK 能力实证与事务一致性判据 | 全部 `REQ`/`NFR`/`AC` | 待独立复审签核 | 门禁质量闭环依据 | `led` / 独立 `cr` |
| `SRC-07` | 用户客观 SDK 架构拍板（会话 `5ebe1cff-b6c9-4aea-aea9-a0325c7145fa`，`2026-12-02 17:12`） | 基于 `@getpaseo/*@0.18.1` SDK 实际能力边界拍板三项取舍：**D1-A**（规划会话全程强只读存档不依赖 `setMode`，越过 `committed` 进入 `ready` 后同一工作区自动创建常规可写开发 Lead，含 `context-handoff` 只读隔离边界）；**D2-A**（双通道均经可信 Client UI 按钮 / `/approve-plan vN` 斜杠命令直调受信任确认 RPC，彻底移除自由聊天文本扫描放行与 Agent 自行落盘工具）；**D3-A**（插件内快捷放弃与常规安全归档弹窗均经插件受控 RPC 事前写锁冻结；若用户从宿主原生菜单/CLI 外部归档绕过，在 `workspace.archive.after` 立即中止在途挂仓并执行确定性清理补偿） | `REQ-MRA002-01..06`, `AC-MRA002-05,07,08,09` | 无 | 锁定真实 SDK 边界下的产品与架构最终语义 | 用户已确认 |
| `SRC-08` | 用户 2 项 Option A 范围裁决（`2026-12-02`，回应 `/tmp/opencode/mra002-gate3-v16-verdict.md` 两项 P1 回归） | **1) `DEC-OPT-A1`（分支发布后回滚保守冻结）**：准备期全在 detached HEAD 执行（取消/失败/崩溃零分支残留，清理本次 `txnId` detached worktree 并回退 `proposal_ready`）；仅在全部 worktree 准备完成后的最终提交点执行全零 CAS 建分支 `refs/heads/<branch>` + `symbolic-ref HEAD`；若在「建分支后、写 Host `committed` 前」的极短窗口取消或崩溃，为杜绝外部同 SHA 删建误删分支（Git 无 reflog-CAS 删除原语），一律保守冻结为 `rollback_incomplete`、保留 `refs/heads/<branch>` 并在面板展示保留分支名与人工处理提示，不再强制自动删分支回 `proposal_ready`；**2) `DEC-OPT-A2`（`R-05` 纯外链仅保留 2 条解除路径）**：本期不新增插件服务端外部链接抓取封装，受 SDK `0.18.1` 限制所有外部宿主 MCP 读取的外链服务端一律标记 `fetchStatus: "unverified"` 维持 `R-05` 硬阻断；本期解除路径统一为 2 条：（a）用户补充需求正文，或（b）用户在右侧面板核对清单后显式确认（`manualScopeOverride` 绑定指纹）；将「MCP 重读成功自动解除」列为**后续版本规划（本期不纳入）** | `GOAL-03`, `REQ-MRA002-03,04`, `R-05`, `ERR-04`, `AC-MRA002-03,05,12` | 无 | 客观对齐 Git `2.48.1` 与 SDK `0.18.1` 物理边界，零妥协防误删/零虚假放行 | 用户已拍板（Option A × 2） |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：在 `MRA-001` 下，用户在「新建工作区 -> AI 智能生成」输入需求后被阻塞在向导页内等待隐藏后台 `PlannerAgent` 单轮输出完整 JSON。期间前端仅重复刷出 `[mcp_reading] 正在通过只读工具读取需求上下文 (read_file)...`，90 秒即超时失败，且一旦退出或关闭新建页，订阅断开触发服务端立即中止并销毁任务，所有进度与上下文丢失。
- **业务问题**：1) **强阻塞**（弹窗锁死无法切走处理其他工作区）；2) **退出即丢失**（无持久化工作区载体，离开页面即销毁任务）；3) **黑盒不可纠偏**（看不到工具读取细节，需求模糊时无法在规划中途补充约束）。
- **期望结果**：将 AI 生成多仓工作区升级为**空多仓工作区 + 可见规划只读会话 + 侧栏 4 态徽标**：用户输入需求后秒建空多仓工作区（`repos: []`，`planningOrigin: "ai-session"`，`planningPhase: "planning"`）并切入该工作区的可见只读规划 Lead 会话；用户可流式观看调研、多轮对话纠偏或随时切走并通过侧栏徽标追踪进度；Lead 调用提案工具提交经预检的结构化提案后，状态切至 `proposal_ready`，用户通过右侧面板「确认落盘 (vN)」按钮、聊天 Timeline 确认卡片按钮或主动执行 `/approve-plan vN` 斜杠命令直调受信任确认 RPC（且满足 0 阻断）后，由确定性批量挂仓引擎完成缺失仓克隆、注册、`git fetch` 与混合分支 worktree 落盘，越过 `committed` 提交点进入 `ready` 后，系统在同一多仓工作区自动带脱敏需求与提案摘要创建一个常规可写开发 Lead 会话继续开发（原规划只读会话保留在侧栏作为历史讨论存档）。

| 目标 ID | 成功指标与计算口径 | 当前基线 / 来源 | 目标值与单位 | 观察窗口与样本条件 | 关联 REQ/NFR/AC / 责任人 |
| --- | --- | --- | --- | --- | --- |
| `GOAL-01` | 点击「创建并开始规划」到空工作区落盘、跳转激活该工作区、规划会话界面呈现且首条 Prompt 已入列发出（不含 LLM 首 Token）的端到端延迟 | 阻塞等待完整规划（常 >60s 或 90s 超时）；`SRC-01`/`SRC-02` | 5 次连续样本 P95（按有序样本第 5 位即 `max` 判定）`<= 3000ms` | 本地 Daemon + 真实浏览器 E2E（5 次样本） | `REQ-MRA002-01` / `NFR-MRA002-01` / `AC-MRA002-01` / `fe` |
| `GOAL-02` | `planning` / `proposal_ready` / `provisioning` 阶段切离工作区、刷新页面或重启客户端后的工作区、会话与最新提案留存率 | `0%`（离开新建页即销毁）；`SRC-02` | `100%`（0 丢失、0 因前端卸载取消规划会话） | 真实浏览器 E2E 跨工作区切换、reload 与重启测试 | `REQ-MRA002-02` / `NFR-MRA002-02` / `AC-MRA002-02`, `AC-MRA002-10` / `qa` |
| `GOAL-03` | 规划期防误写与批量落盘失败补偿完整性 | 规划期曾靠临时目录隔离；落盘期已有逆序回滚 | 规划确认前对业务仓/插件设置/外部写桩写入 `0` 次；准备期（detached HEAD）提交点前失败/取消/重启时，本次自建 detached worktree 与已改权威元数据副本 `100%` 同步回滚恢复且零分支残留（若已进入或越过 Phase 2 建分支窗口且写 `committed` 前取消/崩溃：`branchRefStage === "created"`，或 `branchRefStage === "cas_attempting"` 且子进程退出后隔离 `show-ref` 非 `exit 1` 确认无 ref；或任一补偿失败则保守冻结标 `rollback_incomplete` 保留 `refs/heads/<branch>` 并在面板提示，绝不误报已清理），且 `0` 误删已有仓、已完整克隆公共仓、用户既有分支或用户修改内容 | 服务端故障注入单测 + 隔离 Daemon E2E | `REQ-MRA002-03`, `REQ-MRA002-04` / `NFR-MRA002-03` / `AC-MRA002-05`, `AC-MRA002-09`, `AC-MRA002-12` / `fe` |

### 1.2 范围、明确不做与 `MRA-001` 演进映射

| 范围项 | 本期包含 | 本期不包含 | 对外可见变化 / 兼容约束 | 关联 REQ / 决策来源 |
| --- | --- | --- | --- | --- |
| 新建工作区 AI 入口 | 直接替换「新建工作区 -> AI 智能生成」为「输入需求（含可选标题、目标主机、Lead Profile）→ 秒建空多仓工作区并切入可见规划会话」；保留侧栏快捷按钮与 Command Center 入口 | 保留旧版隐藏 `PlannerAgent` 弹窗向导、免确认全自动直建开关 | 100% 兼容「手动配置」模式（单/多仓推导、`RepoSet`、`AddProjectModal`、Tab 切换保留输入草稿） | `REQ-MRA002-01` / `SRC-04(Q1)` |
| 空多仓工作区身份与 4 态生命周期 | 支持 `repos: []` 建多仓工作区；显式引入 `planningOrigin: "ai-session"` 与 `planningPhase`（`planning` / `proposal_ready` / `provisioning` / `ready`）；清晰区分原生单仓、历史手动 1-repo 容器、历史无字段 0/1/多仓、以及新 AI 0/1/多仓 | 独立全局「后台任务看板」页面；将 1 仓结果降级迁移为原生单仓 | 读入历史无 `planningPhase` 数据一律仅在内存按 `ready` 解释（**不主动改写历史文件**、不误显徽标、不启用快捷放弃）；`MRS-001` 手动 1-repo（`TC-MRS001-15`）保持原单仓归属；`ready` 态移除最后一仓保持 `MRS-001` 硬拒绝 | `REQ-MRA002-01`, `REQ-MRA002-02`, `REQ-MRA002-05` / `SRC-04(Q3, Q4)`, `SRC-06(SPEC-03)` |
| 可见规划会话与强制只读保护（`D1-A`） | 幂等 `clientRequestId` 建区认领与分步安全重试；规划会话强制以只读模式启动并**全程保持只读存档**（`planning` / `proposal_ready` / `provisioning` / `rollback_incomplete` 全周期生效，服务端同步硬拦 `multi_repo_attach_service` 等写工具，不依赖宿主不存在的 `setMode` API）；Host/Profile 不支持强制只读时硬拒 `PLANNING_READONLY_UNSUPPORTED`；提供 `multi_repo_submit_plan` 提案工具（乐观锁 `expectedPlanVersion` + 服务端水合预检）；越过 `committed` 进入 `ready` 后在同一多仓工作区自动创建常规可写开发 Lead（带独立幂等键与分步重试，原规划会话保留侧栏存档）；明确 `context-handoff` 隔离边界防止规划只读会话被自动接力切走 | 自建外部需求系统 HTTP 客户端；就地修改/解锁原规划只读会话的权限模式 | 原规划只读会话全程不解锁写权限（仅作历史讨论存档）；进入 `ready` 后若开发 Lead 创建或首条交接消息失败，**分界点后绝不回滚已就绪工作区**，面板展示分步重试按钮；规划期用户从面板手动加仓走独立用户授权通道 | `REQ-MRA002-02`, `REQ-MRA002-03` / `SRC-04(Q2)`, `SRC-06`, `SRC-07(D1-A)` |
| 双通道可信版本绑定确认与确定性批量挂仓（`D2-A`） | 面板「确认落盘 (vN)」按钮、聊天 Timeline 确认卡片按钮与 `/approve-plan vN` 斜杠命令均直调同一受信任确认 RPC（绑定 `hostId` + `workspaceId` + `planVersion` + `clientActionId`）；**彻底移除纯文本扫描放行与 Agent 自行调用执行落盘的工具后门**；完整复用 `MRA-001` 确定性引擎、按模式正反分支校验、生产 URL 白名单、全载体脱敏与 `BatchAttachTxn(committed)` 提交点及「先恢复三副本引用再拆 worktree」同步补偿 | 自动在远端 Git 平台建仓；免确认自动落盘；扫描自由聊天文本放行；允许 Agent 调用落盘工具 | 生产白名单不含 `http://`（仅测试专属注入允许本地测试上游）；补偿未完时明确阻断 `rollback_incomplete` 不误报已清理且禁止残留引用被消费 | `REQ-MRA002-03`, `REQ-MRA002-04` / `SRC-04(Q2, Q5)`, `SRC-05`, `SRC-06`, `SRC-07(D2-A)` |
| 侧栏 4 态徽标、跨端适配与 0 仓快捷归档（`D3-A`） | 侧栏多仓条目实时展示 `规划中` / `待确认` / `落盘中` 徽标（`ready` 隐藏）；0 仓空工作区「放弃并归档」与常规安全归档弹窗均经插件受控 RPC 在工作区写锁内事前校验并置 `archiving` 冻结；若用户从宿主原生菜单或 CLI 绕过插件直接归档，在 `workspace.archive.after` 立即中止在途批量挂仓并执行确定性清理补偿；桌面与紧凑端完整适配；动手改 UI 前先通过 `@2x` 样例对比图确认 | 改造 Bots 与自由对话分区规则、折叠契约及普通单仓侧栏体验；宣称插件写锁可事前拦截宿主原生/CLI 外部归档 | 严格回归 `BO-01`/`BO-02` 与跨端紧凑契约（含窄屏唯一创建入口、单主菜单归档动作分流、焦点回落、行尾触控区 `>=36×36` 且零重叠） | `REQ-MRA002-05`, `REQ-MRA002-06` / `SRC-04(Q4)`, `SRC-06`, `SRC-07(D3-A)` |

#### 1.2.1 `MRA-001` 既有能力保留 / 替换 / 退役映射

| `MRA-001` 既有能力/配置 | 本期处置 | 精确行为说明 |
| --- | --- | --- |
| 隐藏后台 `PlannerAgent` 与新建页阻塞式 `PlanJob` 订阅 | **退役并替换** | 移除新建页等待隐藏 `PlannerAgent` 输出 JSON 的阻塞向导，改为秒建空多仓工作区 + 可见只读规划 Lead 会话 |
| 新建页「免确认全自动直建」开关 | **退役** | 统一采用可信双通道版本绑定显式确认（`SRC-04(Q2)`, `D2-A`），彻底消除黑盒自动落盘风险 |
| `cloneBaseDir`、`localScanDirs`、`serviceCatalog`、`plannerInstructions` 设置项 | **完整保留并复用** | 继续用于构建本地仓库索引、服务目录上下文、规划首条 Prompt 引导与远端克隆基目录 |
| `leadProfileId` / `plannerProfileId` 设置项 | **保留并明确双阶段语义** | 规划会话默认取 `leadProfileId`（未配时依次回退 `plannerProfileId` → Host 支持强制只读的默认 Profile）；就绪后自动创建的开发 Lead 使用对应常规可写配置（不继承规划只读约束） |
| 水合预检、安全 URL 校验、脱敏器、`git clone`、混合分支 worktree 与逆序补偿引擎 | **完整复用并升级** | 适配为针对已有空多仓工作区的 `BatchAttachTxn` 确定性事务引擎（补充全副本同步回滚与重启裁定） |

涉及端与服务归属：`paseo-multi-repo` 单插件（Client UI：`client/wizard/`、`client/sidebar/`、`client/changes/`；Plugin Server & Shared：`shared/schema.ts`、`shared/rpc.ts`、`server/provisioner.ts`、`server/agent-bridge.ts`、`server/ai-planner.ts`、`server/ai-provisioner.ts`、`server/plan-hydrator.ts`、`server/git-clone.ts`、`server/secret-sanitizer.ts`、`index.server.ts`）。

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

| 角色 / 范围 | 允许入口与操作 | 资源可见范围 | 条件与禁止操作 | 失效/越权后的业务行为 | AC |
| --- | --- | --- | --- | --- | --- |
| 开发者（本机/已授权 Paseo Host 唯一主角色） | 经新建页/侧栏/Command Center 创建空多仓工作区；在可见只读规划会话多轮沟通，经右侧面板按钮、Timeline 确认卡片按钮或 `/approve-plan vN` 斜杠命令触发确认落盘；在右侧面板编辑提案或手动加仓；对 0 仓 AI 空工作区点击「放弃并归档」；进入 `ready` 后在自动创建的可写开发 Lead 中继续开发 | 当前选中 Host 下已注册项目、配置扫描目录、宿主已授权只读 MCP 与本多仓工作区 | 禁止提交非白名单协议或含凭据 URL（HTTPS 严禁任意 `userinfo`，SSH 仅允许标准用户名且严禁口令/Token）；禁止在 `provisioning` / `archiving` / `rollback_incomplete` 期间触发冲突写操作；禁止对历史/非空/含非受管内容的容器走一键快捷放弃；原生菜单/CLI 外部归档绕过插件时将触发事后中止与补偿 | 入口校验拒绝并返回明确原因；非法 URL 仅存脱敏诊断不原样落盘；Git 鉴权失败（`GIT_TERMINAL_PROMPT=0`）立即返回脱敏错误不挂起 | `AC-MRA002-04`, `AC-MRA002-07`, `AC-MRA002-08`, `AC-MRA002-12` |
| 规划期可见 Lead 会话（`D1-A`：全程强只读，不因 `ready` 就地解锁） | 只读检索需求与代码（宿主只读 MCP 与本机只读工具）、查本地项目与服务目录、调 `multi_repo_submit_plan` 提交/更新带 `expectedPlanVersion` 的 `PendingWorkspacePlan` | 当前空多仓工作区 `rootDir`（不含业务子仓）及只读检索资源 | **强制只读边界**：1) 强制以经验证只读模式启动并**全程保持只读**（仅作规划讨论存档，不依赖不存在的 `setMode`）；2) 服务端在非 `ready` 态硬拒绝 `multi_repo_attach_service` / `detach` / `spawn` / `terminal`（且不暴露任何可执行落盘的工具）；3) 若目标 Host/Profile **无法提供只读模式能力**，系统**硬拒拉起**（`PLANNING_READONLY_UNSUPPORTED`），绝不静默放行全权限可写会话；4) `context-handoff` 隔离不对其自动触发可写接力；5) 禁止跨工作区、改插件设置或自行触发落盘 | 越权或能力不足时明确拒绝并返回结构化错误码，业务仓/插件设置/外部写桩写操作与 Git 写副作用（及非法/未授权用例的只读探测）均为 0；即使进入 `ready` 原规划会话仍保留在侧栏作只读存档 | `AC-MRA002-03`, `AC-MRA002-08`, `AC-MRA002-09` |
| 就绪后开发 Lead 会话（`D1-A`：越过 `committed` 进入 `ready` 自动创建） | 常规可写开发、调用 `multi_repo_attach_service` 动态增仓与执行仓库内开发/测试任务 | 当前已就绪多仓工作区 `rootDir` 与全部挂载子仓 | 仅在工作区越过 `committed` 提交点进入 `ready`（`repos.length >= 1`）后由系统在同一工作区携带脱敏需求与提案摘要幂等创建；独立记录 `devLeadSession`；不可越过未就绪阶段提前创建 | 若开发 Lead 创建或首条交接消息失败，**分界点后绝不回滚已就绪工作区与子仓**，面板保留并展示分步重试按钮（「重试创建开发会话」/「重发开发交接消息」） | `AC-MRA002-05`, `AC-MRA002-09` |

### 2.2 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 / 时间语义 | 权威业务归属 | 既有词表与版本 / 差异 |
| --- | --- | --- | --- | --- |
| 工作区规划来源标记 | `planningOrigin` | 可选枚举 `"ai-session"`；显式标识由 AI 空多仓会话规划创建的多仓容器，与原生单仓、历史手动 1-repo 容器（`MRS-001`）及历史无字段异常空壳严格隔离 | `paseo-multi-repo` | 新字段 |
| 工作区规划阶段 | `PlanningPhase` | 持久化枚举 4 态：`planning`（空多仓规划中）、`proposal_ready`（已存预检提案待确认）、`provisioning`（确定性批量挂仓执行中）、`ready`（**恒满足 `repos.length >= 1`** 且无在途事务，常规就绪）。历史缺失该字段读入时仅内存解释为 `ready`（不改写旧文件）；另保留瞬态阻断标记 `rollback_incomplete`（归属事务状态）与 `archiving`（归属归档互斥标记） | `paseo-multi-repo` | 替代 `MRA-001` 前端 `PlanJob` 阶段 |
| 规划与开发会话状态 | `PlanningSessionState` / `DevLeadSessionState` | `planningSession`: `{ clientRequestId, agentId?, initialPromptStatus: "pending" \| "sent" \| "failed" \| "unknown", initialPromptClientMessageId?, lastError? }`；`devLeadSession`（`ready` 后自动创建）: `{ idempotencyKey, agentId?, handoffPromptStatus: "pending" \| "sent" \| "failed" \| "unknown", handoffClientMessageId?, lastError? }` | `paseo-multi-repo` | 新结构（覆盖 `D1-A` 两阶段会话） |
| 待确认规划方案 | `PendingWorkspacePlan` | 持久化脱敏提案快照：`{ planVersion（>=1 单调递增）, title, requirementSummary, hasSufficientPromptText, manualScopeOverride, externalRefs[], repos[], warnings[], blockers[], updatedBy: "agent" \| "user", updatedAt }`；非法 URL 不原样写入，仅记脱敏诊断 | `paseo-multi-repo` | 演进自 `MRA-001` `WorkspacePlan` |
| 可信确认动作记录 | `PlanApprovalRecord` | 仅由受信任客户端（面板「确认落盘 (vN)」按钮、Timeline 确认卡片按钮、用户主动执行的 `/approve-plan vN` 斜杠命令）直调受信任确认 RPC 传入 `{ hostId, workspaceId, expectedPlanVersion, channel: "panel" \| "timeline_card" \| "slash_command", clientActionId }` 并在服务端写锁内原子消费与去重；**彻底移除基于自由聊天文本扫描的确认与 Agent 落盘工具**；任何提案更新立即使旧版卡片与版本号失效 | `paseo-multi-repo` | 收敛自 `D2-A` |
| 批量挂仓事务记录 | `BatchAttachTxn` | 持久化事务状态：`{ txnId, txnEpoch, planVersion, targetRepos[], preTxnSnapshot（业务状态快照：宿主 repos/pendingPlan/serviceAuditLog、.multi-repo.json 业务视图、AGENTS.md）, plannedResources[]（WAL 预登记意图）, createdResources[]（实际已建资源）, state: "running" \| "committed" \| "rolling_back" \| "rollback_incomplete", failedStep?, remainingCleanup[] }`；事务状态与去重记录独立于 `preTxnSnapshot`，`committed` 是唯一提交分界点 | `paseo-multi-repo` | 强化自 `MRA-001` `ProvisionCommitPoint` |
| 放弃并归档 / 归档互斥冻结 | `AbandonEmptyWorkspace` / `ArchivingFreeze` | 仅限 `planningOrigin === "ai-session"` 且 `repos.length === 0` 且处于 `planning` / `proposal_ready`（无在途事务、非 `rollback_incomplete`）的快捷清理动作（遇非受管文件/非规划会话/成员归属失败一律拒批并引导常规安全归档）；插件内快捷放弃与常规归档弹窗均经受控 RPC 写锁事前置 `archiving: true` 冻结；宿主原生菜单/CLI 外部归档绕过时由 `workspace.archive.after` 立即中止在途挂仓并补偿清理 | `paseo-multi-repo` | 覆盖 `D3-A` |

## 3. 业务旅程与可观察状态

```mermaid
flowchart LR
    U["开发者：新建工作区 → AI 智能生成"] --> IN["输入需求（可选标题/Host/Profile），带 clientRequestId"]
    IN --> CREATE["秒建空多仓工作区 (planning) + 以只读模式启动唯一可见 Lead + 投递脱敏首条消息"]
    CREATE -->|明确失败或断连未知| RECOVER["明确失败留表单；断连按 clientRequestId 认领（已建复用/未建允许同请求重试/仍未知继续认领）；会话或投递失败单步重试不建第二个 Lead"]
    CREATE --> CHAT["可见规划 Lead 只读流式调研（全程只读，防 context-handoff 自动切走）"]
    CHAT --> SUBMIT["Lead 调 multi_repo_submit_plan (expectedPlanVersion) → 锁内水合校验 → proposal_ready（推送聊天确认卡片）"]
    SUBMIT --> REVIEW{"开发者核对方案（面板微调或可信确认）"}
    REVIEW -->|继续沟通修改| CHAT
    REVIEW -->|手动挂载首仓| MANUAL["锁内手动加仓成功 → 失效旧提案 → ready + 开可写开发 Lead"]
    REVIEW -->|0仓快捷放弃| ABANDON["锁内校验纯空/无非受管内容/归属明确 → archiving 冻结 → 清理规划会话与空容器 → archived"]
    REVIEW -->|面板按钮 / Timeline 卡片 / /approve-plan vN 直调受信任确认 RPC 且 0 阻断| PROV["BatchAttachTxn (provisioning)：WAL intent-first → clone→注册→fetch→worktree→写三副本→committed"]
    PROV -->|越过 committed 提交点| READY["切换为 ready → 自动开可写开发 Lead（原规划只读会话留存归档；开发会话失败仅分步重试不回滚）"]
    PROV -->|提交点前失败/取消/重启/外部归档中止| RB{"先恢复三副本引用再拆本次 detached worktree（已建分支窗口则保守冻结）"}
    RB -->|补偿全部完成| PROPOSAL_BACK["退回 proposal_ready，重新水合并展示精确报错（保留公共仓与会话）"]
    RB -->|补偿任一步失败| RB_INC["标记 rollback_incomplete 冻结消费，展示残余清单与重试补偿入口（不误报已清理）"]
```

| 旅程步骤 | 角色 / 触发条件 | 输入与可见内容 | 系统业务动作 / 用户反馈 | 中断、重入或撤销规则 | REQ/AC |
| --- | --- | --- | --- | --- | --- |
| 1. 发起 AI 规划 | 开发者经新建页「AI 智能生成」、侧栏快捷入口或 Command Center 提交 | 需求文本（1..20000 字符）、可选标题（1..80 字符）、目标主机、可选 Lead Profile；客户端生成 `clientRequestId` | 校验输入、Host 可达性与目标 Profile 只读能力；秒建空多仓工作区（`planningOrigin: "ai-session"`, `repos: []`, `planningPhase: "planning"`），以强制只读模式创建唯一规划 Lead 并投递脱敏首条 Prompt | 切去「手动配置」保留草稿；明确建区失败保留表单；回包断连凭 `clientRequestId` 三分支认领（已建直接复用 / 确认未建允许同请求重试 / 仍失联保持待认领不重复新建）；建会话失败与投递失败分别提供单步重试，绝不建第二个规划 Lead | `REQ-MRA002-01` / `AC-MRA002-01`, `AC-MRA002-09`, `AC-MRA002-10` |
| 2. 只读会话调研与后台留存 | 进入空多仓工作区（或切去其他工作区） | 侧栏展示「规划中」徽标；可见只读规划 Lead 流式分析；右侧面板展示需求摘要、规划引导、手动加仓与「放弃并归档」 | 规划会话全程强制只读且受服务端工具门禁保护（`multi_repo_attach_service` 等写工具在非 `ready` 态一律拒绝）；明确隔离 `context-handoff` 不自动接力；状态持久化 | 切去其他工作区、刷新浏览器或关闭重开客户端，工作区、会话流、待确认 `planVersion` 与落盘进度 100% 恢复；规划回合报错/中断保留容器可续聊或退出 | `REQ-MRA002-02` / `AC-MRA002-02`, `AC-MRA002-09`, `AC-MRA002-10` |
| 3. 提案提交、水合预检与微调 | Lead 调 `multi_repo_submit_plan` 或用户在右侧面板编辑 | 侧栏切为「待确认」；右侧面板与聊天内结构化 Timeline 确认卡片呈现最新 `planVersion`、可编辑标题、外链状态、逐仓卡片与阻断标红 | 写锁内校验 `expectedPlanVersion`、拦截并脱敏非法 URL、在目标 Host 实时水合按模式分支规则/占用/外链两类分流并落盘 `PendingWorkspacePlan`（`planVersion + 1`），同时由服务端向规划时间线推送绑定 `planVersion` 的确认卡片 | 任何更新递增 `planVersion` 并自动使旧版本卡片/请求失效；过期版本编辑/更新被拒并提示刷新；非法 URL 仅存脱敏诊断不原样落盘 | `REQ-MRA002-03` / `AC-MRA002-03`, `AC-MRA002-04`, `AC-MRA002-08` |
| 4. 可信双通道版本绑定确认与批量落盘（`D2-A`） | 0 阻断且选中仓 `>= 1`：用户点击面板「确认落盘 (vN)」、点击聊天 Timeline 确认卡片按钮，或主动执行 `/approve-plan vN` | 侧栏切为「落盘中」；面板展示逐仓进度（clone → 注册 → fetch → detached worktree → 提交期建分支 → 写三副本）与「取消」 | 所有确认入口均从受信任客户端直调同一确认 RPC；写锁内核验 `hostId`/`workspaceId`/`planVersion`、`clientActionId` 防重，锁外对有效授权执行只读 Git 探测复检并经二次短锁 CAS 校验 0 阻断；先写 WAL `plannedResources[]` 意图再执行 Git 副作用；全部 detached worktree 就绪后提交点建分支与三副本写入并写 `committed` 切 `ready` | **不再扫描自由聊天文本放行，亦不暴露 Agent 落盘工具**。Git 调用严格分层：1) 无授权提交、静态非法输入或已知未解阻断一律拒绝且**零任何 Git 调用（含只读探测为 0）**；2) 有效授权通过静态校验后的锁外实时漂移复检**仅允许只读 Git 探测（`rev-parse`/`branch --list`/`worktree list`/`ls-remote`），Git 写副作用（`clone`/`register`/`fetch`/`worktree`/`branch`）严格为 0**。准备期失败/取消/重启按「先恢复三副本引用、再拆本次 detached worktree（零分支残留）」同步补偿；若已越过建分支后且写 Host `committed` 前取消/崩溃或任一步未清完，依 `DEC-OPT-A1` 保守标 `rollback_incomplete` 冻结消费、保留 `refs/heads/<branch>` 并在面板提示分支名；提交点后取消不回滚 | `REQ-MRA002-03`, `REQ-MRA002-04` / `AC-MRA002-05`, `AC-MRA002-08`, `AC-MRA002-12` |
| 5. 就绪自动开开发 Lead、手动首仓与归档闭环（`D1-A`, `D3-A`） | 落盘成功；0 仓手动挂首仓；0 仓快捷放弃；常规归档弹窗或外部归档绕过 | 挂仓成功：徽标消失，面板切常规视图，同一工作区自动打开新的常规可写开发 Lead（原规划只读会话保留在侧栏作历史存档）；开发会话创建/交接失败面板展示分步重试按钮不回滚工作区 | 手动挂首仓失败保原态与提案，成功切 `ready` 失效旧提案并触发开发 Lead 交接；1 仓结果保留多仓身份不降级且不动子仓受追踪文件；快捷放弃与常规归档弹窗均经受控 RPC 写锁事前置 `archiving` 冻结（遇非受管文件/非规划会话/归属失败拒快捷放弃）；外部原生菜单/CLI 归档绕过触发 `workspace.archive.after` 立即中止在途挂仓并确定性补偿 | 落盘中/补偿未完/归档中拒绝冲突写操作；`ready` 隐藏快捷放弃且移除最后一仓保持 `MRS-001` 硬拒绝（引导常规安全归档） | `REQ-MRA002-04..06` / `AC-MRA002-05`, `AC-MRA002-06`, `AC-MRA002-07`, `AC-MRA002-11` |

### 3.1 UI 交互与工作区生命周期状态图

适用性：适用于 `CreateWorkspaceScreen`「AI 智能生成」、侧栏多仓工作区条目及右侧 `MultiRepoChangesPanel`。

```mermaid
stateDiagram-v2
    state "新建页：输入需求" as WizardInput
    state "新建页：创建空多仓中" as WizardCreating
    state "新建页：结果待认领" as WizardPendingClaim
    state "规划中 (planning)" as WsPlanning
    state "待确认 (proposal_ready)" as WsProposal
    state "落盘中 (provisioning)" as WsProvisioning
    state "补偿未完成 (rollback_incomplete)" as WsRollbackInc
    state "归档中 (archiving)" as WsArchiving
    state "就绪 (ready, >=1仓)" as WsReady
    state "已归档 (archived)" as WsArchived

    [*] --> WizardInput
    WizardInput --> WizardCreating: 提交需求 (clientRequestId)
    WizardCreating --> WizardInput: 明确失败（保留草稿）
    WizardCreating --> WizardPendingClaim: 回包断连结果未知
    WizardPendingClaim --> WsPlanning: 认领到已建工作区
    WizardPendingClaim --> WizardInput: 确认未建（允许同请求重试）
    WizardCreating --> WsPlanning: 秒建空仓成功（会话/投递失败可单步重试）
    WsPlanning --> WsProposal: Lead 提交提案（水合预检完成）
    WsProposal --> WsProposal: 面板编辑或 Lead 更新 (planVersion+1, 旧授权失效)
    WsProposal --> WsProvisioning: 可信 UI/命令确认同版本 planVersion 且 0 阻断 (D2-A)
    WsProvisioning --> WsReady: 越过 committed 提交点（自动开可写开发 Lead，D1-A）
    WsProvisioning --> WsProposal: 准备期（未建分支，含 CAS 未实际创建且确认 ref 不存在）失败/取消/重启且全副本先恢复后再拆新建资源（重新水合）
    WsProvisioning --> WsRollbackInc: 已建分支后写 Host committed 前取消/崩溃、结果未知或任一补偿/元数据恢复失败
    WsRollbackInc --> WsProposal: 重试补偿全部完成且零悬空引用（非已建分支保守冻结情形，或人工处置保留分支后）
    WsPlanning --> WsReady: 手动挂入首仓成功
    WsProposal --> WsReady: 手动挂入首仓成功（失效旧提案）
    WsPlanning --> WsArchiving: 0仓快捷放弃/插件常规归档写锁通过 (D3-A)
    WsProposal --> WsArchiving: 0仓快捷放弃/插件常规归档写锁通过 (D3-A)
    WsArchiving --> WsArchived: 清理会话与空容器完成（半成功可幂等重试；外部绕过走 after 补偿）
```

### 3.2 业务生命周期迁移与工作区写锁矩阵

> 同一工作区所有状态变更（提案提交/更新、面板编辑、确认落盘、补偿重试、手动加仓、快捷放弃、插件内常规安全归档）均在同一工作区级串行写锁内执行，并于锁内重读最新持久化状态校验。

| 当前状态 → 目标状态 | 允许条件（锁内复检） | 禁止迁移 | 并发竞争结果 | 可逆性与人工处置 | AC |
| --- | --- | --- | --- | --- | --- |
| `[*] → planning` | 需求与标题合法，Host 可达，目标 Profile 满足只读能力；按 `clientRequestId` 幂等认领 | 空/超长输入、非法 slug、Profile 无强制只读能力 | 同 `clientRequestId` 认领已建结果不重复建区/建规划 Lead；不同请求各自独立 | 建会话失败与投递失败分别提供单步重试 | `AC-MRA002-01`, `AC-MRA002-09`, `AC-MRA002-10` |
| `planning / proposal_ready → proposal_ready` | 携带与当前一致的 `expectedPlanVersion`（首次为 `0`），处于非冻结态 | `provisioning` / `rollback_incomplete` / `archiving` / `ready` 拒绝写规划提案 | 过期 `expectedPlanVersion` 拒绝并提示刷新最新提案 | 每次更新递增 `planVersion` 并使旧版本确认卡片失效 | `AC-MRA002-03`, `AC-MRA002-08` |
| `proposal_ready → provisioning` | 仅限受信任客户端确认入口（面板按钮 / Timeline 确认卡片按钮 / `/approve-plan vN` 斜杠命令）直调受信任确认 RPC，绑定 `hostId`/`workspaceId`/`expectedPlanVersion` 与去重 `clientActionId`，锁内目标 Host 实时复检 0 阻断且选中仓 `>=1` | 缺确认、裸口语、Agent 调用、版本过期、跨 Host/工作区、重复 `clientActionId`、任意阻断或非 `proposal_ready` | 双通道或双击并发触发：先获锁者执行，后者明确返回「落盘进行中」且 0 副作用；与手动加仓/归档竞争时先获锁者决定终态，后者被拒 | 提交点前可取消并严格「先复原三副本、再拆新建资源」补偿；提交点后取消不回滚 | `AC-MRA002-05`, `AC-MRA002-08` |
| `provisioning → ready` | 全部目标仓 worktree、宿主工作区元数据、`.multi-repo.json` 与聚合根 `AGENTS.md` 写入完毕并落盘唯一权威 `BatchAttachTxn(committed)`，再置 `ready` 并幂等创建常规可写开发 Lead | 任一选中仓、任一权威副本或 `committed` 标记写失败均禁止置 `ready` | 重启恢复仅在权威 `committed` 时补发 `ready` 广播并补建开发 Lead；已就绪后开发 Lead 创建/交接失败**绝不回滚工作区** | 常规多仓工作区（恒 `>=1` 仓），移除最后一仓按 `MRS-001` 硬拒绝；原规划会话保留侧栏只读存档，开发 Lead 失败支持面板分步重试 | `AC-MRA002-05`, `AC-MRA002-06`, `AC-MRA002-12` |
| `provisioning → proposal_ready` / `rollback_incomplete` | 准备期（detached HEAD）提交点前失败、取消、重启或宿主外部归档绕过触发 `workspace.archive.after` 中止，先恢复三副本引用并核验无残留引用后再拆本次 detached worktree（零分支残留）；若在 Phase 2 建分支后且写 Host `committed` 前取消或崩溃，依 `DEC-OPT-A1` 保守保留 `refs/heads/<branch>` 转 `rollback_incomplete` | 补偿未完成或处于 `rollback_incomplete` 前禁止切回 `proposal_ready`、宣称已清理、自动删已发布分支或允许残留引用被消费 | 锁内阻塞新确认/加仓/放弃直至补偿终态 | 准备期补偿全部完成自动重水合回 `proposal_ready`（外部已归档则完成清理收尾）；建分支后窗口取消/崩溃或任一步补偿失败标 `rollback_incomplete` 冻结消费，面板展示保留分支名/残余清单与人工处理或重试补偿提示 | `AC-MRA002-05`, `AC-MRA002-07`, `AC-MRA002-12` |
| `planning / proposal_ready → ready` | 开发者在右侧面板手动挂载首个仓库成功 | `provisioning` / `rollback_incomplete` / `archiving` 期间禁止手动加仓 | 手动首仓在未建分支前失败（含 CAS 未实际创建且确认 ref 不存在）清理并保留原阶段与提案；若在已建分支后、写 Host `committed` 前失败/崩溃或结果未知，依 `DEC-OPT-A1` 保守冻结为 `rollback_incomplete` 保留 `refs/heads/<branch>` 并面板提示分支名与人工处理（与 `03:535` 一致）；与确认落盘或快捷放弃竞争在锁内串行判定唯一胜出者 | 成功后清空 `PendingWorkspacePlan`，保留脱敏需求摘要并触发创建开发 Lead（失败不回滚首仓，支持重试） | `AC-MRA002-06`, `AC-MRA002-07` |
| `planning / proposal_ready → archiving → archived` | 插件快捷放弃：`planningOrigin === "ai-session"`、`repos.length === 0`、无在途事务、成员归属查询成功、且无非受管用户文件与非规划会话；插件常规归档弹窗：经受控 RPC 锁内校验非 `provisioning`/`rollback_incomplete` 并置 `archiving` | 插件内对 `provisioning` / `rollback_incomplete` 拒绝任何归档；快捷放弃对 `ready` / `repos.length >= 1` / 历史工作区 / 含非受管内容 / 成员查询失败一律拒绝 | 进入 `archiving` 即冻结一切加仓、提案更新与确认；若宿主原生菜单/CLI 外部绕过归档，`workspace.archive.after` 立即中止在途批量挂仓并执行锁内确定性补偿 | 仅清理经证实归属本空容器的规划会话与空聚合目录；含非受管内容唯一结果为拒绝快捷放弃并引导常规安全归档 | `AC-MRA002-07` |

## 4. 功能需求与业务规则

### 4.1 功能需求条目

| REQ ID | 用户/调用方与业务场景 | 必须满足的业务行为 | 优先级及依据 | 约束 / 依赖 / 不做事项 | 来源 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-MRA002-01` | 开发者经新建页「AI 智能生成」、侧栏快捷按钮或 Command Center 发起 AI 规划 | 直接替换旧版向导：校验输入与 Profile 只读能力后秒建 `repos: []`、`planningOrigin: "ai-session"`、`planningPhase: "planning"` 空多仓工作区，以只读模式启动唯一可见 Lead 会话并投递脱敏首条 Prompt；支持 `clientRequestId` 三分支幂等认领与建会话/投递分步安全重试 | P0 | 移除旧隐藏 `PlannerAgent` 弹窗与免确认直建；100% 兼容「手动配置」与 Tab 草稿保留 | `SRC-01`, `SRC-04(Q1)`, `SRC-06(SPEC-04, SPEC-06)` | `AC-MRA002-01`, `AC-MRA002-10` |
| `REQ-MRA002-02` | 开发者在空多仓工作区内多轮沟通规划，或切去其他工作区/刷新/重启客户端 | 规划会话流式可见、可多轮纠偏；切离工作区、刷新浏览器或关闭重开客户端后，工作区、会话历史、最新 `PendingWorkspacePlan`（含 `planVersion`）与在途事务状态 100% 恢复，绝不因前端卸载取消会话；规划回合报错/中断保留容器可续聊或退出 | P0 | 严禁前端订阅断开触发中止 Lead 会话 | `SRC-01`, `SRC-02`, `SRC-06(SPEC-04)` | `AC-MRA002-02`, `AC-MRA002-10` |
| `REQ-MRA002-03` | 规划期全程强制只读、结构化提案提交与可信双通道确认（`D1-A`, `D2-A`） | 1) 规划会话全程强制只读且服务端硬拦 `multi_repo_attach_service` 等写工具（Profile 不支持只读时硬拒 `PLANNING_READONLY_UNSUPPORTED`），**原规划会话永不解锁写权限**且不触发 `context-handoff` 自动接力；2) 提案提交与面板微调经工作区写锁 + `expectedPlanVersion` 乐观锁 + 目标 Host 实时按模式分支/外链/URL 安全校验并推送绑定版本的聊天 Timeline 确认卡片；3) 面板「确认落盘 (vN)」按钮、Timeline 确认卡片按钮与 `/approve-plan vN` 斜杠命令均直调受信任确认 RPC（绑定 `hostId`/`workspaceId`/`planVersion` 与 `clientActionId`），**彻底移除自由文本扫描放行与 Agent 落盘工具** | P0 | **分层 Git 口径**：a) 无授权提交、静态非法输入（含非法 URL/模式/版本/缺参）与已知未解阻断一律**零任何 Git 调用（含只读探测为 0）**；b) 合法提案水合预检与有效授权后锁外实时漂移复检**仅允许只读 Git 探测（`rev-parse`/`branch --list`/`worktree list`/`ls-remote`），Git 写副作用（`clone`/`register`/`fetch`/`worktree`/`branch`）为 0**；进入 `ready` 后在同一工作区自动开可写开发 Lead | `SRC-04(Q2)`, `SRC-06`, `SRC-07(D1-A, D2-A)` | `AC-MRA002-03`, `AC-MRA002-04`, `AC-MRA002-08`, `AC-MRA002-09` |
| `REQ-MRA002-04` | 确定性批量挂仓、WAL 登记、提交点逆序补偿、自动开开发 Lead 与全载体脱敏 | 完整复用 `MRA-001` 确定性引擎；Git/注册副作用前先写 WAL `plannedResources[]` 意图；准备期全在 detached HEAD 执行并在最终提交点全零 CAS 建分支；以唯一权威 `BatchAttachTxn(committed)` 为提交点，准备期失败/取消/重启按**「先恢复三副本引用并核验零残留，再拆本次自建 detached worktree」**顺序同步补偿（若在建分支后且写 Host `committed` 前取消/崩溃或任一步未清完，依 `DEC-OPT-A1` 保守标 `rollback_incomplete` 冻结保留 `refs/heads/<branch>` 并在面板提示分支名与人工处理）；越过 `committed` 进入 `ready` 后在同一工作区自动创建常规可写开发 Lead（创建/交接失败绝不回滚已就绪工作区，面板展示分步重试）；1 仓保留多仓身份且不动子仓受追踪文件 | P0 | 生产 URL 白名单严格继承 `MRA-001`（不含 `http://`）、参数数组调用、`GIT_TERMINAL_PROMPT=0`、实际 `origin` 同等校验与全载体脱敏 | `SRC-04(Q3, Q5)`, `SRC-05`, `SRC-06`, `SRC-07(D1-A)`, `SRC-08(DEC-OPT-A1)` | `AC-MRA002-04`, `AC-MRA002-05`, `AC-MRA002-12` |
| `REQ-MRA002-05` | 侧栏 4 态徽标、5 类身份严格隔离、Bots/自由对话回归与跨端紧凑适配 | 严格区分 5 类身份（仅 AI 0/1 仓与 >=2 仓归多仓组，历史无字段只读解释为 `ready` 不改写旧文件，`MRS-001` 手动 1-repo 保持原归属）；侧栏采用已确认的 **方案 C-1（行内紧凑徽标，保持 36px 行高、`0 仓` 并排与行尾轻量放弃按钮）** 实时展示 `规划中`/`待确认`/`落盘中` 徽标（`ready` 隐藏，原规划只读会话保留在侧栏作历史存档）；严格回归 `BO-01`/`BO-02` 及跨端紧凑单主菜单/触控区/焦点回落契约 | P0 | 已获 `@2x` 对比图确认（方案 C-1）；`ready` 末仓移除保持 `MRS-001` 硬拒绝 | `SRC-03`, `SRC-04(Q4)`, `SRC-06` | `AC-MRA002-06`, `AC-MRA002-11` |
| `REQ-MRA002-06` | 0 仓快捷放弃、全归档路径防护（`D3-A`）、手动首仓与全写锁竞争 | 仅对 `planningOrigin === "ai-session"` 且 `repos.length === 0` 且无在途事务的纯空工作区开放「放弃并归档」（遇非受管文件/非规划会话/归属失败一律拒绝快捷放弃并引导常规安全归档）；插件内快捷放弃与 `ArchiveConfirmModal` 常规归档弹窗均经受控 RPC 在工作区写锁内事前置 `archiving` 冻结（`provisioning`/`rollback_incomplete` 拒绝）；若用户从宿主原生菜单/CLI 外部归档绕过插件，在 `workspace.archive.after` 立即中止在途批量挂仓并确定性清理补偿；0 仓手动首仓在未建分支前失败（含 `cas_attempting` 退出后隔离 `show-ref` `exit 1` 确认无 ref）清理并保原态，已建分支后写 Host `committed` 前失败/崩溃或结果未知依 `DEC-OPT-A1` 保守冻结为 `rollback_incomplete` 保留 `refs/heads/<branch>` 并面板提示（与 `01:172`/`229` 统一），成功切 `ready` 失效旧提案 | P1 | `provisioning` / `rollback_incomplete` / `ready` 一律拒绝或隐藏快捷放弃；不宣称事前拦截宿主外部归档 | `SRC-04(Q4)`, `SRC-06`, `SRC-07(D3-A)` | `AC-MRA002-06`, `AC-MRA002-07` |

### 4.2 字段、身份与组合规则

| 规则 ID / REQ | 业务字段/概念 | 必填条件 / 默认语义 | 合法域与边界 | 空、缺失、重复、历史值处理 | 违反时业务结果 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `R-01` / `REQ-MRA002-01` | 需求输入 `requirement` 与标题 `title`/`slug` | `requirement` 必填；`title` 选填（默认取需求首行前 16 字，降级 `AI 规划 · <HH:mm>`，`slug` 符合 `SafeSlugSchema`） | `requirement` 去空白后 `1..20000` 字符（`0` 与 `20001` 拒绝）；`title` `1..80` 字符（`81` 拒绝）；Host 与 Profile 必须存在且 Profile 支持规划期只读模式 | 空串/纯空白拒绝；`slug` 碰撞自动追加短后缀；持久化和 Prompt 前经脱敏 | 表单明确提示错误，不创建空工作区 | `AC-MRA002-01`, `AC-MRA002-09` |
| `R-02` / `REQ-MRA002-05` | 工作区身份与末仓闭合矩阵 | `planningOrigin`、`planningPhase`、`repos.length` 联合判定 | 5 类：1) 无 `MultiRepoMeta` → 原生单仓；2) 历史手动 1-repo（无 `planningOrigin` 且 `repos.length === 1`）→ 原 `MRS-001` 单仓分组；3) 历史无 `planningPhase` 的 `repos.length >= 2` → `ready` 多仓；4) 历史无 `planningPhase` 的异常 `repos.length === 0` → 仅内存按 `ready` 兼容（无徽标、禁快捷放弃）；5) `planningOrigin === "ai-session"` → 0/1/多仓均归多仓分组 | 读入历史无字段记录一律内存默认 `ready` 且**不回写修改原磁盘文件**；`ready` 态恒满足 `repos.length >= 1`，移除最后一仓沿用 `MRS-001` **硬拒绝**（保留仓、会话、分组并引导常规安全归档） | 非法 `planningPhase` 枚举（如 `"unknown"`）在 Schema 校验层明确拒绝 | `AC-MRA002-06`, `AC-MRA002-11` |
| `R-03` / `REQ-MRA002-03` | 提案版本 `planVersion` 与可信客户端确认（`D2-A`） | 首次提交为 `1`，每次 Lead 更新或面板编辑单调 `+1` | 正整数；面板「确认落盘 (vN)」按钮、Timeline 确认卡片按钮、用户 `/approve-plan vN` 斜杠命令直调同一受信任确认 RPC，绑定 `{ hostId, workspaceId, expectedPlanVersion, channel, clientActionId }`（可选 `sourceSessionId` 核对工作区归属） | 任意编辑/更新递增版本并使旧卡片失效；过期 `expectedPlanVersion` 拒绝；`clientActionId` 在同版本内持久去重不截断；自由聊天文本、裸口语、缺版本号 `/approve-plan`、Agent 工具调用均无法触发落盘 | 返回 `APPROVAL_REQUIRED` / `APPROVAL_VERSION_AMBIGUOUS` / `PLAN_VERSION_STALE` / `APPROVAL_SCOPE_MISMATCH`，**零任何 Git 调用（含只读探测为 0）** | `AC-MRA002-08` |
| `R-04` / `REQ-MRA002-04` | 候选仓 URL 生产安全白名单与脱敏（严格继承 `MRA-001 R-02`） | `remote_clone` 必填合法 `gitUrl` | **生产白名单仅允许**：1) `https://`（**严禁任意 `userinfo`**）；2) `ssh://[git@]`（仅允许无冒号标准 SSH 用户名并拒绝 `ghp_`/`glpat-`/`oauth2`/`x-access-token`/`token` 等凭据模式）；3) `git@host:path`（严禁口令/Token）；**禁止** `http://`（仅测试环境专用开关允许本地测试上游）、`file://`、`ext::`、`-` 开头及空白/控制字符 | 重复仓合并去重；clone 目标目录同源复用、异源追加短哈希避冲突且不覆盖既有异源内容；非法 URL **绝不原样落盘**到设置、`PendingWorkspacePlan`、元数据、回显、通知或日志（仅存脱敏诊断） | 全入口双层拦截，静态非法 URL 用例**零任何 Git 调用（含只读探测为 0）** | `AC-MRA002-04`, `AC-MRA002-12` |
| `R-05` / `REQ-MRA002-03` | 外链两类分流与按模式分支正反校验（修正 `NEW-01` 并继承 `MRA-001 R-03`） | 目标 Host 提案水合预检与有效授权后锁外实时复检（纯校验先于只读探测） | 1) **纯外链/单号且外部 MCP 读回未经服务端核验（`DEC-OPT-A2`：本期不新增插件服务端外部抓取封装，外部宿主 MCP 外链服务端一律标记 `fetchStatus: "unverified"`）** → 硬阻断，**本期解除路径统一为 2 条**：（a）用户在右侧面板补充需求正文入口显式提交补充正文并经服务端确定性重验通过，或（b）用户在右侧面板核对清单后显式确认仓库清单（`manualScopeOverride: true` 绑定指纹）；将「MCP 重读成功自动解除」明确列为**后续版本规划（本期不纳入）**；2) **有足够正文但附带外链失败/unverified** → 显式告警、允许人工确认；3) **0 选仓 / `unresolved` / 别名冲突** → 硬阻断；4) **`branch-off` 分支规则**：要求 `baseBranch` 存在（本地或远端）且目标 `branch` 在本地与远端均**不存在**且无同分支 worktree 占用（基线缺失、目标已存在或被占用均硬阻断）；5) **`checkout-branch` 分支规则**：要求目标 `branch` 存在（本地或远端）且无其他 worktree 占用（目标不存在或被占用均硬阻断） | 合法提案水合预检与有效授权后锁外实时复检仅允许**只读 Git 探测（`rev-parse`/`branch --list`/`worktree list`/`ls-remote`）**，发现已知阻断或实时漂移时绝不执行任何写副作用 | 存在任意已知硬阻断（零 Git 调用）或锁外只读探测发现实时漂移时拒绝执行（**Git 写副作用 `clone`/`register`/`fetch`/`worktree`/`branch` 为 0**），不覆盖既有分支与目录 | `AC-MRA002-03`, `AC-MRA002-05` |

## 5. 异常与恢复口径

| 异常 ID / REQ | 业务触发条件 | 结果确定性 | 用户/调用方反馈与文案 | 保留、重试与补救规则 | 权限/审计与脱敏 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `ERR-01` / `REQ-MRA002-01` | 空工作区创建失败、回包断连结果未知、建会话失败或首条消息投递失败（含 `ready` 后开发 Lead 创建/交接失败） | 分别对应明确失败 / 结果未知 / 部分成功 | 1) 建区明确失败：停留表单报错保留原草稿；2) 断连未知：按 `clientRequestId` 认领（已建直接切入复用 / 确认未建允许同请求重试 / Host 仍失联保持「结果待认领」）；3) 建规划/开发 Lead 失败：「重试创建规划会话」/「重试创建开发会话」；4) 首条/交接消息未送达：「重新发送需求消息」/「重发开发交接消息」（未知先核全分页 timeline） | 严禁重复建第二个工作区或重复建对应阶段的第二个 Lead；开发 Lead 失败**绝不回滚已就绪工作区** | 错误与 Prompt 均脱敏 | `AC-MRA002-01`, `AC-MRA002-05`, `AC-MRA002-10` |
| `ERR-02` / `REQ-MRA002-02` | 规划回合 LLM 报错/超时/用户中断/无提案，或客户端重启 | 确定保留容器 | 保留原 `planning`/`proposal_ready` 与会话报错现场，支持继续发消息纠偏、手动加仓或 0 仓快捷放弃 | 重启后 `workspaceId`/`agentId`/`planVersion` 与在途事务完整恢复 | 同 Host 权限 | `AC-MRA002-02`, `AC-MRA002-10` |
| `ERR-03` / `REQ-MRA002-03` | 错版/缺参数/跨 Host 确认、并发版冲突、Profile 无只读能力或规划期调禁止写工具 | 明确拒绝 | 返回结构化拒绝码（`APPROVAL_REQUIRED` / `APPROVAL_VERSION_AMBIGUOUS` / `PLAN_VERSION_STALE` / `APPROVAL_SCOPE_MISMATCH` / `PLANNING_READONLY_UNSUPPORTED` / `PLANNING_READONLY_BLOCKED` / `PLAN_BLOCKERS_PRESENT`） | 无授权/静态非法/已知阻断路径**零任何 Git 调用（含只读探测为 0）**、0 业务仓/设置/外部写桩写入；仅有效授权后实时漂移复检允许只读 Git 探测且 **Git 写副作用为 0**；前端刷新最新提案后可重新确认 | 拦截日志脱敏 | `AC-MRA002-08`, `AC-MRA002-09` |
| `ERR-04` / `REQ-MRA002-04` | 批量挂仓提交点前失败（clone/注册/fetch/worktree/写任一权威副本/写 `committed` 失败）、用户取消或宿主外部归档中止 | 确定失败并进入「先复原三副本再拆资源」补偿（建分支后窗口保守冻结） | 展示失败仓与脱敏原因；严格顺序补偿：1) 先将宿主元数据、`.multi-repo.json` 与 `AGENTS.md` 同步还原至 `preTxnSnapshot` 并核验零残留引用（保留 `batchAttachTxn` 事务状态与 `consumedClientActionIds`）；2) 仅对已解除全部引用的 `createdResources`，**准备期在 detached HEAD 上零建分支**故仅逆序拆本次带所有权标记的 detached worktree 与半克隆临时目录并重水合回 `proposal_ready`；**若在 Phase 2 建分支后、写 Host `committed` 前的极短窗口取消或崩溃（`DEC-OPT-A1`），一律保守冻结为 `rollback_incomplete`、保留 `refs/heads/<branch>` 并在面板展示保留分支名与人工处理提示**（始终保留已有仓、已完整克隆公共仓、用户既有分支与用户修改/未知归属对象；任一步失败亦标 `rollback_incomplete` 冻结消费并列残余清单与「重试补偿」） | 禁止误报“已清理”，绝不留指向已拆 worktree 的悬空元数据；提交点后取消不回滚，补发就绪广播并触发开发 Lead 创建 | `GIT_TERMINAL_PROMPT=0`、参数数组调用、全载体脱敏 | `AC-MRA002-05`, `AC-MRA002-12` |
| `ERR-05` / `REQ-MRA002-04` | 插件/Daemon 重启时残留 `provisioning` 事务 | 依据唯一权威 `BatchAttachTxn` 裁定 | 唯一权威 `committed` → 补齐 `ready`、广播与幂等补建开发 Lead；否则（含仅写完部分子仓或部分元数据副本）**严禁判 `ready`**，自动执行 `ERR-04` 同步补偿或转 `rollback_incomplete`；结果未知（Host 失联无法读回）保持冻结等待重连 | 杜绝半成品误判就绪或永久卡死「落盘中」 | 仅补偿登记资产并还原快照 | `AC-MRA002-12` |
| `ERR-06` / `REQ-MRA002-06` | 并发竞争、快捷放弃遇非受管内容/成员查询失败、归档部分失败或宿主外部绕过归档 | 明确拒绝、冻结重试或事后补偿 | 落盘中/补偿未完/归档中一律拒绝插件内冲突写操作与插件内归档；快捷放弃遇非受管文件/非规划会话/成员查询失败唯一结果为拒绝并引导常规安全归档；归档半成功保持 `archiving` 冻结并幂等重试；若宿主原生菜单/CLI 外部绕过归档，`workspace.archive.after` 立即中止在途挂仓并执行确定性清理补偿 | 工作区写锁保证单一胜出结果；外部绕过补偿同样保护完整公共仓与用户修改 | 不静默销毁用户文件与归属不明会话 | `AC-MRA002-07` |

## 6. 可量化非功能需求

| NFR ID / 类别 | 场景与负载 | 指标 / 单位 / 分位或统计定义 | 目标与容差 | 测量环境 / 样本与方法 | 来源 / 约束 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `NFR-MRA002-01` / 性能容量 | 本机 Daemon 发起 AI 规划新建空多仓工作区 | 点击提交到空工作区落盘、跳转激活、规划会话容器呈现且首条 Prompt 已入列发出（不含 LLM 首 Token）的端到端延迟 | 5 次连续样本 P95（取排序第 5 位最大值）`<= 3000ms` | 本地开发机 + 真实浏览器 E2E 计时 | `GOAL-01`, `SRC-06(SPEC-06)` | `AC-MRA002-01` |
| `NFR-MRA002-02` / 可用与恢复 | `planning`、`proposal_ready`、`provisioning` 状态切离工作区、浏览器刷新、客户端重启与 Daemon 重启 | 同一实体（`workspaceId`/`agentId`/`planVersion`/`txnId`）状态留存与事务裁定正确率 | `100%`（0 静默丢失、0 因断连杀会话、0 半成品误判就绪） | 真实浏览器 E2E + 服务端崩溃恢复单测 | `GOAL-02`, `SRC-06(STD-01)` | `AC-MRA002-02`, `AC-MRA002-10`, `AC-MRA002-12` |
| `NFR-MRA002-03` / 安全与隐私 | 合成凭据 URL/需求输入、非白名单协议、全入口非法注入、规划期写能力调用 | 非法 URL 拦截率、全载体（设置持久层、宿主元数据、`.multi-repo.json`、聚合根 `AGENTS.md`、`PendingWorkspacePlan`、界面回显、首条 Prompt、工具返回、受管聊天回执、通知与日志、Git 配置）明文泄漏次数、分层 Git 调用计数（a 层零任何 Git 调用；b 层零 Git 写副作用） | 拦截率 `100%`；插件生成/持久化/回显载体明文泄漏 `0` 次（不含用户在宿主原生聊天框自行键入的明文）；a) 无授权提交、静态非法输入与已知未解阻断用例**零任何 Git 调用（含只读探测为 0）**；b) 合法提案水合预检与有效授权后锁外实时漂移复检仅允许只读 Git 探测且 **Git 写副作用（`clone`/`register`/`fetch`/`worktree`/`branch`）为 0** | 服务端安全反例矩阵单测（全载体扫描） | `SRC-05`, `SRC-06(STD-03)` | `AC-MRA002-04`, `AC-MRA002-08`, `AC-MRA002-09`, `AC-MRA002-12` |
| `NFR-MRA002-04` / 可用性与跨端兼容 | Web 桌面（1440×900）与紧凑（390×844）视口、缺失 `layout` 默认紧凑、非 Web DOM 门禁、历史多仓/Bots/自由对话共存 | 徽标与按钮重叠数、窄屏唯一创建入口与单主菜单归档动作准确度、焦点回落、行尾触控区尺寸、历史数据与 `BO-01`/`BO-02` 回归通过率 | 重叠 `0` 处；行尾各按钮触控区均 `>= 36×36px` 且互不覆盖；历史无字段只读兼容与 `BO-01`/`BO-02` 回归 `100%`；Web 双视口真浏览器实测（若涉原生移动端另单列端级证据） | 跨端/侧栏单测 + 真实浏览器双视口 E2E + 前置 `@2x` 对比图确认 | `MEMORY.md`, `SRC-06(STD-04)` | `AC-MRA002-06`, `AC-MRA002-11` |

## 7. 验收标准与追溯

> **按场景绑定同一实体证据硬规则**：每条验收执行记录必须捕获并比对本场景**适用的真实实体 ID**（建区与重入：`clientRequestId` / `workspaceId` / `agentId`；提案与确认：`workspaceId` / `planVersion`；落盘与补偿：`workspaceId` / `txnId`），适用 ID 缺失或错配一律判定失败；对于被拒绝、未建区、未建会话或未建事务的合法负例，**须显式断言预期不存在的实体确未生成**（出现任何意外 ID 或写入副作用即判失败）。

| AC ID / 关联 REQ·NFR | Given：前置条件 | When：精确业务动作 | Then：可观察结果与禁止结果 | 度量与观察入口 | 来源 |
| --- | --- | --- | --- | --- | --- |
| `AC-MRA002-01` / `REQ-01`, `NFR-01` | 开发者位于新建页「AI 智能生成」、侧栏 AI 快捷入口或 Command Center；分别测：1) `requirement` 长度 `0`、`1`、`20000`、`20001`，`title` 长度 `1`、`80`、`81`，非法 `slug`、无效 Host/Profile、以及创建入口非法枚举（无效模式/初始阶段枚举）；2) 合法输入切「手动配置」再切回，并执行一次普通手动建区；3) 5 次连续合法提交（含同名 `slug` 冲突） | 分别触发边界校验、Tab 往返/手动建区与 AI 提交 | 1) `0`/`20001` 需求、`81` 标题、非法 `slug`、无效 Host/Profile 与非法创建枚举明确拒绝，**断言未生成 `workspaceId` 与 `agentId` 且 0 目录残留**；`1`/`20000` 需求与 `1`/`80` 标题允许通过；2) Tab 往返保留草稿，普通手动建区完全正常；3) 三入口均可用，5 次连续提交最大值（P95）`<= 3000ms` 完成空工作区落盘、跳转同一 `workspaceId`、展示唯一可见 `agentId` 且首条 Prompt 已入列发出（不含 LLM 首 Token），同名 `slug` 自动避冲突，**禁止**停留旧 `[mcp_reading]` 向导 | 真实浏览器 E2E 计时 + 核对 `.multi-repo.json` 与适用 `clientRequestId`/`workspaceId`/`agentId` | `SRC-04(Q1)`, `SRC-06(SPEC-06)` |
| `AC-MRA002-02` / `REQ-02`, `NFR-02` | `planning` 工作区（`workspaceId_1`, `agentId_1`）与 `proposal_ready` 工作区（`workspaceId_2`, `planVersion=2`）；另设规划回合遭遇 LLM 报错/用户中断 | 切去其他工作区、刷新浏览器、关闭重开客户端再切回；在报错/中断回合后继续发送消息纠偏 | 两工作区同一 `workspaceId`/`agentId`/`planVersion` 与徽标/面板 100% 恢复，会话未被取消或归档，报错/中断后可正常续聊、手动加仓或放弃 | 真实浏览器 E2E 切换、reload 与重开客户端断言 | `SRC-01`, `SRC-06(SPEC-04)` |
| `AC-MRA002-03` / `REQ-03` | `planning` 工作区；场景 A：纯外链失败；场景 B：有足够正文 + 外链失败；场景 C：0 选仓/仅摘要；场景 D：同一「基线存在、目标分支不存在」输入分别配置 `branch-off` 与 `checkout-branch`；场景 E：含已注册/未注册/远端/`unresolved`/别名冲突/占用分支 | Lead 提交提案；场景 A 再由用户在面板补齐仓库并确认 `manualScopeOverride` | 写锁内落盘 `planVersion=1` 切 `proposal_ready`、徽标为「待确认」；A 默认硬阻断，人工补齐确认后解除；B 显式告警但无仓阻断时允许人工确认；C 拒绝落盘；D 中 `branch-off` 通过而 `checkout-branch` 硬阻断；E 标红全部阻断项并禁用「确认落盘」 | 服务端单测 + 浏览器 E2E 核对同一 `workspaceId`/`planVersion` | `SRC-04(Q2)`, `SRC-06(SPEC-05, NEW-01)` |
| `AC-MRA002-04` / `REQ-03`, `REQ-04`, `NFR-03` | `proposal_ready` 工作区与设置页；构造含合成凭据的 `https://u:p@host/a.git`、`ssh://git:pw@host/a.git`、`http://host/a.git`、`file:///tmp/r`、`ext::sh`、`-u` 与控制字符 URL | 分别经 Lead 提案（`multi_repo_submit_plan`）、面板输入（`updatePendingPlanRpc`）、插件设置保存与**脏持久化提案直调确认 RPC（`approveAndCommitPlanRpc` 前置校验含非法/未脱敏 URL 的 `pendingPlan`/镜像数据）**4 个入口注入上述非法 URL；随后修正为合法白名单 URL 并编辑分支 | 4 个入口全部拦截，**非法值零原样落盘**（设置持久层、提案、元数据、界面回显、工具返回、受管聊天回执、通知、日志仅含脱敏诊断，明文泄漏 0 次），且 4 入口非法用例**零任何 Git 调用（含只读探测为 0）**；合法编辑使 `planVersion+1` 并持久化，阻断清零后「确认落盘」点亮 | 服务端全入口安全反例矩阵（全载体扫描）+ 浏览器 E2E | `SRC-05`, `SRC-06(STD-03)` |
| `AC-MRA002-05` / `REQ-04` | 0 阻断 `proposal_ready` 工作区：A) 混合已注册 + 未注册本地仓 + 远端克隆（含同源复用与异源既有目录避冲突）+ 混合 `branch-off`/`checkout-branch`；B) 仅 1 仓；C) 预检后外部抢先创建同名分支再确认；D) 准备期（detached HEAD）第 2 仓失败或提交点前取消，以及 Phase 2 建分支后、写 Host `committed` 前窗口取消/崩溃（`DEC-OPT-A1`）；E) 越过 `committed` 提交点后取消；F) 越过 `committed` 后注入开发 Lead 创建或交接消息失败 | 分别经面板按钮、Timeline 确认卡片按钮与 `/approve-plan vN` 直调受信任确认 RPC 触发批量挂仓（核对同一 `txnId`） | 落盘中显示「落盘中」与逐仓进度；A) 写 `committed` 切 `ready`，三权威副本一致脱敏，异源既有目录内容完整保留，在同一工作区自动创建新的常规可写开发 Lead（携带脱敏需求与提案摘要），原规划会话保留在侧栏作为只读存档；B) 保留多仓身份与开发会话；C) 有效授权后锁外只读 Git 探测发现实时漂移即拒绝且不覆盖既有分支（**仅发生只读探测、Git 写副作用 `clone`/`register`/`fetch`/`worktree`/`branch` 为 0**）；D) **准备期（detached HEAD）**第 2 仓失败或取消时，先还原三副本引用并核验零残留后清理本次自建 detached worktree（零分支残留），保留已克隆公共仓，重水合回 `proposal_ready`；**若发生在 Phase 2 建分支后、写 Host `committed` 前的极短窗口**，一律保守冻结为 `rollback_incomplete`，保留 `refs/heads/<branch>` 并在面板展示保留分支名与人工处理提示（不再强制自动删分支回 `proposal_ready`）；E) 提交点后取消不回滚保持 `ready`；F) **不回滚已就绪工作区与子仓**，面板保留分步重试按钮并可补齐唯一开发 Lead | 服务端集成与故障注入单测 + 隔离 Daemon E2E | `SRC-04(Q3, Q5)`, `SRC-06`, `SRC-07(D1-A, D2-A)`, `SRC-08(DEC-OPT-A1)` |
| `AC-MRA002-06` / `REQ-05`, `REQ-06`, `NFR-04` | 共存工作区：原生单仓、历史手动 1-repo(`MRS-001`)、历史无字段多仓(>=2)、历史无字段异常 0 仓、非法 `planningPhase` 样本、AI `planning`(0仓)、AI `proposal_ready`(0仓)、AI `provisioning`(0仓)、AI `ready`(1仓) | 核对侧栏归组、徽标、历史磁盘文件哈希；对 AI 0 仓 `planning`/`proposal_ready` 执行手动首仓（未建分支前失败、已建分支后写 `committed` 前失败/未知与成功）；对 `ready`(1仓) 调用 `detachRepo` 拆最后一仓 | 仅 AI 0/1 仓与 >=2 仓归多仓组，原生单仓与历史手动 1-repo 归单仓组；历史无字段仅内存按 `ready` 展示（无徽标、不可快捷放弃、**历史磁盘文件 SHA-256 不变**）；非法 `planningPhase` 被 Schema 拒绝；手动首仓未建分支前失败清理并保原态与提案，已建分支后写 `committed` 前失败/崩溃或结果未知保守冻结为 `rollback_incomplete` 保留 `refs/heads/<branch>` 并面板提示，成功切 `ready` 失效旧提案并创建开发 Lead；`ready` 拆最后一仓硬拒绝，保留仓/会话/分组并引导常规安全归档 | 侧栏/Schema 单测 + 浏览器 E2E 核对同一 `workspaceId` | `SRC-04(Q4)`, `SRC-06` |
| `AC-MRA002-07` / `REQ-06` | AI 0 仓纯空工作区、含非受管用户文件/非规划会话工作区、成员归属查询失败模拟、`provisioning`/`ready`/`rollback_incomplete` 工作区 | 1) 执行快捷放弃；2) 写锁内并发测「手动加仓 vs 快捷放弃」「手动加仓 vs 确认落盘」「插件常规归档弹窗（`ArchiveConfirmModal`）vs 规划写操作」；3) 在 `provisioning`/`rollback_incomplete` 发起插件内归档；4) 注入归档半成功并发起加仓与晚到提案后再重试归档；5) **模拟宿主原生菜单/CLI 在 `provisioning` 期间外部绕过直接归档** | 1) 纯空 0 仓进入 `archiving` 清理对应 `workspaceId` 与关联规划 `agentId`（业务仓 0 变更）；含非受管内容或成员查询失败一律拒绝快捷放弃并引导常规安全归档；2) 并发对决仅先获锁者胜出、败者明确拒批且 0 副作用；3) 插件内归档在 `provisioning`/`rollback_incomplete` 事前写锁硬拒绝；4) 半成功期间加仓与晚到提案均被拒绝（0 副作用），重试完成清理；5) **外部归档绕过时 `workspace.archive.after` 立即中止在途挂仓并执行确定性清理补偿**（不留悬空 worktree，保留完整公共仓与用户改动） | 服务端并发/故障单测 + 浏览器 E2E（核对实际 `workspaceId`/子仓/`agentId`） | `SRC-04(Q4)`, `SRC-06`, `SRC-07(D3-A)` |
| `AC-MRA002-08` / `REQ-03`, `NFR-03` | 0 阻断 `proposal_ready` 工作区（`planVersion=2`） | 1) 开发者仅在聊天发送纯文本“确认”或“确认 v2”（不触发 `/approve-plan` 或卡片按钮）；2) 执行 `/approve-plan`（缺版本号）或 `/approve-plan v1`（错版）；3) Lead 在规划对话尝试自述/转述确认或探查是否存在可执行落盘工具；4) 面板 `v2` 或卡片 `v2` 过期提交（后台已更新至 `v3`）；5) 跨 Host/跨工作区或重复 `clientActionId` 重放；6) 面板与卡片/斜杠命令同时并发确认同一 `v2` | 1–5) 全部明确拒绝（Agent 无任何可执行落盘工具，自由文本扫描已移除），且**零任何 Git 调用（含只读探测 `rev-parse`/`branch --list`/`worktree list`/`ls-remote` 及 `clone/register/fetch/worktree/branch` 均为 0）**；6) 锁内互斥与 `clientActionId` 去重仅 1 次成功落盘，另 1 次返回「落盘进行中」或 `DUPLICATE_CLIENT_ACTION` 不重复执行 | 服务端并发与版本绑定单测 | `SRC-06`, `SRC-07(D2-A)` |
| `AC-MRA002-09` / `REQ-03`, `NFR-03` | `planning`/`proposal_ready`/`provisioning`/`rollback_incomplete` 工作区与可见规划 Lead，配读写桩、隔离业务 Git 仓、不支持强制只读的 Profile 样例 | 1) 选不支持只读的 Profile 发起规划；2) 合法只读 Profile 启动后测只读检索、调 `multi_repo_attach_service`/`detach`/`spawn`/`terminal`、改插件设置、跨工作区写与外部 MCP 写桩；3) 验证规划期 `context-handoff` 不会对规划只读会话自动创建可写接力；4) 进入 `ready` 后验证**原规划 `planningAgentId` 仍保持只读存档**，而自动创建的**新开发 `devLeadAgentId`** 可正常调用 `multi_repo_attach_service` 与常规开发 | 1) 硬拒静默拉起全权限可写 Lead（`PLANNING_READONLY_UNSUPPORTED`）；2) 只读检索成功，全部禁止写动作 0 副作用；3) 无意外可写接力会话生成；4) `ready` 后原规划会话保持只读存档，`devLeadAgentId` 正常开发并动态挂仓 | 服务端工具门禁与隔离仓单测 | `SRC-06`, `SRC-07(D1-A)` |
| `AC-MRA002-10` / `REQ-01`, `REQ-02`, `NFR-02` | 注入故障：1) 建区明确失败；2) 建区实际成功但回包断连；3) 建区未建且断连；4) 断连后 Host 仍失联；5) 建区成功但建规划 Lead 失败；6) 建规划 Lead 成功但首条消息投递失败或实际送达回包丢失；7) 确认落盘后断连重连 | 分别执行 `clientRequestId` 认领、重提与面板单步重试 | 1) 留表单保草稿 0 残留；2) 认领复用同一 `workspaceId` 无重复；3) 确认未建后同请求重试成功；4) 保持待认领不建第二区；5) 单步重试建唯一规划 Lead；6) 复用同一 `agentId` 补发或按全分页 timeline 认领已送达（绝不建第二个规划 Lead 或重发）；7) 重连准确恢复在途落盘或 `ready` 与开发 Lead | 服务端故障注入单测 + 浏览器 E2E | `SRC-06` |
| `AC-MRA002-11` / `REQ-05`, `NFR-04` | 侧栏共存受管 Bots（`~/.paseo/plugin-data/paseo-bots/shared/Bots/`）、同名普通目录、普通后台工作区/Agent、自由对话与 4 态 AI 多仓；测 Web 1440×900、390×844、缺失 `layout` 与非 Web 环境 | 执行 Bots/自由对话独立折叠、搜索临时展开点折叠并清空；测紧凑窄屏创建入口、单主菜单「归档会话」与「安全归档工作区」、关闭菜单焦点回落、行尾触控区几何与切回宽屏偏好 | 受管 Bots 放行取受管 title、同名普通目录不误认、普通后台不放宽；搜索态折叠禁用且清空恢复；自由对话保专属新建入口；缺失 `layout` 回落紧凑、非 Web 守卫 DOM；窄屏唯一创建入口、归档会话与安全归档工作区分别命中对应目标不串线、菜单关闭焦点回落触发源、行尾各按钮均 `>= 36×36px` 且彼此及与标题/徽标零重叠、切回宽屏恢复折叠偏好 | 跨端/侧栏单测 + Web 双视口真实浏览器 E2E | `SRC-06` |
| `AC-MRA002-12` / `REQ-04`, `NFR-02`, `NFR-03` | 批量挂仓事务（含合成凭据样本，核对同一 `workspaceId`/`txnId`），分别注入：A) 准备期（detached HEAD）仓 A worktree 已建、仓 B 未建时进程重启；B) 半克隆目录与有效克隆但注册失败；C1) 写宿主工作区元数据独立失败；C2) 宿主元数据已写但 `.multi-repo.json` 或 `AGENTS.md` 写失败；D) Phase 2 建分支后、`committed` 标记写失败（`DEC-OPT-A1`）；E1) 补偿清理某 worktree 失败或遇用户修改/归属未知对象；E2) 三权威副本任一恢复自身失败；F) `committed` 落盘后未广播/未建开发 Lead 前重启；G) **已复用仓或本地仓原 `origin` 含非白名单协议/内嵌凭据** | 触发重启恢复、重试补偿与实际 `fetch` 执行边拦截，并对全载体扫描合成凭据 | A/C1/C2) 严禁判 `ready`，**先同步恢复三权威副本至 `preTxnSnapshot` 并核验零引用后，准备期仅清理本次带所有权标记的 detached worktree（零分支残留）**，重水合回 `proposal_ready`；D) **建分支后、写 `committed` 失败（`branchRefStage === "created"`，或 `branchRefStage === "cas_attempting"` 且子进程退出后隔离 `show-ref` 非 `exit 1`）依 `DEC-OPT-A1` 一律保守冻结转 `rollback_incomplete`，保留 `refs/heads/<branch>` 与受影响 worktree（严禁先拆 worktree）并在面板展示保留分支名与人工处理提示**；B) 清半克隆临时目录、保留有效已克隆公共主仓目录；E1/E2) **首次补偿失败当下检查点**：核对 `batchAttachTxn.state === "rollback_incomplete"` 冻结阻断、未恢复副本与残余资源/保留分支清单，**且确认任何残留元数据引用或尚未清理的 worktree/分支在冻结期内绝不可被任何开发/挂仓/清理流程消费、含用户改动资源完整受保护（且对尚未还原副本的 worktree 不强行删除避免制造新悬空引用，且绝不自动删已发布 `refs/heads/<branch>`）**；**故障解除重试完成检查点（针对 `branchRefStage === "none"`、`cas_attempting` 退出后隔离 `show-ref exit 1` 确认无 ref 场景或人工处理完保留分支后）**：核对宿主元数据、`.multi-repo.json`、`AGENTS.md` 三权威副本与磁盘实际 worktree 均已同步还原至 `preTxnSnapshot` 且**零悬空 worktree 引用**，随后再重水合回 `proposal_ready`；F) 识别唯一权威 `committed` 补发广播切 `ready` 并幂等补建开发 Lead；G) `fetchRepoOrigin` 执行前拦截非法 `origin`（0 次 `git fetch` 调用）；全载体合成凭据 0 泄漏，合规 Git 命令均用参数数组且 `GIT_TERMINAL_PROMPT=0` | 服务端崩溃恢复与全载体脱敏单测（核对三副本、资源与 `txnId`） | `SRC-06(STD-01, STD-03)`, `SRC-08(DEC-OPT-A1)` |

## 8. Gate 1 与评审记录

- [x] 业务来源、范围、非目标、角色及权限已明确，并已落账用户 `2026-12-02 17:12` 拍板的 `D1-A / D2-A / D3-A` 客观 SDK 架构取舍。
- [x] UI 视觉方案已获用户对 3 张 `@2x` 高保真对比图的选型确认（`2026-12-02 16:47` 确认侧栏采用 **方案 C-1：行内紧凑徽标**，新建页与右侧面板三态设计 OK）。
- [x] 已闭环 Gate 1 R3 唯一遗留项 `STD-01`（`AC-MRA002-12` E1/E2 双检查点零悬空引用与冻结保护校验）及 `STD-05`（跨文档版本同步）。
- [x] 已闭环联合 Gate 1–3 CR R2 `G1-R2-01`（统一双层 Git 调用口径，修正 `AC-MRA002-04` 第 4 入口为脏持久化提案直调确认 RPC，并同步跨文档版本指针 `02 v1.3` / `03 v1.2` / `04 v1.1` / `README v1.5`）。
- [x] 已在 `v1.6` 仅就用户 `2026-12-02` 拍板的 2 项 Option A 范围裁决（`DEC-OPT-A1` 建分支后窗口保守冻结保留 `refs/heads/<branch>` + 面板提示；`DEC-OPT-A2` `R-05` 仅保留补正文与面板人工确认 2 条解除路径、MCP 重读自动解除移出本期）完成最小精准同步，未改动任何无关需求/AC/NFR。
- [ ] `v1.8` 待随 `03-tech-spec.md v1.9`、`README.md v1.12` 提交独立 CR 复核签核并锁定最终 SHA-256。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论与问题处置 | 双文档 SHA-256 指纹（外部 CR 快照核对） |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `led` | R1 `reviewer` (`32310e0c`, Codex 独立只读 CR) | 会话 `5ebe1cff` 确认方案 C 与 Q1–Q5 | `2026-12-02` | `BLOCKED`（P0: 0, P1: 9, P2: 3；`/tmp/opencode/mra002-gate1-prd-cr.md`） | `01-prd.md`: `07ae473a...`；`README.md`: `1b9f0ad8...` |
| `v1.1` | `led` | R2 `reviewer` (`7a67e923`, Codex 独立只读 CR) | — | `2026-12-02` | `BLOCKED`（P0: 0，部分关闭 9 P1 + 3 P2，新增 `NEW-01`；`/tmp/opencode/mra002-gate1-prd-cr-r2.md`） | `01-prd.md`: `1eab695b...`；`README.md`: `9bec1169...` |
| `v1.2` | `led` | R3 `reviewer` (`29ae3d65`, Codex 独立只读 CR) | — | `2026-12-02` | `BLOCKED`（关闭 8/13 含 `NEW-01`，余 5 项 + `R3-NEW-01`） | `01-prd.md`: `b28ebc40e6074b7ced44912c91214c6fff37738685829ab7794f7a9f91dcb16c`；`README.md`: `8677a4d920665c46f8de6811f67577d0a86d129c97f0b39bad43e542d2d95642` |
| `v1.3` | `led` | 联合 Gate 1–3 `reviewer` (`/tmp/opencode/mra002-gate1-2-cr.md`) | 用户 `2026-12-02 16:47` 确认方案 C-1 视觉选型 | `2026-12-02` | `BLOCKED`（R3 6 项关闭 5 项，仅余 `STD-01` E1/E2 双检查点尾项；发现 SDK 能力边界需用户拍板 `D1-A/D2-A/D3-A`） | `01-prd.md`: `66cd3376a4a6451e0dea51ef35a5c9ce51afed9496e876b57d51d3d36bbfacc6`；`README.md`: `98e13ad3af0a56c49ae5c7e4abfc5274239ee7dcac919a7fdf71b83b69fcc4d5` |
| `v1.4` | `led` / `fe` | 联合 Gate 1–3 CR R2 (`/tmp/opencode/mra002-gate1-3-cr-r2.md`) | 用户 `2026-12-02 17:12` 拍板 `D1-A / D2-A / D3-A` 架构取舍 | `2026-12-02` | `BLOCKED`（`STD-01`/`STD-05` 已关闭，仅余 `G1-R2-01` Git 调用双层口径与第 4 入口示例校准） | `01-prd.md`: `c35afa0502b15f5ea1a5cff725895d73b9ad358d7c9e0a7f4838f9b090e8f940`；`README.md`: `5145084454c977849c81117b53b01f77418c88ecedec4addd96cbd30a0edd350` |
| `v1.5` | `fe` / `led` | 联合 Gate 1–3 终审 CR (`/tmp/opencode/mra002-gate2-3-final-verdict.md`) | — | `2026-12-02` | `Gate 1 PASS`（`G1-R2-01` 关闭，SHA-256 `0275597c62a11c3dab3b0d70dda90916703ae71f90823baed87c8e0cfa30b3e5`） | `01-prd.md`: `0275597c62a11c3dab3b0d70dda90916703ae71f90823baed87c8e0cfa30b3e5` |
| `v1.6` | `fe` | 独立复核 (`/tmp/opencode/mra002-gate3-v17-verdict.md`) | 用户 `2026-12-02` 拍板 2 项 Option A 范围裁决（`DEC-OPT-A1` / `DEC-OPT-A2`） | `2026-12-02` | `BLOCKED`（指出 `L151–153` 状态图与 `L172`/`L229` 手动首仓未同步 `DEC-OPT-A1` 分支冻结，及 `L196` 需对齐面板补正文入口） | `01-prd.md`: `adb2fefacc94c5f178b77e484528f103e10efc6e85671141aa7db863aac6256b` |
| `v1.7` | `fe` | 独立复核 (`/tmp/opencode/mra002-gate3-v18-verdict.md`) | — | `2026-12-02` | `BLOCKED`（关闭 `L151–153`/`L172`/`L229`/`L196`，余 `L186` 手动首仓失败规则与 `L49`/`L235` 旧布尔分支标记替换） | 见 `/tmp/opencode/mra002-gate3-v18.md` |
| `v1.8` | `fe` | 待独立 CR 复核 | — | `2026-12-02` | `InReview`（已按 `/tmp/opencode/mra002-gate3-v18-verdict.md` 精确统一 `L49`/`L186` 手动首仓失败规则并将 `L49`/`L235` 遗留旧布尔分支标记全部替换为三态 `branchRefStage`，待独立 CR 复核） | 最新指纹与 diff 见 `/tmp/opencode/mra002-gate3-v19.md` & `/tmp/opencode/mra002-01-v17-to-v18.diff` |
