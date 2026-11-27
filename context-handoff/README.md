# Context Handoff

Unified Paseo plugin for automatic context handoff and `/compact` fallback across both main agents and subagents.

面向 Paseo 的统一上下文 Handoff 与 `/compact` 压缩兜底插件，同时覆盖主会话（Main Agent）与子会话（Subagent），替代单一的 `agy-auto-compact`。

## Features / 核心能力

- **Main Agent Auto-Handoff (default 300k tokens)**
  - Extracts initial instruction, latest todo/plan, recent conversation, touched files, commands, and errors.
  - Redacts API keys, Bearer/Authorization tokens, cookies, URL passwords, and private keys, saving a `0600` markdown transcript under `~/.paseo/plugin-data/context-handoff/handoffs/`.
  - Spawns a standalone top-level session in the same workspace (or `cwd`) with `[Handoff]` prefix and appends a clickable timeline notice row in the old main session.
- **Subagent Auto-Handoff (default 250k tokens, `auto-spawn-and-notify-parent`)**
  - Detects subagents via `parentAgentId` and `labels["paseo.parent-agent-id"]`.
  - Spawns the successor subagent nested under the same `parentId` (setting both `parent` and `labels["paseo.parent-agent-id"]` for Paseo & Atrium compatibility), preserving role prefixes (`[rd]`, `[fe]`, `[qa]`, `[cr]`, `[easy]`) and `[PASEO-EFFICIENCY-GUARD]`.
  - Notifies the unarchived parent agent with the successor ID, target model, and handoff transcript path, and archives the old subagent by default.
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
