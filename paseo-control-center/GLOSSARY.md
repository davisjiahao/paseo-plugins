# Paseo Control Center

Unified local control plane inside Paseo for managing LLM providers and accounts, MCP servers, Skills links, and Hooks across local AI coding CLIs and Paseo itself.

## Language

### Core & Takeover

**Managed CLI**:
A local AI coding CLI or host runtime whose provider, MCP, skill, or hook configuration can be inspected, taken over, and restored by Paseo Control Center (`Antigravity`, `Codex`, `Claude Code`, `Pi`, `OpenCode`, and `Paseo`).
_Avoid_: Target app, agent binary, client tool

**Client Adapter**:
A per-CLI integration boundary that reads, validates, snapshots, writes, and restores one Managed CLI's native configuration format.
_Avoid_: Driver, plugin wrapper, config script

**Takeover Snapshot**:
An immutable, timestamped backup of a Managed CLI's original configuration files captured automatically before any takeover or configuration write, used for one-click byte-exact restoration.
_Avoid_: Temp backup, diff cache, rollback log

**Credential Vault**:
The isolated local secret store owned by Control Center that holds sensitive API keys, OAuth tokens, MCP secrets, and the local gateway Bearer token, never disclosed in plaintext to the UI or logs.
_Avoid_: Keychain store, config secrets, env dump

### Providers & LLM Gateway

**Upstream Account**:
A single credentialed provider identity—either an API key / relay endpoint or an OAuth session—capable of serving LLM requests and tracked independently for health, cooldown, and authentication state.
_Avoid_: Provider key, auth profile, token slot

**Routing Group**:
A named logical model pool that maps client-requested model aliases to an ordered set of Upstream Accounts with failover and cooldown rules.
_Avoid_: Model group, load balancer, provider preset

**Protocol Bridge**:
The bidirectional translation layer converting non-streaming and streaming LLM traffic among OpenAI (Chat Completions and Responses API), Anthropic Messages, and Gemini protocol families.
_Avoid_: Proxy adapter, API converter, format shim

### MCP Hub

**MCP Hub Endpoint**:
A per-agent local MCP entrypoint exposed by Control Center that serves an assigned subset of upstream stdio, HTTP, or SSE MCP servers.
_Avoid_: MCP URL, proxy route, tool gateway

**Transparent Proxy Mode**:
An MCP Hub exposure mode that registers every enabled upstream MCP tool directly on an MCP Hub Endpoint without meta-wrapping.
_Avoid_: Direct mode, raw pass-through

**Meta-Tool Mode**:
An MCP Hub exposure mode that collapses upstream tools behind a fixed minimal set of discovery and invocation meta-tools so large catalogs do not exhaust a Managed CLI's eager tool budget.
_Avoid_: Compact mode, lazy MCP, tool wrapper

### Skills & Hooks

**Skill Link**:
A symbolic link placed in a Managed CLI's skills directory pointing to an authoritative skill directory managed by Control Center, tracked for enabled state, broken target, drift, or real-path conflict.
_Avoid_: Skill copy, synced skill, skill alias

**Managed Hook**:
An event-triggered rule governed across two layers: native Managed CLI local hooks and Paseo plugin lifecycle hook rules.
_Avoid_: Event script, trigger rule

**Protected Hook Group**:
A group of local CLI hooks owned by an external tool (such as `herdr`) or of unverified external provenance that Control Center labels and locks read-only to prevent accidental modification.
_Avoid_: System hook, frozen hook, external config
