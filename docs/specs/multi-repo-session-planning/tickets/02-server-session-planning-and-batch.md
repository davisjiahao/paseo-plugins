# T2 · 服务端空多仓规划会话、提案落盘与后台建仓任务

- **依赖**：Blocked by `T1`
- **前置口径**：`docs/specs/multi-repo-session-planning/tickets/SCOPE-MVP-SLIM.md`
- **目标文件**：
  - `paseo-multi-repo/server/ai-planner.ts`
  - `paseo-multi-repo/server/ai-provisioner.ts`
  - `paseo-multi-repo/server/provisioner.ts`
  - `paseo-multi-repo/server/git-clone.ts`
  - `paseo-multi-repo/index.server.ts`
  - `context-handoff/server/handoff-engine.ts`（仅加 1 处忽略 `multiRepo.role === "planning-readonly"`）
  - 对应单测：`paseo-multi-repo/tests/ai-planner.test.ts`、`ai-provisioner.test.ts`、`provisioner.test.ts`、`handoff-bridge.test.ts` 等
- **改动要点**：
  1. **秒建空多仓 + 启动只读规划会话（`startAiSessionPlanningRpc`）**：
     - 创建 `<multiWorkspaceRoot>/<slug>` 目录，写 `.multi-repo.json` 与 `AGENTS.md`，调用 `paseo.workspaces.create` 建空多仓工作区（`repos: []`, `planningOrigin: "ai-session"`, `planningPhase: "planning"`, `originalRequirementText`）；
     - 立即创建只读规划会话（`labels: { "multiRepo.role": "planning-readonly" }`，只读模式 `plan`/`read-only`，拦截本插件写工具），发送规划首条 Prompt（含需求正文、已有仓库目录及 `multi_repo_submit_plan` 工具指引）；若建会话失败保留空工作区并置 `planningSession.status = "failed"`，支持 `retryPlanningSessionRpc` 重试；
     - 在 `context-handoff/server/handoff-engine.ts` 的忽略判断中排除 `labels["multiRepo.role"] === "planning-readonly"`。
  2. **提案提交与补充正文**：
     - 注册/更新 `multi_repo_submit_plan` 工具：将校验并水合后的仓库清单写入 `pendingPlan`（递增 `planVersion`），切 `planningPhase = "proposal_ready"` 并广播拓扑事件；检测纯外链需求设 `externalLinkBlocked: true`；
     - `supplementPlanningRequirementRpc`：落盘 `supplementedRequirementText`，重跑纯外链判断并清除 `externalLinkBlocked`（若正文足够），递增 `planVersion` 并清空旧 `manualOverrideConfirmed`；
     - `getPlanningStateRpc`：返回最新规划态、提案、实时 `batchProgress`（若检测到重启后滞留 `provisioning` 且内存无活跃任务，自动标为可重试的 `failed` 并附清晰提示）。
  3. **后台异步建仓与实时进度（`approveAndCommitPlanRpc` / `cancelBatchAttachRpc` / `watchPlanningProgressSubscription`）**：
     - 进程内工作区锁防并发重复提交；立即更新 `planningPhase = "provisioning"` 与初始 `batchProgress` 并返回（绝不阻塞前端请求！）；
     - 后台任务逐仓执行：基础 URL 白名单校验（`https://`/`ssh://`/`git@`，禁 `file://`/`ext::`，`GIT_TERMINAL_PROMPT=0`）→ clone 缺失仓 / 注册项目 → 复用 `provisioner` 创建 worktree & 分支 → 持续更新 `batchProgress` 并推送 `watchPlanningProgress`；
     - `cancelBatchAttachRpc`：触发 `AbortController`，中止后续仓并清理本次任务已新建的 worktree，回退 `planningPhase = "proposal_ready"`；
     - 全部完成后：扫描本工作区 `labels["multiRepo.role"] === "planning-readonly"` 会话并归档 → 更新 `repos`、`.multi-repo.json`、`AGENTS.md` 并置 `planningPhase = "ready"` → 自动创建正常可写开发 Lead 会话（`devLeadSession`）带入规划摘要（建 Lead 失败不影响 `ready`，保留面板重试）。
  4. **放弃空多仓（`abandonEmptyWorkspaceRpc`）**：仅允许 `repos.length === 0` 且无运行中建仓任务时执行，归档规划会话、归档工作区并清理空目录；同时保证 `ready` 状态下不可拆掉最后一个仓。
- **验收命令**：`cd paseo-multi-repo && npm run check` + `cd ../context-handoff && npm test`
- **交付**：本地保护提交 + 报告落盘 `/tmp/opencode/mra002-t2-report.md`。
