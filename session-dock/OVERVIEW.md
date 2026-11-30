Session Dock adds a persistent session status & subagent panel above the agent composer for eligible top-level main sessions (never rendered inside subagent sessions).

Each panel combines zero-token live session supervision (for both the main session and active non-background child agents), periodic progress summaries (`subagentSummaries` for eligible children), manual steer controls (for eligible main or child agents; auto-steer remains main-session-only), and a live child-agent list with inline alert badges, summaries, inline steer buttons, click-to-navigate, and quick archive. A composer pill lets you collapse or expand the panel at any time.

Requires Paseo >= 0.17.5 on desktop or web clients.

Changelog:
- v1.3: Extended zero-token HUD rules, small-model progress summaries (`subagentSummaries`), inline alert/summary/steer UI, header/HUD alert aggregation, and manual steer RPC to eligible child agents (auto-steer and Dock/pill rendering remain top-level main-session-only).
