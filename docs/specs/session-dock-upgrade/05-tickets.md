# `session-dock` 升级拆票索引（`05-tickets.md`）

> 需求号：`SD-001` ｜ 依据：[01 PRD](01-prd.md)、[02 影响分析](02-impact-analysis.md)、[03 技术方案](03-tech-spec.md)、[04 测试方案](04-test-plan.md)（均 `v1.2` / `Approved`）

按垂直切片与依赖拓扑拆为 5 票，严格先完成 T1–T4 编码与单测，再进入 T5 独立 QA 实跑验收、独立 CR 与授权后宿主切换。

| 票号 | 切片名称 | 前置依赖 | 关联 `01–04 v1.2` 章节 | 对应 `TC` | 精确目标文件清单 | 验收命令 |
| --- | --- | --- | --- | --- | --- | --- |
| **T1** | 重命名骨架 + 无自锁迁移 + 脱敏补齐 + 守护脚本同步 | Gate 1–4 `Approved` | `01` §1–2；`02` §2–3；`03` §2.1, §3.2, §5；`04` §3 | `TC-SD001-08, 09, 11` | `git mv subagent-dock session-dock`、`manifest.json`、`package.json`、`README.md`、`server/state.ts`（`readStateFileUnlocked` + 幂等迁移 + `autoSteerRecords`）、`server/redact.ts`（裸 `token=` + `stripUnverifiedCommitSha`）、`/Users/didi/.gemini/config/plugins/personal-core/scripts/personal_core_guard.py`（尊重 `PASEO_HOME`，优先读 `session-dock/state.json` 回退旧路径） | `cd /Users/didi/paseo-plugins/session-dock && npm test` 与 `python3 -m unittest`（`personal_core_guard.py` 对应测试） |
| **T2** | 零 Token 规则引擎 + Settings/RPC 共享契约 | T1 | `01` §3–4, §6；`03` §2.2, §3.3, §4；`04` §3 | `TC-SD001-01..03` | `shared/hud-rules.ts`、`shared/settings.ts`、`shared/rpc.ts` | `cd /Users/didi/paseo-plugins/session-dock && npm test`（覆盖 `TC-SD001-01..03`） |
| **T3** | 服务端自动 Steer + 小模型摘要器 + RPC Handler | T1, T2 | `01` §4–5；`02` §3；`03` §3.1–3.2, §4, §5；`04` §3 | `TC-SD001-04..07, 10` | `server/auto-steer.ts`、`server/summarizer.ts`、`server/rpc.ts`、`server/hooks.ts`、`index.server.ts` | `cd /Users/didi/paseo-plugins/session-dock && npm test`（覆盖 `TC-SD001-04..07, 10`） |
| **T4** | 客户端时间线监控 + 单卡片 `.sd-card` 融合 + 胶囊/设置页 | T2, T3 | `01` §3, §5–6；`03` §2.2, §3.3, §5；`04` §3 | `TC-SD001-12..15` | `client/timeline-monitor.ts`、`client/settings-screen.tsx`、`client/web.ts`、`index.client.tsx` | `cd /Users/didi/paseo-plugins/session-dock && npm run typecheck && npm test` |
| **T5** | 独立 QA 真实入口验收 + 独立 CR 代码审查 + 授权后宿主切换 | T4 | `02` §3.3；`04` §4–7 | `TC-SD001-16..19` | 真实 `pi`/`grok` 冒烟、隔离 `PASEO_HOME` 真浏览器 E2E、独立 CR、用户授权后切换 `~/.paseo/config.json` | 真实 `pi`/`grok` CLI 冒烟 + `e2e` 技能真浏览器脚本 |
