# 04: M3 Skills 权威源 5-CLI 软链矩阵、冲突零覆写保护与 SKILL.md 编辑器

**What to build:** 在 T0 底座上实现以 `~/.agents/skills/` 为权威源的 5-CLI `Skill Link` 统一治理模块与 `Skills` Tab：扫描并矩阵展示 5 CLI 软链状态（已链接 / 未链接 / 断链 / 目标漂移 / 实体目录冲突 / 普通文件冲突），固定 AGY 主软链目录为 `~/.gemini/skills/` 并只读展示其余路径与 `skills.json`；以 `lstat` 预检 + 排他 `fs.symlink` 零覆写保护实体目录与普通文件；支持一键启停、断链修复及 `SKILL.md` 在线查看与编辑保存（保留前置元数据）。

**Blocked by:** 01: T0 共享契约底座

**Status:** ready-for-agent

## 基线与追溯引用
- `01-prd.md` `v1.2 Approved`: `REQ-010`, `AC-013, 014`
- `02-impact-analysis.md` `v1.1 Approved`: `IMP-005`, `RISK-012`, `EVID-PCC-001`
- `03-tech-spec.md` `v1.3 Approved`: `DEC-008`, `CONTRACT-008`, §2.4, §8.2
- `04-test-plan.md` `v1.1 Approved`: `TC-PCC-pcc-021, 022`；`DATA-009`

## 独占文件与目录边界（严禁修改 T0 `shared/`、`server/core/`、`client/shell/` 及其他模块目录）
- `paseo-control-center/server/modules/skills/**`（替换 `index.ts` 空壳：`scanner.ts`, `symlink-mgr.ts`, `doc-editor.ts`, `rpc.ts`, `index.ts`）
- `paseo-control-center/client/tabs/skills/**`（替换 `index.tsx` 空壳：`SkillsTab.tsx`, 5-CLI 矩阵行与 `SKILL.md` 编辑器）
- `paseo-control-center/tests/skills/skills.test.ts`

## Acceptance Criteria（TDD：先红后绿，逐行中文注释）
- [ ] `TC-021`, `TC-022` 在 `tests/skills/skills.test.ts` 全绿：
  - 5 CLI 全部路径覆盖启停软链（指向 `~/.agents/skills/<name>`，关闭仅删软链不删权威源）、修复断链与漂移软链；AGY 正确管理 `~/.gemini/skills/` 并只读提示其他路径/声明式 `skills.json`；
  - 在线编辑保存 `SKILL.md` 校验合法 front matter 并保持原元数据，取消编辑或校验失败零修改；
  - 面对实体目录与普通文件两类冲突路径均明确拒绝并展示冲突路径，实体目录与普通文件内容 100% 字节原样保留；排他 `fs.symlink` 在竞态 `EEXIST` 下绝不静默 `rm` 覆写目标路径。

## 验收命令与产物路径
- 验收命令（工作区 `paseo-control-center/`）：`npm run typecheck && node --import tsx --test --test-concurrency=1 tests/skills/*.test.ts`
- 证据路径：`/tmp/opencode/pcc-m3-verify.log`
