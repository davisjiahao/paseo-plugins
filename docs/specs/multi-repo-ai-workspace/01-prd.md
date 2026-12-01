# 01 · 产品需求文档：`paseo-multi-repo` 一键智能体生成多仓库工作区

> 先读 [使用与来源索引](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，现状影响证据、技术契约与测试设计将按 Gate 顺序分别进入 `02-impact-analysis.md`、`03-tech-spec.md` 与 `04-test-plan.md`。参考 S01（ISO/IEC/IEEE 29148:2018）作团队裁剪适配。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MRA-001` / 本地规划（无外部 Tracker） |
| 文档视角 / 归属服务 | 单仓单插件：`paseo-multi-repo`（Client UI + Plugin Server RPC/Subscription） |
| 文档 ID / 模板修订 | `DOC-MRA001-01` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.2` / 正文基线指纹 `df3ae589`（代码基线 `main@2872701` + 工作树 `MRW-001`/`MSG-001`） |
| 文档状态 | `Approved` |
| 作者 / 责任人 | `led`（主控） |
| 贡献人 / 各服务设计人 | `easy`（`fast-agy-hydrogen-medium` 现状摸底），后续 `02–04` 由 `fe`/`qa` 分工补齐 |
| 独立评审人 / led 核验人 | `reviewer-codex-astra`（`v1.0` 首审、`v1.1` 增量复审关闭 5/6 P1 与全部 Standards/P2；`v1.2` 按 CR 口径补齐 P1-3 唯一残余项，后续随 Gate 2–4 CR 一并定向复核）/ `led` |
| 更新日期 / 来源核查日期 | `2026-12-01` / `2026-11-30` |
| 关联文档与精确版本 | [README.md](README.md) `v1.2`；`02-impact-analysis.md`、`03-tech-spec.md`、`04-test-plan.md` 依序起草中 |
| 共享总纲 / 共享契约 | N/A（单插件需求，无跨仓共享契约） |
| 本服务切片 / 实际工作区 | `/Users/didi/paseo-plugins/paseo-multi-repo`（repo root `/Users/didi/paseo-plugins`，分支 `main`） |
| 适用 / 裁剪 | 全部核心章节适用；2.1 按本机/已授权 Paseo Host 单用户上下文裁剪（无多租户 RBAC） |
| Gate / 审批对应版本 | `Gate 1` / 已于 `2026-12-01 10:01` 获用户批准 `v1.2`（正文指纹 `df3ae589`） |

### 0.1 来源、假设与用户锁定决策

| 来源 ID | 来源链接 / 对话记录 | 可核实的业务事实 / 决策依据 | 关联 REQ/AC | 假设或待决 | 责任人 |
| --- | --- | --- | --- | --- | --- |
| `SRC-01` | 用户原始需求（`2026-11-30 22:24`） | 需要「输入一个需求，一键通过智能体自动生成多仓库工作区、拉服务仓库和分支」的能力 | `REQ-MRA001-01..08` | 无 | `led` |
| `SRC-02` | 只读现状摸底报告（`/tmp/opencode/multi-repo-ai-ws-recon.md`，`2026-11-30 22:29`） | 静态核查确认：`paseo-multi-repo` 服务端可调 `paseo.agents.create`（继承宿主 MCP 与 `agentProfiles`），支持 RPC/Subscription 推送；当前仅支持本地已存在 Git 仓，尚无 `git clone`、无服务级语义元数据、多仓创建仅支持统一 `branch-off`；当前工作树有 42 处 `MRW-001`/`MSG-001` 未提交改动 | `REQ-MRA001-01..08` | 宿主 MCP 实跑可用性与 `outputSchema` 兼容性在 02/03 实证 | `led` / `fe` |
| `SRC-03` | 用户第 1 轮确认（`2026-11-30 22:50`） | 锁定 **Q1**（自然语言 + 需求单号/链接混合输入，自动经宿主 MCP 拉取）、**Q2**（本地已有项目优先 + 缺失仓自动 `git clone` 并注册）、**Q3**（默认基于基线新建分支，明确指定则检出已有分支）、**Q4**（默认 AI 可编辑预览后确认，另提供免确认全自动开关）、**Q5**（建完自动切换工作区并新建 Lead 会话带需求上下文） | `REQ-MRA001-02..07` | 无 | 用户已确认 |
| `SRC-04` | 用户第 2 轮确认（`2026-11-30 23:26`） | 锁定 **Q6**（集成进 `CreateWorkspaceScreen` 双模式切换 + 侧边栏/Command Center 快捷入口）、**Q7**（三层知识融合：本地 Projects/RepoSets + 宿主 MCP + 设置页可选服务目录与引导词）、**Q8**（安全降级：免确认遇缺 URL/分支冲突/0 仓命中停预览页标红；单仓默认按 `MRW-001` 建单仓可一键切多仓；回滚不删已成功 clone 公共仓）、**Q9**（职责分离：后台只读 Planner Agent + 确定性服务端 Provisioner，设置可配规划与 Lead Profile）、**Q10**（持久化需求摘要到工作区 + 默认创建 Lead 并自动发首条消息，预览提供按次开关）、**Q11**（以含 `MRW-001`/`MSG-001` 当前工作树为设计基线） | `REQ-MRA001-01..08` | 进编码前再确认是否先提交或开独立 worktree 隔离 | 用户已确认 |
| `SRC-05` | 用户方案选型确认（`2026-12-01 02:05`） | 确认采用 **方案 A（后台只读 Planner Agent + 确定性服务端 Provisioner + Subscription 实时流）**，认同拟定默认值（`cloneBaseDir` 默认 `~/paseo-repos`、安全 URL 协议白名单、双轨 JSON 解析、多仓混合分支模式）并授权起草 `01-prd.md` | `REQ-MRA001-02..08` | 无 | 用户已确认 |
| `SRC-06` | 首轮独立 CR 报告（`/tmp/opencode/mra001-gate1-prd-cr.md`，`2026-12-01 02:13`） | 提出 6 项 P1（Planner 外部只读与 MCP 取证可验收、外链拉取失败判定口径、单/多仓上下文落点边界、回滚清理自建分支与重新水合、建区提交分界点后 Lead/投递失败不回滚、内嵌凭据 URL 拦截与上下文脱敏）及 Standards/P2 建议；`v1.1` 逐条闭环 | `REQ-MRA001-01..08` | 无（提交 `v1.1` 增量 CR 与用户最终确认） | `led` |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：在 `MRW-001` 优化后，开发者新建多仓库工作区仍需人工完成全部前置决策与环境准备：阅读需求单/文档 → 人工判断涉及哪些后端/前端服务仓库 → 对本地尚未拉取的仓库手工终端执行 `git clone` → 弹窗逐个注册为 Paseo Project → 逐仓勾选并确认每个服务是要基于基线新建开发分支还是检出已有分支 → 建完工作区后再手动新建 Lead 会话并重新粘贴需求背景。
- **业务问题**：跨多服务需求启动阶段（建区前）重复体力活多、上下文割裂，且新手或不熟悉服务拓扑时容易漏仓、拉错基线分支或因手工操作残留脏目录。
- **期望结果**：开发者只需在「AI 需求生成」模式下输入一段需求描述或粘贴需求单号/文档链接，一键触发智能体只读分析（自动复用宿主只读 MCP 与本地项目资产）生成可审可改的 `WorkspacePlan`，确认后（或勾选免确认全自动直建且无阻断与无外链拉取失败时）由确定性引擎自动完成缺失仓库 `git clone`、项目注册、`git fetch`、按仓新建/检出分支 worktree、写入需求上下文并切入新工作区自动拉起 Lead 会话。

| 目标 ID | 成功指标与计算口径 | 当前基线 / 来源 | 目标值 | 观察窗口与验证方式 | 关联 AC |
| --- | --- | --- | --- | --- | --- |
| `GOAL-01` | 从输入需求到进入带需求上下文的就绪工作区的人工交互步数（零阻断场景） | ≥6 步（查需求→手工 clone→注册→勾选多仓→配分支→建 Lead 粘需求） | 默认预览模式 **2 步**（输需求点生成 → 扫一眼点确认）；免确认模式 **1 步** | 单测状态机 + 浏览器 E2E 实操 | `AC-MRA001-01`, `AC-MRA001-04`, `AC-MRA001-05`, `AC-MRA001-09` |
| `GOAL-02` | 规划期与落盘期副作用隔离与失败清理完整性 | 无 AI 建区能力 | 规划失败/取消对业务仓/工作区/外部业务系统 **0** 写入且 **0** 侧边栏残留 Planner 会话；落盘失败 **100%** 清理本次新建工作区目录、worktree 与本次新建分支、**0** 误删已有或已克隆注册的公共仓库 | 服务端故障注入单测 + 隔离 Daemon E2E | `AC-MRA001-02`, `AC-MRA001-08` |
| `GOAL-03` | 免确认全自动模式遇不确定/冲突/外链拉取失败项时的防误操作拦截率 | N/A（新能力） | 缺 Git URL、0 仓命中、分支冲突、非法/含凭据 URL 或任意外链/单号拉取失败时 **100%** 自动降级停在预览页标红/高亮提示 | 服务端预检单测 + 浏览器 E2E | `AC-MRA001-05` |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含 | 兼容与演进约束 | 关联 REQ |
| --- | --- | --- | --- | --- |
| 入口与双模式向导 | `CreateWorkspaceScreen` 顶部「AI 需求生成 / 手动选择」切换；侧边栏与 Command Center 直达 AI 模式快捷入口 | 改造聊天输入框斜杠命令；重做侧边栏整体视觉布局 | 100% 兼容既有手动模式（含 `MRW-001` 单/多仓自动推导、单仓 3 模式、`AddProjectModal`、`params.setId`/`params.mode`） | `REQ-MRA001-01` |
| 智能体需求解析与规划 | 后台只读 `PlannerAgent`（复用宿主只读 MCP 与 `agentProfiles`）、轻量本地仓库索引注入、流式进度推送与中途取消、双轨结构化 `WorkspacePlan` 解析与 1 次自动修复重试、结束自动归档 | 在插件内硬编码望岳/Cooper/GitLab/GitHub HTTP 客户端与独立登录态；基于历史建区行为训练推荐模型 | 未配置可选目录/引导词时零配置可用；支持多 Provider/Model 容错解析 | `REQ-MRA001-02` |
| 本地水合、预览与安全降级 | 候选仓四态归类（`registered` / `local_unregistered` / `remote_clone` / `unresolved`）、分支与 worktree 占用预检、可视化全字段微调、单仓默认按 `MRW-001` 且支持一键切多仓、免确认直建遇阻断或外链拉取失败自动降级 | 自动在远端 Git 平台创建空仓库（`git init` + create repo）、自动建 PR/MR | 遵循 `MRW-001` 单仓体验约定与安全命名校验（`SafeSlugSchema`） | `REQ-MRA001-03`, `REQ-MRA001-04` |
| 缺失仓 Clone、混合分支建区与回滚 | 安全远端协议 `git clone` 到 `cloneBaseDir` 并自动注册 Paseo Project、同源目录复用与异源目录短哈希避冲突、逐仓 `git fetch`、多仓支持按仓混合 `branch-off`/`checkout-branch`、到达提交分界点前失败/取消逆序回滚本次新建工作区/worktree/本次自建本地分支（保留公共克隆仓） | 在插件设置中存储明文 Git 密码/Token；删除用户已有的本地仓库或未提交代码；`git fetch` 静默离线跳过 | 向下兼容既有 `createWorkspaceRpc` 参数（未传单仓 `branchMode` 时保持默认 `branch-off`） | `REQ-MRA001-05`, `REQ-MRA001-06` |
| 工作区落盘上下文与 Lead 启动 | 脱敏后的 `RequirementContext` 按单/多仓边界分别持久化（多仓落工作区元数据 + `.multi-repo.json` + 聚合根 `AGENTS.md`；单仓仅落 `workspace.metadata.requirementContext`，不篡改业务仓受追踪文件）、自动切换新工作区、默认按配置 Profile 创建 Lead 会话（对齐 `MSG-001` 分组标签）并发送首条消息（预览可关） | 自动为每个子仓并行拉起子仓 Agent 会话；运行期动态 `detachRepo` UI | 对齐 `MSG-001` 会话分组标签与 `agent-bridge.ts` 既有元数据约定 | `REQ-MRA001-07` |
| 插件设置页增强 | `RepoSetsScreen` 新增可选「AI 工作区规划设置」：`cloneBaseDir`、`localScanDirs`、`plannerProfileId`、`leadProfileId`、`serviceCatalog`、`plannerInstructions` | 强制要求用户先维护服务目录才能使用 AI 建区；跨主机同步个人设置 | 旧版 `pluginSettings` JSON 缺失新增字段时按默认值无损兼容 | `REQ-MRA001-08` |

## 2. 用户、角色、权限与术语

### 2.1 角色及权限边界

本插件运行于用户已授权连接的 Paseo Daemon 主机上下文（本地或受信任远程 Host，单用户单主机模型，无多租户 RBAC）：
- **开发者（唯一主角色）**：
  - 允许在当前选中 Host 发起需求规划、预览编辑、触发确定性建区（含 `git clone` / `git fetch` / `git worktree` / `registerProject`）与修改 Host 级插件设置。
  - 允许 `PlannerAgent` 继承该 Host 当前用户的已授权 MCP 工具与只读本地仓库探测能力，但**仅限只读取证**。
  - **禁止行为**：
    - `PlannerAgent` 严格禁止写入或修改任何**业务代码仓、工作区目录、插件设置**，以及通过 MCP 写工具修改**外部业务系统**（如修改需求单、发表评论、创建/更新文档或工单）；允许 Paseo 宿主自身记录与归档临时规划会话的内部生命周期状态；
    - 远端 `git clone` 禁止执行非白名单协议（如 `file://`、`ext::`）、`-` 开头参数注入 URL，以及**在 HTTPS/SSH URL 中内嵌用户名/口令/Token 凭据**；
    - 事务回滚禁止删除用户原有本地仓库、用户既有本地分支或本次已成功克隆的公共主仓库目录。
- **主机凭据与权限失效**：
  - 远端 `git clone` / `git fetch` 复用目标主机既有 SSH Key / Git Credential Helper；强制设置 `GIT_TERMINAL_PROMPT=0`，遇鉴权失败、仓库无权限或网络不可达立即返回明确可读错误提示（不暴露凭据、不无限挂起等待密码输入）。

### 2.2 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 / 约束 | 权威归属 |
| --- | --- | --- | --- |
| 规划智能体 | `PlannerAgent` | 插件服务端按配置 Profile 拉起的隐藏后台只读 Paseo Agent，负责解析混合需求、调用宿主只读 MCP 取证、匹配候选服务与分支并输出 `WorkspacePlan`；结束后自动归档，不在侧边栏会话列表持久化展示 | `paseo-multi-repo` |
| 工作区规划方案 | `WorkspacePlan` | 由 `PlannerAgent` 产出并经服务端水合预检后的结构化建区提案，包含：`requirementSummary`（脱敏需求摘要）、`externalRefs[]`（识别出的外部单号/链接及其拉取状态 `fetched` / `failed`）、`title`、`slug`、`workspaceKind`（`single` / `multi`）、`repos[]`（候选仓列表，含来源类型、分支策略、推荐理由与阻断标记）、`warnings[]` | `paseo-multi-repo` |
| 候选仓来源类型 | `RepoSourceKind` | 枚举 4 态：`registered`（已注册 Paseo Project）、`local_unregistered`（本地扫描目录发现或已克隆但未注册的本地 Git 仓）、`remote_clone`（本地不存在但已解析合法无内嵌凭据远端 `gitUrl`，落盘前需克隆并注册）、`unresolved`（识别出服务名但本地不存在且缺少合法 `gitUrl`，属于阻断项需用户补齐或移除） | `paseo-multi-repo` |
| 单仓分支策略 | `RepoBranchMode` | 枚举 2 态：`branch-off`（基于 `baseBranch` 新建目标分支 `branch`）、`checkout-branch`（检出指定本地/远端已有分支 `branch`）；在多仓工作区中各子仓可独立配置、支持同工作区混合模式 | `paseo-multi-repo` |
| 规划任务 / 建区任务 | `PlanJob` / `ProvisionJob` | 服务端两段式异步可观测任务：`PlanJob` 负责只读分析与水合预检；`ProvisionJob` 负责确定性克隆、注册、fetch、建 worktree/工作区与可选启动 Lead；两者均支持实时进度流与中途取消 | `paseo-multi-repo` |
| 建区提交分界点 | `ProvisionCommitPoint` | `ProvisionJob` 内的不可回滚边界：当 Paseo 工作区（`single` 或 `multi`）及 `RequirementContext` 均已成功持久化后即越过分界点。分界点**之前**失败或取消触发事务回滚；分界点**之后**（创建 Lead 会话或投递首条需求消息）发生失败或取消一律**保留已就绪工作区**，仅按实际状态告警 | `paseo-multi-repo` |
| 服务目录补充项 | `ServiceCatalogEntry` | 设置页可选维护的服务语义记录：`alias`、`name`、`description`（职责说明）、`gitUrl?`（无内嵌凭据）、`defaultBaseBranch?`、`localPath?`，用于消除「业务名 ≠ 仓库名」冷启动歧义 | `paseo-multi-repo` |
| 需求上下文快照 | `RequirementContext` | 经敏感信息脱敏后持久化到工作区的需求记录，含原始用户输入（脱敏）、AI 提取的需求摘要、外部引用清单、各仓入选理由与分支策略；**落点按工作区形态严格区分**：`multi`（含 ≥2 仓或手切多仓的 1 仓）存于 `workspace.metadata.multiRepo.requirementContext` + `<rootDir>/.multi-repo.json` + 非 Git 聚合根受管 `<rootDir>/AGENTS.md`（不动业务子仓文件）；`single` 仅存于 Paseo 原生 `workspace.metadata.requirementContext`（严禁修改或新增业务仓内受 Git 追踪的 `AGENTS.md` 或 `.multi-repo.json`） | `paseo-multi-repo` |

## 3. 业务旅程与可观察状态

```mermaid
flowchart LR
    U["开发者进入新建工作区: AI 需求生成模式"] --> IN["输入需求文本/单号/链接 + 可选配置"]
    IN --> PLAN["PlannerAgent 后台只读分析 + 宿主只读 MCP 取证"]
    PLAN --> HYD["服务端确定性水合与冲突/缺失预检"]
    HYD --> GATE{"免确认且 0 阻断且 0 外链失败且 >=1 仓?"}
    GATE -->|否或默认| PREV["可编辑 WorkspacePlan 预览: 增删仓/改分支/补 URL/切单多仓"]
    PREV -->|一键确认创建| PROV["ProvisionJob 分界点前: clone->注册->fetch->worktree->建区与落盘上下文"]
    GATE -->|是| PROV
    PROV -->|分界点前失败或取消| RB["逆序回滚新建工作区/worktree/本次自建分支: 保留已 clone 公共仓, 重新水合回预览"]
    PROV -->|到达分界点| LEAD["切换新工作区 + 可选创建 Lead 并投递首条消息"]
    LEAD -->|Lead或投递失败/取消| WARN["保留工作区与上下文, 展示实际会话与投递状态告警"]
```

| 旅程步骤 | 触发条件 | 输入与可见内容 | 系统业务动作 / 用户反馈 | 中断、重入或撤销规则 | REQ/AC |
| --- | --- | --- | --- | --- | --- |
| 1. 进入 AI 建区 | 点侧边栏「AI 建区」快捷入口、Command Center 或在新建页切至「AI 需求生成」Tab | 需求输入框、免确认开关（默认关）、折叠可选覆写（规划 Profile、Lead Profile、目标主机） | 记住用户当前页面模式，可无损切到「手动选择」 | 切换 Tab 保留已输入需求草稿（页面关闭后重置） | `REQ-MRA001-01` / `AC-MRA001-01` |
| 2. 智能规划与进度观测 | 点击「智能生成方案」（或开启免确认点「一键生成工作区」） | 实时阶段流（如「正在读取需求」「正在查询只读 MCP」「正在匹配仓库与预检分支」）+「取消」按钮 | 服务端启动隐藏只读 `PlannerAgent`，流式推送状态，完成后执行本地水合预检并归档 Planner | 点击「取消」立即中止规划并归档 Planner，保留原始需求输入可直接重试 | `REQ-MRA001-02`, `REQ-MRA001-03` / `AC-MRA001-02`, `AC-MRA001-03` |
| 3. 方案预览与微调 | 默认模式规划完成；或免确认模式遇阻断项/外链拉取失败自动降级 | 需求摘要卡片、外链拉取状态提示、工作区标题/Slug、单/多仓切换、逐仓卡片（勾选、来源标签、推荐理由、分支模式与分支名、URL 补填框、阻断标红）、Lead 启动勾选与 Profile | 每次编辑分支/URL/增删仓实时重算阻断状态；阻断清空后「确认创建」立即亮起 | 支持「重新规划」回到输入区改词重跑，不丢失已填需求 | `REQ-MRA001-04` / `AC-MRA001-04`, `AC-MRA001-05` |
| 4. 确定性落盘（分界点前） | 点击「确认创建」或免确认直建通过全部预检 | 逐阶段/逐仓进度条（clone → 注册 → fetch → worktree → 建区与写上下文）+「取消」按钮 | 按确定性流水线执行 Git、Project 注册与 Paseo 工作区写入，落盘脱敏 `RequirementContext` | 分界点前失败或取消时逆序回滚本次新建工作区目录、worktree 与**本次新创建的本地分支**，保留已成功 clone 的公共仓库目录，**对原方案重新水合后**返回预览页并展示精确报错 | `REQ-MRA001-05`, `REQ-MRA001-06` / `AC-MRA001-06`, `AC-MRA001-07`, `AC-MRA001-08` |
| 5. 进入新工作区与 Lead（分界点后） | 越过 `ProvisionCommitPoint`（工作区与 `RequirementContext` 持久化完成） | 自动跳转至新工作区视图；若启用自动启动 Lead，展示已创建并开始首轮处理的 Lead 会话 | 切换激活工作区，对齐 `MSG-001` 标签创建 Lead 并投递首条带脱敏需求上下文的 Prompt | 分界点后取消或 Lead 创建/首条消息投递失败均**不回滚**工作区；清晰区分「未创建 Lead」与「Lead 已创建但首条消息未送达」，绝不重复创建第二个 Lead | `REQ-MRA001-07` / `AC-MRA001-09`, `AC-MRA001-10` |

### 3.1 UI 交互状态机

适用性：适用于 `CreateWorkspaceScreen` 内「AI 需求生成」模式主流程。

```mermaid
stateDiagram-v2
    state "输入就绪" as InputReady
    state "智能规划中 (PlanJob)" as Planning
    state "预览可编辑 (0阻断)" as PreviewReady
    state "预览待修正 (含阻断标红)" as PreviewBlocked
    state "确定性落盘中 (ProvisionJob)" as Provisioning
    state "已建区并切换" as Done
    [*] --> InputReady
    InputReady --> Planning: 提交需求
    Planning --> InputReady: 用户取消或规划失败(保留输入)
    Planning --> PreviewReady: 默认模式0阻断 / 免确认仅含非阻断外链失败降级
    Planning --> PreviewBlocked: 存在任一阻断项(含0仓/缺URL/分支冲突)
    Planning --> Provisioning: 开启免确认且0阻断且0外链失败且>=1仓
    PreviewBlocked --> PreviewReady: 补齐URL/改分支/移除阻断仓
    PreviewReady --> PreviewBlocked: 编辑引入冲突或清空仓库
    PreviewReady --> Planning: 修改需求重新规划
    PreviewBlocked --> Planning: 修改需求重新规划
    PreviewReady --> Provisioning: 点击确认创建
    Provisioning --> Done: 越过提交分界点(含Lead成功或分界点后告警)
    Provisioning --> PreviewReady: 分界点前失败/取消回滚并重新水合后0阻断
    Provisioning --> PreviewBlocked: 分界点前失败/取消回滚并重新水合后存在阻断
```

### 3.2 后台任务生命周期状态（`PlanJob` / `ProvisionJob`）

```mermaid
stateDiagram-v2
    state "排队中" as Queued
    state "运行中" as Running
    state "成功完成" as Succeeded
    state "已取消" as Cancelled
    state "已失败" as Failed
    [*] --> Queued
    Queued --> Running: 启动执行
    Running --> Succeeded: 产出有效结果(或越过提交分界点)
    Running --> Cancelled: 用户主动取消(仅分界点前可取消建区)
    Running --> Failed: 超时/校验/Git/Agent 不可恢复错误
```

| 状态迁移 | 允许条件 | 禁止迁移 | 并发与重复操作规则 | 清理与恢复口径 | AC |
| --- | --- | --- | --- | --- | --- |
| `Running -> Cancelled` | 仅用户主动点击取消（`ProvisionJob` 仅在到达 `ProvisionCommitPoint` 前触发回滚取消；越过分界点后工作区已完成，仅中止未完成的首条消息投递） | 终态后再次取消；硬超时不得记为 `Cancelled` | 同一前端实例发起新规划前必须先取消或等待旧 `PlanJob` 结束；防双击重复提交 | `PlanJob` 必在 `finally` 归档临时 `PlannerAgent`；`ProvisionJob` 分界点前取消触发逆序回滚并重新水合 | `AC-MRA001-02`, `AC-MRA001-08`, `AC-MRA001-10` |
| `Running -> Failed` | 规划硬超时、输出不可解析、Git `clone`/`fetch`/`worktree` 失败或分界点前工作区创建失败 | 忽略错误继续写后续阶段 | 失败后对原方案重新水合，按最新真实状态回落 `PreviewReady` 或 `PreviewBlocked` | 分界点前失败必清理新建目录、worktree 与本次自建本地分支，保留已克隆公共仓目录 | `AC-MRA001-02`, `AC-MRA001-08` |

## 4. 功能需求与业务规则

### 4.1 需求条目

| REQ ID | 用户与业务场景 | 必须满足的业务行为 | 优先级 | 约束 / 不做事项 | 来源 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-MRA001-01` | 开发者从侧边栏、Command Center 或新建工作区页发起 AI 建区 | 在 `CreateWorkspaceScreen` 顶部提供「AI 需求生成 / 手动选择」双模式切换；在侧边栏与 Command Center 提供一键直达 AI 模式的入口；保留手动模式与旧路由参数 100% 兼容 | P0 | 不改变侧边栏整体视觉布局 | `SRC-04` (Q6) | `AC-MRA001-01` |
| `REQ-MRA001-02` | 开发者输入文本、需求单号或文档链接触发智能规划 | 服务端拉起隐藏后台只读 `PlannerAgent`（复用宿主已授权只读 MCP 与选中 Profile），注入有界轻量本地仓库索引（Projects、RepositorySets、可选本地扫描目录、可选 `serviceCatalog` 与 `plannerInstructions`），流式推送规划进度，支持取消，双轨解析 `WorkspacePlan`（失败最多 1 次自动结构修复），结束后自动归档 `PlannerAgent` | P0 | `PlannerAgent` 严禁写入业务仓、工作区、插件设置或调用外部业务系统 MCP 写工具；不把仓库源码树塞进首轮 Prompt | `SRC-03` (Q1), `SRC-04` (Q7, Q9), `SRC-05`, `SRC-06` | `AC-MRA001-02` |
| `REQ-MRA001-03` | 规划完成后校验本地真实资产与分支合法性 | 服务端确定性水合 `WorkspacePlan`：归类每仓 `RepoSourceKind`（`registered` / `local_unregistered` / `remote_clone` / `unresolved`），校验安全无凭据 Git URL、目标主机本地/远端分支存在性与 worktree 占用冲突、alias 非空与唯一性及 `SafeSlugSchema` 合法性，产出精确的逐仓与全局阻断项清单 | P0 | 不信任 LLM 返回的本地路径或分支存在性断言，一律以服务端实测核验为准 | `SRC-03` (Q2, Q3), `SRC-04` (Q8, Q9), `SRC-06` | `AC-MRA001-03` |
| `REQ-MRA001-04` | 开发者审核/微调方案或启用免确认一键直建 | 默认展示可编辑 `WorkspacePlan`（需求摘要、外链拉取状态、标题/Slug、单/多仓切换、勾选增删仓、按仓分支模式与分支名、URL 补填、来源与理由标签、Lead 启动勾选与 Profile）；勾选「免确认全自动直建」时仅当 0 阻断、0 外链拉取失败且命中 ≥1 仓才自动落盘，否则自动降级停在预览页标红/高亮 | P0 | 免确认模式严禁静默跳过缺失仓、忽略外链拉取失败或覆盖已有分支 | `SRC-03` (Q4), `SRC-04` (Q8), `SRC-06` | `AC-MRA001-04`, `AC-MRA001-05` |
| `REQ-MRA001-05` | 方案包含本地未拉取或未注册的服务仓库 | 确定性引擎在落盘前对 `remote_clone` 仓库校验安全无凭据协议白名单，执行 `git clone` 到 `cloneBaseDir/<repoDir>`（同源已存在目录复用；异源已存在目录自动追加 `<repo>-<shortHash6>` 避冲突绝不覆盖），完成后自动注册为目标主机 Paseo Project；对 `local_unregistered` 直接注册；流式推送逐仓克隆/注册进度 | P0 | 禁止 `file://`、`ext::`、`-` 开头参数注入与内嵌凭据 URL；不存储明文凭据 | `SRC-03` (Q2), `SRC-04` (Q8), `SRC-05`, `SRC-06` | `AC-MRA001-06` |
| `REQ-MRA001-06` | 确定性执行混合分支多仓/单仓建区与分界点前回滚 | 落盘前对选中仓库统一执行 `git fetch`（任一仓 fetch 失败即终止并回滚）；支持多仓按单仓混合 `branch-off` 与 `checkout-branch`；仅命中 1 仓且未切多仓时按 `MRW-001` 建原生单仓工作区；按单/多仓边界分别持久化 `RequirementContext`；`ProvisionCommitPoint` 前任一步失败或取消，逆序清理本次新建工作区目录、worktree 与**本次自建本地分支**（严禁删除已有分支与已克隆公共仓目录），并重新水合回预览页 | P0 | 兼容既有 `createWorkspaceRpc` 调用方；单仓绝不污染业务仓受 Git 追踪的 `AGENTS.md`/`.multi-repo.json` | `SRC-03` (Q3), `SRC-04` (Q8, Q9), `SRC-05`, `SRC-06` | `AC-MRA001-07`, `AC-MRA001-08` |
| `REQ-MRA001-07` | 越过提交分界点后进入工作区并启动主控研发 | 到达 `ProvisionCommitPoint` 后自动切换至新建工作区；默认按配置/覆写的 Lead Profile 自动创建主控 Lead 会话（对齐 `MSG-001` 标签归属主控区）并投递含脱敏 `RequirementContext` 的首条需求消息（预览提供按次开关可关闭自动启动，关闭时工作区仍保留可读取的需求上下文）；分界点后取消或 Lead 创建/首条消息投递失败均**不回滚**工作区且不重复创建第二个 Lead | P0 | 不自动为子仓批量拉起子会话 | `SRC-03` (Q5), `SRC-04` (Q10), `SRC-06` | `AC-MRA001-09`, `AC-MRA001-10` |
| `REQ-MRA001-08` | 开发者在插件设置页可选配置 AI 规划参数与服务目录 | 在设置页新增可选「AI 工作区规划」配置区：`cloneBaseDir`（默认 `~/paseo-repos`）、`localScanDirs`、`plannerProfileId`、`leadProfileId`、`serviceCatalog[]`、`plannerInstructions`；全部可选且向下兼容旧配置 | P1 | 不强制预配置；保存时校验 `serviceCatalog[].gitUrl` 禁止内嵌凭据 | `SRC-04` (Q7, Q9), `SRC-06` | `AC-MRA001-11` |

### 4.2 字段与组合决策规则

| 规则 ID / REQ | 字段 / 概念 | 必填与默认值 | 合法域与边界 | 空 / 缺失 / 重复处理 | 违反时业务结果 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `R-01` / `REQ-MRA001-02` | `requirementText`（需求输入） | 触发规划必填 | `trim()` 后长度 `1..20000` 字符（含边界 `20000` 放行、`20001` 阻断） | 纯空白禁止提交；超长阻断提示精简或改贴链接 | 提交按钮禁用或行内错误提示，不发起 `PlanJob` | `AC-MRA001-01` |
| `R-02` / `REQ-MRA001-05` | `gitUrl`（远端克隆地址） | `sourceKind = remote_clone` 时必填；`serviceCatalog[].gitUrl` 可选 | 仅允许无内嵌口令/Token 的 `https://<host>/<path>`、`ssh://[git@]<host>/<path>`、`git@<host>:<path>`（不含空白/换行/控制字符，禁止 `-` 开头、禁止 `file://` 与 `ext::`、禁止 HTTPS URL 携带 `userinfo@`、禁止 SSH URL 携带 `:password@`） | 缺失时归类为 `unresolved` 阻断；非法协议或含内嵌凭据直接标红阻断并提示移除凭据 | 预览页/设置页标红禁止确认或保存；免确认模式自动降级 | `AC-MRA001-03`, `AC-MRA001-06`, `AC-MRA001-11` |
| `R-03` / `REQ-MRA001-06` | `branchMode` / `baseBranch` / `branch` | 默认 `branch-off`；`baseBranch` 默认仓 `defaultBranch`；`branch` 由 AI 生成或按 `MRW-001` 兜底 `feat/ws-MMDD-xxxx` | 遵循 `git check-ref-format` 合法分支名。`branch-off` 要求 `baseBranch` 存在于本地或 `origin/<baseBranch>` 且目标 `branch` 在本地与 `origin/<branch>` 均不存在、未被 worktree 占用；`checkout-branch` 要求目标 `branch` 存在于本地或 `origin/<branch>` 且未被其他 worktree 占用 | 基线不存在、目标新分支已在本地或远端存在、或分支已被其他 worktree 占用均标红阻断（远端已有同名分支时提示切换为 `checkout-branch` 或改名） | 预览页标红并给出明确修正引导；免确认自动降级 | `AC-MRA001-03`, `AC-MRA001-05`, `AC-MRA001-07` |
| `R-04` / `REQ-MRA001-04` | `workspaceKind` & `alias` | 仅 1 仓被选中时默认 `single`；≥2 仓固定 `multi`；`multi` 下每仓 `alias` 非空且唯一（遵循 `SafeSlugSchema`） | `workspaceKind ∈ {single, multi}` | 0 仓选中阻断；`multi` 下存在空 `alias` 或重名 `alias` 标红阻断；仅 1 仓时允许预览页手动切 `multi` | 1 仓 `single` 走原生单仓（`RequirementContext` 写 `workspace.metadata`），`multi` 走多仓聚合根 | `AC-MRA001-03`, `AC-MRA001-04`, `AC-MRA001-07`, `AC-MRA001-09` |
| `R-05` / `REQ-MRA001-05`, `REQ-MRA001-08` | `cloneBaseDir`（默认克隆目录） | 可选，默认 `~/paseo-repos` | 展开 `~` 后为合法绝对目录路径，非文件节点 | 目录不存在时落盘前自动 `mkdir -p`；目标子目录 `<cloneBaseDir>/<repoName>` 已存在时规范化比对 `remote.origin.url`：**同源则直接复用并注册；异源则自动改用 `<repoName>-<shortHash6>`（绝不覆盖异源目录）** | 路径指向已有普通文件时明确报错阻断 | `AC-MRA001-06`, `AC-MRA001-11` |
| `R-06` / `REQ-MRA001-02`, `REQ-MRA001-08` | `plannerProfileId` / `leadProfileId` | 可选，默认取设置值；未配时取宿主 `agentProfiles` 推荐项或宿主默认 Provider | 必须解析到当前 Host 已启用可用 Provider | 所选 Profile 已被删除或指向已禁用 Provider 时，返回显式降级提示并回退到宿主默认可用 Provider；若宿主 0 可用 Provider，明确拒绝不发起 `PlanJob` | 0 可用 Provider 时给明确提示引导配置 | `AC-MRA001-02`, `AC-MRA001-11` |

**组合决策表（规划与外链拉取结果流转）**：

| 决策行 | 输入形态与外链拉取结果 | 有效候选仓数与阻断项 | `autoCreate`（免确认） | 系统动作与解除条件 | 禁止结果 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `D-01` | 无外链，或全部外链/单号 `fetched` | ≥1 仓且 0 阻断 | `false`（默认） | 进入 `PreviewReady`，等待用户审核后一键确认 | 不得未确认执行 Git 写操作 | `AC-MRA001-04` |
| `D-02` | 无外链，或全部外链/单号 `fetched` | ≥1 仓且 0 阻断 | `true` | 跳过人工暂停，直接启动 `ProvisionJob` 并切入新工作区与 Lead | 不得卡死等待点击 | `AC-MRA001-05`, `AC-MRA001-09` |
| `D-03` | 仅含外链/单号（无实质需求正文）且外链拉取失败，**或**存在任一阻断项（0 仓命中 / 缺 URL / 非法或含凭据 URL / 分支或别名冲突） | 任意 | `false` 或 `true` | 强制进入 `PreviewBlocked`（免确认自动降级）；仅外链失败导致无法确定需求时，需用户**补充需求正文重新规划**或在预览页**手动勾选/补齐至少 1 个无阻断仓库**方可解除阻断 | **严禁**免确认放行、静默跳过仓或覆盖分支 | `AC-MRA001-04`, `AC-MRA001-05` |
| `D-04` | 用户已输入足够需求正文并命中 ≥1 个无阻断候选仓，但附带的某个额外外链拉取失败（`externalRefs` 含 `failed`） | ≥1 仓且 0 仓级阻断 | `false` 或 `true` | **统一进入 `PreviewReady` 并顶部高亮告警**（免确认模式视为未确认外部引用而**自动降级暂停**）；用户核对已命中仓库后可直接一键确认创建，或补全信息重新规划 | 免确认模式**严禁**在存在拉取失败外链时跳过人工确认直接执行 Git 写入 | `AC-MRA001-05` |

## 5. 异常与恢复口径

| 场景 / REQ | 触发条件 | 结果确定性 | 用户反馈与可见状态 | 保留、重试与补救规则 | 审计 / 安全要求 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| 规划硬超时 / 非法 JSON（`REQ-MRA001-02`） | `PlannerAgent` 超过规划超时阈值（终态 `Failed`），或输出经 1 次结构修复仍未通过 Schema 校验 | 明确失败（无业务仓/工作区/外部系统写副作用） | 顶部错误条区分「规划超时」与「输出格式异常」，提供「重试规划」与「切到手动选择」 | 100% 保留用户输入；服务端 `finally` 必归档临时 `PlannerAgent` | 日志脱敏，不泄露敏感凭据 | `AC-MRA001-02` |
| 规划主动取消（`REQ-MRA001-02`） | 用户点击取消 `PlanJob`（终态 `Cancelled`） | 明确已取消（无业务写入） | 回到 `InputReady` 并提示「已取消规划」 | 100% 保留用户输入；必归档 `PlannerAgent` | 0 侧边栏残留会话 | `AC-MRA001-02` |
| 外部 MCP 拉取失败（`REQ-MRA001-02`, `REQ-MRA001-04`） | 对应 MCP 未配置、登录态过期或返回错误 | 明确降级（按决策表 `D-03`/`D-04` 确定性流转） | `externalRefs` 逐条标出失败引用与脱敏原因；免确认自动降级至预览页 | 仅外链输入可补正文重跑或手选仓解除阻断；有正文且无仓级阻断可在预览页核对后直接确认 | 不暴露 MCP Cookie/Token | `AC-MRA001-02`, `AC-MRA001-05` |
| 远端 `git clone` 失败或克隆成功但注册失败（`REQ-MRA001-05`） | 鉴权失败/仓不存在/网络超时（`GIT_TERMINAL_PROMPT=0`）；或 clone 成功但 `registerProject` 失败 | 明确失败 | 指向具体仓库与脱敏错误；退回重新水合后的预览页 | clone 失败清理该仓半成品临时目录；clone 已成功但注册失败保留有效克隆目录，重新水合自动识别为 `local_unregistered`，重试直接完成注册不重复下载 | 拒绝内嵌凭据 URL；日志脱敏 | `AC-MRA001-06`, `AC-MRA001-08` |
| 任意仓 `git fetch` 失败（`REQ-MRA001-06`） | 选中仓库网络不可达、远端鉴权失效或无 `origin` 远端（需拉远端时） | 明确失败（分界点前终止并回滚） | 明确提示具体失败仓库及 `git fetch` 脱敏错误，退回重新水合后的预览页 | 统一触发分界点前回滚（不做隐式离线跳过），保留预览配置与已克隆公共仓供网络恢复后一键重试 | 不伪装已同步最新远端 | `AC-MRA001-07`, `AC-MRA001-08` |
| 分界点前 worktree 失败或用户取消（`REQ-MRA001-06`） | 第 K 仓 `git worktree add` 失败、分支并发冲突或用户在 `ProvisionCommitPoint` 前取消 | 明确失败 / 已取消 | 明确提示失败/取消阶段与回滚结果（「已清理新建工作区、worktree 与本次新建分支，保留已克隆公共仓库」） | 逆序移除本次已建 worktree、`rootDir`，并删除**本次新建的本地分支**（严禁删除既有分支与 `checkout-branch` 分支，保留已 clone 公共仓）；**重新水合原方案**后落入 `PreviewReady`（可直接原样重试）或 `PreviewBlocked`（若存在并发外部冲突） | 严禁删除用户既有仓库、既有分支或未提交修改 | `AC-MRA001-08` |
| 分界点后取消或 Lead/首条消息失败（`REQ-MRA001-07`） | 已越过 `ProvisionCommitPoint`（工作区与 `RequirementContext` 持久化完成），后续发生：① 创建 Lead 会话抛错；② Lead 已创建但首条消息投递失败或用户取消 | 工作区已成功就绪；Lead/首条消息按实际状态呈现 | 仍自动切换至新工作区，展示精确非阻断告警：①「工作区已就绪，Lead 会话创建失败，请手动新建会话」；②「工作区与 Lead 会话已就绪，首条需求消息未送达，可重试发送或手动开始」 | **绝不回滚**已就绪工作区，且场景 ② **绝不重复创建第二个 Lead 会话**；工作区持久化 `RequirementContext` 保持可读取 | 明确区分工作区终态、Lead 会话终态与首条消息投递终态 | `AC-MRA001-10` |
| 无可用 Provider 或 Daemon 断连（`REQ-MRA001-02`, `REQ-MRA001-08`） | 宿主 0 可用 Provider；或落盘期间客户端与 Daemon 断连 | 无 Provider 明确拒绝；断连时结果未知 | 无 Provider 引导配置；断连提示「连接已断开，请刷新侧边栏核实工作区是否已创建」 | 断连恢复后先核工作区列表，不自动盲目重提 | 不静默重试产生双份工作区 | `AC-MRA001-02`, `AC-MRA001-08` |

## 6. 可量化非功能需求

| REQ ID / 类别 | 场景与负载 | 指标 / 定义 | 目标与容差 | 测量环境与方法 | 来源 / 约束 | AC |
| --- | --- | --- | --- | --- | --- | --- |
| `REQ-MRA001-NFR1` / 响应可观测性 | 分别发起 `PlanJob` 规划与 `ProvisionJob` 落盘 | 从点击按钮到前端收到**首条**进度订阅事件耗时；本地水合预检（≤10 个本地仓）耗时 | `PlanJob` 与 `ProvisionJob` 首条进度事件均 `≤ 1s`；本地水合预检 `≤ 3s`（不含网络 clone/LLM 推理） | 隔离 Daemon + 单测/E2E 计时断言 | `SRC-05`, `SRC-06` | `AC-MRA001-02`, `AC-MRA001-03`, `AC-MRA001-07` |
| `REQ-MRA001-NFR2` / 提示词上下文有界 | 本机已注册 100 个模拟 Projects 与多个 RepositorySets | 注入给 `PlannerAgent` 首轮 Prompt 的仓库索引字节上限 | 索引仅含轻量元数据（名称/别名/路径/简述/RepoSet 关系），硬截断 `≤ 24KB`（超限标注总数并引导按需只读检索），不注入源码正文 | 服务端 Prompt 构造单测 | `SRC-05` | `AC-MRA001-02` |
| `REQ-MRA001-NFR3` / 隔离、回滚与清理可靠性 | 规划只读约束；分界点前取消/第 K 仓失败 | 规划期业务仓/工作区/外部 MCP 写入次数与侧边栏残留 Planner 数；分界点前回滚后残留脏目录/worktree/本次自建分支数；误删公共克隆仓或既有分支数 | 全部严格等于 `0` | 服务端故障注入单测 + 隔离 Daemon E2E | `SRC-04` (Q8, Q9), `SRC-06` | `AC-MRA001-02`, `AC-MRA001-08` |
| `REQ-MRA001-NFR4` / 安全与凭据保护 | 恶意协议、`-` 参数注入、含内嵌凭据 URL、含凭据文本/外链 | 违规 URL 拦截率；子进程调用方式；设置文件/日志/`.multi-repo.json`/`AGENTS.md`/元数据/克隆仓 `.git/config` 留存合成占位凭据数 | 违规与含内嵌凭据 URL `100%` 拦截；全部 Git 调用走参数数组（无 shell 拼接）且 `GIT_TERMINAL_PROMPT=0`；落盘与日志合成占位凭据残留为 `0` | 服务端安全单测（合成占位凭据正则断言） | `SRC-05`, `SRC-06` | `AC-MRA001-06`, `AC-MRA001-12` |
| `REQ-MRA001-NFR5` / 向后兼容 | 既有 `MRW-001` 手动建区、`MSG-001` 会话分组、旧版 `pluginSettings` | 既有单测与 E2E 套件回归通过率 | `npm run typecheck`、`npm test`、既有 `mrw001`/`msg001` E2E 全部 `100%` 通过 | 本地终端 + 隔离 Daemon E2E | `SRC-04` (Q6, Q11) | `AC-MRA001-01`, `AC-MRA001-12` |

## 7. 验收标准与追溯

| AC ID / REQ | Given（前置条件） | When（精确业务动作） | Then（可观察结果与禁止结果） | 度量与观察入口 | 来源 |
| --- | --- | --- | --- | --- | --- |
| `AC-MRA001-01` / `REQ-MRA001-01`, `R-01`, `NFR5` | 插件加载在含 `MRW-001`/`MSG-001` 基线的 Paseo 中 | 从侧边栏快捷入口、Command Center 打开 AI 建区，或在新建页切换「AI 需求生成 / 手动选择」；分别输入纯空白、`20000` 字符与 `20001` 字符尝试提交 | 快捷入口直达 AI 模式并聚焦输入框；纯空白与 `20001` 字符拦截且不发 `PlanJob`，`20000` 字符允许提交；切回「手动选择」保持 `MRW-001` 无回归，切回 AI 模式保留草稿 | 浏览器 E2E + 前端模型单测 | `SRC-04` (Q6), `SRC-06` |
| `AC-MRA001-02` / `REQ-MRA001-02`, `R-06`, `NFR1..3` | 宿主配 100 个模拟项目与可观测只读/写 MCP 桩；另测配置已失效 Profile 回退与宿主 0 可用 Provider | ① 仅输入外部需求单号（不含仓库/分支线索，仅只读 MCP 返回正文含目标仓与分支）发起规划；② 测试 fenced JSON 兜底、1 次修复失败、硬超时（终态 `Failed`）、主动取消（终态 `Cancelled`）；③ 失效 Profile 与 0 Provider | ① 索引 `≤ 24KB`，首条订阅进度 `≤ 1s`；命中仓与分支完全来自只读 MCP 返回正文，业务仓/工作区/外部 MCP 写工具调用严格为 `0`；② 全部终态下临时 `PlannerAgent` 均被归档（侧边栏 0 残留）且保留用户输入；③ 失效 Profile 显式提示并回退宿主默认 Provider，0 Provider 明确拒绝不启动 `PlanJob` | 服务端单测（含 MCP 读写桩断言）+ 隔离 Daemon E2E | `SRC-03` (Q1), `SRC-04` (Q9), `SRC-06` |
| `AC-MRA001-03` / `REQ-MRA001-03`, `R-02..04`, `NFR1` | 本机含已注册仓 A（已有分支 `feat/dup` 及远端已有 `origin/feat/remote-dup`）、本地扫描目录未注册仓 B、未克隆仓 C（合法无凭据 URL）、未知仓 D（无 URL）、非法/含凭据 URL 仓 E，以及 `multi` 下重复 `alias` 场景 | 服务端对 `PlannerAgent` 输出执行确定性水合预检 | 准确归类 `registered` / `local_unregistered` / `remote_clone` / `unresolved`；仓 A 本地/远端冲突与不存在基线分支、仓 D 缺 URL、仓 E 非法协议或内嵌凭据 URL、`multi` 重复/空 `alias` 全部标红阻断；≤10 仓水合 `≤ 3s` | 服务端预检单测 | `SRC-03` (Q2, Q3), `SRC-04` (Q8), `SRC-06` |
| `AC-MRA001-04` / `REQ-MRA001-04`, `R-04` | 默认模式规划完成，分别测 2 仓命中、仅 1 仓命中与仅外链失败阻断场景 | 在预览页查看需求摘要与推荐理由，增删仓库、切换某仓 `branch-off`/`checkout-branch`、改分支名、补填 `unresolved` URL；仅 1 仓时测默认 `single` 与一键切 `multi`；仅外链失败时测补正文重跑或手选合法仓解除阻断 | 未点确认前 0 业务仓/工作区写入；编辑后实时重算阻断态，阻断清零后「确认创建」亮起；1 仓默认 `single` 且可一键切 `multi` 聚合工作区 | 浏览器 E2E + 前端模型单测 | `SRC-03` (Q4), `SRC-04` (Q8), `SRC-06` |
| `AC-MRA001-05` / `REQ-MRA001-04`, `D-02..04` | 开启「免确认全自动直建」开关 | 分别执行：① 0 阻断且 0 外链失败且命中 ≥1 仓；② 仅外链且拉取失败 / 0 仓命中 / 缺 URL / 分支冲突 / 含凭据 URL；③ 已有正文命中 ≥1 无阻断仓但附带外链拉取失败 | ① 直接进入 `ProvisionJob` 并完成建区；② 自动降级停在 `PreviewBlocked` 并标红阻断项；③ 自动降级停在 `PreviewReady` 顶部高亮外链拉取失败告警，允许用户核对后一键确认；场景 ②③ 降级时均 **0** Git 写入 | 服务端/前端状态机单测 + 浏览器 E2E | `SRC-03` (Q4), `SRC-04` (Q8), `SRC-06` |
| `AC-MRA001-06` / `REQ-MRA001-05`, `R-02`, `R-05`, `NFR4` | 配置临时 `cloneBaseDir`，通过测试允许传输桩/本地测试 HTTP Git 上游提供受测远端（不放宽生产 `file://` 白名单），覆盖：合法 `https`/`ssh`/`git@`、同源已存在目录、异源已存在目录、`local_unregistered` 自动注册、恶意 `file://`/`ext::`/`--upload-pack`、含内嵌凭据 `https://user:pass@...` | 执行校验、克隆与自动注册 | 恶意协议、参数注入与内嵌凭据 URL `100%` 拦截且不调用 git；合法远端克隆至 `cloneBaseDir` 并自动注册为 Paseo Project；同源已存在目录直接复用；异源已存在目录自动落 `<repoName>-<shortHash6>` 不覆盖原目录；`local_unregistered` 自动注册成功；鉴权失败设 `GIT_TERMINAL_PROMPT=0` 快速失败并清理半成品临时目录 | 服务端 Git 集成单测 | `SRC-03` (Q2), `SRC-05`, `SRC-06` |
| `AC-MRA001-07` / `REQ-MRA001-06`, `NFR1` | ① 多仓方案含仓 A（`branch-off` 基于 `main` 新建 `feat/mra-demo`）与仓 B（`checkout-branch` 检出 `release/hotfix-1`）；② 仅选 1 仓的两种方案：原生 `single` 与预览切为 `multi`（且关闭自动启动 Lead），业务仓内均预置受 Git 追踪的 `AGENTS.md`；③ 某仓 `git fetch` 失败 | 执行 `ProvisionJob` 落盘 | ① 首条 `ProvisionJob` 进度事件 `≤ 1s`；两仓均先 `git fetch` 后分别按各自模式建成 worktree；`multi` 写工作区元数据 + 聚合根 `.multi-repo.json` + 受管 `<rootDir>/AGENTS.md`（不改业务子仓受追踪文件）；② 仅选 1 仓走 `single` 时建成原生单仓且 `RequirementContext` 仅写 `workspace.metadata.requirementContext`，业务仓受追踪 `AGENTS.md` 未被改动且 `git status` 干净；仅选 1 仓且切到 `multi`、关闭自动启动 Lead 后提交，实际建成 1 仓聚合工作区，可从 `workspace.metadata.multiRepo.requirementContext`、聚合根 `.multi-repo.json` 与受管 `<rootDir>/AGENTS.md` 取回完整脱敏 `RequirementContext`，且该子仓内部已有受 Git 追踪的 `AGENTS.md` 原样保留、`git status` 干净；③ `git fetch` 失败统一中止并触发分界点前回滚 | 服务端 `provisioner` 真实临时 Git 仓单测 | `SRC-03` (Q3), `SRC-05`, `SRC-06` |
| `AC-MRA001-08` / `REQ-MRA001-06`, `NFR3` | 多仓落盘流程：仓 1 需 `remote_clone` 并新建分支 `feat/a`（另保留既有分支 `feat/existing`），仓 2 在 `git worktree add` 失败或用户在分界点前取消；另测仓 1 clone 成功但 `registerProject` 失败及并发分支冲突场景 | 执行故障/取消回滚，并在回预览页直接用原方案重新提交重试 | 分界点前回滚 `100%` 清理本次新建 `rootDir`、仓 1 worktree 及**本次自建本地分支 `feat/a`**；仓 1 克隆的公共仓库目录与既有分支 `feat/existing` 完整保留；重新水合后仓 1 自动变为 `registered`（clone 成功但注册失败时变为 `local_unregistered`）；无并发冲突时落入 `PreviewReady` 且**原方案直接重试成功**，存在外部并发冲突时落入 `PreviewBlocked` 标红 | 服务端故障注入单测 + 浏览器 E2E | `SRC-04` (Q8, Q9), `SRC-06` |
| `AC-MRA001-09` / `REQ-MRA001-07` | 分别覆盖 `multi` 与 `single` 两种形态，以及「自动启动 Lead」开启与关闭 4 种组合 | 完成确定性落盘至越过 `ProvisionCommitPoint` | 无论开关状态均自动切入新工作区且按形态可从对应权威落点取回完整脱敏 `RequirementContext`；开启时按所选 Lead Profile 创建 Lead 会话（带 `MSG-001` 主控归属标签而非子仓标签）并成功投递首条含需求摘要与选仓依据的消息；关闭时不创建 Lead 会话 | 服务端单测 + 浏览器 E2E | `SRC-03` (Q5), `SRC-04` (Q10), `SRC-06` |
| `AC-MRA001-10` / `REQ-MRA001-07` | 越过 `ProvisionCommitPoint` 后，分别模拟：① 创建 Lead 会话抛错；② Lead 会话已创建但首条消息投递失败或用户取消 | 观测终态与界面反馈 | 两种场景均**不回滚**已就绪工作区与 `RequirementContext` 并保持跳转进入新工作区；场景 ① 展示「Lead 未创建」非阻断告警；场景 ② 保留已创建的唯一 Lead 会话并提示首条消息未送达，严禁重复创建第二个 Lead 会话 | 服务端 + 客户端单测 | `SRC-04` (Q10), `SRC-06` |
| `AC-MRA001-11` / `REQ-MRA001-08`, `R-02`, `R-05`, `R-06` | 打开 `RepoSetsScreen` 设置页；另测加载旧版无 AI 字段的 `pluginSettings` JSON | 配置保存 `cloneBaseDir`、`localScanDirs`、`plannerProfileId`、`leadProfileId`、`serviceCatalog`（含测试含凭据 URL 被拦截）、`plannerInstructions` 并重载；反序列化旧配置 | 合法配置完整持久化并在规划生效；`serviceCatalog` 含内嵌凭据 URL 保存被阻断；全部留空时零配置可用；旧版配置无损补齐默认值 | Schema 单测 + 浏览器 E2E | `SRC-04` (Q7, Q9), `SRC-06` |
| `AC-MRA001-12` / `NFR4`, `NFR5` | 全量改动完成后，注入合成占位凭据（如 `Bearer FAKE_TOKEN_123`、`https://fakeuser:fakepass@example.com/a.git`）验证落盘与日志 | 运行 `npm run typecheck`、`npm test`、正则扫描设置/日志/`.multi-repo.json`/`AGENTS.md`/工作区元数据/克隆仓 `.git/config`，并跑隔离 Daemon E2E（`mrw001` + `msg001` + `mra001`） | 全部命令退出码 `0`、0 回归失败、所有落盘文件与克隆仓 `.git/config` 合成占位凭据残留严格为 `0` | 本地终端 + 隔离 Daemon E2E 报告 | `SRC-04` (Q11), `SRC-05`, `SRC-06` |

## 8. Gate 1 与评审记录

- [x] 业务来源（Q1–Q11 与方案 A）、范围、非目标、角色及权限边界已与用户对齐。
- [x] 业务规则、组合决策、异常与提交分界点处置、可量化 NFR 均有对应 AC。
- [x] 独立 CR（`reviewer-codex-astra`）已完成 `v1.0` 首审与 `v1.1` 增量复审（关闭 5/6 P1 及全部 Standards/P2）；唯一残余项 P1-3（一仓切 `multi` 落盘断言）已按 CR 指定口径在 `v1.2` 补全并经 `led` 逐字核验（后续随 `02/03` 评审由 CR 一并定向复核）。
- [x] 用户已确认 `01-prd.md` `v1.2` 正文与 AC（`2026-12-01 10:01`，指纹 `df3ae589`），Gate 1 正式放行。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论与问题处置 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `led` | `reviewer-codex-astra`（独立只读 CR） | Q1–Q11 与方案 A 已确认；正文待评审闭环 | `2026-12-01` | `ChangesRequested`：见 [首轮 CR 报告](/tmp/opencode/mra001-gate1-prd-cr.md)（6 P1 + Standards/P2） | 未审批（`sha256: 9ba3b822`，由 `v1.1` 替代） |
| `v1.1` | `led` | `reviewer-codex-astra`（新开独立增量只读 CR） | 待残余 P1-3 补全后提交用户确认 | `2026-12-01` | `ChangesRequested`：见 [增量 CR 报告](/tmp/opencode/mra001-gate1-prd-cr-v1.1.md)（5/6 P1 + 全部 Standards/P2 Closed，仅余 P1-3 一仓切 `multi` 落盘断言） | 未审批（`sha256: 3bf92788`，由 `v1.2` 替代） |
| `v1.2` | `led` | `led` 逐字核验 P1-3 闭环（后续 Gate 2–4 CR 随基线定向复核） | 用户于 `2026-12-01 10:01` 明确确认批准 `v1.2`（`df3ae589`） | `2026-12-01` | `Approved`：Gate 1 放行，进入 Gate 2（`02-impact-analysis.md`） | `v1.2` / `df3ae589` |
