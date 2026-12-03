Context Handoff monitors completed agent turns and automatically transfers work to a fresh session before the context window saturates, while keeping `/compact` as a safety fallback.

## How it works

After each completed turn (`agent.turn.after`), the server hook inspects context usage (`contextWindowUsedTokens`) and distinguishes main sessions from delegated subagents via `parentAgentId` and the `paseo.parent-agent-id` label.

- **Main agents** (default threshold: 300,000 tokens): extracts the original objective, recent conversation, latest todo/plan, touched files, commands, and errors; redacts credentials; writes a private markdown archive (`0700` directory, `0600` file) under `~/.paseo/plugin-data/context-handoff/handoffs/`; starts a new top-level session in the same workspace (including the old session ID, title, and transcript path in its prompt); and appends bidirectional clickable notice rows on both the old and successor timelines.
- **Subagents** (default threshold: 250,000 tokens): starts a replacement subagent nested under the same parent (`parent` and `paseo.parent-agent-id`), preserves role prefixes (`[rd]`, `[fe]`, `[qa]`, `[cr]`, `[easy]`) and efficiency guard instructions, notifies the parent agent with the successor ID and archive schedule, and delays archiving the old session via `archiveDelayMinutes` (default `30` minutes after the successor completes its first turn, `0` immediate, `-1` never) when `archiveOld*` is enabled.
- **Known limitations**:
  - **Delayed archive & startup visibility**: Paseo 0.18.1 calls `contribute()` without an API handle and emits no plugin-ready event, so after a plugin reload any overdue pending archives wait for the next session or workspace event to be processed (records are persisted, only delayed).
  - **Unconditional archive RPC race**: Because `archive_agent_request` is unconditional (`agentId` only, without `expectedProvider` or session-generation preconditions), even with lock-free switch-intent tracking and double pre-archive re-validation, a narrow millisecond host-side race window remains between an already-queued archive RPC and a newly committed native provider switch (or new turn). Eliminating this race completely requires host-side conditional archiving.
  - **Uncommitted switch grace visibility**: Because public server hooks do not yet emit a `provider_switch.failed` event, uncommitted native switch grace protection relies on a fixed in-memory intent TTL (`30s`) plus scheduled recovery rechecks; extreme slow target launches that exceed the 30s grace window before failing or committing fall under this host protocol visibility boundary.
- **`/compact` fallback** (default thresholds: 350,000 main / 300,000 subagent): if an unarchived session reaches its compaction threshold and exposes the `/compact` command, sends `/compact` with steer behavior. Compaction turns themselves are ignored to prevent loops.
- **Deduplication**: each agent has a per-agent in-memory lock and persisted state (`state.json`) so handoff runs at most once unless a subsequent `/compact` drops usage below 85% of the handoff threshold.

## Setup and requirements

- Requires Paseo `>=0.17.5`.
- Configure thresholds, target `provider/model`, `modeId`, `thinkingOptionId`, and archive behavior in **Settings > Plugins > Context Handoff**. Leaving a target field empty inherits from the source session where compatible.

## Data and privacy

The plugin reads agent snapshots and projected timeline entries locally on the daemon host, redacts common secrets (API keys, Bearer/Authorization headers, cookies, URL passwords, private key blocks), and writes handoff transcripts and state files solely to `~/.paseo/plugin-data/context-handoff/`. No data is sent to external services.
