# Multi-Repo Workspace

在一个 Paseo 工作区中组织前端、后端等多个 Git 仓库。每个成员使用独立的 Git worktree，侧边栏按成员呈现会话，变更面板按仓库展示文件状态和 Diff。

- 在 **Settings → Multi-Repo** 保存常用 Repository Sets，从侧边栏或命令面板打开创建向导。
- 在多仓工作区内由用户或受管 Lead 动态新增和移除服务。插件在移除前检查占用和 Git 状态，并保留操作记录。
- 从单仓工作区发起升级，创建新的多仓工作区并按需向新 Lead 移交会话上下文。
- 通过插件的安全归档入口检查本地改动和未推送提交。多仓归档清理会保留存在风险的子仓 worktree。

宿主最低版本以 [插件清单](./paseo-plugin.json) 为准。开发验证见 [E2E 说明](./tests/e2e/README.md)，动态服务和升级流程见 [MRS-001 规格](../docs/specs/multi-repo-service-lifecycle/README.md)。
