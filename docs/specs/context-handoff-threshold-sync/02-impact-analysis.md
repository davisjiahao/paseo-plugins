# 02 · 影响范围与风险分析：`context-handoff` 阈值双向同步

> 先读 [使用与来源索引](README.md)。本文基于 [01 PRD](01-prd.md)（`v1.2`）与 [现状调研报告](/tmp/opencode/ctx-env-bi-sync/explore-report.md)，记录当前基线、直接变更、回归边界、未知项与失效风险。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `context-handoff-threshold-sync` |
| 文档 ID / 模板修订 | `SPEC-CHTS-02` / `v2.0` |
| 文档版本 / 状态 | `v1.1` / `Approved` |
| 作者 / 责任人 | `[easy]` 文档编写子 Agent（led 核验） |
| 更新日期 | `2026-12-01` |
| 关联文档 | [README](README.md)、[01 PRD](01-prd.md) (`v1.2`)、[03 技术方案](03-tech-spec.md) (`v1.2`) |
| 目标仓记忆状态 | `/Users/didi/.agents/projects/paseo-plugins/memory/MEMORY.md` **不存在** |
| Gate | `Gate 2` / `Approved` |

## 1. 仓库、工作区与基线映射

| 资产归属 | 仓库 / 目录绝对路径 | 分支 / 基线状态 | 变更性质 | 现有测试入口 |
| --- | --- | --- | --- | --- |
| `context-handoff` 插件 | `/Users/didi/paseo-plugins/context-handoff`（repo root `/Users/didi/paseo-plugins`） | `main`（主工作区存在未提交改动：`client/settings-screen.tsx`、`index.server.ts`、`server/handoff-engine.ts` 等） | **直接修改** | `npm run typecheck && npm test` |
| 本机 `launchctl` 同步脚本 | `/Users/didi/.agents/scripts/apply-context-thresholds-env.sh` | 本地文件（无 git 仓或独立于 `paseo-plugins`） | **直接修改** | `/Users/didi/.agents/hooks/tests/test_apply_context_thresholds_env_force_keys.py`（独立纯 fixture 隔离入口） |
| 环境变量事实源 | `/Users/didi/.agents/env/context-thresholds.env` | 本机 44 行，含 12 个 `AGENT_CTX_*` 键 | **运行期被写回**（4 键） | 由单测临时文件隔离验证 |
| Python Session Hooks | `/Users/didi/.agents/hooks/session_context.py` | 读取 `os.environ > .env > DEFAULT_THRESHOLDS` | **只回归 / 候选排除** | `test_context_thresholds_and_guards.py` |

## 2. 影响依赖视图

### 2.1 影响拓扑图

```mermaid
flowchart LR
    UI["client/settings-screen.tsx<br/>直接修改：加载快照/强校验/同步保存"] -->|"useRpc (新增)"| RPC["shared/rpc.ts<br/>直接修改：契约定义"]
    UI -->|"useSettings (已有)"| SDK["@getpaseo/plugin settingsRpc<br/>只回归：非阈值项与插件存储"]
    RPC --> SRV["index.server.ts<br/>直接修改：注册 RPC 与互斥队列"]
    SRV --> ENV["server/env-thresholds.ts<br/>直接修改：快照/原子回写/同步执行"]
    SRV --> ENG["server/handoff-engine.ts<br/>只回归：读取最新 process.env + .env"]
    ENV -->|"atomic renameSync"| FILE[("~/.agents/env/context-thresholds.env<br/>仅更新主/子 4 键")]
    ENV -->|"execFile --force-keys"| SH["apply-context-thresholds-env.sh<br/>直接修改：支持 --force-keys"]
    SH -->|"launchctl setenv"| LCH["macOS launchd 用户环境 + last-synced.env"]
    SH -.->|"候选排除：只读消费方"| PY["session_context.py<br/>仅新启会话继承新 env"]
```

### 2.2 模块与文件影响清单

| IMP ID / AC | 文件绝对路径 | 影响类型 | 变化说明 | 证据 ID |
| --- | --- | --- | --- | --- |
| `IMP-01` / `AC-1,2,5` | `/Users/didi/paseo-plugins/context-handoff/shared/rpc.ts`（新增） | **直接修改（新建）** | 定义读取生效快照与保存同步阈值两个 `defineRpc` 契约与 Zod Schema | `EVID-02` |
| `IMP-02` / `AC-2` | `/Users/didi/paseo-plugins/context-handoff/shared/settings.ts` | **只回归 / 候选补强** | 保持 `contextHandoffSettings` 存储结构兼容；`handoff < compact` 强校验在 RPC 与 UI 阻断，不破坏已有历史配置读取 | `EVID-01` |
| `IMP-03` / `AC-1,3,4` | `/Users/didi/paseo-plugins/context-handoff/server/env-thresholds.ts` | **直接修改** | 新增 `readThresholdSnapshot`、`writeThresholdEnvFileAtomic`、`syncThresholdsAndLaunchctl` 等函数 | `EVID-01` |
| `IMP-04` / `AC-1,4,5,7` | `/Users/didi/paseo-plugins/context-handoff/index.server.ts` | **直接修改** | 注册 `server.handle` RPC、进程内串行互斥队列、扩展 `ServerContributionOverrides` 测试接缝 | `EVID-01` |
| `IMP-05` / `AC-1,2,5,6,7,8` | `/Users/didi/paseo-plugins/context-handoff/client/settings-screen.tsx` | **直接修改** | 接入 `useRpc`、加载防竞态守卫（`operationId` / `inputRevision` / `editVersionRef`）、漂移提示、`handoff < compact` 阻断、阈值保存防重入、无候选项时纯文本模式/思考强度独立保存按钮解耦、分层 toast、4 类进程边界说明 | `EVID-01` |
| `IMP-06` / `AC-4` | `/Users/didi/.agents/scripts/apply-context-thresholds-env.sh` | **直接修改** | 新增 `--force-keys <K1>,<K2>` 参数解析（仅白名单 4 个插件核心阈值键），仅对指定键强写 `launchctl setenv` 与 `last-synced.env` 并传播失败退出码 | `EVID-03` |
| `IMP-07` / `AC-6,8` | `/Users/didi/paseo-plugins/context-handoff/server/handoff-engine.ts` | **只回归** | 不修改逻辑；`deps.env` 随 Daemon `process.env` 更新后下回合自动读取新值 | `EVID-01` |
| `IMP-08` / `AC-3,4,8` | `/Users/didi/.agents/hooks/session_context.py` | **候选排除（只回归）** | 保持既有解析逻辑不变，由隔离新启进程与无进程覆盖回退路径验证兼容性 | `EVID-03` |
| `IMP-09` / `AC-1..7` | `/Users/didi/paseo-plugins/context-handoff/tests/env-thresholds.test.ts` | **直接修改** | 更新 `contribute` 测试替身补齐 `server.handle()` 支持，并增补双向同步、原子回写与互斥队列单测 | `EVID-01` |
| `IMP-10` / `AC-4,5` | `/Users/didi/.agents/hooks/tests/test_apply_context_thresholds_env_force_keys.py` | **直接修改（新建）** | 独立新建纯 fixture 隔离测试，仅使用临时目录/合成输入/mock `launchctl`，零触碰 `~/.zshenv` 或真实 `~/.agents/env/context-thresholds.env` | `EVID-03` |

## 3. 契约、数据与基础设施影响

| 维度 | 变化或 N/A 理由 | 风险与兼容要求 | 处置方式 |
| --- | --- | --- | --- |
| UI / 客户端状态 | `settings-screen.tsx` 从仅读 `storedSettings` 改为合并服务端生效快照 | 用户正在编辑时若加载 RPC 晚到可能覆盖输入 | `operationId` + `unmounted` + `dirty` 编辑中守卫（`AC-7`） |
| RPC 契约 | 新增 2 个插件自定义 RPC（`defineRpc` + `server.handle` + `useRpc`） | 需严格对齐 `@getpaseo/plugin` `rpc.d.ts` / `rpc-context.d.ts` 类型签名 | 见 `03-tech-spec.md` §4 |
| 文件与配置持久化 | 原位修改 `~/.agents/env/context-thresholds.env` 中的 4 个键 | 格式损坏、重复键首条误改、软链被覆盖为普通文件、其他 8 键丢失 | `lstatSync` + `realpathSync` + 末条更新 + 同目录临时文件 `renameSync`（`AC-3`） |
| 进程与系统环境 | 更新当前 Daemon `process.env` + `launchctl setenv` | 4 类进程边界不同：1) 当前 Daemon `handoff-engine` 立即生效；2) 由已更新环境启动的新进程/Hook 读取新值；3) 由存量带旧 `AGENT_CTX_*` 环境的父进程派生的子进程/Hook 仍继承旧值；4) 未设进程变量的新启 Hook 回退读取更新后的 `.env` | UI 明示 4 类边界（`AC-8`）；脚本 `--force-keys` 仅强写本次保存的 2 键（`AC-4`） |
| 数据库 / MQ / 缓存 | **N/A**：本插件无数据库与 MQ；`last-synced.env` 由同步脚本原子更新 | 无 | `mv -f` 原子替换 `last-synced.env` |

## 4. 证据分级与未知项

### 4.1 证据登记

| EVID ID | 验证结论 | 类型 | 证据来源 |
| --- | --- | --- | --- |
| `EVID-01` | 设置页当前读 `storedSettings`、无 `handoff < compact` 阻断、`process.env` 会覆盖 UI 保存 | 静态核查 | [`explore-report.md`](/tmp/opencode/ctx-env-bi-sync/explore-report.md)（2026-12-01） |
| `EVID-02` | `@getpaseo/plugin` SDK 精确导出 `defineRpc`、`useRpc` 与 `PluginRpcContract` | 静态核查 | [`rpc.d.ts`](/Users/didi/paseo-plugins/context-handoff/node_modules/@getpaseo/plugin/dist/rpc.d.ts)、[`rpc-context.d.ts`](/Users/didi/paseo-plugins/context-handoff/node_modules/@getpaseo/plugin/dist/client/rpc-context.d.ts) |
| `EVID-03` | `apply-context-thresholds-env.sh` 已有测试文件位于 `~/.agents/hooks/tests/test_context_thresholds_and_guards.py` | 静态核查 | 目录扫描与 `rg` 实查（2026-12-01） |

### 4.2 未知项与阻塞评估

| 未知项 ID | 缺失证据及影响 | 是否阻塞设计 | 验证方法与责任节点 |
| --- | --- | --- | --- |
| `UNK-01` | **`Paseo.app` Electron 前端真实浏览器/桌面 E2E 驱动接入方式**（`explore-report.md` §5 实测本地 Daemon `6767/16767` 返回 404，前端运行于 `/Applications/Paseo.app` Electron 桌面端，尚未确认 QA 采用 Electron CDP / Playwright `_electron` 还是独立 Web 前端） | **非阻塞 Gate 2/3**（不影响后端/RPC/UI 组件契约设计，但影响独立 QA 前端 E2E 验收） | 待 QA 阶段（04 测试方案 / E2E 执行前）核实 Electron CDP 或 Web 前端启动入口 |

## 5. 失效模式与风险处置（FMEA）

| RISK ID / AC | 失效模式 | 触发原因 | 业务影响 | 设计处置 |
| --- | --- | --- | --- | --- |
| `RISK-01` / `AC-3` | `.env` 写入中断或误覆盖非目标内容 | 直接 `writeFileSync` 覆盖原文件、软链被替换、重复键改第一条 | 其余 8 键或注释丢失、新值未生效 | `lstatSync` 拒目录、`realpathSync` 解软链、逐行解析仅改末条、同目录临时文件 `renameSync` 原子替换 |
| `RISK-02` / `AC-2,5` | `handoff >= compact` 写入环境变量 | 仅前端校验或先写 `.env` 后校验 | `/compact` 抢跑 Handoff | 前后端双校验 `[10_000, 10_000_000]` 且 `handoff < compact`，不合法直接阻断 |
| `RISK-03` / `AC-5` | `.env` 失败但插件存储已改，或 `launchctl` 失败误报全成功 | 未按阶段顺序执行或吞掉脚本异常 | 状态撕裂、用户误以为已全局生效 | `.env` 失败直接阻断 `settings.save()`；`launchctl` 失败放行 `.env`+`settings.save()` 并返回 warning |
| `RISK-04` / `AC-7` | 并发保存交叉写入或晚到加载覆盖用户输入 | 连续点击保存、无锁并发、异步加载竞态 | `.env` 竞态乱序或输入框回跳 | 服务端进程内串行互斥队列；前端保存防重入 + `operationId`/`unmounted`/`dirty` 守卫 |
| `RISK-05` / `AC-4` | 单测误修改宿主机真实 `.env` / `launchctl`，或子进程泄露父进程非白名单变量及路径写 A 读 B | 未注入隔离接缝、整份透传 `process.env` 或插件与脚本独立解析路径 | 污染开发机环境变量、敏感环境变量暴露给子进程或同步错位 | `ServerContributionOverrides` 注入 `env`、`thresholdEnvFile`、`applyScriptPath`、`runSyncCommand`；`syncLaunchctlKeys` 复用同一已解析绝对路径 `resolvedEnvFilePath` 并仅传最小白名单 `childEnv`；脚本测试走纯 fixture 隔离入口 |
| `RISK-06` / `AC-4` | `--force-keys` 注入风险、越权强制非插件键或破坏无参兼容 | `sh -c` 字符串拼接、正则放行未知 `AGENT_CTX_*` 键或无条件覆盖其他键 | 命令注入、误覆盖其他 8 键或破坏 P1-6 显式覆盖保护 | 服务端 `execFile` 数组传参；脚本 `--force-keys` 白名单严格限定为 4 个插件核心阈值键（非此 4 键静默忽略且不触发 `FORCE_MODE`），无参模式维持 `AGENT_CTX_[A-Z0-9_]+` 与 P1-6 |

## 6. Gate 2 与评审记录

- [x] `REQ/AC` 均已映射到 `IMP` 与 `RISK`，直接修改与只回归边界清晰。
- [x] 未知项 `UNK-01`（`Paseo.app` Electron 前端 E2E 驱动方式）已如实单列，非阻塞设计。
- [x] 独立 CR 评审与 led 核验完成。

| 评审版本 / 01基线 | 作者 | 评审人/独立性 | 日期 | 结论 |
| --- | --- | --- | --- | --- |
| `v1.1` / `01@v1.3` | `[easy]` 子 Agent | 独立 CR R1 + 独立增量 CR R2（reviewer-codex-astra）+ 主控 led 逐条亲读核验 R2 剩余 5 项 P1 与 1 项 P2 全部闭合，2026-12-01 Approved | `2026-12-01` | `Approved` |
