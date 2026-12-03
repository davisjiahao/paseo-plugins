# Auto Retry

Automatically detects transient network failures, HTTP 429/502/503/504 errors, unknown transient errors (Layer 3), and disguised `agy` network-completion turns (`⚠ There was a network issue connecting to the server, please try again.`), probes network recovery, and resumes sessions safely with configurable backoff.

## Requirements

- Paseo `>=0.17.5`

## Data and privacy

All error text is sanitized locally on the daemon host before rule matching, history persistence, timeline card emission, or settings display (`Authorization`, `Cookie`, `token`, `api_key`, `secret`, `password`, etc. are replaced with `[REDACTED]`, truncated to `<= 240` characters). State is persisted exclusively under `~/.paseo/plugin-data/auto-retry/`. No telemetry or external requests beyond optional lightweight DNS/TCP reachability checks are sent.
