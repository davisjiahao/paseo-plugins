# T1 · Shared Schema 与精简 RPC 契约

- **依赖**：无（首张切片）
- **前置口径**：`docs/specs/multi-repo-session-planning/tickets/SCOPE-MVP-SLIM.md`
- **目标文件**：
  - `paseo-multi-repo/shared/schema.ts`
  - `paseo-multi-repo/shared/rpc.ts`
  - `paseo-multi-repo/tests/schema.test.ts`
- **改动要点**：
  1. 在 `shared/schema.ts` 为 `MultiRepoWorkspaceMeta` 扩展向后兼容的可选字段：
     - `planningOrigin?: "ai-session" | "manual"`
     - `planningPhase?: "planning" | "proposal_ready" | "provisioning" | "ready" | "failed"`
     - `planningSession?: { agentId?: string; status: "creating" | "active" | "archived" | "failed"; error?: string; createdAt?: string; archivedAt?: string }`
     - `originalRequirementText?: string`、`supplementedRequirementText?: string`
     - `pendingPlan?: { planVersion: number; summary?: string; repos: Array<...>; warnings?: string[]; externalLinkBlocked?: boolean; manualOverrideConfirmed?: boolean; updatedAt: string }`（尽量复用现有 `ai-planner` / `schema` 仓库条目类型，不重复造轮子！）
     - `batchProgress?: { txnId: string; status: "running" | "cancelling" | "completed" | "cancelled" | "failed"; total: number; completed: number; currentRepo?: string; steps: Array<{ alias: string; status: "pending" | "cloning" | "attaching" | "done" | "failed" | "cancelled"; message?: string }>; error?: string; updatedAt: string }`
     - `devLeadSession?: { agentId?: string; status: "creating" | "active" | "failed"; error?: string }`
  2. 提供纯函数 `resolveWorkspacePlanningPhase(meta)`：历史缺字段返回 `"ready"`，确保 100% 兼容现有多仓工作区。
  3. 在 `shared/rpc.ts` 新增/对齐精简 RPC 与 Subscription 契约（复用现有命名与导出风格）：
     - `startAiSessionPlanningRpc`
     - `getPlanningStateRpc`
     - `supplementPlanningRequirementRpc`
     - `approveAndCommitPlanRpc`
     - `cancelBatchAttachRpc`
     - `abandonEmptyWorkspaceRpc`
     - `retryPlanningSessionRpc`
     - `watchPlanningProgressSubscription`
  4. 在 `tests/schema.test.ts` 补单测：覆盖向后兼容（历史缺字段解析通过且 `resolveWorkspacePlanningPhase === "ready"`）、各 `planningPhase` 校验、以及新 RPC Schema 正负例。
- **验收命令**：`cd paseo-multi-repo && npm run typecheck && node --import tsx --test tests/schema.test.ts`
- **交付**：本地保护提交 + 报告落盘 `/tmp/opencode/mra002-t1-report.md`。
