---
status: accepted
date: 2026-12-01
deciders: user, lead-agent
---

# ADR-003: T0 共享契约底座冻结与 M1–M4 四路 Worktree 并行交付

为在可控上下文内高效完成四合一插件开发且避免多人/多 Agent 并发修改同一文件引发合并冲突，本项目在四文档 Gate 1–4 通过后采用分阶段并行交付结构：先冻结并合并 **T0 底座**（`shared/` 领域类型与协议契约、`server/core/` 单端口 HTTP/Auth/Storage/Secrets/Snapshot/ClientAdapter 骨架、`client/shell/` 侧边栏与 4-Tab 壳层），随后拆分为 **M1（Providers + LLM Gateway）**、**M2（MCP Hub）**、**M3（Skills）**、**M4（Hooks + Magpie 退场）** 四个互不重叠目录边界的独立 `git worktree` 并行实施，最后在 **M5** 汇总集成、完成独立真浏览器 E2E 验收与独立 CR。

## Considered Options

- **选项 A（已采纳）：T0 先行冻结底座 → M1–M4 4-worktree 并行 → M5 集成验收** — 公共契约、端口路由注册表、凭据与快照核心先在 T0 稳定，M1–M4 按独立子目录与路由挂载点并行开发，合并冲突接近零，且每张工单上下文可控制在约 100K 内。
- **选项 B：单 worktree 串行依次开发全部四大模块** — 串行周期长，单分支改动面过大不利于切片评审与局部回归。
- **选项 C：不先做 T0 直接四路并行** — 四路各自修改 `package.json`、`index.server.ts`、`index.client.tsx`、共享类型与存储层，必将产生大量合并冲突与契约漂移。

## Consequences

- `03-tech-spec.md` 必须明确冻结 T0 的模块注册接口（服务端路由注册、客户端 Tab 注册、`ClientAdapter` 接口、`SecretsVault` 与 `SnapshotService` 契约），并定义 M1–M4 的物理目录独占边界。
- 仓库 `main` 分支当前存在其他插件的未提交改动；所有新开发 worktree 基于干净基线创建，严禁触碰 `paseo-control-center/` 与 `docs/specs/paseo-control-center/` 之外的任何文件。
