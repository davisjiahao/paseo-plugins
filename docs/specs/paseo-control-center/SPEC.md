# Spec Index · paseo-control-center（一站式多 CLI 控制中心插件）

> 本 Spec 为标准档四文档 Gate 1–4 全部独立 `APPROVED` 后的权威装配索引（`to-spec` 产物），不替代独立基线正文，不重复拷贝大段契约。编码与验收严格以以下四份审定基线为准。

## 批准基线索引（Gate 1–4 全绿）

| 基线文档 | 审定版本与状态 | 审定正文 SHA-256 | 独立评审证据 |
| --- | --- | --- | --- |
| [使用与来源索引](README.md) | `v2.0` | — | 全部相对链接 `broken=0` |
| [领域词表](../../../paseo-control-center/GLOSSARY.md) | `v1.1` | `4c7758d1b61711c0cfb2eebeed2bdfd2e3fcab239f3883aa40a4c9037a83e66e` | Gate 1 审定 |
| [ADR-001](adr/0001-embedded-ts-llm-gateway.md) / [ADR-002](adr/0002-embedded-ts-mcp-hub.md) / [ADR-003](adr/0003-t0-foundation-and-parallel-delivery.md) | `accepted` | 见 Gate 1 报告 | Gate 1 审定 |
| [01 · PRD](01-prd.md) | `v1.2 · Approved`（Gate 1） | `a13d58fd9f9ccacca427e7db7e04182af583391363bc171ed183eed2d7ae8eb2` | `/tmp/opencode/pcc-gate1-cr-r3.md` + `/tmp/opencode/pcc-gate1-qa.md` |
| [02 · 影响分析](02-impact-analysis.md) | `v1.1 · Approved`（Gate 2） | `7843e5980ac68e5322c0a25fdef96fa5b019583f0261c1a3551c33165af35812` | `/tmp/opencode/pcc-gate2-cr-r2.md` + 4 路只读取证报告 |
| [03 · 技术方案](03-tech-spec.md) | `v1.3 · Approved`（Gate 3） | `54ef5ddc062b4db11afd37fb6c65c2c06735ed834b7b0081aef92efed1d99a71` | `/tmp/opencode/pcc-gate3-cr-r4.md` |
| [04 · 独立测试方案](04-test-plan.md) | `v1.1 · Approved`（Gate 4） | `7d6f6846fb7374a13a77c1bc96168a0848aae5122ffc34a5ac865fb5e044ff1b` | `/tmp/opencode/pcc-gate4-cr-r2.md`（27 TC / 12 DATA / 6 MOCK / 27 `未执行` EVID） |

## Problem Statement

本机开发者同时使用 5 个 AI 编码 CLI（`Antigravity`、`Codex`、`Claude Code`、`Pi`、`OpenCode`）与 `Paseo`，当前模型跨协议路由、多账号 OAuth、24 个 MCP 聚合依赖外部独立二进制 `Magpie`（`127.0.0.1:3425`），而 Skills 软链与本地 Hooks（含 `herdr` 注入的 4 处外部组）散落于多处配置，缺乏统一控制面、写前快照保护、AGY `~20KB` Eager MCP 预算控制与统一凭据隔离。

## Solution

构建单一零外部二进制的纯 TypeScript Paseo 插件 `paseo-control-center`（单一侧边栏入口 + `Providers` / `MCP` / `Skills` / `Hooks` 4 Tab + 轻量 Settings）：
- 在 `127.0.0.1:3460`（可配置、错开 Magpie `3425`、仅 loopback + Bearer、冲突 `<2s` fail-fast）提供纯 TS 内嵌 LLM Gateway（Canonical IR `4+4` + Failover + API Key/三厂商 OAuth）与本地 HTTP MCP Hub（`/mcp/<agent>`、透明聚合与 `Meta-Tool Mode` 双模式 + Magpie 24 MCP 只读导入）；
- 全部管理面仅走 Paseo Plugin RPC，凭据存于 `~/.paseo/control-center/secrets.json`（`0600`）全链路脱敏；
- 所有对 6 个受管目标的写入均需显式确认与写前 `Takeover Snapshot`（支持双前像安全还原），`herdr` 与未知外部 Hooks 在 UI/RPC 双层硬锁，Skills 禁止静默覆写实体目录或普通文件，最终通过涵盖 6 目标与间接依赖的退场清单安全平滑替代 Magpie。

## Implementation & Testing Decisions

- **并行架构（ADR-003, 03 §2.4）**：先冻结并验收 **T0 共享底座**（含 4 组强类型空壳槽与 M2→M4 共享查询 `ConfigStore.getEnabledMcpUpstreams()`），再于 4 个隔离 worktree 零冲突并行开发 **M1–M4**，最后 **M5** 合入集成、跑全量串行回归（`--test-concurrency=1`）、隔离 Paseo Daemon 真浏览器 Playwright E2E 与独立 CR。
- **核心契约与安全不变量**：见 [03 §2.5](03-tech-spec.md)（6 目标有效接管与读回语义）、[03 §3.1](03-tech-spec.md)（预览漂移、双前像还原与 `tx-journal` 对账）、[03 §3.2](03-tech-spec.md)（互斥错误分类与 OAuth 串行 `credentialEpoch`）、[03 §4.3](03-tech-spec.md)（MCP 双模式统一鉴权与 `configRevision` 淘汰）、[03 §4.4](03-tech-spec.md)（退场自检绑定指纹/端口/Token 纪元）、[03 §8](03-tech-spec.md) & [04](04-test-plan.md)（强制 `SandboxPathGuard` 与环境白名单）。

## Out of Scope

- 不内嵌任何外部 Go/Rust 二进制或 `moejs` Code Mode；不暴露非 loopback 网络；不使用 macOS Keychain 存主凭据；不做计费看板（已有 `token-ledger`）、远程 Skills 市场（已有 `d-skills`）或除 Codex/Claude/AGY 之外的新 OAuth 厂商；不自动停用/删除用户本机 Magpie 或触碰仓库其他 5 个插件的既有未提交改动。

## Ticket Breakdown（依赖拓扑）

| 票号 | 文件 | 阻塞依赖 | 对应 TC | 独立验收命令 |
| --- | --- | --- | --- | --- |
| `01` | [01-t0-foundation.md](tickets/01-t0-foundation.md) | None（可立即启动） | `TC-001`..`006`, `008` | `npm run typecheck && node --import tsx --test --test-concurrency=1 tests/core/*.test.ts` |
| `02` | [02-m1-providers-gateway.md](tickets/02-m1-providers-gateway.md) | `01` (T0) | `TC-010`..`015` | `npm run typecheck && node --import tsx --test --test-concurrency=1 tests/providers/*.test.ts` |
| `03` | [03-m2-mcp-hub.md](tickets/03-m2-mcp-hub.md) | `01` (T0) | `TC-016(协议层)`, `017`..`020` | `npm run typecheck && node --import tsx --test --test-concurrency=1 tests/mcp/*.test.ts` |
| `04` | [04-m3-skills.md](tickets/04-m3-skills.md) | `01` (T0) | `TC-021`, `022` | `npm run typecheck && node --import tsx --test --test-concurrency=1 tests/skills/*.test.ts` |
| `05` | [05-m4-hooks-retirement.md](tickets/05-m4-hooks-retirement.md) | `01` (T0) | `TC-023`, `024(退场契约)` | `npm run typecheck && node --import tsx --test --test-concurrency=1 tests/hooks/*.test.ts` |
| `06` | [06-m5-integration-e2e-cr.md](tickets/06-m5-integration-e2e-cr.md) | `02`, `03`, `04`, `05` | `TC-007`, `009`, `024(跨模块)`, `025(含016浏览器)`, `026`, `027` | `npm run typecheck && npm test && node tests/e2e/pcc.e2e.mjs --isolated` |
