# 06: M5 四路集成、全量串行回归、隔离 Paseo 真浏览器 Playwright E2E 与独立 CR

**What to build:** 将 M1–M4 四个独立 worktree 分支顺序合入集成分支，补齐跨模块集成测试、沙箱强隔离与零泄露审计测试、隔离 Paseo Daemon (`0.18.2`) + 独立 Chrome Profile 的真浏览器 Playwright E2E（含故障 M2 行内按钮真实点击重启闭环），产出完整 27 条 `EVID` 实测证据并经独立 QA 验收与独立 CR 双轴评审收口。

**Blocked by:** 02 (M1), 03 (M2), 04 (M3), 05 (M4)

**Status:** ready-for-agent

## 基线与追溯引用
- 全量四基线：`01-prd.md` `v1.2`、`02-impact-analysis.md` `v1.1`、`03-tech-spec.md` `v1.3`、`04-test-plan.md` `v1.1`
- 对应 TC：`TC-PCC-pcc-007, 009, 024(跨模块联动), 025(含016浏览器重启), 026, 027`

## 独占文件与目录边界（严禁修改仓库其他 5 插件与 `.gitignore`）
- `paseo-control-center/tests/integration/{cross-module,sandbox,compat}.test.ts`
- `paseo-control-center/tests/integration/smoke/run.ts`（可选真 CLI/厂商冒烟入口，缺外部授权按阻塞单独记证）
- `paseo-control-center/tests/e2e/pcc.e2e.mjs`（参照 `paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs --isolated`）

## Acceptance Criteria（独立 QA 实测 + 独立 CR 评审）
- [ ] 合入 M1–M4 零冲突，全量 `npm run typecheck && npm test`（文件级 `--test-concurrency=1`）全部通过，零残留测试端口/子进程。
- [ ] `TC-007`（跨模块真实特征串全盘/RPC/日志泄露扫描 = 0）、`TC-009`（数据面全路径 Bearer 鉴权与管理路由 404 隔离）、`TC-024`（M2→M4 真实跨模块退场联动）全绿。
- [ ] `TC-025`（真浏览器 `node tests/e2e/pcc.e2e.mjs --isolated`）：独立 Paseo Daemon + 独立 Chrome Profile 下验证单一侧边栏入口、4 Tab、Settings、键盘焦点与校验失败保留非敏感输入、完整接管预览→确认→一键还原、**从故障 M2 行真实点击重启按钮触发恰一次 `pcc.mcp.restart_server(serverId="M2")` 并恢复调用成功且 M1 15/15 全绿**、DOM/网络响应零明文凭据、console error = `0`。
- [ ] `TC-026`（`SandboxPathGuard` `realpath` 越界拒绝、子进程环境白名单、根外只读哨兵 SHA-256 零变动、主仓其他插件既有脏文件基线增量 diff = `0`、`finally` 资源零残留）全绿。
- [ ] `TC-027`（兼容与 Expand→Migrate→Restore 回退演练；需真实厂商账号的线上 OAuth 冒烟按授权如实记录通过或未测/阻塞）。
- [ ] 27 条 `EVID` 证据落盘，独立 CR（`reviewer-codex-astra`）审全量代码 diff 获 `APPROVED` 后方可向用户申请安装/提交授权。

## 验收命令与产物路径
- 验收命令（工作区 `paseo-control-center/`）：`npm run typecheck && npm test && node tests/e2e/pcc.e2e.mjs --isolated`
- 证据路径：`paseo-control-center/tests/e2e/artifacts/` 与 `/tmp/opencode/pcc-m5-qa-report.md`、`/tmp/opencode/pcc-m5-cr-report.md`
