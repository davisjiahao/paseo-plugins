# paseo-control-center · 阶段执行交接快照（Gate 1–4 全过 · T0 底座 8/8 验绿 · 待授权提交 T0 并启动 M1–M4 四路并行）

- **主仓库**: `/Users/didi/paseo-plugins`（`main` @ `536266fa406116fdb268e130db992aa6d26e1dd7`；严禁碰其他 5 插件既有脏文件）
- **T0 隔离 worktree**: `/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-t0`（`workspaceId=wks_fd251f973a029460`，分支 `feat/pcc-t0`）
- **业务权威边界**: `/Users/didi/paseo-plugins/docs/specs/paseo-control-center/HANDOFF.md`（Q1–Q11 + 收口 1–2 全锁定，禁重问用户）

## 已完成全部前置与 T0 底座

1. **四文档 Gate 1–4 全部 `Approved` + `SPEC.md` + `tickets/01..06`**（64 相对链接 `broken=0`）：
   - `01-prd.md` `v1.2` (`a13d58fd...eb2`), `02-impact-analysis.md` `v1.1` (`7843e598...812`), `03-tech-spec.md` `v1.3` (`54ef5ddc...a71`), `04-test-plan.md` `v1.1` (`7d6f6846...ff1b`, 27 TC / 12 DATA / 6 MOCK)
   - `SPEC.md` + `tickets/{01-t0-foundation,02-m1-providers-gateway,03-m2-mcp-hub,04-m3-skills,05-m4-hooks-retirement,06-m5-integration-e2e-cr}.md`
2. **Ticket 01（T0 共享契约底座）实测全绿（未 commit）**：
   - `cwd=/Users/didi/.paseo/worktrees/3bg7ykgs/pcc-t0`，`git status --short` 仅 `?? paseo-control-center/`（45 生产文件 + 5 测试文件 + `package-lock.json`，零污染其他插件）
   - 实测证据（已亲读原始输出 `/tmp/opencode/pcc-t0-verify.log`）：`npm run typecheck` (`tsc --noEmit`) **0 错误**；`node --import tsx --test --test-concurrency=1 tests/core/*.test.ts` **8/8 通过、0 失败、0 跳过（2.11s）**，完整覆盖 `TC-PCC-pcc-001..006, 008`。

## 精确下一步（等待用户授权后立即推进）

1. **获用户授权后**：在隔离分支 `feat/pcc-t0`（注意添加 `paseo-control-center/.gitignore` 忽略 `node_modules/`，不碰根目录 `.gitignore`！）创建本地 T0 基线 commit（**不 push、不碰 `main`**），同时可将 `docs/specs/paseo-control-center/` 同步或保留于主仓供引用。
2. **4-worktree 零冲突并行派发 M1–M4**：
   - 用 `paseo workspace create --isolation worktree --path /Users/didi/paseo-plugins --project prj_8208b5e885074166 --mode branch-off --base feat/pcc-t0 --new-branch feat/pcc-m{1,2,3,4} --worktree-slug pcc-m{1,2,3,4}` 创建 4 个独立 worktree；
   - 并行派 4 个 `[rd]` `worker-agy-neon` 按 `tickets/02..05` 在各自独占目录（`server/modules/{providers,mcp,skills,hooks}/`、`client/tabs/{providers,mcp,skills,hooks}/`、`tests/{providers,mcp,skills,hooks}/`）实施 TDD 并跑各自验收命令（每棒 180K 门禁，必要时接力）。
3. **M5 集成、独立 QA 真浏览器 E2E 与独立 CR**：
   - 顺序合入 `feat/pcc-m1..m4` → 派 `qa-codex-sol` 补齐 `tests/integration/` + `tests/e2e/pcc.e2e.mjs --isolated` 并跑全量 `npm run typecheck && npm test && node tests/e2e/pcc.e2e.mjs --isolated`（产出 27 条 `EVID`）→ 派 `reviewer-codex-astra` 双轴独立 CR 获 `APPROVED` → 向用户汇报交付并申请安装/合并授权。
