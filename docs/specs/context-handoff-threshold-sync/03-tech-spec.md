# 03 · 技术方案与服务契约：`context-handoff` 阈值双向同步

> 先读 [使用与来源索引](README.md)。本文基于 [01 PRD](01-prd.md) (`v1.3`) 与 [02 影响分析](02-impact-analysis.md) (`v1.1`)，给出精确 RPC 契约、原子回写实现、`launchctl` 同步、前端状态机与测试接缝。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `context-handoff-threshold-sync` |
| 文档 ID / 模板修订 | `SPEC-CHTS-03` / `v2.0` |
| 文档版本 / 状态 | `v1.3` / `Approved` |
| 作者 / 责任人 | `[easy]` 文档编写子 Agent（led 主导总方案） |
| 更新日期 | `2026-12-01` |
| 关联文档 | [README](README.md)、[01 PRD](01-prd.md) (`v1.3`)、[02 影响分析](02-impact-analysis.md) (`v1.1`) |
| 依赖 SDK 核查基线 | `@getpaseo/plugin@0.17.5`（实读 `rpc.d.ts`、`client/rpc-context.d.ts`） |
| Gate | `Gate 3` / `Approved` |

## 1. 设计决策记录（DEC）

| DEC ID / 关联 | 决策内容 | 选择理由 | 代价与约束 |
| --- | --- | --- | --- |
| `DEC-01` / `AC-1,4,5` | 通过 `shared/rpc.ts` 新增自定义 `defineRpc` 契约，而非仅依赖 `settingsRpc` | `settingsRpc` 仅读写宿主 JSON 存储，无法返回 `resolveEffectiveSettings` 快照/漂移信息，也无法执行 `.env` 原子回写与 `launchctl` 同步 | 需在 `index.server.ts` 调用 `server.handle(contract, handler)`（第 1 参数传完整 `PluginRpcContract` 对象，返回 `void`，由宿主插件卸载生命周期清理） |
| `DEC-02` / `AC-3` | `.env` 回写采用 `lstatSync` + `realpathSync` + 末条更新 + 同目录临时文件 `renameSync` | 兼容注释/空行/其他 8 键/`export `/行尾注释，且匹配四端“末合法值胜出”语义，避免损坏软链或半写 | 需显式清理异常残留临时文件 |
| `DEC-03` / `AC-4` | `apply-context-thresholds-env.sh` 新增 `--force-keys <K1>,<K2>`，服务端用 `execFile` 数组传参 + 最小白名单子环境 | 既允许 UI 保存穿透 P1-6 显式覆盖保护，又保持无参运行 100% 向后兼容与零 shell 注入/零敏感 env 泄露 | `--force-keys` 白名单严格限定为 4 个插件核心阈值键；无参模式保持 `AGENT_CTX_[A-Z0-9_]+` 与 P1-6 保护 |
| `DEC-04` / `AC-5` | `.env` 失败阻断 `settings.save()`；`launchctl` 失败放行 `settings.save()` 并返回 warning | `.env` 是跨进程持久事实源，失败需阻断；`launchctl` 仅影响后续新启 GUI 进程，不应回滚已生效的 `.env` 与当前进程 | UI 需区分 error 与 warning toast |
| `DEC-05` / `AC-4,7` | 服务端加进程内串行互斥队列；`ServerContributionOverrides` 注入 `applyScriptPath` / `runSyncCommand` | 消除并发保存竞态，并保证单测 100% 不触碰真实宿主 `~/.agents/env/context-thresholds.env` 与 `/bin/launchctl` | 测试接缝仅通过 `overrides` 注入，不污染生产默认路径 |

## 2. 架构视图（近似 C4）

### 2.1 容器与组件边界

```mermaid
flowchart LR
    U["用户"] --> UI["client/settings-screen.tsx<br/>React 设置页 (useRpc + useSettings)"]
    subgraph P["context-handoff 插件 (Paseo Daemon Worker)"]
        UI -->|"useRpc: getThresholdSnapshot / saveThresholdGroup"| SRV["index.server.ts<br/>server.handle + 串行互斥队列"]
        UI -->|"useSettings: settings.save()"| STORE[("Paseo 宿主插件存储")]
        SRV --> MOD["server/env-thresholds.ts<br/>快照解析 + .env 原子回写 + 同步调度"]
        ENG["server/handoff-engine.ts"] -->|"每回合读取"| MOD
    end
    MOD -->|"atomic renameSync"| ENV[("~/.agents/env/context-thresholds.env")]
    MOD -->|"原位更新 2 键"| PENV["当前 Daemon process.env"]
    MOD -->|"execFile (5s timeout)"| SH["apply-context-thresholds-env.sh --force-keys"]
    SH -->|"launchctl setenv"| LCH["macOS launchd + last-synced.env"]
```

## 3. 运行时交互时序（正常与失败路径）

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant C as settings-screen.tsx
    participant S as index.server.ts (互斥队列)
    participant E as env-thresholds.ts
    participant F as .env 文件 & process.env
    participant L as apply-context-thresholds-env.sh
    participant H as settings.save()

    U->>C: 修改主/子阈值并点击保存
    C->>C: 前端校验 [10_000, 10_000_000] 且 handoff < compact
    alt 前端校验失败
        C-->>U: 立即阻断并弹 error toast
    else 前端校验通过（置 savingGroup 防重入）
        C->>S: invoke saveThresholdGroup({ group, handoffTokens, compactTokens })
        S->>S: 进入进程内串行互斥队列，服务端二次校验
        S->>E: writeThresholdEnvFileAtomic(...)
        alt .env 写失败
            E-->>S: throw EnvFileWriteError
            S-->>C: { ok: false, stage: "env-file", error }
            C-->>U: 阻断 settings.save()，弹 error toast
        else .env 原子替换成功
            E->>F: 更新当前 env[K1], env[K2]
            E->>L: execFile(scriptPath, ["--force-keys", "K1,K2"], { timeout: 5000, env: childEnv })
            alt launchctl 同步失败
                L-->>E: 非零退出/超时
                E-->>S: { ok: true, launchctlSynced: false, launchctlWarning, snapshot }
                S-->>C: 返回 partial success
                C->>H: settings.save({ ...values, ...patch }, revision)
                alt settings.save 返回 false
                    C->>C: void settings.reload() 并保留草稿与 dirty
                    C-->>U: 仅弹 error toast（禁止走 warning/success）
                else settings.save 返回 true
                    C-->>U: 按编辑版本决定刷新/清 dirty，弹 warning toast
                end
            else launchctl 同步成功
                L-->>E: exit 0
                E-->>S: { ok: true, launchctlSynced: true, snapshot }
                S-->>C: 返回 full success
                C->>H: settings.save({ ...values, ...patch }, revision)
                alt settings.save 返回 false (如 revision 冲突)
                    C->>C: void settings.reload() 并保留草稿与 dirty
                    C-->>U: 仅弹 error toast（禁止走 success）
                else settings.save 返回 true
                    C-->>U: 按编辑版本决定刷新/清 dirty，弹 success toast
                end
            end
        end
    end
```

## 4. 接口、模块与脚本精确契约

### 4.1 `context-handoff/shared/rpc.ts`（`CONTRACT-CHTS-01`）

依据实读 `@getpaseo/plugin/dist/rpc.d.ts`（`defineRpc({ name, input, output })` 返回 `PluginRpcContract`）：

```ts
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const thresholdGroupSchema = z.enum(["main", "sub"]);
export const thresholdSourceSchema = z.enum(["process.env", "env-file", "plugin-settings"]);
export const thresholdTokensSchema = z.number().int().min(10_000).max(10_000_000);

export const thresholdPairSnapshotSchema = z.object({
  handoffTokens: thresholdTokensSchema,
  compactTokens: thresholdTokensSchema,
  handoffSource: thresholdSourceSchema,
  compactSource: thresholdSourceSchema,
  /** 组内任一键满足 procVal !== null && procVal !== fileVal（含 procVal 合法而 .env 缺失或畸形致 fileVal === null）时为 true */
  hasDrift: z.boolean(),
});

export const thresholdSnapshotSchema = z.object({
  envFilePath: z.string().nullable(),
  main: thresholdPairSnapshotSchema,
  sub: thresholdPairSnapshotSchema,
});

export const getThresholdSnapshotRpc = defineRpc({
  name: "getThresholdSnapshot",
  input: z.object({}).strict(),
  output: thresholdSnapshotSchema,
});

// 仅保留基础结构校验（非数字/缺字段由 Zod 层拒绝）；纯整数区间 [10_000, 10_000_000] 与 handoffTokens < compactTokens 由 handler 统一校验并返回 { ok: false, stage: "validation", error }
export const saveThresholdGroupInputSchema = z.object({
  group: thresholdGroupSchema,
  handoffTokens: z.number(),
  compactTokens: z.number(),
});

export const saveThresholdGroupOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    launchctlSynced: z.boolean(),
    launchctlWarning: z.string().optional(),
    snapshot: thresholdSnapshotSchema,
  }),
  z.object({
    ok: z.literal(false),
    stage: z.enum(["validation", "env-file"]),
    error: z.string(),
  }),
]);

export const saveThresholdGroupRpc = defineRpc({
  name: "saveThresholdGroup",
  input: saveThresholdGroupInputSchema,
  output: saveThresholdGroupOutputSchema,
});
```

### 4.2 `context-handoff/server/env-thresholds.ts` 新增签名（`CONTRACT-CHTS-02`）

```ts
export type ThresholdGroup = "main" | "sub";
export type ThresholdSource = "process.env" | "env-file" | "plugin-settings";

export interface ThresholdSnapshot {
  envFilePath: string | null;
  main: {
    handoffTokens: number;
    compactTokens: number;
    handoffSource: ThresholdSource;
    compactSource: ThresholdSource;
    hasDrift: boolean;
  };
  sub: {
    handoffTokens: number;
    compactTokens: number;
    handoffSource: ThresholdSource;
    compactSource: ThresholdSource;
    hasDrift: boolean;
  };
}

export interface RunSyncCommandOptions {
  scriptPath: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export type RunSyncCommand = (options: RunSyncCommandOptions) => Promise<void>;

/**
 * 读取生效快照与漂移状态：
 * - handoffSource / compactSource：回退至 storedSettings 或 DEFAULT_SETTINGS 均归为 "plugin-settings"
 * - hasDrift：组内任一键满足 procVal !== null && procVal !== fileVal 时为 true
 */
export function buildThresholdSnapshot(
  storedSettings: Partial<ContextHandoffSettings> | ContextHandoffSettings,
  env?: NodeJS.ProcessEnv,
  thresholdEnvFile?: string | null,
): ThresholdSnapshot;

/**
 * 原位原子更新 .env 中指定的目标键（仅允许 THRESHOLD_ENV_KEYS 白名单）：
 * - 目标检查：
 *   - lstatSync 抛 ENOENT：允许新建（递归创建缺失父目录 0o755，新建文件显式 0o644）
 *   - 软链（isSymbolicLink()）：realpathSync 解析真实目标；悬空软链 ENOENT 安全拒绝不覆写软链本身
 *   - 已存在最终目标（普通路径或软链解析目标）：必须满足 statSync(targetPath).isFile()（拒绝目录、FIFO、socket、设备文件等一切非普通文件）且通过 fs.accessSync(targetPath, fs.constants.W_OK) 可写检查（父目录可写但文件 0o444 时同样显式拒绝并保留原文件）
 * - 逐行扫描：保留注释、空行、其他键、可选前导空白、export 前缀与行尾 # 注释
 * - 同名重复键仅更新最后一条非注释赋值行（即使该行原值为畸形/越界值也原地替换为合法纯整数）；缺失键在文件末尾换行追加
 * - 临时文件写入：在真实目标同目录以 O_WRONLY | O_CREAT | O_EXCL（0o600）独占创建写入并关闭，再显式 fs.chmodSync(tmpPath, targetMode)（新建 0o644，更新保留原 stat.mode & 0o777，彻底抵消 umask 影响），最后 fs.renameSync(tmpPath, targetPath)；失败仅清理本次创建的临时文件，绝不损坏原文件；拒绝或 IO 失败统一上抛供 RPC 返回分阶段安全中文消息（含标准错误码，无原始堆栈）
 */
export function writeThresholdEnvFileAtomic(
  envFilePath: string,
  updates: Partial<Record<ThresholdEnvVar, number>>,
): void;

/**
 * 同步更新当前进程 env 与调用 apply-context-thresholds-env.sh --force-keys <K1>,<K2>
 * - 必须接收与 writeThresholdEnvFileAtomic 完全相同的已解析绝对路径 resolvedEnvFilePath（已展开 ~/ 并按 thresholdEnvFile > AGENT_CTX_ENV_FILE > 默认路径解析），以 AGENT_CTX_ENV_FILE=resolvedEnvFilePath 传给子进程，杜绝写 A 读 B 或 ~/ 不展开
 * - 构造最小子进程环境 childEnv（严禁整份透传 process.env）：仅允许白名单键 PATH、HOME、USER、TMPDIR、AGENT_CTX_ENV_FILE，以及仅当显式配置/测试注入时才设置的 AGENT_CTX_SYNC_STATE_FILE、AGENT_CTX_LAUNCHCTL_BIN
 * - 默认使用 execFile(scriptPath, ["--force-keys", keys.join(",")], { timeout: 5000, env: childEnv })
 * - 回送 RPC/UI 的 launchctlWarning 仅使用分阶段安全中文消息与退出码/标准错误码（如 ETIMEDOUT/ENOENT/exit 1），严禁原样拼接子进程 stdout/stderr 或原始异常堆叠
 */
export interface SyncLaunchctlOptions {
  resolvedEnvFilePath: string;
  applyScriptPath?: string;
  syncStateFilePath?: string;
  launchctlBin?: string;
  baseEnv?: NodeJS.ProcessEnv;
  runSyncCommand?: RunSyncCommand;
}

export async function syncLaunchctlKeys(
  keys: ReadonlyArray<ThresholdEnvVar>,
  options: SyncLaunchctlOptions,
): Promise<{ synced: true } | { synced: false; warning: string }>;
```

### 4.3 `context-handoff/index.server.ts` 集成与测试接缝（`CONTRACT-CHTS-03`）

- `ServerContributionOverrides` 新增：
  - `applyScriptPath?: string`（默认 `~/.agents/scripts/apply-context-thresholds-env.sh`）
  - `runSyncCommand?: RunSyncCommand`（单测注入无副作用 mock，绝不调用真实 `launchctl`）
- 进程内串行互斥队列：在 `contribute()` 闭包内维护 `let envSyncQueue: Promise<void> = Promise.resolve()`，所有 `saveThresholdGroup` 写入经 `const run = envSyncQueue.then(...); envSyncQueue = run.then(() => undefined, () => undefined); return run;` 模式串行执行，确保单次异常后队尾自动恢复、后续请求不阻塞；当 `thresholdEnvFile === null`（文件读取禁用）时稳定返回 `{ ok: false, stage: "env-file", error: "环境变量文件路径已禁用" }`；所有返回 RPC/UI 的 `error` 仅含分阶段安全中文消息与标准错误码（如 `ENOENT`/`EACCES`/`EISDIR`），不透传原始异常堆栈或子进程输出。
- 使用 `server.handle(getThresholdSnapshotRpc, ...)` 与 `server.handle(saveThresholdGroupRpc, ...)` 注册处理器（第 1 参数传入完整 `PluginRpcContract` 对象，返回 `void`，无手动 unregister 函数，由宿主插件卸载生命周期清理）。

### 4.4 `context-handoff/client/settings-screen.tsx` 状态机（`CONTRACT-CHTS-04`）

- 依据实读 `client/rpc-context.d.ts`：`const getSnapshot = useRpc(getThresholdSnapshotRpc)`、`const saveGroupRpc = useRpc(saveThresholdGroupRpc)`。
- **非受控输入回填、首次加载失败与防竞态守卫（`AC-1,7`）**：
  - `SettingsInput` 为非受控控件（仅由 `initialValue` + `key` 驱动重绘），为 `main` / `sub` 各自维护 `inputRevision` 驱动 `key` 刷新屏幕值；不依赖仅改 React 草稿 state。
  - 维护逐组单调递增 `editVersionRef`（用户 `onChangeText` 时递增对应组版本号并置 `dirty=true`）与全局单调递增 `operationIdRef`（发起读快照或保存时递增，使之前在飞的读快照回包作废），配合 `unmountedRef` 清理。
  - 异步 `getSnapshot({})` 返回后，仅当 `opId === operationIdRef.current && !unmountedRef.current` 时更新权威 `snapshot` 元数据（来源/路径/漂移）；仅当对应分组 `dirtyGroupsRef.current[group] === false` 时才更新该组输入框值并递增对应 `inputRevision`。
  - 若首次 `getSnapshot({})` RPC 失败，展示明确的加载失败提示与「重试获取生效阈值」入口，**绝不把 `storedSettings` 误标为权威生效快照**。
  - `useEffect([readyValues])` **仅同步非阈值草稿**（模式、思考强度、延迟归档），绝不覆盖 4 个阈值草稿，避免切换总开关/模型触发 `readyValues` 刷新后将 4 个输入框回滚为过期 `storedSettings`。
- **保存防重入、`settings.save` 完整签名与 `await` 后守卫（`AC-2,5,7`）**：
  - `savingGroup: "main" | "sub" | null` 配合同步 `savingGroupRef` 拦截重入；`SettingsAction` 使用 SDK 原生 `disabled={savingGroup !== null}` 同时禁用主/子两组阈值保存按钮（按钮文案在保存中切为 `"保存中..."`）。
  - 前端先校验纯整数 `[10_000, 10_000_000]` 且 `handoff < compact`。
  - 发起保存时同步生成唯一 `saveToken`、记录 `capturedEditVersion = editVersionRef.current[group]`、递增 `const capturedOpId = ++operationIdRef.current`（使之前在飞的读快照回包作废），并设置 `savingGroupRef.current = { group, token: saveToken }`。
  - 每个 `await` 恢复后写 UI 前必须同时检查 `!unmountedRef.current`：
    - 调用 `saveGroupRpc`：若 `ok === false`，阻断 `settings.save()`，仅在 `!unmountedRef.current` 时弹 error toast，保留用户输入与 `dirty`。
    - 若 `ok === true`：保存 Promise `const savePromise = settings.save({ ...values, ...patch }, revision);`（传入基于同一 `revision` 合并后的完整 `ContextHandoffSettings` 文档，仅更新本组 2 个阈值字段，不混入纯文本项；返回 `Promise<boolean>`，`never throws`）。即使在 `await` 期间组件已卸载，`savePromise` 仍已在后台发往宿主完成持久化收尾，卸载后不再调用 `setState` 或 `toast`。
    - 未卸载时 `const saved = await savePromise;`：若 `saved === false`（无论前一步 `launchctlSynced` 为 `true` 还是 `false`），**error 优先级高于 warning**，只弹 error toast、调用 `void settings.reload()` 拉取最新 `revision`、保留用户未落库草稿与 `dirty` 供重试，严禁进入 success/warning 分支。
    - 未卸载且 `saved === true`：若需回写 `snapshot` 元数据与刷新非脏组显示，必须同时校验 `capturedOpId === operationIdRef.current`（若保存等待期间发起了更新的快照读操作 B 且已推进 `operationIdRef`，则旧保存 A 返回时**绝不覆盖** B 的最新快照元数据）；**仅当 `editVersionRef.current[group] === capturedEditVersion`**（保存期间用户未继续编辑该组）时清除该组 `dirty` 并递增该组 `inputRevision` 刷新屏幕值；若保存期间用户已输入新值 B，保留新草稿 B 与 `dirty=true` 绝不覆盖；另一组未提交草稿全程保持不变；最后按 `launchctlSynced` 分别弹 success / warning toast。
    - `finally` 中仅当 `savingGroupRef.current?.token === saveToken` 时由持有者清空 `savingGroupRef.current = null`，且仅在 `!unmountedRef.current` 时执行 `setSavingGroup(null)`。
- **纯文本设置与阈值保存彻底解耦及 4 类进程边界说明（`AC-6,8`）**：
  - 总开关、延迟归档、目标模型/模式/思考强度、归档旧会话开关继续仅调用 `applyPatch` -> `settings.save`，零调用 `saveGroupRpc`。
  - 原主/子分组底部混合保存动作彻底解耦：阈值保存按钮文案明确为「保存并同步主 Agent 阈值」/「保存并同步子 Agent 阈值」，仅校验并提交对应分组 2 个阈值；仅当 `mainModes.options.length === 0 || mainThinkingList.length === 0`（或子组同理 `subModes.options.length === 0 || subThinkingList.length === 0`）显示模式/思考强度纯文本输入框时，展示独立的「保存主 Agent 模式与思考强度文本」/「保存子 Agent 模式与思考强度文本」`SettingsAction` 按钮，仅调 `applyPatch` 走 `settings.save`，**零调用 `saveThresholdGroup`、零碰 `.env` / `launchctl`**。
  - UI 展示各分组来源 Badge（组内两字段同源时显示单一来源标签，混合来源时逐项展示如 `Handoff: process.env · Compact: .env 文件`）、`.env` 路径、漂移提示 Banner（如有），以及精确区分 4 类进程的边界说明：1) 当前 Daemon 插件 `handoff-engine` 立即生效；2) 后续由已更新环境（如 `launchctl` 同步成功后的新启 GUI/终端，或从更新后 Daemon 环境派生且无旧覆盖）启动的新进程/Hook 读取新值；3) 由存量带旧 `AGENT_CTX_*` 环境的父进程继续派生的子进程/Hook 仍优先继承旧父进程环境不热变；4) 未设进程环境变量的新启 Hook/进程直接回退读取已更新的 `.env` 新值。

### 4.5 `~/.agents/scripts/apply-context-thresholds-env.sh` `--force-keys`（`CONTRACT-CHTS-05`）

- 在脚本顶部解析命令行参数：支持 `--force-keys <K1,K2,...>` 与 `--force-keys=K1,K2`（如未传则 `FORCE_KEYS=""`，100% 兼容原有无参行为）。
- 逗号拆分后，可强制白名单**严格限定为插件管理的 4 个核心阈值键**：`AGENT_CTX_MAIN_HANDOFF_TOKENS`、`AGENT_CTX_MAIN_COMPACT_TOKENS`、`AGENT_CTX_SUB_HANDOFF_TOKENS`、`AGENT_CTX_SUB_COMPACT_TOKENS`。非此 4 键的值（如 `BAD-KEY`、`AGENT_CTX_UNKNOWN` 或其他非插件阈值键如 `AGENT_CTX_STEP_TOKENS`）在 `--force-keys` 列表中被静默忽略（不强制写、不落状态、不因非法项提前失败、不触发 `FORCE_MODE`），纯非法/非白名单列表等效于无参行为，绝不 `eval`。无参解析范围（`AGENT_CTX_[A-Z0-9_]+` 及 P1-6 显式覆盖保护）100% 保持原行为不变。
- 当 `--force-keys` 解析出至少 1 个合法白名单键时置 `FORCE_MODE=1`，并初始化粘滞失败位 `FORCE_FAILED=0` 与 `STATE_WRITE_FAILED=0`（只置 `1` 不重置）。
- 在同步循环（L320–330）中：若当前 `$key` 命中 `FORCE_KEYS` 列表，则置 `should_write=1` 强写 `launchctl setenv "$key" "$new_val"`；若 `launchctl setenv` 失败则置 `FORCE_FAILED=1`、**不更新该键在 `NEXT_SYNCED_LIST` 中的记录**（保留旧状态），且继续处理其余强制键（不短路漏同步）；仅在 `launchctl setenv` 成功时更新 `NEXT_SYNCED_LIST`。未命中 `FORCE_KEYS` 的其余键严格保持原 P1-6 显式覆盖保护逻辑。
- 状态文件提交前显式检查 `[ ! -d "$STATE_FILE" ]`（若已是目录直接置 `STATE_WRITE_FAILED=1` 并跳过 `mv`，杜绝 `mv -f` 将临时文件移入目录并返回 0 的陷阱）；分别校验 `mkdir -p`、写入临时文件、`mv -f` 的执行结果，任一步失败置 `STATE_WRITE_FAILED=1`，且清理分支 `rm -f "$TMP_STATE"` 绝不掩盖 `STATE_WRITE_FAILED=1`。
- **退出码语义**：脚本结尾仅当 `FORCE_MODE=1` 且（`FORCE_FAILED=1` 或 `STATE_WRITE_FAILED=1`）时 `exit 1`，以便插件捕获并准确上报 `launchctlSynced: false, launchctlWarning`；无参模式（`FORCE_MODE=0`）仍严格返回 `0` 并保持 P1-6 原语义。

## 5. 兼容性、回滚与测试接缝

| 阶段 / 事项 | 策略与操作 |
| --- | --- |
| 兼容约束 | `settings.save()` 存储格式 `ContextHandoffSettings` 保持 v1 不变；`apply-context-thresholds-env.sh` 无参调用行为 100% 保持不变 |
| 测试接缝（零宿主污染） | `index.server.ts` 注入 `env` + `thresholdEnvFile` + `applyScriptPath` + `runSyncCommand`；`apply-context-thresholds-env.sh` 复用已有 `AGENT_CTX_ENV_FILE`、`AGENT_CTX_SYNC_STATE_FILE`、`AGENT_CTX_LAUNCHCTL_BIN` |
| 回滚步骤 | 1) 先将 `~/.agents/env/context-thresholds.env` 恢复至回滚目标值；2) **在回退脚本前**，先用当前支持 `--force-keys` 的 `apply-context-thresholds-env.sh --force-keys AGENT_CTX_MAIN_HANDOFF_TOKENS,AGENT_CTX_MAIN_COMPACT_TOKENS,AGENT_CTX_SUB_HANDOFF_TOKENS,AGENT_CTX_SUB_COMPACT_TOKENS` 将 4 个阈值强制同步恢复到 `launchctl` 并更新 `last-synced.env`；3) 再回退 `context-handoff` 插件变更并 `paseo plugin reload context-handoff`，最后回退 `apply-context-thresholds-env.sh` 至基线版本；4) 分别复核 `.env` 文件内容、当前 Daemon `handoff-engine` 生效值与新启环境 `launchctl getenv` 结果 |

## 6. Gate 3 与评审记录

- [x] `AC-1` ~ `AC-8` 与 `RISK-01` ~ `RISK-06` 均映射到具体契约与代码边界。
- [x] SDK `defineRpc` / `useRpc` 签名已对照 `.d.ts` 核实无误。
- [x] 独立 CR 评审与 led 核验完成。

| 评审版本 / 01,02基线 | 作者 | 评审人/独立性 | 日期 | 结论 |
| --- | --- | --- | --- | --- |
| `v1.3` / `01@v1.3,02@v1.1` | `[easy]` 子 Agent | 独立 CR R1 + 独立增量 CR R2（reviewer-codex-astra）+ 主控 led 逐条亲读核验 R2 剩余 5 项 P1 与 1 项 P2 全部闭合，2026-12-01 Approved | `2026-12-01` | `Approved` |
