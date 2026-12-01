# Paseo Plugins (`davisjiahao/paseo-plugins`)

A monorepo of productivity plugins for [Paseo](https://paseo.sh) (`>= 0.17.5`).

面向 [Paseo](https://paseo.sh)（`>= 0.17.5`）的多 Agent 协作与上下文管理插件集合。

---

## Plugins / 插件列表

### 1. `context-handoff` — 自动上下文交接与压缩兜底

Unified automatic context handoff and `/compact` fallback for both **main agents** and **subagents**.

同时覆盖**主会话（Main Agent）**与**子会话（Subagent）**的自动上下文 Handoff 与 `/compact` 压缩兜底插件：

- **Main Agent Auto-Handoff（默认 300k tokens）**：自动提取目标指令、最新计划、近期对话与变更摘要，脱敏敏感凭据后写入 `0600` Markdown 快照，并在同工作区拉起独立新会话；旧会话时间线展示可点击交接提示卡片。
- **Subagent Auto-Handoff（默认 250k tokens）**：自动识别子 Agent（兼容 `parentAgentId` 与 `labels["paseo.parent-agent-id"]`），保留角色前缀与规范约束拉起接力子 Agent，通知父 Agent 并按配置归档旧子 Agent。
- **`/compact` Fallback（默认主 350k / 子 300k tokens）**：支持 `/compact` 的会话达到压缩阈值时自动发送 `/compact` 兜底，并在上下文回落至阈值 85% 以下后重置幂等状态。
- **Settings UI**：可在 **Settings → Plugins → Context Handoff** 中独立配置主/子 Agent 阈值与接力 `provider/model`、`modeId`、`thinkingOptionId`。

详细说明见 [`context-handoff/README.md`](./context-handoff/README.md)。

### 2. `session-dock` — 统一会话状态坞与时间线卡片

Persistent session HUD, progress summary, steer controls, subagent dock & timeline cards directly inside the parent session.

在主会话中提供零 Token 实时监工（含合格直属子 Agent）、阶段进度摘要、手动/自动 Steer 纠偏与子 Agent 常驻管理（`v1.3` 起支持子 Agent 监工、摘要与手动 Steer）：

- **常驻输入区上方唯一单卡片 Dock（Desktop / Web）**：仅在合格顶层主会话的聊天区与输入框之间以唯一 `.sd-card` 展示主会话及合格直属子 Agent 的监工 HUD（卡顿/慢工具/重复失败/测试三态/Todo 漂移/打转识别、小模型进度摘要）与未归档非后台子 Agent 列表（行内显示告警徽标、摘要及运行中手动 Steer 按钮，主 HUD 与标题栏汇总子告警数，高危子告警可触发主卡片展开）；子 Agent 会话不渲染 Dock 或胶囊；空闲无告警无未完 Todo 时自动收起为 Composer 底部可点击回看胶囊。自动 Steer 仍仅作用于顶层主会话。兼容 Atrium 多分屏独立挂载。
- **时间线卡片（Desktop / Web / Mobile）**：在子 Agent 创建与回合结束时自动向父会话时间线写入派发卡片与脱敏结果汇报卡片。

详细说明见 [`session-dock/OVERVIEW.md`](./session-dock/OVERVIEW.md)。

### 3. `paseo-multi-repo` — 多项目聚合工作区与按仓只读 Diff

Multi-project workspace aggregation with Repository Sets, a unified KanDev + Atrium sidebar, per-repo read-only Diff viewer, and safe multi-worktree archival. The [plugin manifest](./paseo-multi-repo/paseo-plugin.json) defines the minimum Paseo version.

将多个 Git 仓库（前端、BFF、后端等）聚合成单一 Paseo 多仓工作区并支持同屏协同开发与只读变更审查：

- **Repository Sets & 多仓工作区创建向导**：在 **Settings → Multi-Repo** 管理常用多仓预设集合（Repo Sets），通过侧边栏头部或命令面板向导一键为每个服务同步创建独立 `git worktree` 并按需挂载新增仓库。
- **KanDev + Atrium 统一侧边栏（`kandev-multi-repo`）**：3 级树状视图聚合多仓工作区（支持 001/002 分组、Agent/子会话折叠与只读单仓会话），并在工作区头部/行内操作提供快捷入口。
- **按仓只读 Diff 面板（`multi-repo-changes`）**：在独立右侧工作区面板中按子仓库分 Tab 聚合变更文件列表，查看统一只读 Unified Diff、状态徽标与文件变更统计（仅做只读 `git status`/`git diff`，不改变原仓库状态）。
- **安全归档门禁（S1–S4）**：归档或移除多仓工作区前执行跨仓未提交改动、未推送提交、detached HEAD 不可达提交、submodule 及敏感 ignored 文件检查，阻断误删风险并保留未提交修改保护提示。

详细说明见 [`paseo-multi-repo/OVERVIEW.md`](./paseo-multi-repo/OVERVIEW.md)。

### 4. `paseo-control-center` — 统一本地控制面（Providers / MCP Hub / Skills / Hooks）

Unified local control plane inside Paseo (`>= 0.18.1`) for managing LLM providers, MCP servers, Skills links, and Hooks across 6 Managed CLIs with transactional takeover and byte-exact restore.

在 Paseo（`>= 0.18.1`）内提供统一本地控制面，覆盖 6 个 Managed CLI 的只读扫描、事务化接管预览与字节级一键还原（默认启动只读零写宿主配置，全链路脱敏与 `0600` 本地凭据库）：

- **Providers & 4+4 LLM 协议网关**：支持多账号池、三厂商 OAuth 与跨协议本地桥接网关（默认回环 `127.0.0.1:3460`）、冷却与自动备号切换。
- **本地 MCP Hub 与 Magpie 导入**：支持 stdio / HTTP / SSE 上游进程池隔离治理、透明与按需（meta-tools）双模式上下文预算治理，以及 Magpie 只读导入。
- **Skills 权威源治理**：统一 5-CLI 软链矩阵修复、冲突守卫与 `SKILL.md` 保真编辑。
- **双层 Hooks 与 Magpie 退场清单**：统一管理 Paseo 与 CLI 双层钩子（内置 `herdr` 保护组硬锁），提供可自检的 Magpie 平滑退场阻断清单。

详细说明与术语定义见 [paseo-control-center/GLOSSARY.md](./paseo-control-center/GLOSSARY.md)。

---

## Installation / 安装方式

```bash
# 安装 Context Handoff
paseo plugin add git:davisjiahao/paseo-plugins:context-handoff

# 安装 Session Dock
paseo plugin add git:davisjiahao/paseo-plugins:session-dock

# 安装 Multi-Repo Workspace
paseo plugin add git:davisjiahao/paseo-plugins:paseo-multi-repo

# 安装 Control Center
paseo plugin add git:davisjiahao/paseo-plugins:paseo-control-center
```

---

## Development / 本地开发与验证

```bash
cd context-handoff && npm install && npm run typecheck && npm test
cd ../session-dock && npm install && npm run typecheck && npm test
cd ../paseo-multi-repo && npm install && npm run typecheck && npm test
cd ../paseo-control-center && npm install && npm run typecheck && npm test
```
