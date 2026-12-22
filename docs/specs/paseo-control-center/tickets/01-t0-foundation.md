# 01: T0 共享契约底座、安全存储/快照事务、6×ClientAdapter、单端口数据面与 4-Tab 壳层

**What to build:** 搭建 `paseo-control-center` 完整插件底座，使插件可在 Paseo `>=0.18.1` 中加载并呈现单一侧边栏入口、4 个带类型空壳 Tab 与轻量 Settings 页；完成 `127.0.0.1:3460`（可改端口、冲突 `<2s` fail-fast、仅 loopback+Bearer、零管理路由）本地 HTTP 服务、`secrets.json` `0600` 凭据库与统一脱敏器、支持预览漂移防线与双前像还原/全局锁 `tx-journal` 对账的快照事务、覆盖全部 6 目标的 `ClientAdapter`（含 Codex 节级保注释 TOML 补丁及有效配置读回校验），以及供 M1–M4 并行复用的共享测试夹具与沙箱守卫。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

## 基线与追溯引用
- `01-prd.md` `v1.2 Approved`: `REQ-001..003, 012, 013`, `NFR-03..05`, `AC-001..004, 016..019`
- `02-impact-analysis.md` `v1.1 Approved`: `IMP-001, 002, 007`, §1.2（6 目标原生 Bearer 矩阵）, `RISK-001, 009, 010`
- `03-tech-spec.md` `v1.3 Approved`: `DEC-001..004, 009`, `CONTRACT-001, 002, 005, 006`, §2.4, §2.5, §3.1, §4.2, §5.1, §8
- `04-test-plan.md` `v1.1 Approved`: `TC-PCC-pcc-001..006, 008`；`DATA-001..004, 011, 012`

## 独占文件与目录边界（严禁触碰仓库其他 5 插件与 `.gitignore`）
- `paseo-control-center/paseo-plugin.json`（声明 `requirements.paseo: ">=0.18.1"`）、`package.json`（`typecheck`, `test` 含 `--test-concurrency=1`）、`tsconfig.json`（`lib: ["ES2023"]` 无 DOM lib）
- `paseo-control-center/index.server.ts`、`index.client.tsx`
- `paseo-control-center/shared/{types,rpc,settings,constants,budget,magpie-detect}.ts`
- `paseo-control-center/server/core/{paths,clock,faults,lifecycle,atomic-fs,redactor,secrets-vault,config-store,snapshot-service,takeover-tx,http-server,module-context}.ts`
- `paseo-control-center/server/core/adapters/{types,toml-patcher,agy,codex,claude,pi,opencode,paseo,index}.ts`
- `paseo-control-center/client/shell/{ControlCenterScreen,SettingsScreen,TakeoverModal,styles}.tsx`
- **4 组强类型空壳占位槽**（供 M1–M4 原地替换，零改入口）：`server/modules/{providers,mcp,skills,hooks}/index.ts` 与 `client/tabs/{providers,mcp,skills,hooks}/index.tsx`
- 共享测试底座与核心测试：`paseo-control-center/tests/core/helpers/**`（`SandboxPathGuard`, `sandbox.ts`, `fixtures.ts`）与 `paseo-control-center/tests/core/core.test.ts`

## Acceptance Criteria（TDD：先红后绿，逐行中文注释）
- [ ] `paseo-plugin.json`、`package.json`、`tsconfig.json` 及全部 T0 模块与 4 空壳槽通过 `npm run typecheck`（0 错误，无 DOM 类型依赖，PascalCase Lucide 图标）。
- [ ] `TC-001`..`TC-006`, `TC-008` 在 `tests/core/core.test.ts` 全绿：
  - 6 目标只读扫描 0 写入，精确识别 6 种状态；
  - 6 目标有效接管与语义读回（Codex 切活动 `model_provider="pcc"` + 停用旧 `3425` MCP + 禁 `bearer_token` + 保注释；Pi 同事务改 `models.json`+`settings.json` 活跃/回退；Paseo 改 `metadataGeneration`；AGY `providers` & Paseo `mcp` 拒接 `DIMENSION_NOT_APPLICABLE`；`Missing` 新建与还原删除）；
  - 预览版本漂移 `PREVIEW_STALE` 零写入、双前像还原（失败回滚至 `preRestoreImageId`）、终态 journal 重试失败返回 `unknown_journal_persist_failed`、`activeInProcess` 与无 journal 还原对账（含 `idempotent` 丢包）；
  - `secrets.json` `0700`/`0600`、`chmod` 失败硬拒绝、坏 JSON 零覆写、全链路 `Redactor`（`<8` 全掩码 `****`）；
  - `127.0.0.1:<port>` 仅 loopback、无/错 Bearer 拒绝、`3460` 占用 `<2s` fail-fast 且 `3460`/`3425` 占位存活、`PluginCleanup` 释放端口零残留；
  - `ConfigStore.getEnabledMcpUpstreams()` 与 `shared/magpie-detect.ts` `isMagpieUrl()` 就绪。

## 验收命令与产物路径
- 验收命令（工作区 `paseo-control-center/`）：`npm install && npm run typecheck && node --import tsx --test --test-concurrency=1 tests/core/*.test.ts`
- 证据路径：`/tmp/opencode/pcc-t0-verify.log`（测试日志与 diff 摘要）
