# Context Handoff

Unified Paseo plugin for automatic context handoff and `/compact` fallback across both main agents and subagents.

面向 Paseo 的统一上下文 Handoff 与 `/compact` 压缩兜底插件，同时覆盖主会话（Main Agent）与子会话（Subagent），替代单一的 `agy-auto-compact`。

## Features / 核心能力

- **Main Agent Auto-Handoff (default 300k tokens)**
  - Extracts initial instruction, latest todo/plan, recent conversation, touched files, commands, and errors.
  - Redacts API keys, Bearer/Authorization tokens, cookies, URL passwords, and private keys, saving a `0600` markdown transcript under `~/.paseo/plugin-data/context-handoff/handoffs/`.
  - Spawns a standalone top-level session in the same workspace (or `cwd`) with `[Handoff]` prefix, writes previous session ID/title/transcript into the handoff prompt, and appends bidirectional clickable timeline notices between the old and successor sessions.
- **Subagent Auto-Handoff (default 250k tokens, `auto-spawn-and-notify-parent`)**
  - Detects subagents via `parentAgentId` and `labels["paseo.parent-agent-id"]`.
  - Spawns the successor subagent nested under the same `parentId` (setting both `parent` and `labels["paseo.parent-agent-id"]` for Paseo & Atrium compatibility), preserving role prefixes (`[rd]`, `[fe]`, `[qa]`, `[cr]`, `[easy]`) and `[PASEO-EFFICIENCY-GUARD]`.
  - Notifies the unarchived parent agent with the successor ID, target model, handoff transcript path, and delayed archive schedule; when `archiveOld*` is enabled, `archiveDelayMinutes` (default `30` after successor's first completed turn, `0` immediate, `-1` never) persists pending archives in `state.json` for reload recovery.
  - **Known limitations**: Because Paseo 0.18.1 passes no API to `contribute()` and emits no plugin-ready event, overdue pending archives after a plugin reload wait until the next session or workspace event to run (persisted state is preserved, only delayed). Host archiving is unconditional (`archive_agent_request` carries only `agentId`), so even though the plugin re-validates immediately beforehand, starting a new turn in the old session right as the delay expires leaves a residual race window where that turn may be cancelled. Eliminating both limitations requires host startup hooks and conditional archive support.
- **Automatic `/compact` Fallback (default 350k main / 300k subagent)**
  - If an unarchived session reaches its compact threshold and supports the `/compact` slash command, sends `"/compact"` (`activeTurnBehavior: "steer"`).
  - Never re-triggers inside a compaction turn.
- **Idempotency & Reset**
  - Uses a per-agent in-memory serial lock + persisted state (`~/.paseo/plugin-data/context-handoff/state.json`) so each session hands off at most once per context cycle, resetting only after `/compact` brings usage below `handoffThreshold * 0.85`.
- **Configurable Settings Screen**
  - Under **Settings -> Plugins -> Context Handoff**, dynamically lists available `provider/model`, `modeId`, and `thinkingOptionId` options (including `inherit / 沿用原会话`), thresholds, and archive toggles.

## Directory Layout / 目录结构

- `shared/`: Zod settings schema and timeline notice contract (no Node or React Native dependencies).
- `server/`: Context extractor, secret redaction, state store, and handoff/compact engine.
- `client/`: Cross-platform React Native settings UI, searchable option picker, and timeline notice renderer.
- `tests/`: Unit tests using `node --test` + `tsx`.

## Development & Verification / 开发与验证

```bash
npm install
npm run typecheck
npm test
rg -n "document\.|window\.|localStorage|navigator\.|<[a-z]+[ >]|className=|onClick=" client/
```

## 输入建议（第一期） / Local Input Suggestions

- 仅对普通顶层空闲会话且插件启用时生效；草稿在本地按规则评估（零模型调用、不上传/落盘/写日志），空/斜杠/模糊/冲突输入默认静默。
- 明确新话题建议「新建草稿」（仅当前工作区同模型空白草稿，保留权限模式、不带旧历史），相关分支建议「分支草稿」，`>= 100K` tokens 且闲置估算 `>= 30` 分钟的明确续问建议「接力草稿」（复用 `focused` 精简摘要附件，不触发自动接管状态机）。
- 支持忽略同草稿、不拦截 Enter、不自动发送或归档，保留源输入且不覆盖目标已有文字，原附件不移交并明示提示。
