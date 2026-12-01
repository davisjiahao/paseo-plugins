# 04 · 独立测试方案与用例设计：多仓服务生命周期

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求 / Tracker / 文档 | MRS-001 / 本地规划 / DOC-MRS001-04（模板 v2.0） |
| 版本 / 状态 / 更新与核查 | `v1.2` / `InReview` / `2026-11-30` |
| 作者 / 独立性 | `qa-codex-sol`，独立于 01–03 起草及业务实现。`fe` 提供影响分析与技术契约，待 `reviewer-codex-astra` 独立只读评审及 `led` 核验。 |
| 关联基线 | [01 PRD](01-prd.md) `v1.1` · `Approved`（SHA-256 前缀 `b7f1084e`），[02 影响分析](02-impact-analysis.md) `v1.2` · `InReview`，[03 技术方案](03-tech-spec.md) `v1.2` · `InReview`。Gate 2–3 复审指纹待登记。 |
| 服务 / actual worktree | 单仓单插件 `paseo-multi-repo`，根 `/Users/didi/paseo-plugins`，文档基线 `main@2872701` 含并行改动，编码起点待 led 确认。 |
| 适用性 / 门禁 | Client UI、Plugin RPC、Agent Tools、Git/宿主交互。无 BFF、独立 HTTP、DB/MQ、跨仓共享契约。Gate 4 待评审，执行槽均为未执行。 |

B1–B3 自 v1.1 纳入送审基线。v1.2 按 [首轮独立 CR](/tmp/opencode/mrs001-docs-cr-v1.1.md) 修订 P1-01..05 对应断言。可测性意见见 [Gate 1 / 3 QA 审阅](/tmp/opencode/mrs001-qa-input.md)。

- **B1 · 升级预检与提交。** `CONTRACT-MRS001-07` / `CONTRACT-MRS001-05`（`DEC-MRS001-05`）。`preUpgradeCheckRpc` 只读返回源仓、脏状态、`headSha`、分支建议和候选会话。UI 提交预检的 `expectedHeadSha`，服务端锁内重验源状态、分支占用及 HEAD，漂移返回 `SOURCE_HEAD_CHANGED`，刷新后再确认。
- **B2 · 删除安全。** `CONTRACT-MRS001-03` / `04` / `T3`（`DEC-MRS001-01` / `06`）。`evaluateRepoDetachSafety` 分别核验未推送与领先 base，验证 `PreDetachCheckOutput` 新增的 `aheadOfBaseCount`、`aheadOfBaseUnknown`、`detachSafeToRemove`，以及 `terminalCheckVerified`、`canDetachClean`、`canDetachWithTerminalWarning`、`canForceDetach`。去掉 `agents.list` 的 `statuses` 预筛后，`idle` 且 `activeTurn` 非空仍映射为 `active_turn`。分页枚举失败返回 `ACTIVE_AGENT_CHECK_UNAVAILABLE` 并硬阻断。T3 `.strict()` 拒绝 `force` 与 `acknowledgeTerminalCheckWarning`，handler 保留 `FORCE_FORBIDDEN_FOR_AGENT`。终端能力缺失或查询异常时 T3 返回 `TERMINAL_CHECK_UNAVAILABLE`。人工提交若尚未确认告警则返回 `TERMINAL_CHECK_WARNING_REQUIRED`，UI 展示实际告警并取得用户确认后再提交。
- **B3 · Handoff 恢复与通知。** `CONTRACT-MRS001-01` / `05`（`DEC-MRS001-05`）首次 Handoff 在读取 timeline 前复核来源 Agent 归属与资格。重试须命中已持久化的源绑定，再按目标工作区锁复用 `upgradedFrom.handoff` 中的创建 key、`targetAgentId` 和 `messageId`。来源非法、缺失或冲突返回 `UPGRADE_SOURCE_MISMATCH`。按 `DEC-MRS001-03` 验证 T2/T3 提交后通过 `crypto.randomUUID()` 或等价 nonce 生成通知 key，同毫秒事件可区分，发送失败写入 `notice` 并保留提交结果。

## 1. 策略、入口与覆盖

### 1.1 分层与真实依赖

| 层 / 入口 | 被测对象与边界 | 路径及证据 |
| --- | --- | --- |
| L1 · Node test | 纯函数、Zod、UI Store、侧栏/向导模型、图标规则。内存 Store、受控时间和 SDK spy。 | `tests/{schema,sidebar-model,create-workspace-flow,ui-store,client-icons}.test.ts`，TAP |
| L2 · 注册 RPC/Tool/Subscription | 真实 `provisioner`、`agent-bridge`、`handoff-bridge`、index/watchers、文件系统与临时 Git。SDK 用 0.18.1 接口替身，保留输入/输出验证与注册路径。 | `tests/{provisioner,agent-bridge,handoff-bridge,git-engine-watcher}.test.ts`，TAP、调用账本、Git 快照 |
| L3 · 真实浏览器及宿主 | e2e 技能 + Chrome/Playwright、回环 Isolated Paseo Daemon、真实插件协议、Git 和 CLI。桌面通知由真实客户端观察。受控外部 provider 或故障场景单列，记录模拟边界。 | `tests/e2e/paseo-multi-repo.e2e.mjs` 和拟新增 `tests/e2e/mrs001-cases.mjs`，逐例报告、trace、WS 帧、桌面通知证据 |

```mermaid
flowchart TB
  L1["L1 真实 Schema / Store / 纯函数"] --> D1["内存 Store、时钟和 spy"]
  L2["L2 真实 RPC/Tool 分发"] --> P["provisioner / agent-bridge / handoff-bridge"]
  P --> G["真实临时 Git、linked worktree 与文件系统"]
  P --> M["Paseo SDK 0.18.1 DI 替身"]
  L3["L3 真实 Chrome / e2e"] --> UI["运行态插件 UI、真实 WS"]
  UI --> D["Isolated Paseo Daemon 与插件进程"]
  D --> G
  D --> N["真实宿主终端与桌面通知消费端"]
  F["受控 provider 或独立故障用例"] -.-> D
```

### 1.2 全量追溯

编号均展开为 `<类别>-MRS001-<编号>`。风险依据 02 FMEA，用例见 §5。

| REQ / AC | 契约 / 决策 | 风险或未知项 | TC（L1/L2/L3 见 §5） |
| --- | --- | --- | --- |
| REQ-MRS001-01 / AC-MRS001-01 | CONTRACT-02 / DEC-06 | RISK-08 | 01、02、24 |
| REQ-MRS001-02 / AC-MRS001-02 | CONTRACT-03/04/06 / DEC-06/07 | RISK-02/08 | 03、04、08、14 |
| REQ-MRS001-03 / AC-MRS001-03 | CONTRACT-03/04 / DEC-01/06 | RISK-03/04、UNK-06 | 04–08、14、22 |
| REQ-MRS001-04 / AC-MRS001-04 | CONTRACT-T1/T2/T3 / DEC-02 | RISK-03/07 | 09、12、16 |
| REQ-MRS001-05 / AC-MRS001-05 | CONTRACT-01/02/06/T1/T2 / DEC-02/03 | RISK-02/07、UNK-06/07 | 01、10、11、16、22、24 |
| REQ-MRS001-06 / AC-MRS001-06 | CONTRACT-01/03/04/06/T3 / DEC-01/02/03/06 | RISK-02/03/04/07、UNK-06 | 04–07、12、16、22、24 |
| REQ-MRS001-07 / AC-MRS001-07 | CONTRACT-06/T1/T2/T3 / DEC-02/03/04 | RISK-01/02/07/08、UNK-07 | 03、09、13、15、16、23 |
| REQ-MRS001-08 / AC-MRS001-08 | CONTRACT-01/05/07 / DEC-05 | RISK-05 | 09、17、18、20 |
| REQ-MRS001-09 / AC-MRS001-09 | CONTRACT-05/07 / DEC-05 | RISK-05 | 18、20 |
| REQ-MRS001-10 / AC-MRS001-10 | CONTRACT-01/05/07 / DEC-05/08 | RISK-06/08 | 17、19–21、23 |
| 跨条件：兼容/回退/证据 | CONTRACT-01/06 / DEC-03/08 | RISK-02/08 | 13、23–25 |

插件使用 Paseo SDK/WS 与本地权限。HTTP 504、网关重试、多租户 N/A。连接、读取及业务失败见 §4。

## 2. 环境、版本与可复跑执行设计

| 环境 | 规格与准入 |
| --- | --- |
| ENV-L1 / ENV-L2 | 从确认的 actual worktree 插件目录执行。记录 `git rev-parse HEAD`、工作区变更指纹、Git/Node/npm、lockfile、TS/tsx、`@getpaseo/{client,plugin}` 实际版本（设计基线均为 0.18.1）。L2 真实 Git 限专属临时目录与本地 bare remote。 |
| ENV-L3 | e2e 技能验收，使用现有 `--isolated` runner 接入真实 Chrome，按团队约定用 Google DevTools 核验浏览器。记录 daemon build/PID、目标回环端口及 URL、插件包与浏览器加载资产指纹、Playwright/Chrome 版本、终端 feature、加载插件列表和桌面通知许可。一次一个 UI 执行者。 |

预检 isolated HOME、PASEO_HOME、`workspaceBaseDir` 和 Git roots 均属本轮。relay 关闭，浏览器新 context 和桌面观察端均绑定此 daemon。越界或无法验证项目/代理 ID 归属即阻塞。

```bash
cd /Users/didi/paseo-plugins/paseo-multi-repo
npm run typecheck
node --import tsx --test tests/*.test.ts
npm test
node --import tsx --test tests/client-icons.test.ts
node tests/e2e/paseo-multi-repo.e2e.mjs --isolated
```

Node 两个全套命令择一，`npm test` 并发度 2。按 TC ID 命名用例，Node 单例用 `--test-name-pattern='TC-MRS001-07'`（文件参数前）。E2E runner 拟支持 `MRS_RUN_ID`、`MRS_CASE`、`MRS_EVIDENCE_DIR`，保留既有 MRW、MSG 与一期用例。

Node 用屏障控制时序，每例独占 Git 路径。E2E 等 readiness、订阅帧和控件/回合状态，拟单步 15 秒、整例 90 秒、自动重跑 0 次。本地 SSD 预热后从单次 Tool/RPC 的 Git 入口测至返回，attach/detach 各采 5 次，记录 SSD、Git 版本、夹具规格与样本数，逐次判 <2 秒。UI 推送与换组延迟单列。重跑同 seed、新 runId。

## 3. DATA：构造、隔离与精确清理

### 3.1 数据集矩阵

| 数据集 v1.2 | 精确特征与用途 |
| --- | --- |
| DATA-MRS001-01 | Git 基础仓 `api/web/billing` 各自初始 `main` 与 bare origin，另有 `api-link` 软链和 `api-linked` 真实 linked worktree。attach 去重、branch 冲突、注册项目、回滚使用。 |
| DATA-MRS001-02 | 每个状态新建一组 api/web，仅改待删 api。单仓组只含 api。Git 状态子集由 §3.2 确定。 |
| DATA-MRS001-03 | 固定 Lead `lead-1`、Worker `worker-1`、跨 WS `worker-other`、归档 `worker-old` 及 `cursor=p2`，目标绑定 alias `api`。独立变体为 `running`、`initializing`，以及同一 `idle` Worker 的 `activeTurn` 非空与 `activeTurn: null` 对照。终端集含 `t-api`、`t-api-sub`、`t-root`、`t-web`。L3 实际 ID 从创建响应绑定。 |
| DATA-MRS001-04 | L3 首仓 api、追加 web；选定 api 项目与 Lead，新建向导走 `branch-off` 或远端 `origin/feat-x`，Direct/Open 用 `billing`（原生对照）。运行时 Host 项目 ID 写 manifest。 |
| DATA-MRS001-05 | 原生源仓或 `api-linked`，另设非 Git 和已有 `multiRepo` 的对照。设 `feat/pay`、`main/master`、detached 三类源，源分支前进一提交不 push、预建 `feat/pay-multi`。另组在预检后增加干净提交或创建同名目标分支。追加 web，slug `pay-rollout`。 |
| DATA-MRS001-06 | 两个活跃主会话及一个更新时间更晚的活跃子会话，对照异 workspace、已归档、background、internal 和无候选。为 Handoff 注入 520 条有序 timeline、前 15 条头部标志、重复页边界、合成文本 `QA_FAKE_TOKEN_001`（放在实现支持的敏感字段模式内）及多字节正文。 |
| DATA-MRS001-07 | 取已确认旧版 schema 工件（路径与 SHA 实测），同一 meta v1 的旧键样本与附 51 个独特操作的样本，独立宿主载入旧/新资产；用于持久化、滚动 50、回滚兼容和基线回归。 |

### 3.2 构造契约与恢复

`mkdtemp` 创建 `/tmp/mrs001-<runId>-XXXXXX`，runId 为 UTC 时间加随机标识。根下分 `home/`、`paseo-home/`、`git/<TC>/<variant>/`。seed=`mrs001-v1`，夹具时间固定、宿主时间实录。确认 manifest 中 `fixture` 为本轮新建绝对路径后造数。

```bash
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_DATE=2026-11-30T01:02:03Z GIT_COMMITTER_DATE=2026-11-30T01:02:03Z
for svc in api web billing; do
  git init -b main "$fixture/$svc"
  git init --bare -b main "$fixture/$svc-origin.git"
  git -C "$fixture/$svc" config user.name 'MRS001 QA'
  git -C "$fixture/$svc" config user.email mrs001-qa@example.invalid
  printf '.env*\n' > "$fixture/$svc/.gitignore"
  printf 'seed\n' > "$fixture/$svc/app.txt"
  git -C "$fixture/$svc" add .gitignore app.txt
  git -C "$fixture/$svc" commit -m seed
  git -C "$fixture/$svc" remote add origin "$fixture/$svc-origin.git"
  git -C "$fixture/$svc" push -u origin main
done
git -C "$fixture/api" push origin main:refs/heads/feat-x
git -C "$fixture/api" fetch origin feat-x
ln -s "$fixture/api" "$fixture/api-link"
git -C "$fixture/api" worktree add -b feat/pay "$fixture/api-linked" main
git -C "$fixture/api" branch feat/pay-multi main
git -C "$fixture/api-linked" commit --allow-empty -m saved-local-head
```

各无关状态重新 seed。成员路径赋值 `repo` 后执行相应命令，基线 worktree 用实际测试创建入口配置 `baseBranch`。用 `status --porcelain=v1 -z -uall`、`rev-list`、`check-ignore`、`ls-files --stage` 和 refs 实测造数结果。

| DATA-02 子集 | 隔离构造与预期观测 |
| --- | --- |
| clean / staged / unstaged / untracked | clean 为已推送且与 base 同提交。三组分别在 `app.txt` 追加 `x` 后 `git -C "$repo" add app.txt`、只追加 `x`、创建 `new.txt`；每组仅一个对应计数非零。 |
| unpushed / unknown / ahead-of-base | unpushed 组 `git -C "$repo" commit --allow-empty -m local-only`，绑定 base 引用到新 HEAD 而 upstream 仍为种子。以无法解析且有待推送判断的 upstream/base 核对 `unpushedUnknown`。另保持 upstream 可解析、仅使 base 无法解析，核对 `aheadOfBaseCount=null`、`aheadOfBaseUnknown=true` 及独立的 upstream 结果。ahead 组在成员分支提交后 `git -C "$repo" push -u origin HEAD`，保持绑定 base 为种子 `main`，记录 `upstream..HEAD=0` 与 `baseBranch..HEAD=1`。 |
| 强删事务 | 每个故障点使用独立双仓夹具。在待删成员 worktree 的 `app.txt` 保留未提交的合成标记，记录文件字节、Git 状态和成员路径。分别读取宿主 metadata 与镜像的 `prevMeta`（含 `serviceAuditLog`），记录索引快照及事件/通知基线，供 TC-MRS001-24 核对。 |
| detached-unreachable | `git -C "$repo" switch --detach HEAD` 后 `git -C "$repo" commit --allow-empty -m detached-only`。以 `git -C "$repo" for-each-ref --contains HEAD` 为空证明没有本地/远端分支包含该提交，记录 SHA。 |
| submodule / `.env*` | 在 api 用 `git -C "$repo" -c protocol.file.allow=always submodule add "$fixture/billing-origin.git" vendor/billing`，提交并推送，此组的绑定 base 对齐新提交以隔离 gitlink 风险。独立生成忽略的 `.env`、`.env.local`、`config/.env.test`，写合成标记并确认 ignored。 |
| 并发与预检后变化 | 两请求在前置读取后用 Promise 屏障同时进入同一 workspace 锁。预检响应后再启动 Worker 或写 untracked 文件，再提交危险操作；分别断言提交期复验和可恢复终态。 |

升级复用三种脏态，另建干净组。记录源 common dir、HEAD 和 Git worktree 列表。timeline 从 520 向前，页边界重叠一条，截断补取 1–15。证据保留脱敏命中与字节数。

### 3.3 Manifest 与数据生命周期

```json
{
  "runId": "<UTC-random>", "fixtureVersion": "v1.2", "seed": "mrs001-v1",
  "timeZone": "UTC", "caseId": "TC-MRS001-16", "scope": "isolated-host",
  "root": "<realpath>", "daemon": {"home": "<realpath>", "pid": null, "port": null},
  "created": [{"kind": "workspace", "id": "<returned-id>", "owner": "<runId>", "proof": "<evidence>"}],
  "paths": [], "stubs": [], "cleanupCheckpoint": "pending"
}
```

```mermaid
flowchart LR
  P["核对版本、回环 host 与临时根"] --> S["按 runId 与 seed 构造"]
  S --> I["逐步登记 ID、路径、PID 和归属"]
  I --> R["执行、断言与保存证据"]
  S -. "部分构造或中断" .-> C["按 manifest 恢复"]
  R --> C
  C --> V{"回环端口释放、归属资源清理"}
  V -->|符合| E["归档脱敏证据"]
  V -->|失败| F["留检查点交 QA 续清理"]
  F --> C
```

拟定接口 `seed({runId,caseId,seed})`、`cleanup({manifestPath})`。每次创建后原子记账，重复 seed 仅复用经 manifest 核实的匹配资源，遇未知 ID/越界即停。finally 先保存证据并关闭本轮 agent/terminal、浏览器、桩、daemon，再校验 PID/端口并清理已认领的临时根。中断按检查点续清理，逐项核销，归属不明交 led。正式工作区与修改始终在范围外。

## 4. MOCK：接缝、版本、命中与限制

在注册 handler/bridge 的 DI 装载 §5 指定桩。桩归属 `tests/`，fixture v1.2、SDK 0.18.1，指纹入 manifest。记录入参、顺序、次数及异常，未配置调用直接失败，用毕销毁。L3 故障组配真实对照。

| ID / 注入点 | 成功/失败脚本与命中断言 | 真提供方对照 |
| --- | --- | --- |
| MOCK-MRS001-01 / ProvisionerPaseoApi | `workspaces.ref(id).refresh()` 返回本轮 native 或 aggregate，按 workspaceId 核对 create/refresh/update/撤销调用，保留第二仓创建失败注入。对含未提交文件的强删夹具，在宿主 `setMetadata`、`.multi-repo.json` 镜像写入与 `git worktree remove` 接缝分别单点注入失败，其余 Git 操作用真实临时仓。统一账本逐步核对两处完成写入含 `serviceAuditLog` 的 `nextMeta`，随后才调用 remove，最后更新索引并发布拓扑事件。记录补偿写入的 `prevMeta` 与通知次数。 | L3 核对真实 workspace ID、meta 和 Git |
| MOCK-MRS001-02 / agents.list | 删除路径核对无 `statuses` 与 `workspaceId` 预筛，精确校验 `includeArchived: false`、`includeBackground: true`、`includeInternal: true`、`limit: 100` 与 `cursor`。Mock 按实际入参先执行过滤再分页，含归档、background、internal 及传入的 `statuses`。首屏放 Lead 和异 workspace 会话，次屏放目标 Worker，并以归档项验证排除。若误传 `statuses: [running, initializing]`，Mock 必须过滤掉 `idle + activeTurn`，使 TC-MRS001-06 的阻断断言失败。独立注入第二页抛错。升级路径用乱序分页验证应用侧候选筛选和默认项。 | 真宿主会话阻断、Worker cwd 覆写样本与升级候选 |
| MOCK-MRS001-03 / terminals.list | 精确调用 `{workspaceId}`，返回空、目标/子目录、根、其它仓 cwd。独立模拟 feature 缺失与一般异常，用屏障控制预检返回 `ok` 后、提交锁内查询变为 `unsupported` 或 `error`，记录告警状态及详情。断言 Agent 硬阻断，人工确认后重试。 | UNK-06 实测 host feature、真实 terminal ID/列表 |
| MOCK-MRS001-04 / projects.list | 只返当前 host：git 项 `p-api,p-billing` 与非 Git `p-dir`；`p-foreign` 不在响应。校验白名单、默认分支探测并发峰值 4，真实 Git 解析。用 5 个有效项目跨屏障测限流。 | isolated daemon 真实项目注册、由 Tool 读取 |
| MOCK-MRS001-05 / notifications.send | 记录发送顺序、key、workspace 跳转动作及 UTF-8 data 字节数。同毫秒提交两次并模拟 60 秒按 key 去重，另注入发送失败。按提交次数查命中，拒绝操作零通知。 | UNK-06 桌面消费端显示及打开目标 |
| MOCK-MRS001-06 / Handoff SDK | 按源 ID 命中 refresh、tail/before/head refetch 游标，校验 500/15 边界。create 分别模拟明确不支持 `thinkingOptionId`、一般连接错误、创建后丢响应；send 分别模拟接收前拒、接收后丢响应、持续拒。以持久式账本按 workspace/key、agent/messageId 对账，保留双方调用和已消费次数；重建服务端实例后沿用已落盘 meta 和提供方账本。 | 禁用 context-handoff 的真宿主运行，真实 provider 创建会话并投递 |
| MOCK-MRS001-07 / client RPC 生命周期 | 测试上下文 Promise 实施旧预检延迟返回、升级失败/部分成功及点击重试。按 RPC 名称、workspaceId/repoId 验命中，切换目标后检查旧响应不得写新弹窗。 | 真浏览器验证真实订阅、modal 状态与请求 |
| MOCK-MRS001-08 / 受控 provider | 在测试 runner 装载经验证的 daemon 测试 provider，实际 Agent Tool 分发后用屏障阻住下一步；故障版仅注入该次 Handoff 外部失败。缺可用接缝则 TC-16/21 记录阻塞，保留真实无故障对照。 | UI、daemon、WS 和插件仍真实；记录 provider 模拟范围 |

业务拒绝验 RPC/Tool code/body。接收后超时验桩调用与消费账本，保留结果未知语义。连接失败验隔离 daemon 已停、WS 拒连且无达服请求。DI 证据限消费方逻辑。

## 5. TC：详细用例矩阵

每行继承 §1–4、§7。v1.2，默认 P0、串行、UTC 固定 seed。Dnn/Mnn 为 DATA/MOCK 后缀。`CONTRACT-nn` / `CONTRACT-Tn` 按 §1.2 展开。`EVID-MRS001-nn` 与 TC 同号。业务写入口拒绝时磁盘/worktree、双份 meta、索引不变，零新增事件/审计/通知，进程保持。升级已建仓后 Handoff 独立失败按 TC-MRS001-17/21 判定。

| TC / 入口 | 数据 / 桩 | 动作、观察与判定 | 执行状态 |
| --- | --- | --- | --- |
| TC-MRS001-01 · L2 attach RPC / T2 | D01 M01/04 | 聚合已有 api，以别名 api2 分别传 api 实路径、api-link、api-linked 的注册 ID/路径。均 `REPO_ALREADY_ATTACHED`，详情指出 api，Git 列表不变。先后测试人工与 Lead 两入口。 | 未执行 |
| TC-MRS001-02 · L2 attach RPC | D01 M01 | 给 web 合法新分支 `feat/pay`；再逐组传已占用分支、非法 alias `../api` 和重复 alias `api`，均拒绝。对合法请求注入 metadata 写失败，核对只撤本次临时产物。 | 未执行 |
| TC-MRS001-03 · L1 UI Store / Model | D02/04 M07 | 当前聚焦 api、选中文件 app.txt，另存另一 workspace 同名键。成功 detach 后回退 web 并清 api 折叠和文件选区，其它键不变。旧预检响应晚于切换到 web 的新响应时，目标和确认按钮仍绑定 web。 | 未执行 |
| TC-MRS001-04 · L2 pre-detach / detach / T3 · CONTRACT-03/04/T3 | D02 M01–03 | 单仓对 api 依次预检、普通移除、带正确 alias 的强删、Lead 卸载。预检 `isLastRepo=true` 且 `canDetachClean`、`canDetachWithTerminalWarning`、`canForceDetach` 均为 false，三个写入口 `LAST_REPO_FORBIDDEN`，结果引导安全归档。 | 未执行 |
| TC-MRS001-05 · L2 Git 安全 / RPC / T3 | D02 M01–03 | §3.2 各变体逐一预检，核对对应计数、未知标志与原因。已推送但领先 `baseBranch` 组先确认 `upstream..HEAD=0`、`baseBranch..HEAD=1`，再断言 `unpushedCount=0`、`aheadOfBaseCount=1`、`aheadOfBaseUnknown=false`、`detachSafeToRemove=false`。此组与其余风险变体的普通移除和 Agent T3 双入口均拒 `[REPO_NOT_CLEAN]`，已推送组的结构化原因明确为领先 base。强删缺 alias、输 `API` 或 `web` 拒，输 `api` 才可删除此临时成员。 | 未执行 |
| TC-MRS001-06 · L2 活跃 Agent / RPC / T3 · CONTRACT-03/04/T3 | D03 M01–03 | 两页枚举，逐个命中 7 级绑定，旧 alias 标签映射 `label_alias`，另试较高优先级标记指向 web。预检识别 `running` 与 `initializing`。按 M02 实际过滤后一对一验证同一绑定 Worker：`idle + activeTurn` 进入 `blockingAgents` 并映射为 `active_turn`，普通/强删/Lead 均拒 `ACTIVE_AGENT_BLOCKED`；`idle + activeTurn: null` 不进入阻断列表，其余条件满足时三个写入口各在独立夹具放行。0.18.1 Worker cwd 回聚合根仍阻断，异 workspace/归档排除。聚合根 Lead 自调可删，Lead 绑定目标时阻断。第二页失败时预检、普通/强删与 T3 均以 `[ACTIVE_AGENT_CHECK_UNAVAILABLE]` 硬阻断，保留进程和状态。 | 未执行 |
| TC-MRS001-07 · L1/L2 普通移除终端告警 / RPC / T3 · CONTRACT-03/04/T3 | D02/03 M01–03/07 | 终端 `cwd` 命中子仓或其子目录时，预检列 ID/name/cwd、`terminalCheckVerified=true`、三个资格均为 false，普通/强删/Lead 均拒 `ACTIVE_TERMINAL_BLOCKED`。干净且仅有根终端时 `rootTerminalsCount=1`、`canDetachClean=true`、`canDetachWithTerminalWarning=false`、`canForceDetach=true`，提示后可继续且根终端存活。预检时已为 `unsupported` 或 `error` 的变体须保留实际 `terminalCheckStatus`，`terminalCheckVerified=false`、`canDetachClean=false`，无已知占用且非末仓时 `canForceDetach=true`，仅干净组 `canDetachWithTerminalWarning=true`。另用两组干净夹具令预检 `terminalCheckStatus === "ok"`，提交锁内复查分别变为 `error` 与 `unsupported`。普通移除首提 `acknowledgeTerminalCheckWarning: false`，返回 `[TERMINAL_CHECK_WARNING_REQUIRED]` 并附最新 `terminalCheckStatus` 与 `terminalCheckMessage`，零文件、worktree 或元数据写入。UI 展示实际告警，用户确认后以原目标和 `acknowledgeTerminalCheckWarning: true` 重试，仅在非末仓、无占用且 Git 安全时成功。分别用末仓、已知占用及重试前变脏的变体验证仍拒绝。两种终端未知状态下，合法 T3 请求均拒 `[TERMINAL_CHECK_UNAVAILABLE]`，结构化 `details` 保留状态。 | 未执行 |
| TC-MRS001-08 · L1/L2 强删终端告警与锁内复验 / detach RPC | D02/03 M01–03/07 | 两组脏夹具预检 `terminalCheckStatus === "ok"`，强删提交锁内复查分别变为 `error` 与 `unsupported`。首次提交正确 `confirmAlias` 和 `acknowledgeTerminalCheckWarning: false`，返回 `[TERMINAL_CHECK_WARNING_REQUIRED]` 并附最新 `terminalCheckStatus` 与 `terminalCheckMessage`，零文件、worktree 或元数据写入。UI 展示实际告警并由用户确认后，以原目标和 `acknowledgeTerminalCheckWarning: true` 重试，仅在非末仓、无占用且 `confirmAlias` 精确匹配时成功。分别用末仓、已知占用及错误别名变体验证仍拒绝。预检通过后启动目标 Worker，再以正确 alias force 提交，拒绝并保留进程。另组新增 untracked 后提交普通删，拒绝。两个成员并发互删，最多一次成功且最少剩一仓。 | 未执行 |
| TC-MRS001-09 · L1/L2 Agent 权限 | D01/03 M01/04 | 调真实注册钩子，单/多仓 Lead 都有 T1–T3，Worker 只保留 `multi_repo_list`，native 不注入新工具。给 Worker 配置预载旧工具再打开，须剥离；直接走 Tool dispatch 亦拒绝且无副作用。 | 未执行 |
| TC-MRS001-10 · L2 T1 项目发现 | D01 M04 | 用默认输入、`includeBranches:true` 分别列已注册 Git。验证默认分支、可选分支字段、同源 alreadyAttached 与 alias、非 Git 缺席、探测并发不超 4。 | 未执行 |
| TC-MRS001-11 · L2 T2 Agent attach | D01 M01/04/05 | Lead 用 `p-billing` 和 `reason:"need billing"`，默认名占用时补后缀，校验 base SHA/返回 repos；拒绝路径、p-foreign/p-dir、超长或空 reason、显式已有分支、default/main/master/develop/release/1。成功同步工作区索引与 watcher，记录原因及通知。 | 未执行 |
| TC-MRS001-12 · L1/L2 T3 严格入参与成功 · CONTRACT-T3/04/01/06 | D02/03 M01–03/05 | 真实 Tool 分发对干净双仓的原始输入分别附 `force: true`、`acknowledgeTerminalCheckWarning: true`，`.strict()` 均拒绝，handler 与 `detachRepo` 调用均为 0。绕过 Schema 直测 handler，拒 `FORCE_FORBIDDEN_FOR_AGENT`。空白及 501 字符 reason 拒绝，合法 reason 仅以 `force:false` 执行，终端异常分支见 TC-MRS001-07。核实移除 ID、`repos`、Git/索引/watcher、审计及 reload=0。 | 未执行 |
| TC-MRS001-13 · L1/L2 watch_topology | D01/04 M01 | 调具名订阅，验证 create/attach/detach/archive/upgrade 对应 action、ID、数量、时间及既有 10 RPC 项。变化提交后方发布，拒绝零事件，退订清理 listener，无额外 FS watcher。archive 事件用隔离内存夹具发射。 | 未执行 |
| TC-MRS001-14 · L3 人工新增/移除 | D02/03/04 真实 | 从 1-repo 选「新增服务」挂 web，双仓后从服务行、工作区菜单各开「移除服务」。干净确认并回退聚焦；脏组错 alias 禁用、对 alias 成功；真实 running Worker 列明占用、末仓有归档引导。比对磁盘、meta 和侧栏。 | 未执行 |
| TC-MRS001-15 · L1/L3 向导与 1-repo | D04 真实 | 手选 api 切新分支；另选远端 `origin/feat-x` 检出，断言模型拆为远端 base 与本地 feat-x，同步验证 Git 起点、1-repo 布局、归项目 api 和实际分支显示。billing Direct/Open 保持原生。 | 未执行 |
| TC-MRS001-16 · L3 同回合 1→2→1 | D04 M08 | 确认订阅且选中 Lead，同一真实回合调用 T3（末仓拒）、T2 挂 web、等 attached/查询/多仓 UI 后才 T3 卸 web。收 detached 并回到 api 组。同 workspace/agent/turn ID、焦点有效、无刷新或 reload、Git 立即可见且同回合可读写。 | 未执行 |
| TC-MRS001-17 · L2 升级预检 / 提交 · CONTRACT-05/07 | D05/06 M01/02/06 | 调具名 `preUpgradeCheckRpc`，对非 Git 或已聚合源返回 `isUpgradable=false` 和原因。原生仓分别造仅 `git add`、unstaged、untracked，核对 `isDirty` 及三类计数，预检零写入。直提或干净预检后变脏均拒 `SOURCE_WORKSPACE_DIRTY`。提交带预检 `headSha`，另造干净新提交，锁内拒 `SOURCE_HEAD_CHANGED`，无新目录。刷新预检并确认后方可基于新 HEAD 升级。候选对照验证异 workspace、归档、background、internal 排除，主会话优先，同级按 `updatedAt` 降序，默认取首项，无候选无默认值。首次 `upgradeToMultiRepoRpc` 直接提交跨 workspace、已归档、background 的 `sourceAgentId`，其余建仓条件均满足。每组在独立 Handoff 边界按所选 ID 调用 `agents.ref(sourceAgentId).refresh()` 复核归属及资格，断言零 `timeline.refetch`、零 `create`、零 `send`。返回 Handoff `status: "failed"` 与 `[UPGRADE_SOURCE_MISMATCH]`，已建多仓仍可进入，读回 `meta.upgradedFrom.sourceAgentId` 与 `meta.upgradedFrom.handoff.sourceAgentId`，确认两处均未写入非法 ID 作为可重试绑定。 | 未执行 |
| TC-MRS001-18 · L2 升级 Git / 分支 · CONTRACT-01/05/07 | D05 M01 | 用 `api-linked` 预检，返回经 common-dir 还原的 `repoRoot`、当前分支和 HEAD；`feat/pay-multi` 被占时建议 `feat/pay-multi-2`。main/master/detached 建议 `feat/<slug>`，detached 的 `currentBranch=null`；传入新 slug 重跑预检并刷新建议，已存在时追加 `-2`，省略 slug 按目录名推导。手填目标分支若预检后被占，锁内拒 `BRANCH_ALREADY_EXISTS` 且不建仓。合法自定义分支从源 HEAD 创建，保留未推送提交与来源 ID，原 HEAD/ref/会话保留。 | 未执行 |
| TC-MRS001-19 · L2 Handoff 投递、P1 · CONTRACT-01/05 | D05/06 M01/06 | 首次 create 前持久化 `upgrade-handoff:<targetWorkspaceId>:<sourceAgentId>` 与 `messageId`；仅明确不支持 `thinkingOptionId` 才用 `-no-thinking` key 重试，一般超时/连接错误无降级调用。成功 create 后先保存 `targetAgentId` 再 send；首次 send 已接受但丢回包，复用同一 `messageId` 再发一次，消费端仅一条摘要，最终持久化 `status=succeeded`。验游标、500/15 边界、敏感标记消失、≤4096 UTF-8 字节，核对 `context-handoff.from-agent`、`paseo.session-role=main`、`paseo.multi-repo.upgraded-from-workspace`。 | 未执行 |
| TC-MRS001-20 · L3 升级及独立 Handoff · CONTRACT-01/05/07 | D05/06 真实 | 插件列表确认禁用 context-handoff。从原生菜单打开弹窗，核对只读预检、脏仓阻断与提交或 `git stash` 提示。修改 slug 触发预检，建议刷新且分支可编辑。核对默认候选与默认勾选，无候选或手工取消时验证 `skipped`。提交携带 `expectedHeadSha`；另组在预检后推进 HEAD，验证提示刷新并重新确认。成功组核对原 WS/会话仍可读、新多仓来源与未推送 HEAD，目标 Lead 收到摘要。 | 未执行 |
| TC-MRS001-21 · L2/L3 部分成功与重试、P1 · CONTRACT-01/05 | D05/06 M01/06/08 | 注入 refetch 失败、create 已消费但响应丢失及 send 两次失败。返回部分成功，持久化 `status=failed`/`lastError` 和已取得的幂等字段，保持新多仓可直接进入及旧会话可读。UI「重试移交」走 `retryUpgradeHandoffRpc`，分别试目标无来源、源 workspace 不符、顶层或嵌套已记录的源 Agent 不符。另设三组源 workspace 一致的目标：用户跳过（`skipped`）、预检无候选、首次选错来源而未绑定。即使重试传入源 workspace 内现可选的 Agent，三组仍须因缺少有效已持久化绑定而拒绝。所有归属负例均返回 `[UPGRADE_SOURCE_MISMATCH]`，零 `timeline.refetch`、零 `create`、零 `send`、零投递。重建服务端实例后对同一目标发起重复与并发重试，验证锁内归属与幂等判断。无已存 Lead 时复用创建 key，有 `targetAgentId` 时跳过 create 并复用 `messageId`，已成功时直接返回原 Lead，新增 create/send 均为 0。对账最终只有一个目标工作区、一个目标 Lead、一条摘要，原对象与旧会话零写入/归档。 | 未执行 |
| TC-MRS001-22 · L3 真实宿主能力与通知、P1 · CONTRACT-03/04/T2/T3 | D02–04 M08 仅驱动 | 按 §2 验 feature。真开 t-api、t-api-sub 时核实 UI/Tool 占用硬阻断，t-root 仅提示。宿主缺能力时核对 UI 显式告警后的人工确认及 T3 `TERMINAL_CHECK_UNAVAILABLE`。做两次成功 Agent 增删，捕获不同 key、桌面展示及通知点击打开的 workspace。未观测分支注明需补跑，通知未展示单独阻塞。 | 未执行 |
| TC-MRS001-23 · L1/L3 兼容、回滚、回归、P1 · CONTRACT-01 | D04/07 真实 | 新 schema 读取旧 meta 得到默认 `serviceAuditLog=[]`、可选来源和嵌套 handoff；真实旧 schema 读取含新字段的 meta 时剥离新增键且旧键全等，用隔离旧资产启动读态。对隔离副本模拟旧版写回，记录 `serviceAuditLog`、`upgradedFrom` 及嵌套幂等状态会丢失的回滚限制。跑 MRW（更新单仓差异）、MSG、一期 Case 1–5 和图标门禁。 | 未执行 |
| TC-MRS001-24 · L2 事务、竞争、容量 · CONTRACT-01/02/04/06/T2/T3 | D01/02/07 M01–03/05 | 同源同时 attach 仅一次提交，第二仓或 meta 写失败按事务终态核对 Git/旧 meta。使用 §3.2 含未提交脏文件的强删夹具，成功组按账本断言宿主 `setMetadata` 与 `.multi-repo.json` 均完成写入含本次 `serviceAuditLog` 的 `nextMeta`，随后才执行 `git worktree remove`，移除成功后才更新索引并发布拓扑事件。故障组分别注入 `setMetadata` 失败、镜像写失败，断言零 remove 调用，worktree 及脏文件字节完好，两处成员记录与审计仍等于 `prevMeta`，零索引更新、零拓扑事件、零通知。另组在双写成功后注入 `git worktree remove` 失败，断言宿主 `setMetadata` 和镜像各自补偿回写且完整读回原 `prevMeta`，本次操作的审计未落账，零索引更新、零拓扑事件、零通知。第 51 次成功操作后滚动留最近 50 条，索引和双写一致。固定同一毫秒连做成功 T2/T3，捕获 `crypto.randomUUID()` 或等价 nonce 生成的不同通知 key，并验各次在提交后发送、60 秒去重窗口内均可投递、`data` ≤1024 UTF-8 字节。分别注入发送失败，验写日志、成功结果 `notice` 提示降级、Git/meta/索引/拓扑事件保留且无重复提交。业务拒绝零通知。按 §2 测 Git 耗时及 reload=0。 | 未执行 |
| TC-MRS001-25 · L3 runner 恢复、P1 | D04 真实 | 分别在首个项目注册后、浏览器启动后中断，退出按 manifest 恢复两次。停测试 daemon 后验证回环拒连且无请求抵达。确认端口可重绑、专属路径清理成功、非本轮目录和宿主配置摘要一致。 | 未执行 |

## 6. Gate 4 及编码后执行门禁

- [x] B1–B3 已同步至 04 v1.1 的风险追溯、契约断言与用例设计。
- [x] 首轮独立 CR P1-01..05 的修订已纳入 04 v1.2，待复审。
- [ ] 01–03 获批准，`led` 确认实际并行改动基线。
- [ ] 每个 TC 的 runner、数据、观察点与恢复入口可实施。真实 Tool 驱动、终端功能组与桌面观察可用性须记录。
- [ ] 独立 reviewer 核验设计覆盖，led 核验处置及审批指纹。Gate 4 仅审批设计。

| 评审版本 / 基线 | 设计作者 | 独立评审 / led 核验 | 处置与审批 |
| --- | --- | --- | --- |
| v1.0 / 01–03 v1.0 Draft | qa-codex-sol | 待评审 / 待核验 | B1–B3 待决，指纹随送审登记 |
| `v1.1` / 01–03 `v1.1` · `01:b7f1084e`、`02:1716ac1c`、`03:564cbae0` | `qa-codex-sol` | 待 `reviewer-codex-astra` 独立只读评审 / 待 `led` 核验 | `2026-11-30` · `InReview`，B1–B3 契约与用例已同步，所有 TC 未执行，审批指纹待登记。 |
| `v1.1` / 首轮 CR · `04:b7b13469` | `qa-codex-sol` | [独立只读 CR 报告](/tmp/opencode/mrs001-docs-cr-v1.1.md) / 待 `led` 核验 | `2026-11-30` · `ChangesRequested`，P1-01..05 待闭环。 |
| `v1.2` / 01 `v1.1` · `Approved` · `b7f1084e`，02/03 `v1.2` · `InReview` | `qa-codex-sol` | 待 `reviewer-codex-astra` 独立复审 / 待 `led` 核验 | `2026-11-30` · `InReview`，P1-01..05 修订闭环送审，所有 TC 未执行，审批指纹待登记。 |

执行准入核对 build、契约、隔离与夹具归属。退出需必测 TC 全部通过，typecheck/TAP/E2E 无失败或必测跳过，MRW/MSG/图标回归完成，UNK-06/07 有实跑证据，清理完成。查退出码和逐例报告，缺能力记阻塞。

## 7. EVID：路径和执行记录接口

证据根拟为 `/tmp/opencode/mrs001-runs/<runId>/`，按本服务 actual worktree 的 TC 名生成 `EVID-MRS001-nn/`。以每例 manifest 和实际返回 ID 关联，不传额外生产追踪字段。

| 路径 | 计划内容 |
| --- | --- |
| `run.json`、`manifest.json`、`typecheck.log`、`node-test.tap` | 工作区 branch/commit/dirty 指纹，build、装载资产及 SDK 指纹，版本、runner 参数与退出码，创建/恢复检查点。 |
| `EVID-MRS001-nn/case.json`、`git-before.txt`、`git-after.txt`、`calls.json` | TC/DATA/MOCK 版本、环境或桩命中范围、状态与业务码、脱敏副作用快照及性能样本。 |
| `EVID-MRS001-nn/browser.json`、`trace.zip`、`ws.ndjson`、`desktop.png` | L3 每例报告/帧/必要截图。16 保留导航和 turn ID，20/21 保留加载插件列表、来源和重试，22 保留 feature、终端/通知 ID 与桌面观测。 |
| `cleanup.json` | 删除或恢复的精确 ID、PID/端口、路径和检查结果。失败保留续跑入口并报 led。 |

每例 `case.json` 起始结论 `未执行`，执行后记录通过、失败或阻塞及限制。trace 从绑定测试实例后开始，摘要与日志过滤凭据、原始 timeline 和工作区隐私数据。
