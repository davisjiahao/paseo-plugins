---
status: accepted
date: 2026-12-01
deciders: user, lead-agent
---

# ADR-002: V1 纯 TypeScript 内嵌本地 HTTP MCP Hub（透明聚合 + 精简元工具双模式）

`paseo-control-center` 在 V1 直接基于 `@modelcontextprotocol/sdk` 于 Plugin Server 内实现纯 TypeScript 本地 HTTP MCP Hub，与 LLM Gateway 共用 `127.0.0.1:3460`，按 `/mcp/<agent>` 暴露独立端点并统一托管上游 stdio / Streamable HTTP / SSE MCP Server 的进程保活与健康检查。每个端点支持**透明聚合模式**与**精简元工具模式**（将海量工具收敛为固定少量元工具，防止挤爆 Antigravity 约 `20KB` 的 Eager MCP 预算），并提供对 `~/.config/magpie/` 现有 24 个 MCP 配置的只读一键导入。

## Considered Options

- **选项 A（已采纳）：纯 TS 内嵌 HTTP MCP Hub（双暴露模式）** — 零外部进程依赖，与 LLM Gateway 共享单一端口与鉴权基础设施；双模式同时兼容常规 CLI（透明聚合）和存在 Eager MCP 体积预算限制的 Antigravity（精简元工具）；支持平滑导入现有 Magpie 24 MCP 配置。
- **选项 B：继续复用本机 Magpie（`3425`）作为 MCP Hub，插件仅做 UI 壳** — 无法真正替代 Magpie，仍依赖外部进程与私有配置格式。
- **选项 C：仅为各 CLI 直接写入各自独立的 stdio MCP 配置** — 每个 CLI 重复拉起多份 stdio 进程导致内存与冷启动膨胀，且无法解决 Antigravity Eager MCP `~20KB` 预算被撑爆的问题。

## Consequences

- Plugin Server 需要维护上游 MCP 连接池与单上游故障隔离：任一上游 stdio/HTTP/SSE MCP 崩溃或超时不得拖垮 Hub 或影响其他健康 MCP。
- 需要为不同 Managed CLI 的 `ClientAdapter` 精确映射各自原生 HTTP MCP 注入格式，并在写入前生成 `Takeover Snapshot`。
- 只读导入 `~/.config/magpie/` 仅解析并写入 Control Center 自有配置与 `secrets.json`，绝不修改或删除 Magpie 原配置。
