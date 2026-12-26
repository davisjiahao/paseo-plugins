# Yuguang Personal Assistant

Yuguang Personal Assistant is the single Paseo adapter for a standalone local core. Read-only identity resolution, replaceable engine adapters, versioned sources, matter projections, and summary queries retain their existing behavior. Only an explicit local migration and per-turn authorization can permit one fixed read-only resume queued to the original session.

## How it works

The plugin registers host-scoped settings (disabled by default), read-only lifecycle hooks, a read-only agent tool attached only to the explicitly bound personal assistant session, and typed RPC and subscription contracts.

It reads live session and workspace snapshots through the host Paseo SDK and combines them with any registered versioned source adapters into one deduplicated matter projection. Session queries and read-only summary endpoints derive directly from the same projection without maintaining a second todo store.

## Setup

- Supported Paseo version: `>= 0.19.1` (verified against locked SDK `0.19.1` and Paseo `0.22.4` host runtime)
- Supported runtime: Paseo daemon server plugin (no client UI changes, no standalone home page); host injects `@getpaseo/plugin/*` and `zod` at load time
- Default state: disabled until explicitly enabled and bound to an eligible personal assistant session. A settings-only cold start never grants read authorization; a valid local migration must additionally match the trusted host, current settings, full bound identity, and unrevoked scope before the adapter can restore that same binding
- Default engine adapter: `hermes-acp` (additional compatible engines and read-only optional sources can be declared via trusted host settings without arbitrary script execution)

## Capabilities, data, and limits

- Verifies trusted host identity via `paseo.hosts.list().self.serverId` (fail-closed when missing), reads paginated host session/workspace snapshots (`workspaceDirectory`), pending permissions by request ID, attention reasons, and registered versioned source adapters.
- Attaches a scope-bound read-only tool (`yuguang_query_matters`) only during `agent.open.before` for verified bound interactive assistant sessions. Under the approved Option A boundary (no Paseo host core modification), RPC queries and read-only summaries are immediately available after binding; an already-open session stays `toolAttachmentStatus: "pending_reopen"` until the user manually refreshes that Agent once while idle (or after the current turn finishes if busy—never auto-interrupting active turns or fabricating open hooks), and subsequent daily chat, todo updates, and queries require no further refresh.
- Does not create a network service, execute arbitrary actions, send external messages or notifications, modify other plugins' files, or create parallel bots. The sole host write is the explicitly authorized fixed read-only resume queued once to the original session; archived, missing, expired, rebound, or revoked authorization blocks it.
- Distinguishes `not_installed`, `unavailable`, `stale`, `version_mismatch`, `unauthorized`, and `empty` states so degraded, truncated, spoofed, or unknown sources never appear as a trustworthy zero count.
