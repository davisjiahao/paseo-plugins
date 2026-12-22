# 05: M4 双层 Hooks（herdr 硬只读锁 + Paseo 生命周期规则）与 Magpie 退场清单

**What to build:** 在 T0 底座上实现双层 Hooks 治理、`MagpieRetirementScanner` 与 `Hooks` Tab（含退场清单面板）：① CLI 本地 hooks 层通过 `HookOwnershipClassifier` 精准识别 4 处 `herdr` 注入特征与 `external-unknown` 并在 UI 与后端 RPC 双层硬只读锁定，编辑混存 JSON 文件用户组前先自动生成 `Takeover Snapshot` 并结构保真保留受保护条目及未知字段，Pi 独立扩展文件物理只读；② Paseo 生命周期层通过 `server.addHook` 注册可启停规则并输出脱敏环状执行日志；③ Magpie 退场清单综合 6 目标 × 适用维度、Pi `settings.json` fallback、Paseo `metadataGeneration`、T0 `config.getEnabledMcpUpstreams()` + `isMagpieUrl()` 与绑定指纹/端口/Token 纪元的自检，精准判定 `safeToRetire`。

**Blocked by:** 01: T0 共享契约底座

**Status:** ready-for-agent

## 基线与追溯引用
- `01-prd.md` `v1.2 Approved`: `REQ-011, 014`, `NFR-04, NFR-05`, `AC-015, 020`
- `02-impact-analysis.md` `v1.1 Approved`: `IMP-006`, `RISK-002, 007`, `EVID-PCC-001, 002`
- `03-tech-spec.md` `v1.3 Approved`: `DEC-008, 009`, `CONTRACT-009`, §2.4, §4.2.1(M2→M4 视图), §4.4, §7.2, §8.2
- `04-test-plan.md` `v1.1 Approved`: `TC-PCC-pcc-023, 024(退场契约)`；`DATA-010`；`MOCK-006`

## 独占文件与目录边界（严禁修改 T0 `shared/`、`server/core/`、`client/shell/` 及其他模块目录）
- `paseo-control-center/server/modules/hooks/**`（替换 `index.ts` 空壳：`classifier.ts`, `cli-hooks.ts`, `paseo-hooks.ts`, `retirement.ts`, `rpc.ts`, `index.ts`）
- `paseo-control-center/client/tabs/hooks/**`（替换 `index.tsx` 空壳：`HooksTab.tsx`, `RetirementPanel.tsx`, 锁定徽标 `pcc-hook-lock-badge-<id>` 与安全退场横幅 `pcc-retirement-safe-banner`）
- `paseo-control-center/tests/hooks/hooks-retirement.test.ts`

## Acceptance Criteria（TDD：先红后绿，逐行中文注释）
- [ ] `TC-023`, `TC-024(退场契约)` 在 `tests/hooks/hooks-retirement.test.ts` 全绿：
  - `herdr`（覆盖 4 处特征）与 `external-unknown` 组经 UI 与 `pcc.hooks.save_cli` 后端 RPC 均硬拒绝（`PROTECTED_HOOK_LOCKED`），整文件 SHA-256 0 字节变动；
  - 混存文件编辑用户组前自动生成 `Takeover Snapshot`，更新后受保护条目命令/匹配范围/参数/顺序/未知字段/归属 100% 不变；
  - Paseo 生命周期探针规则关闭时不触发、开启时仅执行一次且日志可见并脱敏；
  - 消费 T0 `config.getEnabledMcpUpstreams()` 验证导入后启用（阻断）、禁用（解除）、覆盖为非 3425 URL（解除）三路径；
  - 4 个强制 `safeToRetire === false` 反例全部准确阻断：① 同端口配置漂移未重检；② 仅剩 Pi `settings.json` fallback 引用 `magpie/...`；③ 仅剩 Paseo `metadataGeneration` 引用 `magpie/...`；④ 仅剩启用中指回 `3425` 的导入项；另验证改端口使旧自检立即失效、`Missing` 目标与 `AGY providers`/`Paseo mcp` (`not_applicable`) 不阻断、全程不停止/删除模拟 Magpie 占位进程与源目录。

## 验收命令与产物路径
- 验收命令（工作区 `paseo-control-center/`）：`npm run typecheck && node --import tsx --test --test-concurrency=1 tests/hooks/*.test.ts`
- 证据路径：`/tmp/opencode/pcc-m4-verify.log`
