# 04 · 独立测试方案与用例设计 · MOB-001 移动端兼容

先读[规格导航与来源索引](README.md)。本文供独立 reviewer 与 led 评审，依据已批准的 01/02/03 和 Gate 1 QA 风险输入。编码后的验收结果写入各插件自己的执行记录。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | MOB-001 / 本目录，无外部 Tracker ID |
| 文档视角 / 归属服务 | 同仓双插件总纲，MR = `paseo-multi-repo`，SD = `session-dock`，SH = 两插件共用验收设计 |
| 文档 ID / 模板修订 | TP-MOB-001 / v2.0 |
| 文档版本 / 内容指纹 | v0.2 / 审前 SHA-256 `00131e87f0e20b160dbcf25cadc97aca0680cf4a2c6c0e242da3431d784c0351`（审批登记后更新） |
| 文档状态 | Approved |
| 作者 / 责任人 | 独立 QA，未承担 01/02/03 设计或插件实现 |
| 贡献人 / 各服务设计人 | 01 的 led/easy、02 的 fe、03 的 fe/rd/led 提供已批准输入 |
| 独立评审人 / led 核验人 | 独立只读双轴 reviewer（v0.2 复审 APPROVED，报告 `/tmp/opencode/mob001-gate4-cr-v0.2.md`） / led 已核验放行 |
| 更新日期 / 来源核查日期 | 2026-12-02 / 2026-12-02 |
| 关联文档与精确版本 | [01 PRD](01-prd.md) v0.4 Gate 1 Approved · `4e5c04f3eb4f925e4c30865e23995723efad69cb9a1711b98018ea258482edec`（审批登记后）；[02 影响分析](02-impact-analysis.md) v0.4 Gate 2 Approved · `0eafcb0c2766c7ac3dc125425bdcd75bc6ea6b9c4d4bff8320956556e85fb6f1`；[03 技术方案](03-tech-spec.md) v0.4 Gate 3 Approved · `488ce105cdbe5605bceb354f92190c9b5c1d1463bd451da65fbb5e6461c845f4` |
| QA 风险输入 | [Gate 1 QA 可测性审查](/tmp/opencode/mob001-gate1-qa-v0.4.md) §2–3，涉及 T03 延迟锁存与无障碍、Electron、Popover、Steer/归档和原生存储 |
| 共享总纲 / 共享契约 | 本目录为权威索引，共享布局契约见 03 §4.2.1，拆批见 03 §7。跨仓总纲 N/A |
| 本服务切片 / 实际工作区 | `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd`（下称 WT）；`feat/mobile-compat-mr-sd`；源码基线 `9beb913d864e62d2b71ded1f98b29e5d3a367a60` |
| 适用 / 裁剪 | React/SDK、Zod RPC、JSON 文件、Web 与设备存储、真实 Web/Electron/原生均适用。BFF、独立 REST 接口、关系库、MQ、多租户 RBAC 不在 03 架构内 |
| Gate / 审批对应版本 | Gate 4 / Approved（v0.2 @ 9beb913，审前 SHA-256 `00131e87f0e20b160dbcf25cadc97aca0680cf4a2c6c0e242da3431d784c0351`） |

## 1. 策略、入口与覆盖

### 1.1 各服务独立入口

| 归属 / 性质 | 自身验收入口 | 层级与依赖边界 | 证据计划 |
| --- | --- | --- | --- |
| MR 客户端与只回归服务端 | `MultiRepoSidebarView`、工具栏、行菜单、真实宿主创建与导航、既有服务端套件 | React Props/SDK 注入测异常和次数，真实 Playwright Web、Electron、Android 各自测运行态。Diff、既有 MR 设备同步、Git/RPC 走既有回归 | MR 的 EVID-01–06、18、20、22 |
| SD 客户端 | 胶囊、Sheet、时间线、桥接 Screen、宿主 `scope: "device"` | 首帧、代次、状态分支走高保真桩；真实 Web 观测 Popover，实际 Electron 验证桌面，Android 验证原生持久化与读屏 | SD 的 EVID-07–17、19、21、23、27 |
| SD 服务端与外部 guard | `session-dock.trigger-steer`、`session-dock.get-hud-state`、`session-dock.get-steer-request-status`、真实文件写队列、Python guard 消费入口 | 经注册 RPC handler + Zod + 真实 `updateState` 文件 I/O，隔离的 Host 句柄测副作用计数。真实宿主另验证闭环。Batch 2 在 `session-dock/tests/test_personal_core_guard.py` 新增 `test_extended_v1_state_with_manual_steer_requests_and_ledger_epoch`，由独立命令 `python3 -m unittest -v session-dock/tests/test_personal_core_guard.py` 执行，真实 guard 分别读取旧 v1 与含 `manualSteerRequests`、`ledgerEpoch`、`autoSteerRecords` 的扩展 v1 输入文件 | EVID-26 逐文件记录 SHA-256 与主会话、直属子分类，并记录命令退出码 `0`。缺仓外脚本记 `未测/外部脚本缺失`。其余服务端证据见 EVID-14、23、25 |
| 只回归调用方 | `context-handoff` 的宿主标签输入、SD 既有 hooks/摘要/自动 Steer、MR Diff 与设备设置消费 | 用现有入口放入带 `paseo.session-role=main` 的接力主会话和带 `paseo.parent-agent-id` 的直属子会话；仅后者按已批准条件入 `dispatchedChildren`，既有摘要和自动 Steer 行为对照基线 | EVID-22、23；`paseo-control-center` 无依赖，基线缺席的 `token-ledger` / `beautiful-chat` 无本轮验收入口 |

代码内测试的命中、RPC 受控故障、真实设备与真实宿主结果各按对应入口出结论。桌面 Web 与 Electron 使用同一组输入，各自独立核验。

```mermaid
flowchart TD
    G["Gate 1 至 4 批准，方案 A 和 S1-A 图审确认"] --> MR["Batch 1 独立产物：paseo-multi-repo"]
    MR --> MRU["单测与 Props 桩，仅插件分支"]
    MR --> MRR["真实隔离宿主：Playwright Web 双视口 / Electron / Android"]
    MRU --> MRG["MR QA 实证和独立 CR，Batch 1 交付"]
    MRR --> MRG
    MRG --> SD["Batch 2 独立产物：session-dock 客户端与服务端同包"]
    SD --> SDU["真实 Zod RPC 和隔离 state.json，Host handle / SettingsState 故障用桩"]
    SD --> SDR["真实隔离宿主：Playwright Web 双视口 / Electron / Android"]
    SD --> PY["真实 Python guard 读取隔离 v1 夹具"]
    SDU --> SDG["SD QA 实证和独立 CR，Batch 2 交付"]
    SDR --> SDG
    PY --> SDG
    MRG --> R1["MR 阻塞：保留 Batch 2 门禁，独立恢复 MR"]
    SDG --> R2["SD 阻塞：停写，权威账本无在途后仅回退 SD"]
```

### 1.2 需求、风险与用例追溯

REQ 与 AC 取 01 §7，IMP 与 RISK 取 02 §2.3 / §5.2。CONTRACT 和 DEC 均取 03 v0.4 §1.1、§4.1–4.3 与 §6。TC 的 DATA、MOCK 或真实依赖和优先级见 §5。

| REQ / AC（01 v0.4） | IMP / RISK（02 v0.4） | CONTRACT / DEC（03 v0.4） | 入口 / 关联 TC |
| --- | --- | --- | --- |
| `REQ-MOB001-shared-01` / `AC-MOB001-shared-01` | `IMP-MOB001-shared-01`、`IMP-MOB001-multi-repo-04` / `RISK-MOB001-shared-01` | `CONTRACT-MOB001-shared-01`、`CONTRACT-MOB001-multi-repo-04`、`CONTRACT-MOB001-session-dock-01` / `DEC-MOB001-shared-01`、`DEC-MOB001-session-dock-01` | SH-01/02/04，SD-02/11/12，MR-01/04/05 |
| `REQ-MOB001-shared-02` / `AC-MOB001-shared-02` | `IMP-MOB001-shared-02` / 流程门禁 | `DEC-MOB001-shared-02` | SH-03 |
| `REQ-MOB001-multi-repo-01` / `AC-MOB001-multi-repo-01` | `IMP-MOB001-multi-repo-01` / `RISK-MOB001-multi-repo-01`、`RISK-MOB001-multi-repo-02` | `CONTRACT-MOB001-multi-repo-01`、`CONTRACT-MOB001-multi-repo-02` / `DEC-MOB001-multi-repo-01`、`DEC-MOB001-multi-repo-02` | MR-01/02/03/06 |
| `REQ-MOB001-multi-repo-02` / `AC-MOB001-multi-repo-02` | `IMP-MOB001-multi-repo-02` / `RISK-MOB001-multi-repo-03` | `CONTRACT-MOB001-multi-repo-03` / `DEC-MOB001-multi-repo-03` | MR-04/06，SH-01/02 |
| `REQ-MOB001-multi-repo-03` / `AC-MOB001-multi-repo-03` | `IMP-MOB001-multi-repo-03`、`IMP-MOB001-multi-repo-04` / `RISK-MOB001-multi-repo-04` | `CONTRACT-MOB001-multi-repo-04` / `DEC-MOB001-multi-repo-04` | MR-01/05/06，SH-01/02/04 |
| `REQ-MOB001-session-dock-01` / `AC-MOB001-session-dock-01` | `IMP-MOB001-session-dock-01` / `RISK-MOB001-session-dock-01`、`RISK-MOB001-session-dock-02` | `CONTRACT-MOB001-shared-01`、`CONTRACT-MOB001-session-dock-01`、`CONTRACT-MOB001-session-dock-02` / `DEC-MOB001-shared-01`、`DEC-MOB001-session-dock-01`、`DEC-MOB001-session-dock-02` | SD-01/02/03/04/13 |
| `REQ-MOB001-session-dock-02` / `AC-MOB001-session-dock-02` | `IMP-MOB001-session-dock-02` / `RISK-MOB001-session-dock-03` | `CONTRACT-MOB001-session-dock-03` / `DEC-MOB001-session-dock-03` | SD-05/06/13 |
| `REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-03` | `IMP-MOB001-session-dock-01` / `RISK-MOB001-session-dock-01`、`RISK-MOB001-session-dock-02` | `CONTRACT-MOB001-session-dock-02` / `DEC-MOB001-session-dock-02` | SD-03/04/07/13 |
| `REQ-MOB001-session-dock-02` / `AC-MOB001-session-dock-04` | `IMP-MOB001-session-dock-02` / `RISK-MOB001-session-dock-03` | `CONTRACT-MOB001-session-dock-03` / `DEC-MOB001-session-dock-03` | SD-06/13 |
| `REQ-MOB001-session-dock-04` / `AC-MOB001-session-dock-05` | `IMP-MOB001-session-dock-04` / `RISK-MOB001-session-dock-06` | `CONTRACT-MOB001-session-dock-06` / `DEC-MOB001-session-dock-06` | SD-10/11/13 |
| `REQ-MOB001-session-dock-03` / `AC-MOB001-session-dock-06` | `IMP-MOB001-session-dock-01`、`IMP-MOB001-session-dock-02`、`IMP-MOB001-session-dock-03` / `RISK-MOB001-session-dock-02`、`RISK-MOB001-session-dock-03`、`RISK-MOB001-session-dock-04`、`RISK-MOB001-session-dock-05` | `CONTRACT-MOB001-session-dock-02`、`CONTRACT-MOB001-session-dock-03`、`CONTRACT-MOB001-session-dock-04`、`CONTRACT-MOB001-session-dock-05` / `DEC-MOB001-session-dock-02`、`DEC-MOB001-session-dock-03`、`DEC-MOB001-session-dock-04`、`DEC-MOB001-session-dock-05` | SD-04/06/07/08/09/12/13，SH-03 |

按 03 §6 逐行验收。共享 1 项、MR 4 项、SD 6 项，共 11 个 CONTRACT ID；Steer 契约展开为新旧端及 Python 三种组合。

| §6 行 | 消费方 / 提供方组合 | 归属 TC |
| --- | --- | --- |
| 1 | 两插件新版 / 0.17.5、0.18.1 与无 DOM 宿主布局 | SH-01/04，SD-01 |
| 2 | 新 MR / 缺 `dismiss` 的旧宿主 | MR-01/06 |
| 3 | MR 侧栏 / 弹窗、双快捷路径和三升级路径 | MR-03 |
| 4 | 新 MR 头部 / 0.18.1 布局与历史偏好 | MR-04，SH-01 |
| 5 | MR 行尾 / 既有 Diff 规则 | MR-01/05，SH-04 |
| 6 | SD 控制器 / Web 载体模块 | SD-02 |
| 7 | SD 胶囊 / 0.18.1 Popover 与 S1-A | SD-03/04 |
| 8 | 新 SD 桥接页 / 旧宿主、冷缓存或失联 Host | SD-05/06 |
| 9 | 旧 SD 客户端无 `requestId` / 新账本服务端 | SD-08/12 |
| 10 | 新 SD 客户端 / 旧服务端，及新服务端写 RPC 拒写和权威查询 | SD-08 |
| 11 | 仓外 `personal_core_guard.py` / 新 SD 写出的 `state.json v1` | SD-12 |
| 12 | 新 SD / 宿主归档与正向 archivedAt | SD-09/13 |
| 13 | 新 SD / AsyncStorage 与历史 Web 存储 | SD-10/11/13 |

## 2. 环境、版本与可复跑执行设计

| 环境 ID | 入口 / 版本取证 | 授权与隔离 |
| --- | --- | --- |
| ENV-MR-UNIT / ENV-SD-UNIT | WT 下各插件 `npm run typecheck && npm test`。记录 Node、npm、lockfile SHA-256、插件清单和候选 commit。MR SDK 锁 0.18.1，SD SDK 锁 0.17.5，按实际 lockfile 核对 | 测试进程专用临时 Git 仓、`customBaseDir`、fake clock 和 SDK 替身 |
| ENV-WEB | 隔离 daemon + Playwright 真 Chrome，优先复用 MR 既有 1.58.2 runner 线，记录实际浏览器、Playwright、daemon、已加载插件路径和 Web JS 资产指纹。基线与候选使用同一宿主 build；SD Popover 必须为 Paseo Web 0.18.1 | 单独 profile/context，回环 daemon 独占端口，relay 关闭；验收记录标明实际资产，无法确认 0.18.1 即留受限记录 |
| ENV-ELECTRON | 有显示会话的实际 Paseo Electron（目标 0.18.1），用 About/可执行文件指纹及 `process.versions.electron` 或等效宿主信息确认；同宿主 build 桌面基线对照 | 使用隔离 daemon 与 QA profile。缺显示或无法拉起记 `未测/受限`，补跑同版本桌面宿主 |
| ENV-ANDROID / ENV-IOS | 已授权 Android 真机为抽检主证；记录机型、OS、宿主 build（目标 0.18.1、兼容样本 0.17.5）、viewport/dp、插件清单；iOS 在支持的设备或模拟器验读屏/系统返回与 device 设置，注明类型 | 同一 QA Host 与合成仓库；独立测试设备配置或授权档案；仅本轮设置与会话 |
| ENV-PY | WT 仓根，独立 Python 3，记录解释器版本、guard 路径与 SHA-256，核对 03 §6 记录的消费版本 | 实际 guard 读本轮临时 `state.json`，保护日常 `~/.paseo` 和外部脚本；缺仓外脚本记 `未测/外部脚本缺失` |
| ENV-DELIVERY | WT 的分支、拆票、候选包与本轮 QA/CR 原件，授权隔离宿主执行 reload/回滚 | 交付主控核验批次时间戳与授权，独立跑两批；记录隔离宿主原插件指纹 |

### 2.1 Runner 方案字段

以下 `mob001-*.mjs` 是待实施的测试入口。路径以实际插件目录为根。执行前固定 runner/fixture/SDK与包的 commit 或文件 SHA-256。MR 已有 Web runner 的运行方式见 [MR E2E README](../../../paseo-multi-repo/tests/e2e/README.md)。

| 字段 | MR | SD |
| --- | --- | --- |
| E2E 脚本 / 工作目录 | `paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs` 作为隔离预检与真实基线回归；新增 `paseo-multi-repo/tests/e2e/mob001-web.mjs` | `session-dock/tests/e2e/mob001-web.mjs`，沿用隔离宿主预检模式并单独加载 SD 被测包 |
| Electron / 真机 fixture | 两插件各自的 `tests/e2e/mob001-electron.mjs` 连接 runner 创建的 Electron 窗口，`tests/e2e/mob001-native.md` 保存机型动作表与截图清单 | 同名路径在 SD 内，验证 `.sd-card`、偏好及 Android Sheet/跳转/回查/冷重启 |
| 预检 | 从 WT 检查 `git rev-parse --show-toplevel`、`git symbolic-ref --short HEAD`、`git rev-parse HEAD` 和 `git status --short`，核对 package 路径、授权、宿主版本、已加载插件、回环端口和合成资源归属。服务/资产不符停止该项 | 另查真实 Host 可达、`state.json` 在本轮 `customBaseDir`、登记外部 guard 路径，不读写日常状态目录 |
| seed / cleanup | 两插件各自 `tests/fixtures/mob001/data.mjs`，接口见 §3.2 | 同，额外生成 JSON v1 与设备修订序列 |
| stub 绑定 / 验证 | runner 只在指定 TC 的测试进程加载 `tests/fixtures/mob001/host.mjs` | 另加载 `carrier.mjs`、`settings.mjs`；用调用参数与序列日志校验命中 |
| 超时、并发和复跑 | 每个真实宿主一轮一个 worker，Playwright 每断言 10s、每案 120s 为 runner 预算，超时留失败 trace，自动重跑 0。事件就绪及视口/layout 条件等待 | SDK 超时沿宿主，注入拒绝/延迟走可控屏障。业务预算按 03 §4.3，独立于 runner。新 runId 重跑同 seed，先凭原 manifest 收口失败轮 |
| 退出码 / 输出 | runner 0 仅表示适用断言与恢复检查完成，1 记录失败，2 记录预检阻塞或清理失败。保存命令、退出码、环境/资产、报告、trace、脱敏日志、manifest | 同，额外保留 RPC request/response、原始计数、代次与存储读写检查点 |

验收时在 WT 根目录执行，四条命令分别记录退出码。前两条运行各自原生项目入口，Python 项独立取证。

```sh
(cd paseo-multi-repo && npm run typecheck && npm test)
(cd session-dock && npm run typecheck && npm test)
python3 -m unittest -v session-dock/tests/test_personal_core_guard.py
node paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs --isolated
```

两插件新增 Web/Electron runner 参数约定如下。每次将 `MOB001_RUN_ID` 设置为本轮唯一值，收入 manifest。runner 据 DATA 生成 baseline/candidate 临时安装产物，`--artifacts` 只选定本轮目录。Electron runner 单独核对真实桌面宿主，安装路径按预检登记。原生按对应动作表和真机授权执行。

```sh
node paseo-multi-repo/tests/e2e/mob001-web.mjs --isolated --run-id "$MOB001_RUN_ID" --baseline 9beb913d864e62d2b71ded1f98b29e5d3a367a60 --artifacts "paseo-multi-repo/test-results/mob001/$MOB001_RUN_ID/web"
node paseo-multi-repo/tests/e2e/mob001-electron.mjs --isolated --run-id "$MOB001_RUN_ID" --baseline 9beb913d864e62d2b71ded1f98b29e5d3a367a60 --artifacts "paseo-multi-repo/test-results/mob001/$MOB001_RUN_ID/electron"
node session-dock/tests/e2e/mob001-web.mjs --isolated --run-id "$MOB001_RUN_ID" --baseline 9beb913d864e62d2b71ded1f98b29e5d3a367a60 --artifacts "session-dock/test-results/mob001/$MOB001_RUN_ID/web"
node session-dock/tests/e2e/mob001-electron.mjs --isolated --run-id "$MOB001_RUN_ID" --baseline 9beb913d864e62d2b71ded1f98b29e5d3a367a60 --artifacts "session-dock/test-results/mob001/$MOB001_RUN_ID/electron"
```

## 3. DATA：数据构造、隔离与精确清理

### 3.1 数据集矩阵

数据版本统一为 `v0.1`，实现后以 fixture SHA-256 固定。模拟时间 `T=1764652800000`（UTC），显示时区 `Asia/Shanghai`，seed `1202`。编号按十进制升序零填充，真实宿主分配的 ID 即时映射回用例逻辑名。真实宿主使用实时时钟并记录时间戳及宿主事件，单测用时钟/Promise 屏障控制先后。

| DATA ID | 确定性构造、输入与来源 | 作用域与关联用例 |
| --- | --- | --- |
| `DATA-MOB001-01` | MR 隔离 runner 创建 `svc-a`、`svc-b`、`single-svc` 与本轮 bare remote，聚合 A/B。单仓为空、单主、多会话、1-repo metadata 四个分支。合成项目、固定新建目标、Bots 正向/无目标、直属子与会话各一组。同 Host 和第二隔离 Host 各一组 Diff 条件。行标题为「移动验收超长工作区标题」重复 8 次，主题亮/暗，偏好 unset/false/true | MR-01/02/04/05/06、SH-01/02/04；仅 QA Host 拥有的 Git 仓/会话，分支间重置本轮临时 fixture |
| `DATA-MOB001-02` | 在 01 数据上为每个创建子路径准备独立目标：`created.id=qa-created-01`、`workspaceId=qa-upgraded-01`（每子样本独立 fixture）、`newAgentId=qa-handoff-01` 或省略，`handoff.status=failed` 与其重试成功序列；写操作计数从 0 开始，故障只发生在指定阶段 | MR-02/03；创建结果与导航/移交失败分别入 manifest |
| `DATA-MOB001-03` | SD 主会话 p01/p02，子会话 c01–c04，H1（同 Host）与 H2（授权第二隔离 Host）。按 `0/1/3/4` 子数量构造；全量样本含运行/失败/等待/结束、think high、`provider/model`、输入/输出 Token 120/30、主耗时 5s/45s、告警 `stall:tool`、`goal/progress/Todo/reviewFindings`、真实多行阻塞；固定子排序预期取 9beb913 同样本 `getSubagentDockList`，桌面资产与主题做配对对照 | SD-01–07、09、11、13，SH-01/02/04；主接力标签与直属子宿主证据分别置入；无生产 Agent |
| `DATA-MOB001-04` | SD 服务端 `state.json v1`，H1/p01/c01、另父 p02 与越权 H2，运行态 `turn_9`、`issueKey: "stall:tool"`，伪空白凭据样本只用于脱敏断言。服务端旧 epoch `ep_01234567`、重建后 `ep_89abcdef` 仅为确定性测试值，真实生成另验证新 epoch 格式和互异。键后缀取 8 位十六进制序号，初始水位 `T`，正常键时间 `T+1` 以上。guard 使用两份输入文件，旧 v1 含 `version: 1`、`dispatchedChildren`、`reportedTurns`，扩展 v1 保留相同主/子关系并含 `autoSteerRecords`、`manualSteerRequests`、`ledgerEpoch` | SD-08/12、SH-03；测试文件写队列与 Host 计数都落本轮临时目录；进程重建只使用登记的状态文件副本 |
| `DATA-MOB001-05` | SD 设备设置 H1/p01、H1/p02、H2/p01、设备 D1/D2，修订记作 r7/r8/r9（映射宿主实际 revision）；磁盘初始 p01 忽略 `old:issue` 且阻塞展开，未写补丁 `stall:tool`。配额样本按顺序插入 17 条非活跃键、17 条活跃高危键、129 个会话键、65 个展开键；明确会话 q001 含活跃高危，反例含全部会话活跃。对照 `("a:b","c")` 与 `("a","b:c")`、前后空白，校验编码与 trim | SD-10/11/13；D1/D2 各自存储，磁盘只在授权档案内写入 |
| `DATA-MOB001-06` | 版本产物对：基线 9beb913 与对应候选 commit，两个主题，Web 1280×800 与 390×844（DPR 2）；登记原插件路径、包指纹、Batch 1 验收完成时间及 Batch 2 票据解锁、首次编码提交、交付验收三个独立事件。门禁核验含正序、提前解锁和提前编码但晚发布的反例 | SH-01–04，各 TC 底表与配对布局复用；仓外资产只读，临时安装以登记原配置恢复 |

### 3.2 DATA 构造契约

所有 DATA 套用以下契约。§3.1 每行定义的输入、权限和 TC 覆盖叠加到同一 runner 接口。无模拟时钟的真实客户端记实际时间和服务端响应事件，不将计时目标当作宿主精确调度承诺。

| 字段 | 构造与恢复 |
| --- | --- |
| ID / 版本 / seed / clock | 输入 DATA ID 与版本 `v0.1`，fixture SHA-256、seed 1202、TC ID、环境与时钟。所有并发子样本在 manifest 中记录屏障与释放顺序 |
| namespace / tenant | `mob001-<plugin>-<runId>-<worker>`，tenant N/A（单用户），用已登记的隔离 host/profile、资源 ID 与 PID 证明归属 |
| 命令及输出 | 插件目录下计划入口 `node tests/fixtures/mob001/data.mjs seed --manifest "$MOB001_MANIFEST" --data "$MOB001_DATA_ID" --seed 1202`；JSON manifest 按创建动作原子更新，退出码见 §2.1 |
| 前置与幂等 | 先核只读 Git 基线、版本、授权 Host 和工作区路径。相同 runId 仅复用 manifest 中可核验的本轮精确 ID，不以显示名推断归属。Host、设备、ID 冲突或归属不明时阻塞并记录 |
| 清理 | 在 runner 的 finally 停本轮调度和重试，确认在途写已静止，逆序恢复本轮设置/安装、通过授权入口清理本轮创建的会话/对象，再停本轮 daemon、释放端口并处理登记的测试临时文件。计划入口 `node tests/fixtures/mob001/data.mjs cleanup --manifest "$MOB001_MANIFEST"`，逐项校验精确 ID、主目录及创建证明。禁止清理目标 worktree、宿主工作区或未提交变更 |
| 失败或中断 | 立即记录最后动作与已返回 ID，保留未决副作用和失败字节指纹；用同一 manifest 从未完成检查点重跑 cleanup。归属、权限或远端状态无法证实时保留对象并交该批 QA/led 定位 |
| 恢复校验与留存 | 逐 ID 复核已撤销或待人工，确认运行进程及端口只释放本轮项，已卸载本轮 stub，宿主原配置复位，单测临时目录指纹及隔离状态有记录。脱敏证据保留至本批验收归档，凭据和配对信息不写入 |

### 3.3 Manifest 格式示例

```json
{
  "dataId": "DATA-MOB001-01",
  "fixtureVersion": "v0.1",
  "caseId": "TC-MOB001-MR-01",
  "runId": "example-001",
  "namespace": "mob001-mr-example-001-w1",
  "tenantId": null,
  "hostId": "qa-host-01",
  "seed": 1202,
  "clockMs": 1764652800000,
  "timeZone": "Asia/Shanghai",
  "createdIds": [],
  "stubIds": [],
  "cleanupCheckpoint": "未执行"
}
```

执行时每个 `createdIds` 元素录入 `service`、`resourceType`、`id`、`hostId`、`tenantId`、`creationEvidence`、`operationId`、`cleanupState`，并登记专属目录、进程与端口。

Batch 2 在 `session-dock/tests/test_personal_core_guard.py` 新增 `test_extended_v1_state_with_manual_steer_requests_and_ledger_epoch`。该用例把 DATA-04 旧 v1 与含 `manualSteerRequests`、`ledgerEpoch`、`autoSteerRecords` 的扩展 v1 分别写入两个隔离 `PASEO_HOME` 下的 `plugin-data/session-dock/state.json`，为每份文件记录实际读取路径和输入字节 SHA-256。`python3 -m unittest -v session-dock/tests/test_personal_core_guard.py` 在同一次独立运行中让真实 guard 逐文件断言主会话 p01 与直属子 c01 的分类，EVID-26 收录两份指纹、各自的分类结果及退出码 `0`。缺仓外脚本时记 `未测/外部脚本缺失`。

```mermaid
flowchart LR
    P["预检分支、版本、Host 与目录归属"] --> S["按 runId / seed 构造临时资源"]
    S --> M["每次写入即时登记精确 ID 与创建凭据"]
    M --> T["执行用例，保存调用顺序及观察"]
    T --> C["停止异步生产者，按 manifest 逆序精确恢复"]
    S -->|部分成功或中断| R["保留失败检查点和归属证据"]
    T -->|在途未决| R
    R -->|归属已证实，获准续清理| C
    C --> V{"复核 ID、配置、进程与端口"}
    V -->|完成| E["归档分批证据"]
    V -->|失败| R
```

## 4. MOCK：优先复用接缝，区分源码与运行时影响

### 4.1 推荐顺序与适用边界

| 接缝 | 本轮适用性 / 限制 |
| --- | --- |
| 真实浏览器和宿主，专用 context/profile | Web 焦点、几何、Popover、导航、载体实态与证据图片使用真实提供方。保持原 SW/缓存；未授权的网络或写入终止该轮 |
| 测试树注入 React Props、SDK handle、可控时钟及 SettingsState | 本轮主要故障接缝。测试进程专属，逻辑及 SDK 消费方结论；不能推定真实宿主 TLS/DNS、Popover、AsyncStorage 或归档幂等 |
| 外置 URL 桩、WireMock/MockServer、HTTP 代理 | 03 未定义可重定向 HTTP 业务端点，Daemon SDK RPC 通道也没有声明的 HTTP 拦截接缝，均 N/A。另取实际 Host 失联/重连观察 |
| 生产运行时注入、Java Bean、Testcontainers | 无 Java 测试上下文或本轮需要的外置容器依赖。桩文件留测试目录，对生产配置、DNS、代理和证书无改动 |

### 4.2 故障分类与断言

| 故障 | 独立构造 / 可观察断言 |
| --- | --- |
| 连接失败 | SD-06/07/08/09 分别在调用前断开本轮 Host 或用 SDK 拒绝接缝模拟，记录无响应/连接异常，按钮只读、Host 可恢复时可重连。真实断连证据来自授权隔离 Host |
| 读取超时 | SD-06/07/08/09 先记请求已进入 SDK 或 send/archive 句柄，再扣住响应，释放为宿主超时或模拟超时拒绝。日志区分请求已发和结果未知，不能仅凭无回包认定未执行 |
| HTTP 504 | N/A，03 未指定插件 HTTP 网关契约。原生 SDK 故障与显式 HTTP 状态分别记录 |
| HTTP 其他错误 | SD-08 可在 RPC 接缝注入通道服务端故障/5xx 类型错误，断言保守锁存；无真实 HTTP 状态证据时仅记 SDK 异常 |
| 业务拒绝 | SD-08 经真实 handler 注入权限待批、旧回合等，记录 `code/outcome/executed` 与实际 send 计数；MR-02 在创建 API 返回确定失败时保留错误重试入口 |

### 4.3 每个 MOCK 的桩契约

全部桩为 v0.1 计划，实现后锁定 SHA-256、Node/runner/SDK 版本。安装仅在相应测试进程启动、动作触发前完成，共用 §3.2 的 namespace 与 runId，tenant N/A。精确匹配用既有 Props/SDK 方法、Host、目标和入参，runId 可只在测试控制面。未列出的写请求直接令用例失败。断言调用顺序、参数、次数（含负断言），在 finally 恢复 spy、时间、Observer/计时器或订阅，校验命中与停用记录。不得增加生产测试开关。

| MOCK ID / 计划桩文件 | 关联 TC、契约 | 流量接缝、匹配与故障响应 | 命中与恢复后真实补测 |
| --- | --- | --- | --- |
| `MOCK-MOB001-01` · MR `tests/fixtures/mob001/host.mjs` | MR-01–05，SH-04；MR CONTRACT 01–04 | React props 的 `dismiss`/layout，`client.openScreen` 按向导 screen ID 与 `entry=ai`，导航按项目/工作区/会话精确 ID；`agents.create` 与 upgrade/retry 按 DATA-02 目标返回明确成功/失败/部分成功；仅在指定后置导航抛错；头部锚点用测试 DOM 控制 | 每条记录 create/handoff/navigate/refresh/dismiss 顺序与次数，未命中的资源写为 0。恢复 Props/DOM；MR-04/05/06 和 SH-01/02 留真实对照 |
| `MOCK-MOB001-02` · SD `tests/fixtures/mob001/carrier.mjs` | SD-01–03，SH-04；SD CONTRACT 01/02、共享 CONTRACT 01 | 无 DOM 时装禁止访问 spy，Web 端控制 rAF、定时器、Observer 与插槽；匹配 p01/p02 与捕获代次；事件顺序固定为就绪前压栈、切窄后插槽出现并投递旧回调 | 每类旧回调入队/取消/注入各留一次序列证据，窄屏挂载计数 0；卸载载体、恢复时钟，SD-04/11 与 SH-01/02 补真浏览器/桌面 |
| `MOCK-MOB001-03` · SD `tests/fixtures/mob001/host.mjs` | SD-03/05–09/12，SH-04；SD CONTRACT 02–05 | 按 `client.rpc` 已有方法名及 DATA-03/04 的 Host/资源/请求键匹配，或注入 SDK handle 的 `current/refresh/send/archive`。允许 `refresh` 空/活动/归档或阻塞、拒绝；`send` 安排前后屏障；`archive` 超时但后续正向确认。服务端用例取真实 RPC 注册、Schema、鉴权代码与文件写队列，仅替换 Host I/O/故障接缝 | RPC 例逐案保存 Zod 输入/响应及 Host 调用计数，故障文件仅限 customBaseDir；关闭句柄和临时写队列。SD-05/13 保留真实跳转与宿主操作样本，SD-12 调实际 Python 消费方 |
| `MOCK-MOB001-04` · SD `tests/fixtures/mob001/settings.mjs` | SD-10/11；SD CONTRACT 06 | 匹配设置域 `session-dock-device-ui`、DATA-05 的复合键和预期 revision；`save(nextDoc, revision)` 回 true/false，`reload()` 仅完成 Promise，之后独立发布 SettingsState；故意持有在途保存再卸载/重挂 | 最大并发 `save` 数与每次 revision、字段、顺序、磁盘指纹逐项核对；清 debounce/订阅与测试域。SD-13 补真实 AsyncStorage 与冷重启 |

受控时间取 03 §4.3，`refresh-summary` 30s、MR 快捷锁 3000ms、设备防抖 250ms/最多 2 次冲突重试、结果未知写自动重试 0。测试执行等待的超时仅是 runner 预算。

### 4.4 Playwright 路由示例的适用性

本期真实 Web 用例使用未拦截的 Host 通道，故障走 4.3 的 Props/SDK 接缝。无可精确映射到指定业务 RPC 的 URL/method，`context.route` 示例裁剪；保留 SW 与缓存行为。不得用宿主页的任意 HTTP URL 拦截冒充 SDK 故障。

### 4.5 WireMock JSON 桩示例的适用性

N/A。03 未提供可外置的 HTTP client 目标，WireMock 的固定延迟、HTTP 状态、请求日志和 mapping 删除接缝均不适用。读超时与 HTTP 504 的区分保留在 §4.2，故障命中和精确恢复走 §4.3 的 SDK 断言与 §3.2 的 manifest。

## 5. TC：详细用例设计

### 5.1 用例索引

以下短号按 `TC-MOB001-` 前缀展开。DATA、MOCK、EVID 数字统一展为 `DATA-MOB001-xx`、`MOCK-MOB001-xx`、`EVID-MOB001-xx`。追溯引用 §1.2，所有计划证据槽见 §7。

| TC | 自身入口 | P级 / 场景 | DATA / MOCK（— 为真实依赖） | §7 EVID |
| --- | --- | --- | --- | --- |
| MR-01 | 侧栏所有导航 | P0 互斥分母与调用所有权 | 01 / 01 | 01 |
| MR-02 | 向导和创建表单 | P0 取消、提示、前置失败零收起 | 01/02 / 01 | 02 |
| MR-03 | 弹窗、快捷创建、升级 | P0 后置失败和防重送 | 02 / 01 | 03 |
| MR-04 | 头部与折叠偏好 | P1 唯一可见主入口 | 01 / 01 + 真实 Web | 04 |
| MR-05 | 五处尾部、ActionMenu | P0 误归档、布局和焦点 | 01 / 01 + 真实 Web | 05 |
| MR-06 | Android 侧栏与抽屉 | P0 紧凑 11 类与非紧凑 12 类真机矩阵 | 01 / — | 06 |
| SD-01 | startAgentSync/reconcilePills | P0 首帧竞态 | 03 / 02 | 07 |
| SD-02 | sync/detach DOM 载体 | P0 N01 旧任务与多父状态 | 03 / 02 | 08 |
| SD-03 | 胶囊/S1-A Sheet | P0 10/6/12 和五态零自动弹窗 | 03 / 02/03 | 09 |
| SD-04 | 真实宿主 Web Popover | P1 UNK-01 键盘与触发节点 | 03/06 / — | 10 |
| SD-05 | 三个跳转入口 | P1 冷缓存正常与跨 Host 返回 | 03 / 03 + 真实 Web | 11 |
| SD-06 | 桥接 Screen | P1 五异常/反序/无障碍 | 03 / 03 | 12 |
| SD-07 | 读型摘要/Host 状态 | P1 刷新、读失败和节流 | 03 / 03 | 13 |
| SD-08 | 真实 Zod RPC/文件队列与客户端锁 | P0 去重、账本、鉴权、回合 | 04 / 03 | 14/26（26 与 SD-12 共用） |
| SD-09 | ArchiveLockManager | P1 延迟状态、重进锁存 | 03 / 03 | 15 |
| SD-10 | 原生设备设置客户端与注册清单 | P0 修订号、隔离与严格两字段 | 05 / 04 | 16 |
| SD-11 | Web 存储、载体与冷重启 | P0 跨宽窄与历史语义 | 03/05 / 04 + 真实 Web | 17 |
| SD-12 | SD 状态及独立 Python guard | P0 v1 历史兼容 | 04 / 03 + 真实 guard | 25/26 |
| SD-13 | Android/iOS 宿主 UI 与设置 | P0 真机闭环及读屏 | 03/05 / — | 27 |
| SH-01 | 各插件桌面 Web | P0 同版双视口基线对照 | 01/03/06 / — | 18/19 |
| SH-02 | 各插件 Electron | P0 独立桌面基线对照 | 01/03/06 / — | 20/21 |
| SH-03 | 交付审计与授权回退 | P0 批次顺序、硬停写 | 04/06 / — | 24/28 |
| SH-04 | 各插件原生脚本和既有回归 | P0 共享契约与只回归入口 | 01/03/06 / 01/02/03 | 22/23 |

### 5.2 完整用例卡

§5.1 每一行与下列同号小节合成一张用例卡，版本 v0.2。MR/SD 各以 §0 的 WT 下对应插件为唯一归属。SH 对两插件分别开 EVID 并使用各自入口；SH-03 的跨批门禁由 led 核验。各卡复用 §1.2 的版本与风险、§2 的环境/命令、§3 的 DATA 版本/构造/时钟/权限/清理及中断恢复、§4 的 MOCK 命中与拆卸、§7 的证据目录规则。未单列并发者按单 worker 顺序单案，未单列故障恢复者失败留证，按 §3.2 回收后用新 runId 复跑。同一受控用例的结论须满足全部正负断言及副作用计数、命中、清理；真实宿主结论以各自产物为准。

#### TC-MOB001-MR-01 · 全分母成功导航

ENV-MR-UNIT，注入 `dismiss` 计数器，随后以 `undefined` 重放。同一参数表分别跑 Android/iOS compact、Web compact、Android/iOS 非 compact、Web 非 compact。每个操作都打开独立抽屉和 reset 计数，SDK `void` 无同步抛错即单测成功，真实导航由 MR-06/SH-01 补证。

| # | 定位与参数 / 操作 | 应触达 |
| --- | --- | --- |
| 1 | 工具栏折叠和展开态各点「新建工作区」 | `client.openScreen({screenId})`，由 `MultiRepoSidebarView` 调 dismiss，子侧栏无第二次 |
| 2 | 两态各点「AI 建区」 | 同所有者，`params.entry="ai"` |
| 3 | 固定「新建对话」，分别给项目和现有工作区 | `openProject` / `openWorkspace` 各命中对应 ref |
| 4 | 固定「Bots」，分别给 Bots 项目和工作区 | `openProject` / `openWorkspace` 各命中对应 ref |
| 5 | svc-a 项目分组头「+」 | `openProject(targetRef)` 1 次 |
| 6 | 聚合根与子仓弹窗确认（选本轮测试 Agent） | `agents.create` 1 次，调用 `openAgent(created.id)` |
| 7 | 多仓子仓行「+」，确认创建 | 明确经 #6，同表单/同提交 handler，无直建分支 |
| 8 | 单仓行或菜单新建，含 1-repo metadata 与普通单仓 | 两落点各独立 `agents.create` 1 次、`openAgent` 1 次 |
| 9 | 多仓头、子仓行（`setFocusedRepo`）、空/多会话单仓行 | `openWorkspace(workspace.ref)` 1 次 |
| 10 | 直属会话、子会话、单主行，含 Bots 会话 | `openAgent(agent.ref)` 1 次 |
| 11 | 多仓操作菜单的 Diff 项 | compact 不可达且 `canOpenWorkspaceChangesPanel(true)=false`；原生非 compact 选中后 `openWorkspace` 成功才 dismiss，同 Host 观测面板尝试，跨 Host 留既有提示 |
| 12 | 升级向导完成进入，分别给有/无 `newAgentId` | `openAgent` / `openWorkspace` 分支各 1 次 |

compact 分母 11 操作点 / 10 独立路径（#7 复用 #6，排除 #11）；原生非 compact 12 / 11。只计操作类别，子分支各自取证。注入时每个有效点 `dismiss === 1` 且在目标动作后，缺失时导航仍完成，抽屉可用宿主返回路径，桌面 Web 所有有效点 `dismiss === 0`。分别存 11/12 类调用序列及缺失能力日志。

#### TC-MOB001-MR-02 · 打开、取消、业务失败

ENV-MR-UNIT，逐案注入 #1/#2 `client.openScreen` 同步异常、#3 无 Host、#4 无目标、#6/#7 只打开与取消、#6/#7/#8 创建明确失败、#12 未提交取消或升级 RPC 失败、#11 仅打开菜单。断言全组 `dismiss=0`，纯打开/取消无错误提示、无创建、无导航；#1/#2 向导不同于本地弹窗，成功收起见 MR-01。只提示分支保持抽屉。真正导航/创建失败明确显示原因，保留合规重试入口，失败计数与落盘结果逐案配对。

#### TC-MOB001-MR-03 · 创建落盘后跳转失败

ENV-MR-UNIT。DATA-02 的每个落点跑成功、后置导航异常两组。每组先确认返回已创建 ID 再让导航函数抛错，保持底层对象可通过列表刷新观测。

| 落点 / 操作 | 后置失败断言与恢复 |
| --- | --- |
| #6 聚合根与 #7 子仓，经 `CreateSessionModal` 确认 | `agents.create == 1`，关窗、刷新呈现新会话，提示已创建但跳转失败，原表单不可再提交 |
| #8 L2257 `handleCreateRepoSession`（单仓 metadata）和 L2307 `handleCreateWorkspaceSession`（普通单仓，L2333 创建） | 两落点分别释放 `creatingRepoKey`，刷新见新会话；同 key 在 T+0、T+2999ms 再点，禁用带提示且创建计数仍为 1；T+3000ms 锁期结束后可重新主动操作。单击已创建会话只导航 |
| #12 完全成功 | `upgradeToMultiRepo == 1`、`retryUpgradeHandoff == 0`，关窗刷新，不能重提 |
| #12 部分成功后点「直接进入新多仓」 | `handoff.status === "failed"` 时保留恢复视图且禁重新升级；只点直接进入，升级仍 1、重试 0；后置导航异常关窗刷新，不重新显示移交失败 |
| #12 部分成功后点「重试移交」，移交成功再进入 | 升级与重试各 1，重试只做移交，关窗刷新；后置导航异常不误判为重试失败 |

#12 的三个子路径均参数化验证有 `newAgentId` 注入 `openAgent`，无该字段注入 `openWorkspace`（按各子路径的候选返回/入口可达性构造），不得一个分支失败后改走另一分支重试。再以提交 token、升级页代次变化分别扣住旧回包，取消/切换后释放，断言双守卫不允许旧回包改当前视图或触发导航。各失败例均保持抽屉、`dismiss=0`、toast 区分已创建/升级和打开失败、列表可手动进入持久目标且无二次写；正向导航 `dismiss=1`。保存每条 RPC、状态迁移、toast 与调用次数。

#### TC-MOB001-MR-04 · 非 Web 去重与紧凑 Web 四场景

ENV-MR-UNIT 和 ENV-WEB。Android/iOS 两类布局逐个渲染 `CreateMultiRepoSidebarHeaderItem` 与 `AiCreateMultiRepoSidebarHeaderItem`，均返回 `null`；缺 layout 保守隐藏。另分别直接渲染这两个 HeaderItem，对每个组件独立断言 `{ platform: "web", compact: true }` 返回 `null`，`{ platform: "web", compact: false }` 返回有效的 `SidebarRow`。单独取证组件返回值和元素类型。真实 Playwright 浏览器保留以下四场景，计数限定抽屉内可见可操作主入口，分别验证「新建工作区」与「AI 建区」无重复。① 无历史存储首次 390×844（默认 false）；② 分别写 false/true，在窄屏检查并返回宽屏；③ 组件替身移除 `sidebar-nav-scroll` 锚点至 `available=false`，另拍真实窄屏 DOM；④ 同一页面 1280×800 → 390×844 → 1280×800。四场景窄屏均仅一个主建区入口，宽屏头部/折叠按钮、持久化偏好与基线完全相同，宿主导航无附带隐藏和残留 CSS。宿主外层空隙在 MR-06 条件观测，保留 DOM/可见性截图。

#### TC-MOB001-MR-05 · 方案 A 五处常显与实拍

ENV-MR-UNIT 与 ENV-WEB。无 hover 检查 `MultiRepoWorkspaceSection` L761（多仓 + 聚合根弹窗，··· 包含新增/移除服务、安全归档工作区与非 compact 时的 Diff），`SingleWorkspaceRow` L1382/L1528（单主与空/多会话的 +/···，符合条件时有升级项，单主分别提示「归档当前会话」「安全归档工作区」），`DirectWorkspaceAgentRow` L1162 和 `SubAgentBranch` L475（··· 打开含「归档会话」菜单，未确认时写调用 0）。在 390×844 CSS px、DPR=2 的真实页面，以行尾实际命中区域矩形检查两边均 ≥36 CSS px、所有同一可见区交集数=0、横向溢出 `max(0, scrollWidth-clientWidth)=0px`，菜单打开前后都检查。逐控件读取中文 accessibilityLabel，键盘打开后按 `Escape` 与点击关闭分别焦点回同一触发控件，宽屏另对照 hover。用同数据、主题、机位截取 9beb913 与候选真实浏览器图各一张（780×1688），随 trace/几何 JSON 保存；和方案 A 图比较只用来核对布局选型。

#### TC-MOB001-MR-06 · Android 原生抽屉全分母

ENV-ANDROID，按 DATA-01 和 MR-01 的 #1–#12 底表在 Android 真机执行。每类操作从已打开的抽屉开始，高风险操作留创建前后计数。紧凑竖屏逐项执行全部 11 类适用操作点。

| # | 紧凑 Android 真机动作 |
| --- | --- |
| 1 | 工具栏折叠与展开态各点「新建工作区」 |
| 2 | 工具栏折叠与展开态各点「AI 建区」 |
| 3 | 点固定「新建对话」，分别进入项目和现有工作区 |
| 4 | 点固定「Bots」，分别进入 Bots 项目和工作区 |
| 5 | 点项目分组头「+」进入目标项目 |
| 6 | 确认聚合根弹窗创建，进入目标会话 |
| 7 | 点多仓子仓行「+」并确认创建，进入目标会话 |
| 8 | 分别从单仓行和菜单快捷新建会话，覆盖 1-repo metadata 与普通单仓落点 |
| 9 | 分别从多仓头、子仓行、空或多会话单仓行进入工作区 |
| 10 | 分别打开直属会话、子会话和单主行，覆盖 Bots 会话 |
| 12 | 完成升级向导，分别验证有、无 `newAgentId` 的目标入口 |

EVID-06 按设备和布局列 #1–#12。每一类逐项登记适用性、是否执行、实际抽屉收起结果与目标页证据，子分支分别留证。紧凑 Android 按 11/11 核算，#11 标为不适用并实证 Diff 菜单项不可达。原生非紧凑平板按 12/12 核算，全量复跑 #1–#12，#11 另验证 Diff 选中后实际收起及同 Host/跨 Host 的既有行为。设备不可得时保留独立的非紧凑 12 类矩阵，逐项注明受限，#11 Diff 菜单明确登记 `未测/受限（缺非紧凑平板设备）`，由 led 核验补测或正式豁免后方可关闭；受限项单列，保留原 12 类分母。

逐次配对目标屏出现、抽屉关闭、返回后主工具栏唯一和方案 A 菜单/热区可用。旧宿主缺 dismiss（UNK-MOB001-03）时单列能力缺失，检查动作仍执行且宿主返回可关闭。截取顶部「搜索 + X」与 HeaderItem 外层空隙（UNK-MOB001-02），插件回归与宿主缺陷分别记录；系统返回、读屏和 dp 热区结果单列。

#### TC-MOB001-SD-01 · 首帧平台门控

ENV-SD-UNIT。分别用 Platform.OS android/ios，无 `document/window` 及存在 DOM polyfill，各先同步 `startAgentSync → reconcilePills`，再挂 `DockControllerIcon` 并发布 layout。Web 测有/无 DOM × compact/宽屏以及 layout 迟到。断言初始 `activePlatform` 与原生平台相符、`activeCompact=null` 保守期不挂 DOM，任何 `!hasWebDom` 样本 DOM/CSS/localStorage 访问计数 0，首帧异常 0。合格主会话正确注册可点底部胶囊，子会话 0 个胶囊或 Dock；Web 确认宽屏允许 `.sd-card` 而 compact 走 `popover`。保存同步、layout 与载体计数序列。

#### TC-MOB001-SD-02 · N01 切窄后拒绝旧挂载任务

ENV-SD-UNIT，同一 Web 进程预先保存 p01/p02 各自 `blockedExpandedByParent` 与 Web `manualState`，核对 localStorage 快照。宽屏令插槽缺席，针对两个父会话安排待挂载 rAF、retry timer、slot observer timer 与 MutationObserver，并存 `carrierMountEpoch`。切入 compact 触发纯载体 detach 后插槽出现，既检查实际取消和断开，也模拟已压栈的旧回调全部晚到。断言 epoch 变更、ResizeObserver/旧 DOM 清除，窄屏每次回调后 `.sd-card` 重建均为 0；切回宽屏仅当前代次挂载、同父项无重复，两父会话展开态与 manualState 完整。另归档/移除 p02 触发 `purgeSessionState`，只删目标内存态。重建浏览器进程保留同 profile，内存展开态清空，存储的忽略项仍在。留 rAF/timer/Observer 计数、代次和前后 Map/DOM。

#### TC-MOB001-SD-03 · S1-A 一体化 Sheet

ENV-SD-UNIT，DATA-03 以 0/1/3/4 子 Agent 和 3 项但超可视区分别渲染。先执行启动加载、切主会话、5s 巡检新高危、主动关闭后告警仍活跃、离开再进入五态，分别断言默认收起且自动打开次数始终 0、状态灯和计数跟进。在前述第四步前由用户点击打开，另验证展开时告警原地刷新，无重弹。主动点击胶囊应出现单一 `NativeSessionDockSheet`，无 Tab 分栏。

| 区域 | 逐项断言 |
| --- | --- |
| 顶栏 10 | 主+子聚合灯、子 Agent 数、主会话本轮/总耗时、Token 摘要、高危数、自动纠偏次数、主手动 Steer、刷新摘要、关闭、HUD 标题。控件与固定 fixture 数值一一对应 |
| 主 HUD 6 | 规则告警与 evalError（忽略入偏好）、异常子汇总、goal、进度和 Todo、AI 复核、经 `normalizeBlockedText` 清洗的完整可折叠阻塞。展开与收起对应当前父会话状态 |
| 排序子列表 12 | 既有 `getSubagentDockList` 排序、状态灯与右胶囊、行内告警、去 provider 前缀的模型名、思考档位、「· 摘要中」、Token 分项、第三行任务/阻塞、子行跳转、Steer、归档、滚动引导。逐项点击/读取参数与文本 |

0 子呈现「当前主会话暂无直属子 Agent」，1/3 且未溢出时无多余引导，4 或超出可视区时显示「共 N 个子 Agent · 上下滑动查看更多」，`ScrollView` 有指示且手势可到末行。纯图标中文 label、button 语义，实际热区两边 ≥36 CSS px/dp。保留按 10/6/12 序号的断言和五态开关记录。

#### TC-MOB001-SD-04 · UNK-MOB001-01 真实 Popover 焦点

ENV-WEB，仅 Paseo **0.18.1**、390×844、真实承载界面。以 Tab 使底部胶囊获焦，Enter 打开，观察 `role=dialog`、名称「会话监控面板」、`aria-modal=true` 与初始焦点在标题或关闭控件；记录 `document.activeElement` 与触发节点 `isConnected`。在内容处按 Escape，应关闭并回胶囊，另以点击关闭验证同一焦点恢复，重复打开核对不堆层。本轮同时保存 DOM/a11y 快照、键盘 trace 和关闭前后截图。若宿主外层截断 Escape 或先卸载触发元素，核对插件自身事件/close 与可连接节点上的 focus，单列宿主缺陷与阻塞或申请正式豁免，明确记录关闭按钮实际表现。

#### TC-MOB001-SD-05 · 三入口、冷缓存与权威返回

ENV-SD-UNIT/ENV-WEB。以 p01/c01 从 Sheet 子行、`SubagentTaskCard` 与 `SubagentResultCard` 分别点击，观测 `client.openScreen` 注册路由 `session-dock-open-subagent` 调一次，入参 `agentId=c01,parentAgentId=p01` 与 Host/workspace 按 DATA-03。另令目标 H2、父 H1，核对 `getPaseoClient(H2)` 与返回父的 H1。第一次 `current()===null`，先扣住 `refresh()`，断言未跳转也未判未知；释放活跃快照（含返回只更新本地 current 的样本），`openAgent` 恰一次且真实子会话可见。桥接页可返回 p01，缺父 ID 时用左上/系统返回指引，无猜测跳转。保存请求/导航顺序与父界面焦点证据。

#### TC-MOB001-SD-06 · 五态异常、同页反序与无障碍

ENV-SD-UNIT，以下固定枚举与序号对齐 01 L256 及 03 §4.2.2，每个入口套用同样状态机，保持 p01 上下文、无白屏/未捕获异常。

| # / 枚举 | 主动注入 | 期望 |
| --- | --- | --- |
| ① `missing_navigation` | `navigation.openAgent` 缺失，组合空 ID 检查能力优先 | 显示标识、降级状态和返回指引，0 次导航 |
| ② `navigation_error` | 有有效快照，openAgent 同步抛错/Promise 拒绝各一 | 展示失败原因和「返回主会话」，自动重跳 0 |
| ③ `empty_agent_id` | 缺失、空串、「三个空格」 | 「未提供有效的子 Agent 标识」，0 次目标查询与目标导航 |
| ④ `confirmed_archived_or_missing` | 刷新后快照或句柄正向 `archivedAt=T` | 「该子 Agent 已归档或不存在」，可返回，不跳目标 |
| ⑤ `status_query_unknown` | Host 解析失联、refresh 抛错/超时、刷新后快照仍 null、普通分页缺席 | 「暂无法确认该子 Agent 状态（连接异常或查询超时）」，无「已归档」误导，保留「重试检查/跳转」「返回主会话」 |

每条反序用例从独立冷缓存挂载开始，令 `current()===null`，用 deferred promise 扣住首次 `refresh()`（Q1）并记录其 `querySeq`。先在正常在途窗口快速双击「重试检查/跳转」（若控件禁用，验证两次点击不可触发），断言底层 `refresh()` 仍只发 1 次，当前序号和 Q1 锁保持。用可控时钟触发 Q1 的本地查询超时，让界面进入 `status_query_unknown` 并允许用户同参显式重试。超时信号与底层响应屏障分开，保留 Q1 底层 deferred 和迟到处理路径。同参重试只发一次 Q2，断言总请求数为 2，当前 `querySeq` 增大且在途锁归 Q2。Q2 使用有效活动快照，Q1 分别参数化为不同的旧活动快照和迟到拒绝。

| 序列 | 释放顺序与检查点 |
| --- | --- |
| ① Q1 在 Q2 之前晚到 | Q2 已发且仍挂起时释放 Q1，排空其结果、错误与清理回调。断言当前 `querySeq` 和 Q2 查询中界面保持，Q2 在途锁仍归 Q2，Q1 的 UI 写入、清锁调用和导航计数均为 0。此时再点重试也不能发 Q3。随后释放 Q2，只有匹配当前 `querySeq` 的 Q2 可提交其界面结果、清除自己的锁并调用 `navigation.openAgent()` 恰 1 次 |
| ② Q1 在 Q2 之后晚到 | 先释放 Q2，断言同样仅当前 `querySeq` 的 Q2 写入结果、清除自己的锁，并调用 `navigation.openAgent()` 恰 1 次。保持桥接组件挂载，再释放 Q1，排空其结果、错误与清理回调。断言 Q2 结果与锁状态不变，旧代次 UI 写入和清锁调用均为 0，导航计数仍为 1 且目标为 Q2 |

另测参数变化递增 `querySeq`，并在卸载后投递旧回包，写 UI/导航均为 0。EVID-12 记录两条释放顺序、实际请求计数、各检查点 `querySeq`、锁归属、界面写入与导航计数。Web 初始焦点移到可读标题/状态、返回时父会话安全区；Android/iOS 按钮中文 label + button，标题 header，反馈 polite live region，系统返回/下拉按宿主能力恢复交互，纯触屏物理 Tab 为 N/A。以渲染树、时间序列、导航调用和 SD-13 真机读屏补证。

#### TC-MOB001-SD-07 · 读型摘要与失联恢复

ENV-SD-UNIT，按空工作区、0 子、加载未结束、无摘要、刷新明确失败、Host 失联与重连顺序用 DATA-03，分别断言空态、加载提示、占位、重试反馈及可读旧列表保留。用 fake clock 在 T 发一次 `refresh-summary` 并明确失败，T+29999ms 再点被节流，T+30000ms 可重试一次；断言恰两次读，不触发写操作。失联或刷新失败禁全部写，只留刷新/重连；Host 恢复后仅以权威快照恢复对应能力。投递旧 sessionGeneration/subEpochGen/steerRequestGen 回包，断言不得改新会话或清新请求锁。保留触发、返回码、节流与焦点状态。

#### TC-MOB001-SD-08 · Steer 原子账本、权威鉴权和锁存

ENV-SD-UNIT。使用 DATA-04 的实际 `customBaseDir`、Zod 与 RPC 注册路径，`handle.send` 仅在测试 Host 上计数。报文从 `{agentId:"c01",hostId:"H1",expectedTurnId:"turn_9",issueKey:"stall:tool"}` 加各行键。结构化键为 `steer_<ledgerEpoch>_<createdAtMs>_<hex8+>`，正则、水位与 5000ms 时钟阈值以 03 §4.2.3 的精确字段/原子规则为准。回查用 `get-steer-request-status` 入参 requestId/agentId/parentAgentId，另观察 `get-hud-state`。以下每行独立重置目录或标明保留哪一个计数。对冲突、过期、满额统一核对无账本覆盖。

| 子样本 / 屏障与请求 | 响应、计数及状态断言 |
| --- | --- |
| A. 同键并发与正常重放。扣住首请求的预占后边界，提交同四元组与变更 Host、目标、回合、payloadHash 的冲突组，释放首请求后再次同键 | 先读磁盘 `reserved_pre_send`，同键在途返回 `SEND_IN_PROGRESS`、outcome 同状态、executed 缺失；冲突 `REQUEST_ID_CONFLICT`、executed false。首发成功后 `sent/true`，同绑定重放 `replayed=true`，完整 autoSteer DTO，累计 send 1。事件与代码路径验证最新资格复核到 send 之间零 await |
| B. 直接写 RPC 重投已淘汰键。首发旧键（T+1）send 1，随后只用 fixture 造 63 份更晚记录并经写队列触发一次终态淘汰；淘汰触发者用发前拒绝以保持 send 计数 | 核对最旧终态按 updatedAt/createdAtMs 淘汰、水位单调且在途保留，旧键在文件缺席。直接向 `session-dock.trigger-steer` 重投，`REQUEST_ID_EXPIRED_OR_UNKNOWN`、`replayed=false, executed=false`，该旧键累计 `handle.send() === 1`、本次新增 0。UI 锁状态不参与写 RPC 防堵 |
| C. 丢账本/重建。复制临时 v1 并模拟旧写盘清除账本，重启在 T，重建为新 epoch，按 0ms 同毫秒、+30s 未来超前分别取旧代次键，重启进程的发送计数归零 | 从 HUD 元数据确认 epoch 改变。直接写 RPC 送旧 `ledgerEpoch` 键，两个样本都为 `REQUEST_ID_EXPIRED_OR_UNKNOWN`、executed false、新进程新增 `handle.send() === 0`。另将服务端推进到 T+30001ms（旧 +30s 此时处于容许窗，且晚于初始化水位），旧代次仍拒；同窗、同时间戳、当前 epoch 正常对照，独立证明代次屏障 |
| D. 边界/损坏。当前 epoch 分别用 UUIDv4、无 epoch 字符串、初始化水位相等和更早、淘汰水位相等、损坏剔除水位相等、不安全整数、未来 T+5000/T+5001；对同毫秒另测 T+1 | 非法、过早、剔除与 +5001 拒写为 `REQUEST_ID_EXPIRED_OR_UNKNOWN`、executed false、send 0；T+1 和 +5000 合法且资格满足时各单独 send 1。模拟 readState 失败空视图，任何待确认锁均不得视作未执行 |
| E. 满额。64 条为 `reserved_pre_send` 的有效记录，送第 65 个新合法键 | `LEDGER_FULL_IN_FLIGHT`、executed false、replayed false、send 0；64 在途记录未改、无淘汰。在途与终态混合容量样本只淘汰最旧终态 |
| F. 失败边界。预占后变更运行态/回合/权限/问题；另让 send 已进入后抛错，再测 send 成功但 sent 终态落盘失败及重启 | 前者按原资格码写 `rejected_pre_send`、executed false、send 0，仅此进入 `rejected_hold`；条件改善才允许新键。send 抛错为 `SEND_FAILED/unknown_after_send` 且无 executed false，原键累计 send 1；终态写失败保留可见在途和脱敏错误，重启只读核对、禁止擅自重发 |
| G. 锁存转移。提交后丢响应，分别回查 `sent`、`rejected_pre_send`、`unknown_after_send`、在途、查无记录、延迟时间线、旧服务端、无 epoch、鉴权失败、断连/刷新失败/重连；另喂过期、满额与冲突响应 | 仅 `supportsRequestLedger=true` 且权威命中关联请求终态，sent 更新徽标并禁同回合再发、rejected 允许按最新条件新键；其余维持 `locked_unknown` 或保留原锁。过期/满额不可用 executed false 直接解锁，冲突不改原锁。跨 Sheet 重挂/会话切换锁仍在；「操作结果待确认，请先刷新核对状态」仅保留读核对。自动同键、换键提交均 0 |
| H. 权威鉴权。合法父 p01 与直属子 c01 的 Host 标签和 `dispatchedChildren` 一致；另造自报与记录相同但两权威源都缺失、不匹配、跨 H2、父角色不合格，含子目标中途失资格后仍可证实归属的一例 | 合法回查返回 bound record，HUD 仅含自身和权威证实直属子；不能证实回 `UNAUTHORIZED_OR_UNKNOWN`、record null，无他方请求或消息泄露。传入的 parentAgentId 只能与权威父一致，不能替代证据 |
| I. 客户端锁随进程重建消失，用当前 epoch 的新键直接写 RPC；分别令权限待批、回合陈旧、冷却期未过，全部以独立初始态验证；再以达到冷却期限、权限清除且正确回合作正对照 | 每个前置不合格都在实际 send 之前被既有权威资格核验拒绝，send 0；条件满足对照 send 1。冷却边界取被测基线/候选配置并记录精确阈值，禁止将客户端锁当服务端鉴权 |
| J. 旧客户端无 requestId → 新服务端；新客户端 → 未升级旧服务端 | 旧输入仍走既有协议且旧 schema 读得结果；新端见能力字段缺失的旧端，未知结果持续保守锁存，刷新只读且不会换键重发 |

补查 `state.json version=1`、账本 64 上限、合法响应必填字段及消息脱敏。console、trace 和 RPC 样本只保留脱敏文本。记录真实文件写事务与各子样本发送增量。重启回接见 SH-03。

Batch 2 在 `session-dock/tests/test_personal_core_guard.py` 新增 `test_extended_v1_state_with_manual_steer_requests_and_ledger_epoch`，由仓根独立命令 `python3 -m unittest -v session-dock/tests/test_personal_core_guard.py` 执行。按 §3.3 让真实 guard 分别读取旧 v1 与包含 `manualSteerRequests`、`ledgerEpoch`、`autoSteerRecords` 的扩展 v1 两份输入文件。按 SD-12 的断言逐文件取证 SHA-256、主会话和直属子分类及独立命令退出码 `0`，共用 EVID-26。缺仓外脚本记 `未测/外部脚本缺失`。

#### TC-MOB001-SD-09 · 归档跨重进持续锁存

ENV-SD-UNIT。点击 c01 归档一次，注入进入 Host 后超时/断连，记录 `pendingArchiveTargetsByKey` 和 Web `session-dock:archive-lock:v1:<hostId>` 的允许字段。依次给普通分页缺席、`refresh()===null`、单次活跃快照、手动重载/重进后仍无 `archivedAt`、Host 失联及重连仍未知。每一步点刷新或重新进入，归档按钮持续锁、`archive()` 累计 1。Web 刷新用同 sessionStorage 还原，原生同进程重进用模块级 Map，单列原生冷重启内存边界。Host 失联时验证全写禁用、可读可重连。最后用真实 SDK 快照形式的 `archivedAt=T` 或含归档查询的正向时间戳转 `confirmed_archived`，移除活跃子项、永久禁重档；另查未入 Q5 设备偏好。保存 Host 命中、提示和跨重进入/出锁证据，实际归档幂等能力保持 UNK-MOB001-05 边界。

#### TC-MOB001-SD-10 · Q5 设备设置 11 类矩阵

ENV-SD-UNIT，Android/iOS 注入 `defineSettings` 客户端环境，使用 DATA-05 真正的两字段持久化合成值。用 Save/Reload 和 revision 屏障构造以下用例；原生 AsyncStorage 真机对照 SD-13（UNK-MOB001-06）。

| # | 输入 / 步骤 | 预期、负断言与恢复 |
| --- | --- | --- |
| 1 | 在 r7 显式忽略与展开，推进 fake clock 249ms、250ms，保存 true 并发布成功 revision，保持 Sheet 打开时冷重启 | 249ms 前 0 写，250ms 合批一次，核对 `lastSyncedDeviceRevision`；两偏好保留，胶囊可见、Sheet 默认收起 |
| 2 | 分别在防抖中、save 在途未落盘时强杀测试进程；另返回 `save(false)`/saveError 并阻止后续成功 | 重启恢复最后成功基线，无历史取空；当次写失败内存可用且非阻断提示，未落盘值不出现在新进程 |
| 3 | 首次读 `status:"error"`（无 revision），磁盘仍有 r7，挂载且显式变更，随后 reload 发布 ready 或 invalid | ErrorGuard 期间渲染默认态、写调用 0，磁盘 SHA 不变；收到可写新状态才退出保护并按对应合并规则处理 |
| 4 | `ready` 分别注入根 null/数组/非对象、告警非数组、`["ok","",7]`、展开 false/true 与未知字段 | Zod 只保留有效字段 `["ok"]` 与 true，空值回默认；首次不主动回写，下一次显式改动写入规范文档 |
| 5 | `invalid` 仅 error + revision=r7，无 values；随后主动忽略新告警 | 空态不自动覆写；明确动作以 r7 保存干净两字段文档，成功后冷启动读取新值 |
| 6 | r7 save=false，reload 仅 resolve void；先重复发 r7，再发布 r8（含外部无关改动）与 r9，设置连续冲突样本 | `awaitingReload` 期间绝不重用旧 revision，等新响应式状态才按新基线 + pending patch 合并，保留无关改动与本轮用户更新；最多 2 次冲突重试，耗尽暂停待新版本或显式操作 |
| 7 | 扣住首次 r7 save，卸载 flush，同域重挂并增加第二补丁，然后释放首次并发布新 revision | 共用模块单写队列，最大并发 1；卸载置 pendingFlushAfterInFlight，重挂接管，后续按最新 revision 串行补写；未在途的单独卸载可尽力 flush 一次 |
| 8 | D1 切 H1/p01、H1/p02、H2/p01 并切 D2，测试冒号碰撞和 trim 对照 | `hostId+parentAgentId` 经 trim+逐段编码，值互不串、两设备不同步，相同逻辑 ID 的合法 trim 输入指向同键 |
| 9 | 17 活跃与 17 非活跃键同时存在，插 129 会话含旧 q001 活跃高危，再跑全部 129 活跃；按顺序插 65 个展开键，重新展开最旧键以刷新 LRU | 活跃告警键全留，非活跃只留最新 16；跨会话优先淘汰最旧非活跃，q001 与全活跃反例均豁免，不强砍到 128；只写 true，展开上限 64，复触更新 LRU，收起删键 |
| 10 | 加载 `index.server.ts` 注册清单与客户端定义，计数 settings ID | 服务端对 `sessionDockDeviceUiSettings` 和 `session-dock-device-ui` 注册 0；客户端 scope device/version 1，两字段之外的 Sheet/归档锁/秘密写入 0 |
| 11 | Web 用相同 p01/p02 从 1280×800 往返 390×844 并冷重启 | Web 设备同步注册/写入 0，Web 偏好差异和实测证据按 SD-11 |

保存各案状态、时钟、revision 队列、调用计数/最大并发和脱敏前后文件指纹。恢复测试设备设置域原值并检查本轮订阅消失。

#### TC-MOB001-SD-11 · Web 宽窄连续性和冷重启差异

ENV-WEB 与 ENV-SD-UNIT，基线/候选各用 DATA-03/05。两父会话分别忽略告警、展开阻塞，检查 `session-dock:ui:v1:<agentId>` 只存在既有持久化忽略项。1280×800 → 390×844 → 1280×800 同一页切两父，断言忽略与展开两项均连续、无设备存储调用、无窄屏 `.sd-card`。关闭并冷启动同 profile，断言仅忽略项仍在、展开记忆清空，窄屏 Sheet 默认收起。分别保存两父与两次启动的 storage/DOM 观察和 trace；延迟挂载反例见 SD-02。

#### TC-MOB001-SD-12 · v1 状态与仓外 guard

ENV-SD-UNIT/ENV-PY，先对无扩展 v1 旧向量读取、更新、重读，保留 `version: 1`、`dispatchedChildren`、`reportedTurns` 的结构和语义，核对已有 `autoSteerRecords` 的历史兼容；再对含 `manualSteerRequests`、`ledgerEpoch`、`autoSteerRecords` 和水位的 v1 运行新读写器，核对新增字段和原始消费键，保存两种文件的兼容读写序列至 EVID-25。

执行 SD-08 指定的专项用例。两份状态文件保留同一个 `dispatchedChildren` 映射，p01 不在子记录中，c01 的 `parentAgentId` 为 p01。对每份文件分别设置对应的隔离 `PASEO_HOME`，清除状态路径覆盖和身份判定覆盖变量，以 `PASEO_AGENT_ID` 选定 p01、c01，调用真实 guard 的 `detect_subagent` 并各自断言 p01 为 false（主会话）、c01 为 true（直属子）。保留实际解析路径与输入指纹，确保 guard 读到本向量且未回退旧目录。仓根执行独立 `python3 -m unittest -v session-dock/tests/test_personal_core_guard.py`，在 EVID-26 记录两份输入 SHA-256、四项分类断言、专项用例的 verbose 输出、Python 版本、guard 路径与 SHA-256 及退出码 `0`。仓外目标 `/Users/didi/.gemini/config/plugins/personal-core/scripts/personal_core_guard.py` 缺失记 `未测/外部脚本缺失`，npm 结果单独留档。清理仅涉及本轮临时副本。

#### TC-MOB001-SD-13 · 原生宿主运行闭环

ENV-ANDROID 必做，ENV-IOS 补独立语义记录。按 SD-03 五态与 DATA-03 的 0/4 项操作，录屏验证胶囊常驻、0 自动弹窗、现有告警更新且列表可滚至末行。主动打开后走三入口实跳/返回，验证中文读屏、系统返回/下拉。旧宿主缺导航按 SD-06 降级；其余四异常真机只在安全可达的样本观察，受控反例以 SD-06 复现并注明未测环境。用隔离测试 Agent 各取一例 Steer 和归档正向操作/只读回查，遇 Host 断连只观察写锁、重连后核对权威状态。设备设置在可证实 250ms 后保存的样本冷重启，同机验证两项偏好与默认收起；强杀样本仅操作测试设备 App 进程，配对上次成功 revision 或记受限。取操作时间、读屏/录像、Host 与客户端版本、落盘可核对信号。原生失败保留实际影响，模拟/真机证据分别归档。

#### TC-MOB001-SH-01 · 桌面 Web 基线与双视口往返

ENV-WEB，各插件按 §2.1 独立执行，同 host/浏览器/主题/数据。MR 在亮/暗各对照侧栏 hover 替换状态点、非 hover 状态、快捷键、右键、头部偏好 false/true、Diff 入口与实际导航。SD 同样对照 `.sd-card` 锚点/定位、自动展开/折叠、键盘、历史 localStorage 和纯内存偏好。每次同时保留 baseline 与 candidate 的行为清单、DOM/截图和 trace。1280×800 → 390×844 → 1280×800 观察 layout 生效，MR 去重/抽屉无残 CSS，SD 窄屏无桌面卡及宽屏恢复，回到宽屏的同状态行为/视觉差异必须为 0（屏蔽时钟等非稳定文本时把规则写入报告）。

#### TC-MOB001-SH-02 · Electron 独立验收

ENV-ELECTRON。MR 与 SD 分别在隔离 Electron 宿主载入基线及本批包，亮/暗、1280×800、同 DATA 和原配置，逐项执行 SH-01 的宽屏控件清单。导航使用实际 Electron 窗口键盘/鼠标，明确核验快捷键、右键、hover 替换、头部折叠，SD 另核 `.sd-card` 定位、自动展开/折叠与历史偏好。保存宿主及插件标识、按键/菜单记录、前后截图与日志。无显示或 Electron 无法拉起（UNK-MOB001-04）记 `未测/受限`，提交实际失败日志供同版本有显示环境补跑。Web E2E 结果不得计入 Electron 通过。

#### TC-MOB001-SH-03 · 独立交付顺序、退出与回退

ENV-DELIVERY，读取票据、软件包、QA/EVID 与独立 CR 原件，执行阶段顺序以真实 UTC 时间戳与候选指纹核对。分别记录 Batch 1 验收完成时间，以及下列三个 Batch 2 事件的时间和原件。凭票据事件、分支历史和验收记录交叉核对。

| Batch 2 事件 | EVID-28 取证与顺序判据 |
| --- | --- |
| 票据解锁时间 | 取票据状态流转及解锁记录，必须晚于 Batch 1 验收完成 |
| 首次编码提交时间 | 取本批首笔代码变更原始提交 SHA、author/committer UTC 时间及可用的原始提交记录，禁止用最终合包、发布或 squash 时间代替。编码活动与该提交均须在 Batch 1 验收完成之后，且不得早于票据解锁 |
| 交付验收时间 | 取 Batch 2 QA、独立 CR、led 验收记录及候选包指纹，必须在首次编码提交及本批验收证据齐备之后 |

以同一套门禁跑正序与反例。构造 Batch 1 在 10:00 UTC 验收完成、Batch 2 在 10:05 解锁、11:00 发布并在 11:05 交付验收，但 Batch 2 首次编码提交在 09:55。即使 Batch 2 晚发布也必须判失败，EVID-28 保存拒绝原因和原始事件。另测票据提前解锁、Batch 1 未闭合、独立 CR 缺失、Batch 2 包夹带未批准跨批源码，均须阻断。

| 阶段 | 准入 / 退出判据 |
| --- | --- |
| 编码准入 | Gate 1–4 均批准，方案 A 与 S1-A 的 @2x 选型记录齐备，`to-tickets` 独立拆票并有 Batch 1 → Batch 2 阻塞边 |
| Batch 1 | MR 独立 commit/包并保持 SD 在基线；MR npm、桌面 Web 双视口、Electron 独立、Android 真机 EVID-06、独立 CR 与清理记录均须就位。获授权后 `paseo plugin reload paseo-multi-repo && paseo plugin ls` 核对资产。在 EVID-24 登记 led 核验后的 Batch 1 验收完成时间及原件，作为 Batch 2 解锁与编码的前置 |
| Batch 2 | 首先核对 Batch 1 已交付与 S1-A 图审。SD 客户端/服务端同包同版本，MR 维持已交付包。SD npm 与独立 Python、真实 Web 双视口/Popover、Electron、Android 真机和独立 CR 均单独留档；获授权后 `paseo plugin reload session-dock && paseo plugin ls` 核对资产 |
| 每批退出 | 适用 AC 和 P0/P1 断言、清理与对应独立 CR 结论闭环。Batch 1 退出须核对 EVID-06 中紧凑 #1–#10、#12 共 11/11 类适用点逐项已执行并实际收起。原生非紧凑保留 #1–#12 全矩阵并核对 12/12，逐项列适用性、是否执行与实际收起结果。若缺非紧凑平板，#11 Diff 菜单保留 `未测/受限（缺非紧凑平板设备）`，非紧凑缺项均凭补测或正式豁免闭环。Electron 受限、guard 缺失、原生环境缺项或 UNK-MOB001-01 外层缺陷均保留真实受限/阻塞证据，由 led 核验补测或已有正式豁免；无记录不放行，其他入口不能替代 |
| Batch 1 回退 | 隔离宿主授权后只切 MR 基线包并 reload，核对原有侧栏状态、插件指纹及 SD 包未受影响 |
| Batch 2 回退 | 先停所有写入口。构造权威账本至少一个 `reserved_pre_send` 且时间线无更新，回退必须禁止；释放后记录全部终态，权威 `state.json` 无残留在途才允许回退 SD 整包至 9beb913 并 reload。账本不可读也不放行。核对 MR 包保持上线指纹、v1 可读、桌面路径恢复；模拟旧写盘清除账本再升级，SD-08 C/I 把旧键拒绝和换新键权威核验做闭环 |
| Contract 收尾 | 整理 UNK-MOB001-01/02/04 的实测或受限记录与其余残余边界；保留 v1 和可选 requestId，链接两插件自己的 QA/CR、回退和资源恢复证据 |

退出审查按批次归档，未涉及的授权发布在本轮隔离模拟演练中标注范围。禁止以时间线、Mock 或汇总结果替代权威账本及原始 QA/CR 文件。

#### TC-MOB001-SH-04 · 插件原生入口与只回归调用方

ENV-MR-UNIT/ENV-SD-UNIT，按 §2.1 两条 npm 命令分别执行，记录 typecheck、test 的计数和失败，不合并退出状态。按合成矩阵验证两插件 `isMobileOrCompact` 与 `hasWebDom` 正交，layout 缺失为 true/false；Android/iOS 即使有 DOM polyfill 也不准 Web 访问；Web 缺任一全局对象时 DOM 能力为 false，compact 值仍控制布局。MR 跑既有 Diff 模型、`deviceUiSettings` 和 Git/RPC 回归；SD 跑旧摘要/自动 Steer 阈值、事件订阅与真实标签语义的 fixture，确保 `paseo.session-role=main` 主接力不入 `dispatchedChildren`，正常直属子按既有契约记录。验证新旧 SDK/宿主组合的 layout 与缺能力分支，实际宿主观察以 MR-06、SD-13 为准。保存两个插件独立的全量测试日志与退出码。

## 6. Gate 4：设计可评审、可执行

- [x] 01/02/03 批准版和工作区基线固定，全部 AC、风险、契约与决策已给出 TC；残余宿主未知项有实测入口。
- [x] 各插件及只回归调用方有自身入口，Web 有真实 Playwright 与 runner、报告设计，Electron 和 Android 独立取证。
- [x] TC 已定义环境、输入、期待、时钟/seed、故障、DATA/MOCK、清理与证据槽。
- [x] seed/cleanup、stub、runner 的路径、版本参数、命中与恢复已设计；与 03 无接缝的 HTTP 项已说明适用范围。
- [x] 逐 ID 记录归属，只清理本轮精确资源；中断、清理失败、在途与跨重进有续接判据。
- [x] 分别定义连接失败、读超时、显式 HTTP 状态和业务拒绝的证据要求。
- [x] Batch 2 设计已绑定 `session-dock/tests/test_personal_core_guard.py` 的新增专项用例 `test_extended_v1_state_with_manual_steer_requests_and_ledger_epoch`。独立命令 `python3 -m unittest -v session-dock/tests/test_personal_core_guard.py` 须实际跑旧 v1 与含 `manualSteerRequests`、`ledgerEpoch`、`autoSteerRecords` 的扩展 v1 两份输入文件，EVID-26 逐文件取 SHA-256、主会话与直属子分类断言和命令退出码 `0`。缺仓外脚本记 `未测/外部脚本缺失`。
- [x] 独立 reviewer 完成 v0.2 复审（APPROVED，`/tmp/opencode/mob001-gate4-cr-v0.2.md`），led 核验并绑定审前指纹 `00131e87f0e20b160dbcf25cadc97aca0680cf4a2c6c0e242da3431d784c0351`。
- [x] Gate 1–4 全部批准，已移交 `to-tickets` 产出 [05-tickets.md](05-tickets.md)；编码前每票走 `writing-plans` → TDD；本门禁仅评审测试设计（证据表 28 项仍为「未执行」）。

| 评审版本 / 01/02/03 基线 | 测试设计作者 | 独立评审人及独立性依据 | led 核验人 | 日期 | 结论与问题关闭依据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- |
| v0.1 / 三份 v0.4 @ 9beb913，精确输入见 §0 | 独立 QA | 独立只读双轴 reviewer，记录见评审原件 | 待 led 核验 | 2026-12-02 首审 | CHANGES_REQUESTED，P1-01–04、P2-01–02，原件 `/tmp/opencode/mob001-gate4-cr-v0.1.md` | 被审测试计划 SHA-256 `779c68dde6e961f8aefa2c4242b33b462ffe03e105a29c58c18be40aa35f20e7` |
| v0.2 / 三份 v0.4 @ 9beb913，精确输入见 §0 | 独立 QA | 独立只读双轴 reviewer（v0.2 增量复审，报告 `/tmp/opencode/mob001-gate4-cr-v0.2.md`） | led 已核验放行 | 2026-12-02 复审与批准 | Approved（v0.1 全部 4 项 P1 与 2 项 P2 已闭环，无新增阻塞项）。P1-01：MR-06/EVID-06/SH-03 完整分母与受限闭环；P1-02：MR-04 补 Web 组件直接断言；P1-03：SD-06 补首次 refresh 反序与单飞；P1-04：§1、§3、SD-08/12、§6 和 EVID-26 绑定 Python 双输入；P2-01：SH-03 分列批次时间及早编码反例；P2-02：§4.3 与 §5.1 补齐 SH-04 的 MOCK 双向追溯 | Approved v0.2 @ 9beb913（审前 SHA-256 `00131e87f0e20b160dbcf25cadc97aca0680cf4a2c6c0e242da3431d784c0351`） |

## 7. 编码后执行记录的接口（本文不代填执行报告）

执行记录落在各插件 `test-results/mob001/<runId>/<EVID ID>/`，Web/Electron trace 可置于 §2.1 指定目录，由证据索引引用。每槽采用以下字段集。凡无实际运行的字段均以「未执行」初始化。

| 执行记录字段 | 初始值 |
| --- | --- |
| EVID / TC / DATA / MOCK 版本 | 关联下表、§5.1 与实际执行的 fixture SHA-256 |
| 服务 / runId / tenant / 环境 | 未执行 |
| branch / commit / build / 包 / 资产指纹 | 未执行 |
| 实际命令、参数、退出码 | 未执行 |
| 请求/响应、日志、trace、截图和报告路径 | 未执行 |
| Mock 命中、真实提供方范围 | 未执行 |
| 清理恢复证据与精确 ID、进程及端口 | 未执行 |
| 实际结论及限制 | 未执行 |

| EVID ID | TC / 归属 | 计划主证 | 状态 |
| --- | --- | --- | --- |
| EVID-MOB001-01 | MR-01 / MR | 11/12 类参数断言与分母日志 | 未执行 |
| EVID-MOB001-02 | MR-02 / MR | 失败和取消调用计数与 toast | 未执行 |
| EVID-MOB001-03 | MR-03 / MR | 路径×导航后置失败、副作用、3000ms 时间线 | 未执行 |
| EVID-MOB001-04 | MR-04 / MR | 两个 HeaderItem 的紧凑 null / 宽屏 SidebarRow 直接断言及 4 场景真实浏览器可见计数、宽屏偏好与 DOM | 未执行 |
| EVID-MOB001-05 | MR-05 / MR | 390×844 真浏览器配对实拍、热区/重叠/溢出 JSON 与焦点 | 未执行 |
| EVID-MOB001-06 | MR-06 / MR | Android 机型/宿主及 11/12 类逐项适用性、是否执行、实际收起结果与录屏，含 #11 设备受限记录及补测或正式豁免证据 | 未执行 |
| EVID-MOB001-07 | SD-01 / SD | 首帧平台与 DOM 访问计数 | 未执行 |
| EVID-MOB001-08 | SD-02 / SD | N01 入队、代次、取消和 DOM/存储证据 | 未执行 |
| EVID-MOB001-09 | SD-03 / SD | 五态和 10/6/12 断言 | 未执行 |
| EVID-MOB001-10 | SD-04 / SD | 0.18.1 Popover Escape、焦点、节点 trace | 未执行 |
| EVID-MOB001-11 | SD-05 / SD | 三入口与 refresh/父路由参数 | 未执行 |
| EVID-MOB001-12 | SD-06 / SD | 固定五态、首次 Q1 双击单飞及 Q1 在 Q2 前/后晚到的 querySeq、锁归属、UI 与导航检查点 | 未执行 |
| EVID-MOB001-13 | SD-07 / SD | 读型失败、30s 与失联只读 | 未执行 |
| EVID-MOB001-14 | SD-08 / SD | RPC 报文、账本指纹、原子序列与 send 计数 | 未执行 |
| EVID-MOB001-15 | SD-09 / SD | 归档锁多次重进与 archivedAt 确认 | 未执行 |
| EVID-MOB001-16 | SD-10 / SD | 11 类设置矩阵、revision、并发与存储 | 未执行 |
| EVID-MOB001-17 | SD-11 / SD | 双父状态、Web 冷重启与宽窄 trace | 未执行 |
| EVID-MOB001-18 | SH-01 / MR | MR 桌面 Web 配对对照 | 未执行 |
| EVID-MOB001-19 | SH-01 / SD | SD 桌面 Web 配对对照 | 未执行 |
| EVID-MOB001-20 | SH-02 / MR | MR Electron 独立宿主对照 | 未执行 |
| EVID-MOB001-21 | SH-02 / SD | SD Electron 独立宿主对照 | 未执行 |
| EVID-MOB001-22 | SH-04 / MR | npm 日志与 MR 只回归入口 | 未执行 |
| EVID-MOB001-23 | SH-04 / SD | npm 日志、SD 只回归入口与标签 | 未执行 |
| EVID-MOB001-24 | SH-03 / MR | Batch 1 独立 QA/CR、验收完成 UTC 时间、EVID-06 退出核验及回退 | 未执行 |
| EVID-MOB001-25 | SD-12 / SD | v1 旧/新文件向量、兼容读写序列 | 未执行 |
| EVID-MOB001-26 | SD-08/12 / SD | 独立 Python guard 专项 verbose 输出、外部脚本指纹、两份 v1 输入路径和各自 SHA-256、逐文件主会话/直属子分类、退出码 0 或缺脚本未测记录 | 未执行 |
| EVID-MOB001-27 | SD-13 / SD | Android/iOS 分端实例、冷重启与读屏证据 | 未执行 |
| EVID-MOB001-28 | SH-03 / SD | Batch 2 票据解锁/首次编码提交/交付验收 UTC 时间及原件、早编码晚发布的拒绝证据、QA/CR、退出、停写/权威账本与回滚 | 未执行 |

执行后按插件和入口记录「通过 / 失败 / 未测 / 阻塞」，适用断言、Mock 命中、真实依赖范围与清理恢复均有实证才能关闭相应项。Mock 消费方、真实宿主与外部 Python 消费方之间保留各自结论。清理后确认本轮 runner、daemon 和临时端口均释放。
