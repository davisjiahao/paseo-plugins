# 04 · 独立测试方案与用例设计 · context-handoff 阈值双向同步

依据 [规格索引](README.md) 和 [04 模板 v2.0](/Users/didi/.agents/templates/workflow-specs/04-test-plan.md) 裁剪。本文记录测试设计和 UNK-01 入口核查。功能用例均待执行。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求 / 文档 ID / 模板 | `context-handoff-threshold-sync`（无外部 Tracker）/ `SPEC-CHTS-04` / `v2.0` |
| 版本 / 状态 / 日期 | `v1.2` / **Approved** / 2026-12-01 |
| 作者 / 评审 / 核验 | `[qa]` 独立测试设计 / 待非作者、非实现者 `reviewer-codex-astra` / 待 `led` |
| 关联基线 | [01](01-prd.md) (`v1.3 · Approved`)、[02](02-impact-analysis.md) (`v1.1 · Approved`)、[03](03-tech-spec.md) (`v1.3 · Approved`)。SHA-256 前缀依次为 `27d64cdb9baa`、`19c740454c84`、`393c483d6166`。 |
| 工作区 | `/Users/didi/paseo-plugins/context-handoff`，开工核查时主仓为 `main@1bd243d3d25d`，有未提交改动。执行时重采版本。脚本/Hooks 归属 `/Users/didi/.agents`（非 Git 工作区）。目标仓 `MEMORY.md` 未找到。 |
| 范围 | Electron renderer、插件 RPC 及运行时、POSIX 脚本和 Python Hooks。单机配置，无独立 BFF HTTP、DB、MQ 或租户。 |
| Gate / 审批 | `Gate 4` 已通过独立 CR R1 + 增量 CR R2 及 led 核验，绑定 01–03 批准版本。 |

## 1. 策略、入口与覆盖

### 1.1 各端独立入口和拓扑

| 环境 | 真实入口 / Runner | 结论边界 |
| --- | --- | --- |
| `ENV-FE` | 隔离 Paseo Electron → Command Center → `Context Handoff Settings`，或 Settings → Plugins → `Context Handoff`。e2e 技能 + Playwright 驱动真实 renderer。 | 实链用例观测真实插件 RPC 和 settings 流量。故障、乱序响应采用独立桩并分别留证。 |
| `ENV-TS` | 插件根，以 `node:test` + `tsx` 测 schema、`contribute()` 注册的 RPC handler 和 `handleAgentTurnAfter`。 | 真实临时 FS，宿主 SDK、同步进程按例替换。 |
| `ENV-SH` | `/Users/didi/.agents`，通过 `/bin/sh` 调真实同步脚本，Python unittest 执行 Hooks。 | 仅调用临时 launchctl 桩，独立比对退出码、调用日志、状态文件及 Hook 输出。 |

```mermaid
flowchart LR
    FE["Playwright / Electron CDP"] --> UI["Context Handoff 设置页"]
    UI --> RPC["隔离 Daemon · 插件 RPC"]
    UI --> STORE["隔离插件存储 · revision"]
    UI -.-> UIM["故障用例 · RPC / settings 桩"]
    TS["node:test · handler / schema"] --> RPC
    RPC --> FS["临时 .env · 原子替换"]
    RPC --> ENG["同一 env 对象 · handoff-engine"]
    RPC --> EX["execFile · 真实脚本或注入桩"]
    SH["独立 shell / unittest"] --> EX
    EX --> LC["临时 launchctl 桩 · last-synced.env"]
    FS --> PY["隔离的新启 Python Hook"]
```

### 1.2 需求、风险、契约与用例追溯

`IMP/RISK` 引用 02。`C01–05` 分别为 03 的 `CONTRACT-CHTS-01–05`。编号 `NN` 对应 §5 的 `TC-CHTS-NN` 与执行证据 `EVID-CHTS-NN`。共 **8 组、29 个用例**。

| REQ / AC | IMP / RISK | CONTRACT / DEC（03 v1.2） | TC / 入口 |
| --- | --- | --- | --- |
| `REQ-CHTS-01 / AC-1` | `IMP-01,03,04,05 / RISK-04` | `C01–04 / DEC-01` | `01–03` RPC、Electron |
| `REQ-CHTS-02 / AC-2` | `IMP-01,02,05 / RISK-02,05` | `C01,03,04 / DEC-01,05` | `04–06` Electron、RPC |
| `REQ-CHTS-03 / AC-3` | `IMP-03,04,08 / RISK-01,05` | `C02,03 / DEC-02,05` | `07–13` 文件、RPC |
| `REQ-CHTS-04 / AC-4` | `IMP-03,04,06,07,08 / RISK-05,06` | `C02,03,05 / DEC-03,05` | `14–18` engine、脚本、Hooks |
| `REQ-CHTS-05 / AC-5` | `IMP-01,03,04,05,06 / RISK-01,03,05` | `C01–05 / DEC-04` | `19–22` Electron、RPC |
| `REQ-CHTS-06 / AC-6` | `IMP-02,05,07 / RISK-03,04` | `C02,04 / DEC-01` | `23` Electron、存储 |
| `REQ-CHTS-07 / AC-7` | `IMP-04,05 / RISK-04,05` | `C01,03,04 / DEC-05` | `24–27` Electron、RPC |
| `REQ-CHTS-08 / AC-8` | `IMP-05,07,08 / RISK-05,06` | `C02,04,05 / DEC-03,04` | `28–29` Electron、Hooks、回退 |

## 2. 环境、版本与可复跑设计

### 2.1 UNK-01 · Electron 入口实查（2026-12-01）

| 核查 | 本轮证据 |
| --- | --- |
| 运行参数 | `/Applications/Paseo.app` 的 `Info.plist` 为 `0.18.2`。以 `ps -axo pid=,args=` 按 bundle 路径筛选，主进程 PID `42505`，当次共 33 个 bundle 进程，无 `--remote-debugging-port` 或 `--remote-debugging-pipe`。输出仅含 PID 与允许的旗标。 |
| 实际端口 | 对所见 PID 执行 `lsof -nP -a -p <pid列表> -iTCP -sTCP:LISTEN`，仅 Helper `44388` 在 `127.0.0.1:53362` 监听。该端口的 `/json/version` 返回 HTTP 404。当前运行实例无已证实可附着的 CDP 入口。6767/16767 的 404 来自 02 的既有调研。 |
| 桌面安装包 | 只读核对 `/Applications/Paseo.app/Contents/Resources/app.asar` 内 `dist/main.js`。L197–202 支持 `PASEO_ELECTRON_USER_DATA_DIR`，L232–241 将 `PASEO_ELECTRON_FLAGS` 经 `app.commandLine.appendSwitch` 在 ready 前生效，L722–725 支持 `PASEO_DISABLE_SINGLE_INSTANCE_LOCK=1`。L453、L655、L778–796 显示 renderer 从 `app-dist` 经 `paseo://app` 加载。L852 指向登录 shell 环境导入。 |
| 插件加载 | `paseo plugin ls context-handoff --json` 显示 enabled、`running`，来源目录 `/Users/didi/paseo-plugins/context-handoff`。其 `package.json` 仅有 `typecheck`、`test` 脚本，`index.client.tsx` 注册设置页与打开入口。包内 `@getpaseo/server/.../plugins/runtime.js` L804–815 通过 `compileDirectoryPlugin` 取得客户端 bundle 并计算 hash。CLI help 确认目录安装、reload 与 `--home`。 |
| 本机工具 | `agent-browser 0.45.0`。本机 `playwright` / `playwright-core 1.58.2` 模块可加载，`_electron.launch` 与 `chromium.connectOverCDP` 均为函数。`e2e 0.18.0` 要求 Node `^22.22.3 || >=24.8.0`，已核的默认 Node `23.10.0` 与 Homebrew Node 22 `22.22.2` 均未满足。插件目录未找到既有 e2e/Playwright config。 |

实施后使用打包 Electron 的隔离实例。示例参数来自现有安装包，运行前须核实 `QA_ROOT`、独占端口与 mock 文件。优先用隔离账户或隔离宿主，避免 Electron 登录 shell 导入个人启动配置。

```sh
PASEO_HOME="$QA_ROOT/daemon" \
PASEO_ELECTRON_USER_DATA_DIR="$QA_ROOT/electron" \
PASEO_DISABLE_SINGLE_INSTANCE_LOCK=1 \
PASEO_ELECTRON_FLAGS="--remote-debugging-address=127.0.0.1 --remote-debugging-port=$QA_CDP_PORT" \
AGENT_CTX_ENV_FILE="$QA_ROOT/fixtures/thresholds.env" \
AGENT_CTX_SYNC_STATE_FILE="$QA_ROOT/fixtures/last-synced.env" \
AGENT_CTX_LAUNCHCTL_BIN="$QA_ROOT/fixtures/mock-launchctl" \
/Applications/Paseo.app/Contents/MacOS/Paseo
```

1. 核实隔离 Daemon 的 home、监听地址、脚本指纹与实际环境接缝。使用 `paseo plugin install "$QA_PLUGIN_DIR" --home "$QA_ROOT/daemon"` 装入待验副本，用 `paseo plugin ls context-handoff --home "$QA_ROOT/daemon" --json` 核来源和状态。若桌面管理的 Daemon 无法证明继承临时路径与 mock，可在净化环境执行 `paseo daemon run --home "$QA_ROOT/daemon"` 并核实桌面确实连到该实例。写入测试前先以只读阈值快照确认 fixture 路径和已注入的进程值，再核 runner 实际可执行脚本和 mock 路径。隔离不成立时停止预检。
2. 仅接受 loopback CDP。要求 `GET /json/version` 返回含 `webSocketDebuggerUrl` 的 JSON，`GET /json/list` 包含该实例的 `paseo://app`。通过 `chromium.connectOverCDP("http://127.0.0.1:" + port)` 选择已有 renderer，核设置页、真实 RPC 和插件 bundle hash。e2e 配置可用 `web({connect:{cdpEndpoint:() => endpoint}})`，需先验证 runner 能绑定该 renderer 与 preload。自定义协议由 Electron 处理。
3. CDP 复用受限时，以 Playwright `_electron.launch({executablePath, env})` 与 `firstWindow()` 尝试同一隔离载荷。两条路径均需实际预检。若均无法绑定或隔离，记录版本、日志和断点为 E2E 阻塞，独立 Web host 需另行取证。此次未启动新实例，也未运行功能 E2E。

### 2.2 Runner 和证据计划

- `ENV-TS` 在插件根执行 `npm run typecheck`、`node --import tsx --test tests/env-thresholds.test.ts tests/context-handoff.test.ts`。前者验证类型。现有 `env-thresholds.test.ts` L243–275 有 env 隔离和纯函数用例，L732 起有 engine 集成（本次更新 `contribute` 替身补齐 `server.handle()` 并增补双向同步单测），`context-handoff.test.ts` L55–67 有 env 隔离，L376 起有 turn 回归。回写用例使用每例独占路径。
- `ENV-SH` 在 `/Users/didi/.agents` 执行独立纯 fixture 隔离测试 `python3 -B hooks/tests/test_apply_context_thresholds_env_force_keys.py`（仅用临时目录、合成输入与 mock `launchctl`，零触碰 `~/.zshenv` 或真实 `~/.agents/env/context-thresholds.env`；**禁止**引用含真实个人启动文件读取的旧 `test_context_thresholds_and_guards.py` 作为隔离 QA 入口）。Hooks 隔离校验亦只使用临时目录与净化子进程环境。
- `ENV-FE` 计划在插件根配置 `e2e.config.ts`、`tests/e2e/threshold-settings.e2e.ts`，配合受支持的 Node 与锁定的 `@e2e-dev/web`，执行 `npx --no-install e2e run tests/e2e/threshold-settings.e2e.ts`。若采用 `_electron` fixture，计划用 `npx --no-install playwright test tests/e2e/threshold-settings.electron.spec.ts --workers=1`，经实查入口预检后固定实际命令。单 worker，失败保留报告和 trace，禁自动重试。按 Promise 屏障、定位器或进程退出等待，E2E 动作预算 15s，脚本超时固定 5000ms。
- 框架报告、实际工作区、commit/脏产物指纹、Node/Python/Playwright 版本、客户端 bundle hash 与脚本 SHA-256 按轮归档。插件证据计划放 `context-handoff/.e2e/results/<runId>/`，脚本与 Hooks 放 `~/.agents/hooks/tests/.qa-results/<runId>/`。记录执行命令、退出码、脱敏 RPC 序列、trace、截图和清理结果。

## 3. DATA · 构造、隔离与生命周期

符号 `MH/MC/SH/SC` 依次指 `AGENT_CTX_MAIN_HANDOFF_TOKENS`、`AGENT_CTX_MAIN_COMPACT_TOKENS`、`AGENT_CTX_SUB_HANDOFF_TOKENS`、`AGENT_CTX_SUB_COMPACT_TOKENS`。数据及桩版本为 v1.0，seed 为 `CHTS-v1`。时区 Asia/Shanghai，阈值解析与时间无关，engine 时间夹具固定 `2026-12-01T00:00:00Z`。

| DATA ID | 确定性构造 |
| --- | --- |
| `DATA-01` 快照 | 存储 `[300000,350000,250000,300000]`，文件 `[310000,360000,260000,310000]`，进程 MH=`320000`、SC=`310000`，其余未设。各变体每次重置。 |
| `DATA-02` 校验 | 对 main/sub 每组每字段测 `9999,10000001,20000.5,-1,12345678901`，另一字段用 `300000`（测 handoff）或 `20000`（测 compact）。另测 `(350000,350000)`、`(350001,350000)`、合法端点 `(10000,10000000)`。 |
| `DATA-03` 文件 | DATA-01 文件四键，加 `SUB_MID_WARN_TOKENS=130000`、`IMAGE_LIMIT_TOKENS=150000`、`STEP_TOKENS=50000`、`STEP_CALLS=10`、`COLD_THRESHOLD_TOKENS=0`、`COLD_GAP_SECONDS=300`、`MAIN_PRE_WARN_TOKENS=80000`、`SUB_PRE_WARN_TOKENS=60000`（均带 `AGENT_CTX_`）。按 TC 构造注释、空行、重复键、缺失、权限与软链。 |
| `DATA-04` 脚本与 Hooks | 事实源以 DATA-03 为基底。mock launchd 四键为 `[420000,440000,280000,310000]`，上次同步为 `[300000,350000,250000,310000]`。强制用例将文件 main 改为 `330000,380000`。其他 8 键的 mock 当前值和状态与文件相等。 |
| `DATA-05` 保存与竞态 | 基于 DATA-01。A/B/C 保存分别为 main `330000,380000`、main `340000,390000`、sub `270000,320000`。初始 revision `r1`，首次保存后 `r2`，冲突由另一客户端先写。主组草稿 `325000,375000`。 |

局部 fixture factory 和 E2E runner 以 `mkdtemp` 为每轮、每例创建独占根。manifest 记录 `runId/TC/seed/fixtureVersion`、精确路径与 link 目标、独占 daemon home/profile、PID/端口、mock ID、创建指纹与检查点。同 runId 只复用归属和指纹均匹配的 fixture，复跑使用新 runId。预检确认所有写目标及 realpath 在该根内，悬空链以 `lstat` 及合成目标位置验证。

插件单测使用 `overrides.env`、`overrides.thresholdEnvFile`、`overrides.runSyncCommand`，按需注入 `applyScriptPath`。专测默认 execFile 的用例只运行临时脚本。运行脚本与 Hook 均以净化子进程环境显式传入 `AGENT_CTX_ENV_FILE`、`AGENT_CTX_SYNC_STATE_FILE` 和 `AGENT_CTX_LAUNCHCTL_BIN` 的临时路径。隔离失效即停止。禁止访问真实 `~/.agents/env/context-thresholds.env`、真实 `last-synced.env` 与 `/bin/launchctl`，禁止真实 `launchctl setenv` 及操作宿主工作区和个人浏览器。

```mermaid
flowchart LR
    A["分配 runId 与临时根"] --> B["构造数据、记录清单"]
    B --> C["预检路径、进程、桩与版本"]
    C --> D["执行，记录状态与差异"]
    D --> E["停止本轮进程和连接"]
    E --> F["按清单卸载桩、清除临时对象"]
    F --> G["确认端口释放和无残留"]
    B -.->|造数中断| E
    D -.->|执行中断| E
    F -.->|清理失败| H["保留清单，核归属后续清"]
```

以 `finally` 及 runner 退出处置覆盖成功、失败及部分造数。先停止本轮异步产生者，卸载本轮 handler，恢复测试进程替身和权限，再按 manifest 移除精确对象。失败时保留可读状态及脱敏证据，由 QA 核归属后续清，逐项确认不存在残留调用、文件和监听。

## 4. MOCK · 接缝、命中与真实对照

精确匹配独占 namespace、进程/窗口、RPC 名、输入及 revision 或 request ID。记录命中和顺序，未匹配写请求终止用例。恢复时按清单卸载桩并核真实对照的连接和版本。

| MOCK ID | 挂载及断言 | 真实对照 |
| --- | --- | --- |
| `MOCK-01` 宿主服务 | fake registrar 通过 `server.handle` 调真实 `getThresholdSnapshot({})`、`saveThresholdGroup({group,handoffTokens,compactTokens})` handler。独占 settings 和 agent 记录 revision、回合与事件，卸载后检查 handler 移除。 | TC-03/21 走实际桌面链路。 |
| `MOCK-02` 进程与 I/O | `overrides.runSyncCommand` 捕获 `args/env/timeoutMs` 白名单字段，可 reject 或等待屏障。临时 FS 用窄范围故障注入覆盖目标写/rename 的 EIO。断言调用次数、前后字节与清理。 | TC-15 默认 execFile→临时脚本，TC-16/17 跑真实脚本。 |
| `MOCK-03` launchctl | 临时可执行文件仅接受 `getenv key`、`setenv key value`，日志与状态落本轮文件。指定键故障时非零退出，无宿主命令回退。 | 真脚本读写临时状态。实际系统 launchd 裁剪。 |
| `MOCK-04` Electron 故障 | 先查明 transport，再用独占 renderer/Daemon 上已有 WS/IPC/宿主接缝模拟 env-file 错误、同步 warning、revision 冲突或快照乱序。匹配 RPC 名、group、revision、request ID。无接缝时相应用例标阻塞。 | TC-03/21/23 使用真实 RPC/settings 提供方。 |

## 5. TC · 详细用例

各 TC 继承 §2–4 的数据、执行入口、时序、清理及证据方案。P0 为持久化、零副作用或串行关键门禁，P1 为核心行为及回归。故障后先读回文件、进程、mock launchd、存储 revision，再按已知状态决定重试。竞态采用 Promise 屏障，禁止自动重放结果未知的写请求。

### 5.1 第 1 组 · 生效快照与显示（AC-1）

- **TC-CHTS-01 · P1 · RPC / DATA-01 / MOCK-01**。读标准 seed，期望 `[320000,360000,260000,310000]`、来源 `[process.env,env-file,env-file,process.env]`、fixture 绝对路径、main drift true、sub false。再分别令 MH 与文件相等、文件键缺失/畸形、进程键缺失/畸形、进程和文件均缺失。每键按 `procVal !== null && procVal !== fileVal` 断言，再按组取 OR。进程合法且文件缺失或非法为 true，进程非法/缺失或两者相等均为 false。验证文件、存储与 schema 默认各级回退。
- **TC-CHTS-02 · P1 · RPC/engine / DATA-01 / MOCK-01**。MH 改为 `400000` 而 MC=`360000`，再在文件层构造相同倒挂。断言快照四值逐项等于同输入 `resolveEffectiveSettings`，每组严格有序，回退来源对应最终取值层。漂移按输入合法值计算。
- **TC-CHTS-03 · P1 · Electron 实链 + 桩 / DATA-01 / MOCK-04**。从 Command Center 打开设置，等待快照后核四框、初始 `DATA-01` 下实际仅有的两类生效来源标签（`process.env`、「.env 文件」）、路径及漂移提示。清除两层 env 后重开，断言回到存储并出现「插件设置」来源标签；改成进程与文件匹配后重开，断言漂移提示消失。全程无保存与同步调用。另测首次 `getThresholdSnapshot` RPC 失败场景：页面展示加载失败提示与「重试获取生效阈值」入口，**绝不把 `storedSettings` 误标为权威生效快照**；点击重试成功后恢复真实快照展示。

### 5.2 第 2 组 · 输入与零副作用（AC-2）

- **TC-CHTS-04 · P0 · Electron / DATA-02**。主子两组每字段键入或粘贴原始文本；尝试按钮和键盘保存。断言明确校验提示或禁用，非法文本未被截断/取整后提交。阈值 RPC、settings 写、文件、env、同步状态与 revision 的变更均为零。
- **TC-CHTS-05 · P0 · RPC / DATA-02 / MOCK-01/02**。绕开 UI 分开断言两层校验：先送缺字段或字符串 `"300000"` 等错类型载荷，断言 Zod/SDK 传输层拒绝；再送数值违规（越界、非整数或 `handoff >= compact`），断言 handler 稳定返回 `{ ok: false, stage: "validation", error }`。两类拒绝下写接缝调用均率为零，文件哈希、env、存储 revision、同步状态及回读快照不变。
- **TC-CHTS-06 · P1 · Electron+RPC / DATA-02**。每组独立保存 `10000,10000000`，验证前后端接收、精确回读、新旧组隔离。当前 env 与强制同步只包含本组两个键的变更。

### 5.3 第 3 组 · 原位原子回写（AC-3）

- **TC-CHTS-07 · P0 · 文件 / DATA-03**。MH 先放旧赋值 `300000`，再放 `  export AGENT_CTX_MAIN_HANDOFF_TOKENS=<V> # keep`，并追加注释掉的同名行。`<V>` 依次为 `310000`、`oops`、`10000001`。保存 main `330000,380000` 后做字节 diff。仅最后一条非注释 MH 赋值与 MC 的值改变；先前赋值、前导空白、`export `、行尾注释、独立注释、空行、子组及其他 8 键原样保留。最终解析主组两新值。
- **TC-CHTS-08 · P1 · 文件 / DATA-03**。分别删去 MC、删去 MH/MC，交叉测原文件有/无末尾 LF。保存后缺失键在末尾各追加一次，行分隔正确，其余内容与相对顺序保持。
- **TC-CHTS-09 · P1 · 文件 / DATA-03**。在受限 `umask`（如 `0o077`）下分别测单独缺文件、同时缺父目录两种情况：父目录 `0o755` 可遍历，新建文件经显式 `chmodSync` 抵消 `umask` 后 `stat.mode & 0o777 === 0o644`，内容为两新键。替换已有 `0o640` 文件后保留原 mode `0o640`。
- **TC-CHTS-10 · P0 · 文件/RPC / DATA-03**。目标为目录、软链最终指向目录，或非普通文件（如 `mkfifo` 创建的 FIFO 命名管道）时安全拒绝且不阻塞读取；断言返回 `stage: "env-file"`，目标与链接不变，env、同步与 settings 写均为零。
- **TC-CHTS-11 · P0 · 文件 / DATA-03**。`link.env → targets/real.env`，断言 `realpathSync` 后在目标目录以 `O_EXCL` 临时文件、`chmodSync`、`renameSync` 原子替换，保留 link inode 和原 `readlink`，从链接和真实路径均读到完整新文件。改成悬空链，断言安全拒绝，链保留、目标仍缺失、无临时残留。
- **TC-CHTS-12 · P0 · 文件 / DATA-03 / MOCK-02**。以非 root 测 `0o444` 文件（父目录可写，通过 `W_OK` 校验显式拒绝）、不可写父目录、临时写 EIO、rename EIO。各例拒绝，原文件字节/hash/mode 不变，仅清理本次创建临时文件（同目录预置无关文件不被误删）；撤故障后可显式重试。正常分支捕获同目录单次 rename，持有旧文件描述符和重新打开分别只读到完整旧/新内容。
- **TC-CHTS-13 · P0 · RPC / DATA-03 / MOCK-01/02**。`overrides.thresholdEnvFile: null`，env 同时含指向另一临时探针的 `AGENT_CTX_ENV_FILE`。快照路径 null，保存显式 `{ok:false,stage:"env-file",error}`，探针保持原样，env、同步与存储均无变更。

### 5.4 第 4 组 · 进程、脚本与 Hooks（AC-4）

- **TC-CHTS-14 · P1 · engine / DATA-04 / MOCK-01/02**。同一 env 对象已按 MH=`310000` 初始化当前 Daemon `handoff-engine`。保存 main `330000,380000`，在脚本屏障处检查 env 引用相同、两键已原位更新、其余不变。复用同一 engine，隔离回合用 320000/330000 次探针分别证实低于新 MH 不动作、达到触发一次。使用可触发 `/compact` 的既有前置状态测 379999/380000。主子分别走正例（证明当前 Daemon `handoff-engine` 立即生效）。
- **TC-CHTS-15 · P0 · execFile / DATA-04 / MOCK-02/03**。临时脚本与 env 路径含空格且测 `~/` 展开与 A/B 路径冲突（`overrides.thresholdEnvFile` 指 A、`env.AGENT_CTX_ENV_FILE` 指 B，同时父进程含非白名单合成哨兵变量 `PASEO_TEST_SECRET_SENTINEL=leak-check`）。在注入 runner 与默认 `execFile` 上均验证：1) argv 为 `["--force-keys","<实际键1>,<实际键2>"]`、timeout 为 `5000ms`、未走 shell 拼接；2) 子进程收到的 `AGENT_CTX_ENV_FILE` 为展开后的绝对路径 A（非 B 且无字面 `~/`），且子进程仅可见白名单变量，读取不到 `PASEO_TEST_SECRET_SENTINEL`；3) 临时脚本挂起或非零退出时，RPC 返回的 `launchctlWarning` 仅含分阶段安全中文消息与退出码/标准错误码，不含原始 stdout/stderr 或堆栈。
- **TC-CHTS-16 · P0 · 真脚本 / DATA-04 / MOCK-03**。分别以 `--force-keys <MH>,<MC>` 与 `--force-keys=<MH>,<MC>` 两种拼法执行 `/bin/sh <script>`。MH/MC 虽有显式覆盖仍各强写一次，last-synced 更新为 `330000,380000`。未指定的 SH 保留 launchd `280000` 和旧同步记录，无 SH setenv。下一轮令已托管的 SC 文件值变为 `320000`，仍按 P1-6 更新。用 sub 参数化反向验证两键选择。
- **TC-CHTS-17 · P0 · 真脚本 / DATA-04 / MOCK-03**。相同 seed 比较旧脚本与候选脚本无参运行的退出码、调用、mock store 和状态文件（覆盖首次缺值、二次托管同步、外部覆盖、文件缺失）。另在 `.env` 置入具合法整数值的 `AGENT_CTX_UNKNOWN=123456` 与已知非本组键 `AGENT_CTX_STEP_TOKENS=50000`（mock launchd 置不同显式覆盖），分别以 `--force-keys`（及 `--force-keys=`）传：1) 混合列表 `<MH>,BAD-KEY,AGENT_CTX_UNKNOWN,AGENT_CTX_STEP_TOKENS`：仅 `<MH>` 被强写，`FORCE_MODE=1`，非 4 键项静默忽略且保持 P1-6 保护，退出码 `0`；2) 纯非白名单/非法列表 `BAD-KEY,AGENT_CTX_UNKNOWN,AGENT_CTX_STEP_TOKENS`：不触发 `FORCE_MODE`，写入与退出码 `0` 等效于无参模式；3) 强制模式失败传播：第 1 个强制键 `launchctl setenv` 失败且第 2 个成功（两键均被尝试、第 1 键状态不更新、第 2 键更新、`exit 1`），以及 `STATE_FILE` 为目录（跳过 `mv` 不移入目录、`exit 1`）、临时状态写失败（`exit 1`）、`mv -f` 失败（`exit 1`）；无参模式同故障仍 `exit 0` 且保持 P1-6 语义。
- **TC-CHTS-18 · P1 · Python Hooks / DATA-04 / MOCK-03**。区分 4 类进程边界验证：1) 以真实脚本同步临时 mock launchd 后，用更新后的阈值环境启动新进程并调用 Python Hooks，读取 `330000,380000`；2) 由存量带旧 `AGENT_CTX_*` 环境的父进程继续派生新 Hook 子进程，仍优先继承旧父进程环境；3) 未设置进程环境变量的新启 Hook 直接回退读取已更新的 `.env` 新值；4) 拆分为两个严格区分的实测对照场景：4a（单键 `setenv` 失败，如 MH 失败、MC 成功）：断言 mock launchd 中 MH 保持旧值、MC 已更新为新值，`last-synced.env` 仅更新 MC；以该实际 mock launchd 派生新进程并验证 Hook 读取 MH=旧值、MC=新值；4b（两键 `setenv` 均成功但状态文件提交失败）：断言 mock launchd 中两键均已更新为新值，仅 `last-synced.env` 保持旧记录；以该实际 mock launchd 派生新进程并验证 Hook 读取两键均为新值。

### 5.5 第 5 组 · 保存结果及失败分层（AC-5）

- **TC-CHTS-19 · P0 · RPC/Electron / DATA-05 / MOCK-01/02/04**。模拟 .env 写失败。返回 `{ok:false,stage:"env-file",error}`；settings.save、进程更新和同步零调用，原文件与 revision 保持；仅一次 error toast，草稿保留、保存锁释放，撤故障后可重试。
- **TC-CHTS-20 · P0 · RPC/Electron / DATA-05 / MOCK-02/03/04**。明确拆分为两类独立断言：1) **脚本内检测到的故障**（首键 `setenv` 失败、状态路径为目录、临时写失败、最终替换失败）：通过真实脚本执行，断言强制模式返回 `exit 1`（无参模式返回 `exit 0`）、逐键状态正确及 RPC 降级为 `{ ok: true, launchctlSynced: false, launchctlWarning, snapshot }`（脱敏 warning）；2) **父进程 5000ms 超时强杀**（脚本被 SIGTERM/超时中断）：断言 `execFile` runner 产生超时错误（不断言脚本自行 `exit 1`）、RPC 返回 `launchctlSynced: false` 与脱敏超时 warning。两类场景下 `.env` 与当前 `process.env` 均已是新值，前端继续调用完整文档 `settings.save({ ...values, ...patch }, revision)` 并按返回值走分支：返回 `true` 则更新快照并仅弹 warning toast；返回 `false`（无论 `launchctlSynced` 为何值）均一律只弹 error toast、调用 `void settings.reload()`、保留用户草稿与 `dirty`，禁止走 warning/success 分支。
- **TC-CHTS-21 · P1 · Electron 实链 / DATA-05 / MOCK-03**。真实设置页编辑 main 并点击「保存并同步主 Agent 阈值」，依次观测文件、env、脚本同步、成功 RPC、一次传入完整 `ContextHandoffSettings` 文档与当前 `revision` 的 `settings.save({ ...values, ...patch }, revision)`（仅更新主组 2 阈值字段）、revision 更新、success toast。关闭重开，读新四值和 main 漂移消失；其他组不变。归档实际插件 bundle 指纹，定位 mock launchctl 两目标键同步。
- **TC-CHTS-22 · P1 · Electron / DATA-05 / MOCK-04**。分别在 `launchctlSynced: true` 与 `false` 两种前提下让 `settings.save` 因 stale revision 返回 `false`。检查仅弹 error toast、无 warning/success、存储保留并发写入内容、`settings.reload()` 精确调用 1 次并获取新 revision、文件/env 仍可读到已提交结果、用户未落库草稿与 `dirty` 保留、保存解锁；直接在同页以新 revision 显式重试成功。

### 5.6 第 6 组 · 非阈值保存（AC-6）

- **TC-CHTS-23 · P0 · Electron 实链 / DATA-01/05**。在生效阈值与 `storedSettings` 均不同的 seed 下，覆盖主/子两组及模式/思考强度选项列表为空的场景（`mainModes.options.length === 0 || mainThinkingList.length === 0` 及 sub 同理）：1) 分别修改总开关、延迟归档、下拉/纯文本目标模型/模式/思考强度、归档旧会话开关，点击非阈值保存或独立的「保存主/子 Agent 模式与思考强度文本」按钮，断言 `settings.save` 更新对应非阈值字段、`saveThresholdGroup` 调用次数严格为 `0`、`.env` / `process.env` / `launchctl` 无改动、四个阈值输入框仍保持当前生效值；2) 混合编辑场景：同时修改 main 阈值草稿与纯文本模式/思考强度后，先点「保存主 Agent 模式与思考强度文本」仅落库文本且 `saveThresholdGroup` 为 `0`、main 阈值草稿保留；再点「保存并同步主 Agent 阈值」仅同步并更新 main 两阈值，子组生效值保持。

### 5.7 第 7 组 · 异步守卫与服务端串行（AC-7）

- **TC-CHTS-24 · P1 · Electron / DATA-05 / MOCK-04 · `operationId`**。1) 同一已挂载实例触发快照 A 后再触发 B（或发起保存 B 递增 `operationIdRef`），B 先返回新值及四项来源、路径、漂移，A 返回不同旧内容。等待 A 消费完毕，断言均保持 B，零多余保存调用；2) **反向时序用例**：保存 A（持有 `saveToken` 与 `capturedOpId`）等待 `settings.save` 期间触发读快照 B 且 B 先返回新元数据，随后 A 返回，断言界面元数据保持 B 不被 A 覆盖，且 `savingGroupRef` 锁仅由持有者（`token === saveToken`）释放。
- **TC-CHTS-25 · P1 · Electron / DATA-05 / MOCK-04 · `unmounted` / `dirty` / `editVersion`**。1) 快照挂起时编辑 main 草稿，放行有效快照后验证 main 屏幕值与草稿不变，干净的 sub 与元数据可更新；2) 提交 main 保存 A（捕获 `capturedEditVersion`）并在等待期间继续输入新值 B（`editVersionRef` 递增），A 返回成功后验证仅更新权威元数据、不清除 main `dirty` 且不通过 `inputRevision` 覆盖屏幕上的草稿 B，同时另一组 sub 未提交草稿保持不变；3) 保存 A 发出后、于 `saveThresholdGroup` 返回 `ok: true` 前离开页面卸载组件，断言 `ok: true` 后仍会调用 `void settings.save(mergedValues, revision)` 完成持久化收尾，但卸载后绝无 `setState` 或 `toast`，重进后新实例读取新快照。
- **TC-CHTS-26 · P1 · Electron / DATA-05 / MOCK-04**。首请求挂起时检查主/子两组阈值保存按钮均处于 `disabled={savingGroup !== null}` 禁用态，快速双击和键盘重复提交被 `savingGroupRef` 拦截，仅发出 1 条阈值 RPC 与最多 1 次 `settings.save`；另一组保存按钮在保存期间同样锁定，避免跨组并发撞 `revision` 冲突。无论成功、`env-file` 失败还是 `settings.save` 返回 `false` 并触发 `reload()`，`finally` 均正确释放锁，允许同页再次提交。
- **TC-CHTS-27 · P0 · RPC / DATA-05 / MOCK-01/02**。同一个 `contribute()` 按 A→B→C 调 handler，用同步屏障阻塞 A。释放前 B/C 均无文件/env 写、同步或完成事件。释放后各阶段顺序 A→B→C，快照逐次对应当前写入，最终 main=B、sub=C。分测 A 抛出异常 / `env-file` 失败 / 脚本 warning 后，验证 `envSyncQueue` 队尾恢复（`run.then(() => undefined, () => undefined)`），后续 B、C 正常执行且无旧写覆盖。

### 5.8 第 8 组 · 进程边界与隔离回退（AC-8）

- **TC-CHTS-28 · P1 · Electron / DATA-01**。打开设置页，核文案明确覆盖 4 类进程边界：1) 当前 Daemon 的 `handoff-engine` 立即生效；2) 后续由已更新环境启动的新进程/Hook 读取新值；3) 存量带旧 `AGENT_CTX_*` 环境的父进程继续派生的子进程/Hook 仍继承旧值不热变；4) 未设进程环境变量的新启 Hook 回退读取已更新的 `.env` 新值。截取可见文案，对照 TC-14/18 的运行证据。
- **TC-CHTS-29 · P1 · Electron/脚本 / DATA-03/04 / MOCK-03**。隔离实例保存并记录，再回退到基线插件与无参脚本，以清单恢复该轮 fixture，验证旧 v1 存储可读、临时文件和状态回到种子，进程无残留。E2E 入口不通时保留阻塞和独立脚本证据。

## 6. Gate 4 · 待核契约与评审

| 疑点 | 规格差异与验收影响 | 收口映射（01/03 v1.3、02 v1.1） |
| --- | --- | --- |
| 1. RPC 校验、来源及漂移 | 03 §4.1 的 Zod input 仅做基础结构校验，业务校验由 handler 返回 `stage:"validation"`；逐字段来源归类与混合展示；`hasDrift` 固化为 `procVal !== null && procVal !== fileVal`。 | 已收口至 `01@v1.2` AC-1/2/5 与 `03@v1.2` §4.1/4.2/4.4；TC-03/05 已固化对应断言。 |
| 2. 文件、参数与子进程边界 | 目标文件拒绝非普通文件（FIFO/socket/设备/目录）、`0o444`（`W_OK`）与悬空软链；`O_EXCL` 临时文件 + `chmodSync` 抵消 `umask`；`--force-keys` 严格限定为 4 个插件核心阈值键；`syncLaunchctlKeys` 复用同一 `resolvedEnvFilePath` 与最小 `childEnv` 白名单。 | 已收口至 `01@v1.2` AC-3/4、`02@v1.1` RISK-05/06 与 `03@v1.2` §4.2/4.5；TC-09–12/15–17 已固化对应断言。 |
| 3. 同步部分失败与失败传播 | 强制模式 `FORCE_MODE=1` 下，任一强制键 `launchctl setenv` 失败（保留该键旧状态且不短路）或 `STATE_FILE` 目录/写/替换失败必须 `exit 1`，由插件捕获上报 `launchctlSynced: false, launchctlWarning`；无参模式维持 `exit 0` 与 P1-6。 | 已收口至 `01@v1.2` AC-4 与 `03@v1.2` §4.5；TC-17/20 已固化真实脚本失败传播断言。 |
| 4. UI 刷新、完整文档保存与解耦 | 非受控 `SettingsInput`（`inputRevision` + `key`）、`editVersionRef` 防保存期编辑覆盖、卸载后完成 `settings.save({ ...values, ...patch }, revision)` 但禁 `setState`/`toast`、`settings.save` 返回 `false` 统一只弹 error + `reload()`、无候选项纯文本按钮与阈值保存彻底解耦。 | 已收口至 `01@v1.2` AC-5/6/7 与 `03@v1.2` §3/4.4；TC-20–27 已固化对应断言。 |

- [x] AC-1–8、IMP-01–10、RISK-01–06 与 C01–05 均有用例，已登记数据、隔离、故障和证据设计。
- [x] 已记录 UNK-01 现状和可验证的隔离入口预检。
- [x] 复核 01–03 批准版本与疑点处置。实际 E2E 挂载待实施后预检。
- [x] 独立 CR 评审、led 核验与 Gate 4 批准版本绑定。

| 评审版本 / 基线 | 测试设计 | 独立评审 / led | 日期 | 状态 |
| --- | --- | --- | --- | --- |
| `v1.2 / 01@v1.3,02@v1.1,03@v1.3` | `[qa]` | 独立 CR R1 + 独立增量 CR R2（reviewer-codex-astra）+ 主控 led 逐条亲读核验 R2 剩余 5 项 P1 与 1 项 P2 全部闭合，2026-12-01 Approved | 2026-12-01 | `Approved` |

## 7. 编码后执行记录接口

每个 `EVID-CHTS-NN` 记录 TC、DATA/MOCK 版本、服务、runId、实际 commit/build/bundle 指纹、执行命令与退出码、前后状态差异、trace/截图/报告路径、桩命中及清理结果。运行状态使用「通过 / 失败 / 未测 / 阻塞」，实链和 Mock 分别出结论。全部适用 AC 和高风险断言通过且清理完成后才可签署运行验收。
