# 01 · 产品需求文档：`context-handoff` 阈值双向同步

> 先读 [使用与来源索引](README.md)。本文定义业务“为什么、为谁、做到什么”，实现边界、影响面和协议设计分别见 [02 影响分析](02-impact-analysis.md) 与 [03 技术方案](03-tech-spec.md)。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `context-handoff-threshold-sync`（无外部 Tracker 链接） |
| 文档视角 / 归属服务 | 单仓主体（`paseo-plugins/context-handoff`）+ 本机同步脚本（`~/.agents/scripts/apply-context-thresholds-env.sh`） |
| 文档 ID / 模板修订 | `SPEC-CHTS-01` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.3` / 基线 `paseo-plugins@main`（脏工作区见 02） |
| 文档状态 | `Approved` |
| 作者 / 责任人 | `[easy]` 文档编写子 Agent（led 主导） |
| 独立评审人 / led 核验人 | 待独立 `reviewer-codex-astra` 评审 / 待 `led` 核验 |
| 更新日期 / 来源核查日期 | `2026-12-01` / `2026-12-01` |
| 关联文档与精确版本 | [README](README.md) (`v1.0`)、[02](02-impact-analysis.md) (`v1.1`)、[03](03-tech-spec.md) (`v1.3`) |
| 目标仓记忆状态 | `/Users/didi/.agents/projects/paseo-plugins/memory/MEMORY.md` **不存在** |
| Gate / 审批对应版本 | `Gate 1` / `Approved` |

### 0.1 来源、假设与待决问题

| 来源 ID | 来源链接/文件及版本 | 可核实的业务事实 / 置信依据 | 关联 REQ/AC | 假设或未确认项 | 适用/裁剪理由 |
| --- | --- | --- | --- | --- | --- |
| `SRC-01` | 用户对话决策（2026-12-01） | 用户明确批准“方案 A：给 context-handoff 插件设置页加上双向同步，保存阈值时自动回写 context-thresholds.env 并同步 launchctl” | `REQ-CHTS-01..08` / `AC-1..8` | 无业务阻塞待决 | 核心业务授权依据 |
| `SRC-02` | [现状调研报告](/tmp/opencode/ctx-env-bi-sync/explore-report.md)（2026-12-01） | 当前设置页读 `storedSettings`，未展示真实生效值；本机 `process.env` 与 `.env` 已配置 4 个 `AGENT_CTX_*` 键，导致 UI 保存被静默覆盖 | `REQ-CHTS-01..08` | 详见 02 未知项（Electron E2E 入口） | 实证现状基线 |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：设置页仅通过 `useSettings` 读取和写入 Paseo 宿主持久化的 `storedSettings`，并以静态文本提示环境变量优先；而运行期 `handoff-engine` 通过 `resolveEffectiveSettings` 按 `process.env > ~/.agents/env/context-thresholds.env > storedSettings > default` 计算阈值。
- **业务问题**：当宿主环境或 `.env` 已配置 `AGENT_CTX_*`（当前本机 4 键均已配置）时，用户在设置页看到的不是实际生效值，且修改保存后会被环境变量静默覆盖，无法生效到当前 Daemon 与后续会话；同时设置页缺少 `handoff < compact` 强阻断校验。
- **期望结果**：设置页实时展示真实生效阈值、生效来源与漂移提示；保存主/子阈值时前后端强校验 `handoff < compact`，并原子回写 `.env`、更新当前 Daemon `process.env` 与 `launchctl`，实现 UI 与本机环境变量事实源的双向同步。

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含 | 对外可见变化 / 兼容约束 |
| --- | --- | --- | --- |
| UI 设置页（`context-handoff`） | 加载真实生效阈值与来源、漂移提示、前后端 `handoff < compact` 强校验、保存反馈 toast、进程边界说明 | 重构非阈值设置项（总开关/延迟归档/目标模型等）的持久化机制 | 非阈值项保存零副作用（不碰 `.env` / `launchctl`） |
| 服务端与 `.env` 回写 | 新增读写 RPC、4 键原位原子回写 `.env`、同步更新当前进程 `env`、调用同步脚本 | 接管 `.env` 中的其余 8 个非插件阈值键 | 保留 `.env` 原有注释、空行与其他 8 个键 |
| 本机 `launchctl` 同步脚本 | `apply-context-thresholds-env.sh` 支持 `--force-keys <K1>,<K2>` 强制覆盖插件管理的 4 个核心阈值白名单键 | 修改无参运行时的 `AGENT_CTX_[A-Z0-9_]+` 解析范围与 P1-6 显式覆盖保护逻辑 | 无参运行 100% 兼容现有 LaunchAgent/CLI 行为 |
| 存量运行中进程 | 仅在 UI 简明说明进程边界 | 热修改已运行中存量 Agent 子进程的环境变量 | 符合操作系统进程环境继承边界 |

## 2. 用户、角色与统一业务语言

- **角色**：本机 Paseo 用户（桌面端/插件设置页操作者）。单机本地配置，无跨租户或多角色鉴权差异。

| 中文术语 | 统一标识 | 定义 / 取值域 | 权威归属 |
| --- | --- | --- | --- |
| 生效阈值 | `effectiveSettings` | 按 `process.env > .env 文件 > 插件设置 > 默认值` 且满足 `handoff < compact` 解析后的真实运行阈值 | `server/env-thresholds.ts` |
| 环境变量漂移 | `envDrift` | 当前 Daemon `process.env` 中对应键的合法值与 `.env` 文件中对应键的合法值不一致 | `server/env-thresholds.ts` |
| 主/子阈值分组 | `main` / `sub` | 主分组：`AGENT_CTX_MAIN_HANDOFF_TOKENS`、`AGENT_CTX_MAIN_COMPACT_TOKENS`；子分组：`AGENT_CTX_SUB_HANDOFF_TOKENS`、`AGENT_CTX_SUB_COMPACT_TOKENS` | `shared/settings.ts` |

## 3. 业务旅程与交互状态

```mermaid
flowchart LR
    U["用户打开设置页"] --> L["加载真实生效阈值、来源与漂移状态"]
    L --> E["编辑主或子阈值分组"]
    E --> V{"[10_000, 10_000_000] 且 handoff < compact?"}
    V -->|否| R["前端直接阻断并提示，不写文件/不保存"]
    V -->|是| S["提交服务端回写 .env + 更新当前进程 env + 同步 launchctl"]
    S --> F{".env 回写成功?"}
    F -->|否| E1["阻断 settings.save()，弹 error toast"]
    F -->|是| P["执行 settings.save()"]
    P --> P2{"settings.save() 返回 true?"}
    P2 -->|否| E2["仅弹 error toast + reload()，保留草稿与 dirty（禁止 warning/success）"]
    P2 -->|是| L2{"launchctl 同步成功?"}
    L2 -->|是| S1["刷新快照，弹 success toast（已同步 .env 与 launchctl）"]
    L2 -->|否| S2["刷新快照，弹 warning toast（.env 与当前进程已生效，launchctl 未同步）"]
```

```mermaid
stateDiagram-v2
    state "加载中" as Loading
    state "就绪/编辑中" as Ready
    state "校验失败(阻断)" as Invalid
    state "保存同步中(防重入)" as Saving
    state "保存成功(完全/部分)" as Saved
    state "保存失败" as Failed
    [*] --> Loading
    Loading --> Ready: 获取快照(未编辑态回填)
    Ready --> Invalid: handoff >= compact 或越界
    Invalid --> Ready: 修正输入
    Ready --> Saving: 点击保存主/子阈值
    Saving --> Failed: .env写失败或settings.save失败
    Saving --> Saved: .env成功且settings.save成功
    Failed --> Ready: 保留用户输入可重试
    Saved --> Ready: 刷新快照展示最新状态
```

## 4. 功能需求与字段规则

| REQ ID | 业务场景 | 必须满足的业务行为 | 关联 AC |
| --- | --- | --- | --- |
| `REQ-CHTS-01` | 打开设置页 | 调用服务端 RPC 获取 `resolveEffectiveSettings` 计算的 4 项真实生效阈值、各分组来源（`process.env` / `.env 文件` / `插件设置`）、目标 `.env` 路径及漂移状态并回填输入框 | `AC-1` |
| `REQ-CHTS-02` | 输入校验 | 主/子阈值保存时前后端共同校验纯整数 `[10_000, 10_000_000]` 且严格 `handoff < compact`；不合法立即阻断，零副作用 | `AC-2` |
| `REQ-CHTS-03` | `.env` 原子回写 | 按分组原位更新 `.env` 对应 2 键，保留注释/空行/其他键，支持前导空白、`export `、行尾 `# 注释`、重复键更新末条、缺失追加、缺失父目录/文件创建（`0o644`）、目录拒绝、软链 `realpathSync` 解析、`renameSync` 原子替换 | `AC-3` |
| `REQ-CHTS-04` | 进程与 `launchctl` 同步 | `.env` 成功后同步更新当前 Daemon `env` 对应 2 键，并以 `execFile`（数组传参、5s 超时、最小白名单子环境、统一解析路径 `AGENT_CTX_ENV_FILE`）调用 `apply-context-thresholds-env.sh --force-keys <K1>,<K2>` | `AC-4` |
| `REQ-CHTS-05` | 分层失败语义 | `.env` 失败阻断 `settings.save()`；`launchctl` 失败降级为 warning 但继续 `settings.save()`；`settings.save()` 失败（返回 `false`，如 revision 冲突）显式弹错不吞错 | `AC-5` |
| `REQ-CHTS-06` | 非阈值隔离 | 总开关、延迟归档分钟数、目标模型/模式/思考强度（含无候选项时的独立纯文本保存按钮）、归档旧会话开关保存时不触碰 `.env` 与 `launchctl` | `AC-6` |
| `REQ-CHTS-07` | 并发与竞态防护 | 前端加载使用 `operationId` + `unmounted` + 编辑中防覆盖守卫；保存按钮防重入；服务端回写与同步串行互斥队列 | `AC-7` |
| `REQ-CHTS-08` | 进程边界提示 | UI 简明区分 4 类进程边界：当前 Daemon `handoff-engine` 立即生效；由更新后环境启动的新进程/Hook 读取新值；存量带旧 `AGENT_CTX_*` 环境的父进程派生子进程仍继承旧值；未设进程变量的新启 Hook 回退读取更新后的 `.env` | `AC-8` |

## 5. 异常与恢复口径

| 异常场景 | 已确定结果 | UI 反馈与恢复规则 | AC |
| --- | --- | --- | --- |
| 校验不合法（越界或 `handoff >= compact`） | 明确拒绝（零外部写入） | 提示合法区间与 `handoff < compact` 约束，保留用户输入 | `AC-2` |
| `.env` 写失败（权限/目标为目录/IO 异常） | 未写入 `.env`，未改 `process.env` / `launchctl` / 插件存储 | 阻断 `settings.save()`，弹 error toast 展示原因，保留输入可重试 | `AC-5` |
| `launchctl` 同步失败（脚本非零退出/超时） | `.env` 与当前进程 `env` 已生效，`launchctl` 未同步 | 继续执行 `settings.save()`：若返回 `true` 则刷新快照并弹 warning toast 说明未同步原因；若返回 `false` 则只弹 error toast 并触发 `reload()`，保留草稿与 `dirty`，禁止弹 warning/success | `AC-5` |
| `settings.save()` 失败（如 revision 冲突） | `.env` 与当前进程可能已更新，插件存储未更新 | 显式弹 error toast，不静默吞错 | `AC-5` |

## 6. 验收标准与追溯

| AC ID / REQ | Given（前置） | When（动作） | Then（可观察结果与禁止结果） |
| --- | --- | --- | --- |
| `AC-1` / `REQ-CHTS-01` | 设置页打开，`.env` 或 `process.env` 已设阈值 | 页面加载完成 | 输入框填充 `resolveEffectiveSettings` 4 项真实值；展示各组来源（回退至 `storedSettings` 或 `DEFAULT_SETTINGS` 均归为 `插件设置`；组内两字段同源时显示单一来源标签，混合来源时逐项展示如 `Handoff: process.env · Compact: .env 文件`）与 `.env` 路径；当组内任一键满足 `procVal !== null && procVal !== fileVal`（含 `process.env` 合法而 `.env` 缺失或畸形导致 `fileVal === null`）时 `hasDrift` 为 `true` 并展示简明漂移提示（点击保存即可统一两边） |
| `AC-2` / `REQ-CHTS-02` | 输入非整数、超出 `[10_000, 10_000_000]` 或 `handoff >= compact` | 点击保存主/子阈值或直调保存 RPC | 前端直接阻断并提示；RPC 仅由 Zod 校验基础结构（非数字/缺字段），纯整数区间与 `handoffTokens < compactTokens` 由 handler 统一校验并稳定返回 `{ ok: false, stage: "validation", error }`；**禁止**写 `.env`、改 `process.env`、调 `launchctl` 或保存插件存储 |
| `AC-3` / `REQ-CHTS-03` | 含注释/空行/其他 8 键/`export `/行尾 `# 注释`/重复键的 `.env`（或缺失文件/只读 `0o444`/非普通文件/软链） | 保存主或子分组 | 仅更新对应分组 2 键；保留所有注释/空行/其他键；重复键逐行扫描定位最后一条非注释赋值行（即使原值为畸形/越界值也原地替换为合法纯整数）；缺失键末尾追加；缺失路径允许新建（父目录 `0o755` 递归创建、新文件显式 `0o644`）；已有目标经 `lstatSync` + `realpathSync`（悬空软链 `ENOENT` 安全拒绝不覆写软链）后必须满足 `statSync.isFile()`（拒绝目录、FIFO、socket、设备文件等非普通文件）且 `accessSync(..., W_OK)` 可写（父目录可写但文件 `0o444` 时同样拒绝并保留原文件）；同目录 `O_WRONLY \| O_CREAT \| O_EXCL`（`0o600`）独占写临时文件、`chmodSync` 显式设权（新建 `0o644`，更新保留原 `stat.mode & 0o777`，抵消 `umask`）后 `renameSync` 原子替换；失败仅清理本次临时文件且原文件不损坏，拒绝时统一返回 `stage: "env-file"` |
| `AC-4` / `REQ-CHTS-04` | `.env` 原子回写成功 | 服务端继续执行同步 | 同步更新当前进程 `env` 对应 2 键；以 `execFile`（数组传参、5s 超时、最小白名单子环境 + 同一已解析绝对路径 `AGENT_CTX_ENV_FILE`）调用 `apply-context-thresholds-env.sh --force-keys <K1>,<K2>`（同时支持 `--force-keys=K1,K2`）；脚本 `--force-keys` 白名单严格限定为插件管理的 4 个核心阈值键（`AGENT_CTX_MAIN_HANDOFF_TOKENS`、`AGENT_CTX_MAIN_COMPACT_TOKENS`、`AGENT_CTX_SUB_HANDOFF_TOKENS`、`AGENT_CTX_SUB_COMPACT_TOKENS`），非此 4 键的值（如 `BAD-KEY`、`AGENT_CTX_UNKNOWN`、`AGENT_CTX_STEP_TOKENS`）静默忽略且不触发 `FORCE_MODE`；无参解析范围（`AGENT_CTX_[A-Z0-9_]+` 及 P1-6 显式覆盖保护）100% 不变；无参模式维持 fail-open `exit 0`，存在至少 1 个有效 `--force-keys` 键时若任一强制键 `launchctl setenv` 失败或 `last-synced.env` 落盘失败必须 `exit 1` |
| `AC-5` / `REQ-CHTS-05` | 分别模拟 `.env` 失败（含 `thresholdEnvFile: null` 禁用） / `launchctl` 失败 / 全部成功 / `settings.save()` 返回 `false` | 点击保存 | `.env` 失败（或 `thresholdEnvFile: null` 时返回 `"环境变量文件路径已禁用"`）稳定返回 `{ ok: false, stage: "env-file", error }` 并阻断 `settings.save()` 弹 error toast；`launchctl` 失败返回 `{ ok: true, launchctlSynced: false, launchctlWarning, snapshot }` 并继续完整文档 `settings.save()`，若 `settings.save()` 成功则刷新状态弹 warning toast；全部成功弹 success toast；无论 `launchctlSynced` 为 `true` 或 `false`，只要 `settings.save()` 返回 `false` 一律只弹 error toast、调用 `void settings.reload()`、保留用户未落库输入与 `dirty` 供重试，禁止走 success/warning 分支 |
| `AC-6` / `REQ-CHTS-06` | 修改总开关、延迟归档分钟数、目标模型/模式/思考强度（含无候选项时的纯文本输入框）或归档旧会话开关，或混合编辑阈值与纯文本项 | 触发非阈值保存动作 | **禁止**调用 `saveThresholdGroup` 或触碰 `.env` / `launchctl`；无候选项时模式/思考强度文本通过独立 `SettingsAction` 按钮仅走 `settings.save`，与主/子阈值保存按钮彻底解耦 |
| `AC-7` / `REQ-CHTS-07` | 并发加载/快速切换/用户正在编辑/连续双击保存/并发 RPC 请求 | 触发异步读写 | 加载具备 `operationId` + `unmounted` + 编辑中防覆盖守卫；保存按钮具备保存中防重入；服务端回写与同步经进程内串行互斥队列执行 |
| `AC-8` / `REQ-CHTS-08` | 用户查看阈值设置页 | 浏览说明文案 | UI 简明区分 4 类进程边界：1) 当前 Daemon 插件 `handoff-engine` 立即生效；2) 后续由已更新环境（如 `launchctl` 同步成功后的新启 GUI/终端，或从更新后 Daemon 环境派生且无旧覆盖）启动的新进程/Hook 读取新值；3) 由存量带旧 `AGENT_CTX_*` 环境的父进程继续派生的子进程/Hook 仍继承旧父进程环境不热变；4) 未设进程环境变量的新启 Hook/进程回退读取已更新的 `.env` 新值 |

## 7. Gate 1 与评审记录

- [x] 业务来源（方案 A 用户确认）、范围、非目标已明确。
- [x] `AC-1` ~ `AC-8` 完整覆盖校验、原子回写、进程/`launchctl` 同步、失败语义、竞态防护与进程边界。
- [x] 独立 CR 评审与 led 核验完成。

| 评审版本 | 作者 | 评审人/独立性 | 用户确认记录 | 日期 | 结论 |
| --- | --- | --- | --- | --- | --- |
| `v1.3` | `[easy]` 子 Agent | 独立 CR R1 + 独立增量 CR R2（reviewer-codex-astra）+ 主控 led 逐条亲读核验 R2 剩余 5 项 P1 与 1 项 P2 全部闭合，2026-12-01 Approved | 2026-12-01 对话已确认方案 A | `2026-12-01` | `Approved` |
