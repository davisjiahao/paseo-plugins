# Context Handoff

Unified Paseo plugin for automatic context handoff and `/compact` fallback across both main agents and subagents.

面向 Paseo 的统一上下文 Handoff 与 `/compact` 压缩兜底插件，同时覆盖主会话（Main Agent）与子会话（Subagent），支持独立的主/子自动 Handoff 策略（默认主 `auto` 优先原会话原地交接、子 `new-session` 兼容新建接力会话；手动 Fork 行为不变）。

## Features / 核心能力

- **Main Agent Auto-Handoff (default 250k tokens, `auto`)**
  - Extracts initial instruction, latest todo/plan, recent conversation, touched files, commands, and errors.
  - Redacts API keys, Bearer/Authorization tokens, cookies, URL passwords, and private keys, saving a `0600` markdown transcript under `~/.paseo/plugin-data/context-handoff/handoffs/`.
  - Keeps the Paseo agent ID and timeline while rotating the provider session for Codex and Antigravity. The host may carry recent history into the new session.
  - `in-place` forbids creating a successor. For native switches, `auto` can fall back to a successor only before dispatch when the source is still safe. Manual forks are unchanged.
  - `new-session` creates a standalone top-level session in the same workspace (or `cwd`) with `[Handoff]` prefix, writes previous session ID/title/transcript into the handoff prompt, and appends bidirectional clickable timeline notices between the old and successor sessions.
- **Subagent Auto-Handoff (default 200k tokens, `new-session`)**
  - Detects subagents via `parentAgentId` and `labels["paseo.parent-agent-id"]`.
  - Spawns the successor subagent nested under the same `parentId` (setting both `parent` and `labels["paseo.parent-agent-id"]` for Paseo & Atrium compatibility), preserving role prefixes (`[rd]`, `[fe]`, `[qa]`, `[cr]`, `[easy]`) and `[PASEO-EFFICIENCY-GUARD]`.
  - Notifies the unarchived parent agent with the successor ID, target model, handoff transcript path, and delayed archive schedule; when `archiveOld*` is enabled, `archiveDelayMinutes` (default `30` after successor's first completed turn, `0` immediate, `-1` never) persists pending archives in `state.json` for reload recovery.
  - **Known limitations**: Because Paseo 0.18.1 passes no API to `contribute()` and emits no plugin-ready event, overdue pending archives after a plugin reload wait until the next session or workspace event to run (persisted state is preserved, only delayed). Host archiving is unconditional (`archive_agent_request` carries only `agentId`), so even though the plugin re-validates immediately beforehand, starting a new turn in the old session right as the delay expires leaves a residual race window where that turn may be cancelled. Eliminating both limitations requires host startup hooks and conditional archive support.
- **AGY cold-cache in-place handoff (default 120k tokens / 300s idle)**
  - After a main-agent turn reaches the threshold, the next plain-text human input or `subscribe: true` child `agent-notification` after the idle gap is terminated by AGY `PreInvocation` before model invocation; the existing silent receipt then rotates the AGY-family session in place and carries the summary plus original message.
  - This is independent of the 300k `auto` / `silent` policy and preserves model and permission mode. Override with `AGENT_CTX_MAIN_COLD_THRESHOLD_TOKENS` (`0` disables) and `AGENT_CTX_COLD_GAP_SECONDS`.
  - Images/attachments, slash commands, pending permissions, non-notification `<paseo-message>` payloads and `paseo-wait-batch` background `[Message]` wakeups safely bypass interception.
- **Other providers** (default compact thresholds of 300k main / 250k subagent)
  - If an unarchived session reaches its compact threshold and supports the `/compact` slash command, sends `"/compact"` (`activeTurnBehavior: "steer"`).
  - Never re-triggers inside a compaction turn.
- **Idempotency & Reset**
  - Per-agent locking and persisted message and turn IDs prevent duplicate delivery. A confirmed rotation allows a later turn to start another cycle. The legacy compact path still uses the 85% usage guard.
- **Configurable Settings Screen**
  - Under **Settings -> Plugins -> Context Handoff**, dynamically lists available `provider/model`, `modeId`, and `thinkingOptionId` options (including `inherit / 沿用原会话`), thresholds, and archive toggles.

## Native session rotation / 双 Provider 配置

For the Antigravity path, keep built-in `antigravity` enabled and install Fan Kai’s [Better Paseo Antigravity](https://github.com/robbin/paseo-antigravity) (`better-paseo-antigravity`). These two IDs form the pair. No extra entry is needed in `config.json`. For the Codex path, merge `codex-alt` into the daemon's existing `config.json` under `agents.providers`, preserving other providers, and restart the daemon to pick up the ID. The plugin does not edit this file. Tested with Better Paseo Antigravity `831d394` and Paseo `0.21.2`.

```json
{
  "agents": {
    "providers": {
      "codex-alt": { "extends": "codex", "label": "Codex Alt", "enabled": true }
    }
  }
}
```

- Antigravity alternates directly between built-in `antigravity` and `better-paseo-antigravity`. Codex alternates between `codex` and `codex-alt`.
- Use inherited settings for same-model rotation. The peer must support the model, thinking option and inherited permission mode.
- Top-level main-controller model routing targets `antigravity/gemini-4-neon` (`xhigh`) and `codex/gpt-6.3-astra` (`high`), excluding reviewer/advisor (`Astra xhigh`, `auto-review`) and delegated workers (including routine development and QA on `Neon high` and heavy development on `Astra high` with `full-access`). Only eligible top-level controllers switching to native Codex via `route=heavy` receive `full-access`, even from daily `default` mode. Both the return to daily work and fallback on Astra failure use native Antigravity (`Neon xhigh`, `default`). Reserve `better-paseo-antigravity` and `codex-alt` for in-place rotation. Follow-ups on the same model keep the current ID.
- The plugin records a pending switch before sending the snapshot. Confirmation requires a changed session ID, matching target configuration and a successful first turn tied to the resume message. A timeout leaves the record available for reconciliation on subsequent events. Avoid resending while pending. For an explicit failure, the notice links to the saved snapshot and a later turn can retry.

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
