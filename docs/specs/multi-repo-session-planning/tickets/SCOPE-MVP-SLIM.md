# MRA-002 务实瘦身实现范围（方案 A · 用户已确认 2026-12-02）

经用户明确拍板选择 **方案 A（务实 MVP 瘦身，剥离过度防御，立刻编码 + 真浏览器 E2E 交付）**，本文件作为编码、QA 与 CR 的权威裁剪口径，优先级高于旧版 `03-tech-spec.md v1.11` 中被明确剥离的重型防线条款。

## 1. 必须交付的核心能力

1. **秒建空多仓工作区**：点击「AI 新建多仓」提交需求后，立刻创建空多仓工作区（`repos: []`、`planningOrigin: "ai-session"`、`planningPhase: "planning"`，落盘 `.multi-repo.json` 与 `AGENTS.md`）并跳转进入，不再卡在模态框中退出即丢失。
2. **只读规划会话与防误接力**：在空多仓工作区自动启动只读规划会话（`labels: { "multiRepo.role": "planning-readonly" }`，选用只读模式，服务端拦截本插件写工具；`context-handoff` 排除该角色自动接力），支持经 `multi_repo_submit_plan` 提交建议仓库提案（进入 `proposal_ready`）。
3. **退出重进不丢状态 + 后台建仓实时进度**：
   - 左侧栏按已确认的 **方案 C-1** 渲染规划态工作区状态徽标（规划中 / 待确认 / 准备中 / 失败），点击随时切回；
   - 右侧规划面板展示仓库提案清单、补充需求说明入口（`supplementPlanningRequirementRpc`）与确认按钮；
   - 点击确认（`approveAndCommitPlanRpc`）后**后台异步执行**克隆/注册/建 worktree，实时推送每仓进度（`watchPlanningProgress`），退出页面或刷新后重进仍可继续查看进度与操作；
   - 支持**取消后台建仓**（`cancelBatchAttachRpc`，中止未开始步骤并清理本次新建 worktree 回退 `proposal_ready`）、**失败重试**与**放弃空多仓**（`abandonEmptyWorkspaceRpc`）；
   - 全部仓库挂载完成后自动归档规划会话、置 `planningPhase: "ready"`，并启动正常可写开发 Lead 会话（`devLeadSession`）交接摘要。
4. **兼容性与规范红线**：
   - 历史普通多仓（缺 `planningOrigin`/`planningPhase`）内存中视为 `ready`，零磁盘改写；
   - 手动 1-repo（`MRS-001`）、Bots/自由对话（`BO-01`/`BO-02`）与跨端布局双门禁（`shared/layout.ts`）零回归；
   - `paseo-multi-repo/CODING_STANDARDS.md` 规范遵守；每处代码改动带清晰中文注释。

## 2. 明确剥离的过度设计（严禁实现）

- ❌ 剥离四套本地事务状态机文件（`.multi-repo-txn-journal.json`、`.multi-repo-freeze.json`、`.multi-repo-txn-owners.json`、`client-request-ledger.json`）及 Step A→Step B 冻结/解冻人工协议 → 统一改用**进程内工作区锁 + 内存 `activeTasks` Map + `workspace.metadata.multiRepo` 持久化状态**（重启后滞留 `provisioning` 自动标为可重试失败态并提示）。
- ❌ 剥离两段式 `detached worktree → 全零 CAS update-ref → symbolic-ref HEAD` 与三态 `branchRefStage` → 复用 `provisioner.ts` 既有 worktree/branch 原语，失败时仅清理本次任务记录的新建 worktree。
- ❌ 剥离双阶段 `0700`/`0400` 临时 bare 仓 + `ephemeralImportDir` + `GIT_OBJECT_DIRECTORY` + 每次 git 操作前 3 次 `rev-parse realpath` → 沿用 `git-exec.ts` + 基础 URL 白名单（`https://`/`ssh://`/`git@`）+ `GIT_TERMINAL_PROMPT=0` + `-c protocol.file.allow=never -c protocol.ext.allow=never`。
- ❌ 剥离 `multiRepo.createOpId` 跨重启永久冻结 `planning_session_uncertain` → 创建失败给重试入口，完成时按 `multiRepo.role === "planning-readonly"` 扫描归档本工作区规划会话。
