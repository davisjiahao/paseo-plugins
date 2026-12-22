Session Fresh watches active top-level agent sessions for high context growth and Prompt Cache TTL expiration, then surfaces non-blocking reminders with one-click split into a fresh session.

When a main session grows past the configured context threshold or sits idle past the Prompt Cache TTL window, Session Fresh displays a composer pill above the input showing current context size, idle minutes, and estimated uncached cost of continuing. Clicking the pill opens a popover to launch a fresh session in the same workspace with the current composer draft and an optional redacted summary of the last assistant reply.

Session Fresh also adds a composer action button and a `/fresh` slash command for switching to a sub-question on demand, plus an optional compact timeline tip card after heavy turns. Subagents, background agents, and scheduled agents are automatically skipped.

Configure context thresholds, cache TTL minutes, default summary attachment, timeline tips, and optional source archival under Settings > Plugins > Session Fresh.

All data stays local on the Paseo daemon. Session Fresh reads agent metadata and recent timeline entries from the local Paseo API, redacts common secret patterns before carrying over a summary, and never calls external services.
