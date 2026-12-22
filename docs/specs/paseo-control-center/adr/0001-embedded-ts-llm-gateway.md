---
status: accepted
date: 2026-12-01
deciders: user, lead-agent
---

# ADR-001: 纯 TypeScript 内嵌精简 LLM Gateway（零外部二进制）

`paseo-control-center` 在 Plugin Server 进程内直接实现纯 TypeScript 精简 LLM Gateway（监听统一本地端口 `127.0.0.1:3460`），随 Paseo Plugin Server 生命周期自动启停，负责 OpenAI（Chat Completions + Responses API）、Anthropic Messages 与 Gemini 双向非流式/流式协议桥接、路由组 Failover 与多账号池（全协议 API Key/中转 + 一期 Codex/Claude/Antigravity OAuth）。核心协议转换与 OAuth 边界参考 `yetone/magpie`（MIT）与 `cheaper-inference/OmniRoute`（MIT）源码按需精简移植，不打包或拉起独立外部二进制守护进程。

## Considered Options

- **选项 A（已采纳）：纯 TS 内嵌精简网关** — 与 Paseo 插件标准 Node/TS 运行时完全一致，通过 `paseo plugin add` 一键分发无需跨平台编译或签名外部二进制，与 Plugin Server 共享配置/状态/日志且零孤儿进程风险。
- **选项 B：内置或托管 Magpie / 外部 Go·Rust 网关二进制** — 复用现成实现更快，但引入跨架构二进制分发、独立进程保活、版本漂移与双份状态同步问题，违背“一站式原生替代 Magpie”的目标。
- **选项 C：仅写各 CLI 原生配置文件，不提供本地网关** — 无法实现跨协议路由（如让 Claude Code / Pi / OpenCode 透明调用不同协议上游），也无法实现多账号限流自动 Failover。

## Consequences

- 必须严格控制移植范围，仅实现双向协议桥接、路由组 Failover 与一期 3 家 OAuth（Codex/Claude/AGY），避免复刻大而全的计费或监控系统（由既有 `token-ledger` 负责）。
- 网关与 MCP Hub 共用 `127.0.0.1:3460`（错开 Magpie `3425`），强制 loopback 绑定、Bearer Token 鉴权及端口冲突 fail-fast，确保可与 Magpie 安全并行过渡。
- 凭据统一落 `~/.paseo/control-center/secrets.json`（`0600`），避免后台网关刷新 OAuth token 时触发 macOS Keychain 交互弹窗阻塞。
