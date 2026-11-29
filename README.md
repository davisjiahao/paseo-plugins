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

在主会话中提供零 Token 实时监工、阶段进度摘要、手动/自动 Steer 纠偏与子 Agent 常驻管理：

- **常驻输入区上方唯一单卡片 Dock（Desktop / Web）**：在聊天区与输入框之间以唯一 `.sd-card` 展示主会话监工 HUD（卡顿/慢工具/重复失败/测试三态/Todo 漂移/打转识别、小模型进度摘要）与未归档非后台子 Agent 列表；空闲无告警无未完 Todo 时自动收起为 Composer 底部可点击回看胶囊。兼容 Atrium 多分屏独立挂载。
- **时间线卡片（Desktop / Web / Mobile）**：在子 Agent 创建与回合结束时自动向父会话时间线写入派发卡片与脱敏结果汇报卡片。

详细说明见 [`session-dock/OVERVIEW.md`](./session-dock/OVERVIEW.md)。

---

## Installation / 安装方式

```bash
# 安装 Context Handoff
paseo plugin add git:davisjiahao/paseo-plugins:context-handoff

# 安装 Session Dock
paseo plugin add git:davisjiahao/paseo-plugins:session-dock
```

---

## Development / 本地开发与验证

```bash
cd context-handoff && npm install && npm run typecheck && npm test
cd ../session-dock && npm install && npm run typecheck && npm test
```
