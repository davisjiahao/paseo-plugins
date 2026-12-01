# 05 · 实施工单索引：`MRA-001` 一键智能体生成多仓库工作区

> 需求号：`MRA-001` ｜ 归属插件：`/Users/didi/paseo-plugins/paseo-multi-repo` ｜ 版本：`v1.0` ｜ 状态：`Approved`（Gate 1–4 全部放行，待确认编码前分支策略 `GAP-MRA001-04` 后启动实施）

## 0. 绑定基线与编码前门禁

- **四文档放行基线**：
  - [01 · 产品需求文档](01-prd.md)：`v1.2 / Approved`（审批正文 `df3ae589`，磁盘 `33c7748f`）
  - [02 · 影响范围与风险分析](02-impact-analysis.md)：`v1.2 / Approved`（`2157fb9b`）
  - [03 · 技术方案与服务契约](03-tech-spec.md)：`v1.2 / Approved`（`a3858ab9`）
  - [04 · 独立测试方案与用例设计](04-test-plan.md)：`v1.2 / Approved`（`f6b6537d`，41 条用例，当前全量 `未执行`）
- **编码前唯一前置决策（`GAP-MRA001-04`）**：当前工作树（`main @ 2872701`）含 40+ 处 `MRW-001` / `MSG-001` 未提交改动且与本需求共享热点文件；启动 `T1` 前需由用户确认：**（推荐）先提交当前工作树已有 `MRW-001`/`MSG-001` 改动或从当前快照切出独立开发分支/worktree**，严禁混写覆盖他人/在途变更。
- **单票派发红线**：每票由单一写入者按 TDD（先 RED 后 GREEN）推进、单票上下文控制在 ~100K 内、每行生产代码改动附中文业务注释；`T1–T4` 完成后由独立 `qa-codex-sol` 承接 `T5` 真浏览器 E2E 验收，最后由独立 `reviewer-codex-astra` 做代码双轴 CR。

## 1. 工单依赖拓扑

```mermaid
flowchart LR
    G["前置: 确认 GAP-04 编码分支基线"] --> T1["T1: 共享契约/安全脱敏/Clone与Provisioner底座"]
    T1 --> T2["T2: 后台只读 Planner + GAP-01 探针 + 水合预检"]
    T1 --> T3["T3: ProvisionCommitPoint 三步解耦 + Lead 联动"]
    T2 --> T3
    T2 --> T4["T4: Client AI 向导/双模式入口 + 设置页增强"]
    T3 --> T4
    T4 --> T5["T5: 独立 QA 隔离 E2E (--mra001) + 全量回归与 CR"]
```

## 2. 垂直切片工单明细（`T1` – `T5`）

### T1 · 共享契约、凭据脱敏、安全 `git clone` 与 `provisioner.ts` 底座扩展

- **角色与阻塞边**：`fe`（`worker-agy-neon`）；blocked by `GAP-MRA001-04` 分支确认；blocks `T2`, `T3`
- **引用基线**：`01` `REQ-05,06,08` / `R-02,03,05` / `NFR3..5`；`02` `IMP-05,06,09`, `RISK-04..06,09`；`03` `DEC-03..05,07,08` & `CONTRACT-01..06`（§4.1–4.2）；`04` `TC-17..25,27,28,31,37`
- **目标文件与行区间**：
  - 修改 `paseo-multi-repo/shared/schema.ts`（`L57-179` 扩展 `CreateRepoSpecSchema.branchMode?`（不设 Zod default 保留历史分流）、`MultiRepoMetaSchema.requirementContext?`、`MultiRepoSettingsSchema.ai?`；新增 `validateGitUrlBase`（拒绝 `file://`/`ext::`/`-`/内嵌凭据/任意 `?` `#` query-fragment）、`evaluatePlanGate`（含 `externalOnlyFailedResolvedByUser`）及 `WorkspacePlan` / `RequirementContext` 等全部 DTO，限 `repos.max(50)`、`externalRefs.max(50)`；严守零 `node:`/`react` 导入）
  - 修改 `paseo-multi-repo/shared/rpc.ts`（末尾独立具名导出 `aiPlanWatchSubscription` / `aiPlanHydrateRpc` / `aiProvisionWatchSubscription` / `aiCancelJobRpc` / `aiResendLeadRpc`，严守 `multiRepoContracts.length === 10`）
  - 新增 `paseo-multi-repo/server/secret-sanitizer.ts`（`sanitizeSecrets` / `sanitizeRecord`）
  - 修改 `paseo-multi-repo/server/git-exec.ts`（`L183-215` 注入 `GIT_TERMINAL_PROMPT: "0"` 与可选 `AbortSignal`）
  - 新增 `paseo-multi-repo/server/git-clone.ts`（`validateGitUrl`、`normalizeGitRemoteUrl`、`probeRemoteBranches` 用 `git ls-remote --symref -- <url> HEAD refs/heads/*`、`cloneRepoToBaseDir` 原子临时目录 + 同源复用 + 异源 `-<shortHash6>` + 复用 `registerProject`、`fetchRepoOrigin`；测试开关 `allowLoopbackHttpForTest` 生产硬编码 `false`）
  - 修改 `paseo-multi-repo/server/provisioner.ts`（`L55-97, 712-885, 970-1038, 1745-1770`：支持 `branchMode` 缺省历史兼容 vs 显式 `branch-off`/`checkout-branch`；原子排他 `git branch` 成功后才记 `ownedNewBranch` 修复 `L747-755`/`L826`；受管 `AGENTS.md` v2 注释头 + 1 MiB 流式 SHA-256 归档校验兼 v1；支持写脱敏 `requirementContext`）
  - 单测：`tests/schema.test.ts`、`tests/provisioner.test.ts`、新增 `tests/git-clone.test.ts`（含本地回环 `git http-backend` 夹具 `DATA-04` 与合成凭据扫描）
- **验收命令与产物**：
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && node --import tsx --test tests/schema.test.ts tests/git-clone.test.ts tests/provisioner.test.ts`
  - 证据落盘：`/tmp/opencode/mra001-t1-verify.log`

---

### T2 · 后台只读 `PlannerAgent`（含 `GAP-01` 探针）与确定性水合预检引擎

- **角色与阻塞边**：`fe`（`worker-agy-neon`）；blocked by `T1`；blocks `T3`, `T4`
- **引用基线**：`01` `REQ-02,03` / `R-01,06` / `NFR1..3`；`02` `IMP-02,03`, `GAP-01`, `RISK-01..03`；`03` `DEC-02,03` & `CONTRACT-01,02,04`；`04` `TC-04..13,39`
- **目标文件与行区间**：
  - 修改 `paseo-multi-repo/server/agent-bridge.ts`（`L618-764` 识别 `metadata.multiRepoRole === "ai-planner"`：剥离全部 `multi_repo_*` 及无法证明只读且无强制权限拦截的外部 MCP Server——含白名单内混合读写 Server 的 Fail-Closed 剥离）
  - 新增 `paseo-multi-repo/server/ai-planner.ts`（R-06 Profile 校验回退与 0 Provider 拒绝；`<=24KB` 有界轻量仓库索引；首 turn 前 Fail-Closed 只读模式验证与无安全模式切换/拒跑；空临时 `cwd` + `permission_requested` 全 `deny`；默认不传 `outputSchema`/`toolPolicy`；双轨 JSON 提取 + 最多 1 次修复；硬超时 `Failed` / 主动取消 `Cancelled`；`finally` 必 `archive()` 并清临时 `cwd`；暴露 DI `deps`）
  - 新增 `paseo-multi-repo/server/plan-hydrator.ts`（本地有界扫描 `localScanDirs` 深度 `<=2`/并发 `<=8`/上限 `<=200`；四态归类；本地分支预检 + `remote_clone` 调用 `probeRemoteBranches` 解析 `HEAD` symref 与分支列表及 `remote_default_branch_unresolved`/`remote_branch_probe_failed`；调用 `evaluatePlanGate`）
  - 修改 `paseo-multi-repo/index.server.ts`（`L61-212` 建 `AiJobRegistry`，注册 `aiPlanWatchSubscription`、`aiPlanHydrateRpc`、`aiCancelJobRpc` 并在 dispose 中止活跃任务）
  - 单测 + 探针：新增 `tests/ai-planner.test.ts`、`tests/plan-hydrator.test.ts`（覆盖纯单号只读 MCP 桩、白名单混合写 Server 剥离、100 仓索引 `<=24KB`、首事件 `<=1s`、fenced JSON/修复/超时/取消归档、回环 `git ls-remote` 省略基线与 detached HEAD），并运行 `GAP-01` 真实 Provider 只读模式探针记录日志
- **验收命令与产物**：
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && node --import tsx --test tests/ai-planner.test.ts tests/plan-hydrator.test.ts tests/agent-bridge.test.ts`
  - 证据落盘：`/tmp/opencode/mra001-t2-verify.log` 与 `/tmp/opencode/mra001-gap01-probe.log`

---

### T3 · `ProvisionCommitPoint` 三步解耦落盘编排与 Lead 会话联动

- **角色与阻塞边**：`fe`（`worker-agy-neon`）；blocked by `T1`, `T2`；blocks `T4`
- **引用基线**：`01` `REQ-05..07` / `NFR1,3,4`；`02` `IMP-06,07`, `GAP-02`, `RISK-06,07`；`03` `DEC-05,06` & `CONTRACT-03,05`；`04` `TC-21..35`
- **目标文件与行区间**：
  - 新增 `paseo-multi-repo/server/ai-provisioner.ts`（`ProvisionJob` 全链路：首条进度 `<=1s` → `remote_clone` 克隆注册 & `local_unregistered` 注册 → 全仓 `git fetch` → `fetch` 后 `worktree` 前二次分支重核 → 建单仓原生 worktree 仅写 `workspace.metadata.requirementContext` 或建多仓聚合根写三处落点；记录 `createdWorkspaceId` 并在 `setMetadata` 失败/窗口取消时归档补偿宿主资源，补偿失败返回 `orphanedWorkspaceId` 不报 clean → 越过 `ProvisionCommitPoint` 置 `committed=true` → 仅建唯一 Lead 会话无 `prompt` 带 `MSG-001` 主控标签与防 `[alias]` 标题冲突 → 固定 `messageId` 投递首条脱敏消息；暴露 `resendLeadInitialPrompt`；分界点前回滚自动调用 `hydrateWorkspacePlan` 返回 `rolledBackPlan`）
  - 修改 `paseo-multi-repo/index.server.ts`（挂载 `aiProvisionWatchSubscription` 与 `aiResendLeadRpc`）
  - 单测：新增 `tests/ai-provisioner.test.ts`（覆盖混合分支、单仓/一仓多仓上下文与子仓 `AGENTS.md` 保护、并发同 SHA 外部 ref 屏障、分界点前回滚重水合直接重试、`workspaces.create`→`setMetadata` 窗口宿主归档补偿与失败报 `orphanedWorkspaceId`、分界点后 Lead 建失败/发失败/取消不回滚且幂等重发、合成占位凭据零残留）
- **验收命令与产物**：
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && node --import tsx --test tests/ai-provisioner.test.ts tests/provisioner.test.ts`
  - 证据落盘：`/tmp/opencode/mra001-t3-verify.log`

---

### T4 · Client AI 需求向导、双模式入口与插件设置页增强

- **角色与阻塞边**：`fe`（`worker-agy-neon`）；blocked by `T2`, `T3`；blocks `T5`
- **引用基线**：`01` `REQ-01,04,07,08` / `R-01,04,06` / `D-01..04` / `NFR5`；`02` `IMP-01,04,08,11`, `GAP-03`, `RISK-08,09`；`03` `DEC-01,03,07`（§4.3–5）；`04` `TC-01..03,14..16,36,38`
- **目标文件与行区间**：
  - 新增 `paseo-multi-repo/client/wizard/ai-workspace-model.ts`（6 态 reducer、`1..20000` 校验、草稿保存、`externalOnlyFailedResolvedByUser` 显式置位逻辑、分界点后告警状态）
  - 新增 `paseo-multi-repo/client/wizard/AiWorkspacePanel.tsx`（严格从 `@getpaseo/plugin/client` 导入 `useRpc`/`useSubscription` 挂载 `<AiPlanWatcher />` / `<AiProvisionWatcher />`；复用 `usePaseo().config.get()` + `providers.snapshot()` + `filterAvailableProfiles`；跳转工作区严用 `openWorkspace({ workspaceId, serverId })`；全部 `<Icon />` 走白名单 PascalCase Lucide）
  - 修改 `paseo-multi-repo/client/wizard/CreateWorkspaceScreen.tsx`（`L345-470` 顶部双模式切换、`params.entry="ai"` + URL query 双通道直达、切换保留草稿、零破坏 `MRW-001` 手动流与旧 `params`）
  - 修改 `paseo-multi-repo/client/settings/RepoSetsScreen.tsx`（`L122-480` 新增可选「AI 工作区规划」配置节：`cloneBaseDir`、`localScanDirs`、`plannerProfileId`、`leadProfileId`、`readonlyMcpServers`、`serviceCatalog` 校验拒含凭据 URL、`plannerInstructions`）
  - 修改 `paseo-multi-repo/index.client.tsx`（`L21-95`）与 `paseo-multi-repo/client/sidebar/MultiRepoSidebar.tsx`（`L2550-2610`）：增侧边栏与 Command Center 「AI 建区」直达入口
  - 单测：新增 `tests/ai-workspace-model.test.ts`，全量回归 `npm run typecheck && npm test`（含 `tests/client-icons.test.ts`、`tests/create-workspace-flow.test.ts`、`tests/sidebar-model.test.ts`、`tests/schema.test.ts`）
- **验收命令与产物**：
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && npm test`
  - 证据落盘：`/tmp/opencode/mra001-t4-verify.log`

---

### T5 · 独立 QA 真浏览器隔离 E2E（`--mra001`）、全量回归与独立代码 CR

- **角色与阻塞边**：`qa`（`qa-codex-sol`，使用 `e2e` 技能 + 真实浏览器）→ `cr`（`reviewer-codex-astra`，只读代码双轴 CR）；blocked by `T4`
- **引用基线**：`01` `AC-01..12`；`02` `GAP-01..03`, `RISK-08,10`；`03` `DEC-08`；`04` `TC-01..41`（全量执行并回填 `EVID-MRA001-RUN-01..10`）
- **目标文件与验收范围**：
  - 新增 `paseo-multi-repo/tests/e2e/mra001-cases.mjs` 并修改 `paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs` 挂载 `--mra001`（强制 `--isolated` + U4 进程 `PASEO_HOME` 校验与真实 `~/.paseo` SHA-256 零污染对比）
  - 执行全量 `npm run typecheck && npm test` + 隔离 Daemon 真实浏览器 E2E（`--mra001` + `--mrw001` + `--msg001` 全回归）+ 合成占位凭据零残留扫描 + 真实 Provider `GAP-01..03` 闭环验证
  - 完成后由新开独立 `reviewer-codex-astra` 对整批代码改动执行 Spec + Standards 双轴 CR
- **验收命令与产物**：
  - `cd /Users/didi/paseo-plugins/paseo-multi-repo && npm run typecheck && npm test && node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --mra001 --mrw001 --msg001`
  - 证据落盘：`/tmp/opencode/mra001-t5-e2e-report.md` 与 `/tmp/opencode/mra001-code-cr.md`
