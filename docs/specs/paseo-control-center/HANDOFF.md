# paseo-control-center · 交接快照

- **仓库**: `/Users/didi/paseo-plugins`（新建 `paseo-control-center/`；勿碰 `main` 现有 42 个未提交文件）
- **档位**: 标准档（新子系统+公共契约+4 模块并行），走 `dev-workflow.md` §2 四文档 Gate1–4 → `to-spec` → `to-tickets` → SDD/TDD，未出票不派 `[rd]`/`[fe]`
- **状态**: `grill-with-docs` Round 1–3 全锁定，**新会话禁重问下列决策**。

## 1. 已锁定边界（Q1–Q11 + 收口 1–2）

1. **形态(Q1)**: `paseo-control-center`，单一侧边栏 + 4 Tab（`Providers`/`MCP`/`Skills`/`Hooks`）；Settings 仅放端口、备份与同步策略。
2. **受管 CLI(Q2)**: 5 CLI：`Antigravity(agy)`、`Codex`、`Claude Code`、`Pi`、`OpenCode` + `~/.paseo/config.json`，经 `ClientAdapter` 扩展。
3. **LLM 网关(Q3/Q7·ADR-001)**: 纯 TS 内嵌精简网关（零外部二进制，随 Plugin Server 启停），参考 `yetone/magpie`(MIT) 与 `cheaper-inference/OmniRoute`(MIT) 移植 OpenAI(Chat+Responses)/Anthropic/Gemini 双向流式转换与路由组 Failover。
4. **多账号(Q6/Q8)**: 内置；全协议 API Key/中转多号池 + 一期 **Codex/Claude/Antigravity** OAuth 多号与限流切号。
5. **MCP Hub(Q4/Q9·ADR-002)**: V1 纯 TS 内嵌本地 HTTP MCP Hub（`@modelcontextprotocol/sdk`），`/mcp/<agent>`，托管 stdio/HTTP/SSE 保活；支持**透明聚合**+**精简元工具模式**(防挤爆 AGY 20KB 预算)；支持只读一键导入 `~/.config/magpie/` 现有 24 MCP。
6. **Skills & Hooks(Q5/Q10)**: Skills 以 `~/.agents/skills/` 为权威源管 5-CLI 软链启停/冲突/`SKILL.md` 编辑；Hooks 双层管理——CLI 本地 hooks（AGY `personal-core/hooks.json`、Claude/Codex/OpenCode/Pi，**`herdr` 等外部组默认只读锁**）+ Paseo 生命周期规则与日志。
7. **端口与共存(收口1)**: 共用 `127.0.0.1:3460`（错开 Magpie `3425`，仅 loopback+Bearer Token，冲突 fail-fast）；禁静默覆写，显式单 CLI 接管、改前自动 `Takeover Snapshot` 一键还原。
8. **凭据(收口2)**: `~/.paseo/control-center/secrets.json`（`0600`，避 macOS Keychain 弹窗阻塞），前端脱敏。
9. **并行交付(Q11·ADR-003)**: 四文档后冻结 **T0 底座**（`shared/`、`server/core/`、`client/shell/`），**M1(Providers+LLM)/M2(MCP)/M3(Skills)/M4(Hooks+退场)** 4-worktree 并行，M5 集成 + 真浏览器 E2E + 独立 CR。

## 2. 本机事实（免重查）

- macOS arm64；Paseo `0.18.1`；已装 26 插件；启用 Provider：`antigravity`/`codex`/`pi`（`claude`/`opencode` 本地配置存在）。
- `/Users/didi/.local/bin/magpie` 托管 24 MCP（7 活跃经 `/mcp/magpie/hub/<agent>` 注入 5 CLI）及 Claude/Pi/OpenCode 跨协议路由。
- 已有路径：`~/.paseo/config.json`、`~/.codex/config.toml`、`~/.claude/settings.json`、`~/.claude.json`、`~/.gemini/config`、`~/.gemini/settings.json`、`~/.agents/skills`、`~/.pi/agent`、`~/.config/magpie/`。
- 术语：`Managed CLI`、`Upstream Account`、`Routing Group`、`Protocol Bridge`、`MCP Hub Endpoint`、`Skill Link`、`Managed Hook`、`Takeover Snapshot`。

## 3. 新会话下一步

1. **Gate1**: 读 `/Users/didi/.agents/templates/workflow-specs/README.md` 与 `01-prd.md`，产 `paseo-control-center/GLOSSARY.md`、`docs/specs/paseo-control-center/adr/0001..0003`、`01-prd.md`，派 `reviewer-codex-astra` 审 + `qa-codex-sol` 补可测性。
2. **Gate2**: 调 `list_profiles` 派只读子 Agent 查 `yetone/magpie`&`OmniRoute` 源码边界、本机 5-CLI schema/`herdr` 边界、本仓 SDK `0.17.5+` 规范 → 产 `02-impact-analysis.md` 过 Gate2。
3. **Gate3–4 & 拆票**: 产 `03-tech-spec.md`（冻结 T0 契约）→ 独立 `qa` 写 `04-test-plan.md` → `cr` 复核 → `to-spec` → `to-tickets`（T0 → M1–M4 并行 → M5 集成 E2E）。
