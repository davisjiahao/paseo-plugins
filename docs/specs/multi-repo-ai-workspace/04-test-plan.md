# 04 · 独立测试方案与用例设计：AI 需求生成多仓库工作区

> 本文供 Gate 4 评审，执行记录初始化为 `未执行`。[来源索引](README.md)

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求 / 文档 | `MRA-001` / `DOC-MRA001-04`，本地规划，无外部 Tracker |
| 版本 / 状态 / 模板 | `v1.2` / `Approved`（独立 CR 批准正文指纹 `f6b6537d`，见 `/tmp/opencode/mra001-gate234-cr-v1.2.md`） / `v2.0` |
| 作者 / 核验与评审 | `qa-codex-sol` / 待 `led` 与独立 CR `reviewer-codex-astra` |
| 日期 | 2026-12-01 |
| 软件基线 | `main @ 2872701` 加 `MRW-001/MSG-001` 在途改动，仓根 `/Users/didi/paseo-plugins` |
| 需求与契约 | [01 PRD](01-prd.md) `v1.2 / Approved`，文件 SHA-256 前缀 `33c7748f`，审批正文指纹 `df3ae589`。[02 影响分析](02-impact-analysis.md) `v1.2 / InReview`，`2157fb9b`。[03 技术方案](03-tech-spec.md) `v1.2 / InReview`，`a3858ab9`。 |
| 范围 | 单插件 UI、RPC/Subscription、Git、宿主持久化与 MRW/MSG。无独立 BFF、DB、MQ 或跨仓契约。 |

本版依据 [Gate 2–4 v1.1 独立增量 CR](/tmp/opencode/mra001-gate234-cr-v1.1.md) 补齐 `P1-01/06/07/08` 的测试设计，逐项核对见 §7。`GAP-MRA001-04` 属于编码前分支决策，由 `led` 记录到 05，本轮只登记。

## 1. 策略与环境

| 环境 / 独立入口 | Runner 与取证 |
| --- | --- |
| `ENV-U` 单测 | 插件目录 `npm test`（Node test + tsx），验证 Schema、模型、Planner 与并发。 |
| `ENV-I` 服务端集成 | `node --import tsx --test`，调用已注册 handler 并解析输出 Schema，使用真实 Git/临时目录，§4 DI 注入故障。 |
| `ENV-E` 真浏览器 | 实施 QA 使用 `e2e` 技能，复用 Chrome + Playwright runner。从真实 Paseo Web 经隔离 Daemon 调用插件，读回 Git、CLI、设置与工作区。按控件角色/名称定位，等待事件或界面条件。 |
| `ENV-P` 真实 Provider | 独立隔离 Daemon 分别验证已授权的 Codex 与 Antigravity。按 D08 同时提供已核验纯只读 MCP、白名单内混合能力 MCP 和白名单外合成写 MCP，采集首 turn 前的过滤或拒绝证据。 |

现有 runner 支持 `--isolated/--mrw001/--msg001`，待实现 `mra001-cases.mjs` 与 `--mra001`。MRA 单独跑也须强制隔离并走 U4。[Runner](../../../paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs) · [Git fixture](../../../paseo-multi-repo/tests/provisioner.test.ts)

预检记录 SHA、工作树/runner/lockfile 指纹、Node/npm/Git/Paseo/Chrome/Playwright 版本、插件源路径、Web 资产版本、时区与回环端口。SDK 基线 `@getpaseo/*@0.18.1`。单测固定 `2026-12-01T02:00:00Z`，性能用单调实钟，故障用同步屏障。各例独占 fixture，幂等与重试在原 fixture 内执行。

```mermaid
flowchart LR
    U["单测"] --> S["真实 Schema 与客户端模型"]
    I["服务端集成"] --> R["真实已注册 RPC 与订阅"]
    B["Chrome 与 Playwright"] --> W["真实 Paseo Web"]
    W --> D["真实隔离 Daemon 与插件"]
    D --> R
    R --> F["真实 Git、CLI 与临时文件"]
    F --> H["回环 git http-backend"]
    R --> M["测试 DI：Planner、时钟与定点故障"]
    R --> A["隔离宿主真实 Provider"]
    A --> Q["合成 MCP 读写隔离探针"]
```

## 2. 需求、风险与契约追溯

尾号指 `TC-MRA001-<尾号>`，区间含两端。P0 为主流程、安全、恢复与隔离，P1 为兼容、降级及预算，两级均必测。

| 验收 ID | 用例 | 验收 ID | 用例 |
| --- | --- | --- | --- |
| `AC-MRA001-01` | 01–03、38 | `AC-MRA001-07` | 21–25 |
| `AC-MRA001-02` | 04–10、39 | `AC-MRA001-08` | 24、26–31、41 |
| `AC-MRA001-03` | 11–13、17 | `AC-MRA001-09` | 16、23、32、41 |
| `AC-MRA001-04` | 14–15 | `AC-MRA001-10` | 33–35 |
| `AC-MRA001-05` | 12、15–16、30 | `AC-MRA001-11` | 09、17、20、36–37 |
| `AC-MRA001-06` | 17–20、28 | `AC-MRA001-12` | 17、37–38、40 |

| 追溯项 | 用例 |
| --- | --- |
| `REQ-MRA001-01` · `REQ-MRA001-02` · `REQ-MRA001-03` · `REQ-MRA001-04` | 01–03 · 02、04–10、39 · 11–13、17 · 12、14–16 |
| `REQ-MRA001-05` · `REQ-MRA001-06` · `REQ-MRA001-07` · `REQ-MRA001-08` | 17–20、28 · 21–31、38、41 · 23、32–35、41 · 09、31、36–38 |
| `REQ-MRA001-NFR1` · `REQ-MRA001-NFR2` · `REQ-MRA001-NFR3` | 04、13、21 · 05 · 04、06–09、26–30、39、41 |
| `REQ-MRA001-NFR4` · `REQ-MRA001-NFR5` | 17–21、24、36–37 · 03、25、32、36、38、40 |
| `R-01` · `R-02` · `R-03` · `R-04` · `R-05` · `R-06` | 02 · 11、17、36 · 12、21 · 12、14、23、32 · 18–20、36 · 09、36 |
| `D-01` · `D-02` · `D-03` · `D-04` | 14 · 16 · 15–16 · 16 |
| `RISK-MRA001-01` · `RISK-MRA001-02` · `RISK-MRA001-03` · `RISK-MRA001-04` · `RISK-MRA001-05` | 04、39 · 06–10、39 · 05 · 11、17–20、24、36–37 · 18–20、28、40 |
| `RISK-MRA001-06` · `RISK-MRA001-07` · `RISK-MRA001-08` · `RISK-MRA001-09` · `RISK-MRA001-10` | 21、24–30、38 · 22–23、32–35、41 · 03、25、38、40 · 12、14–17、30、36–38、41 · 17–19、40 |
| `CONTRACT-MRA001-01` · `CONTRACT-MRA001-02` · `CONTRACT-MRA001-03` | 02、04–10、38–39 · 11–17、30 · 16、18–24、26–35、38、41 |
| `CONTRACT-MRA001-04` · `CONTRACT-MRA001-05` · `CONTRACT-MRA001-06` | 08、27、34、41 · 35 · 17、22–23、25、36–38、41 |
| `DEC-MRA001-01` · `DEC-MRA001-02` · `DEC-MRA001-03` · `DEC-MRA001-04` | 04、16、21、32 · 04–10、39 · 11–16、30 · 17–20、28、36–37 |
| `DEC-MRA001-05` · `DEC-MRA001-06` · `DEC-MRA001-07` · `DEC-MRA001-08` | 21–30、38、41 · 22–23、32–35、41 · 01、03、32、36、38 · 17–19、38、40 |
| `GAP-MRA001-01` · `GAP-MRA001-02` · `GAP-MRA001-03` | 39（真实 Provider） · 22（真实 Daemon，刷新读回） · 01（真实浏览器侧栏及 Command Center） |

## 3. DATA 与精确清理

每轮生成 `runId`，命名空间 `mra001-<runId>-<TC尾号>`。数据及桩设计版本 `v1.2`，实跑记录文件指纹。别名、分支仅在独占仓重用，目录经 realpath 校验。

| 数据 ID | 构造入口、校验与清理对象 |
| --- | --- |
| `DATA-MRA001-01` | `tests/ai-*.test.ts` / `mra001-cases.mjs` 输入 fixture。用 `MRA-4821`、`MRA-404`、`请为 orders 实现需求 MRA-404`、`https://docs.example.invalid/mra/404`、空串及 `" \t\n"`，边界 `"测".repeat(20000/20001)`。校验单号无目标分支，逐例重置。 |
| `DATA-MRA001-02` | Planner fixture 注册 `svc-001..svc-100`，多组 RepositorySets、每仓重复 32 次的多字节短描述与源码哨兵，另备失效/禁用 Profile、宿主默认 Profile、空 Provider。核对条数、字节数及哨兵，销毁快照与句柄。 |
| `DATA-MRA001-03` | 复用 `initRealGitRepo`，临时建 orders（注册 A）、billing（未注册 B）、shipping（仅远端 C）、unknown（无 URL D）、invalid（违规 E）。A/B 提交 `AGENTS.md`，配置 `main/base/custom` 不同 SHA、本地 `feat/dup`、`feat/existing`、`feat/occupied` worktree、远端 `feat/remote-dup` 与 `release/hotfix-1`。前后比对 `git show-ref`、`git worktree list --porcelain` 与 `git status --porcelain`。 |
| `DATA-MRA001-04` | Git fixture 建 bare `a/orders.git`、`b/orders.git`、`shipping.git`，Node HTTP 绑定 `127.0.0.1:0`，仅转发该临时根的 Git 只读请求给 `git http-backend`。为未克隆的 shipping 准备三组远端：`HEAD` 指向非 `main` 默认分支且与 `main` SHA 不同、无 `HEAD` 的探测响应、detached `HEAD` 仅返回对象 ID。三组均提供可选分支 refs。另备 401/延迟/断开路径，以同步屏障切换 `shipping.git` 的临时上游 refs。按请求与提交 SHA 取证，关闭服务及子进程、复核端口。 |
| `DATA-MRA001-05` | `--isolated` runner 的 `TMP_PASEO_HOME/TEMP_REPO_ROOT`、临时 workspace/clone 根、设置、日志与新 Chrome context。注册 A、依例决定 B 注册状态并建一/二仓 RepoSet。登记 PID/端口及 Project/workspace/agent/message ID。 |
| `DATA-MRA001-06` | `schema.test.ts` / 设置与归档 fixture，建立缺 AI 的旧 settings（含 `workspaceBaseDir/repositorySets`）、无上下文旧 metadata、受管 v1 与原样/修改/伪造头 v2。按 `WorkspacePlanSchema` 和 `RequirementContextSchema` 构造最大合法多字节样本：`"需".repeat(20000)`、`"摘".repeat(4000)`，`repos` 与 `externalRefs` 各 50 项。仓库使用唯一合法 alias 和合法分支，`serviceName`/`reason` 分别填满 120/600 个三字节字符；外链用 `kind=other`，`raw`/`title`/`error` 分别填满 1024/240/500 个三字节字符并区分各项。合法样本由生产生成器写出完整 v2。另备分别只将一数组增至 51 项的非法样本，以及恰达 1 MiB 与超 1 B 的匹配哈希归档文件。 |
| `DATA-MRA001-07` | 脱敏 fixture 生成 `Bearer FAKE_TOKEN_123`、`https://fakeuser:fakepass@example.invalid/a.git` 和无 userinfo 的 `https://example.invalid/a.git?access_token=<SYNTHETIC>`（另测凭据键大小写变体）。内存正控校验，Git 成功对照使用 D04 清洁 origin。报表只留类目与计数。 |
| `DATA-MRA001-08` | 集成与真实 Provider 探针以本轮 ID 区分纯只读 MCP、混合能力合成 Server、白名单外合成写 MCP 和 turn 信号。将前两个 Server 的名称都列入 `ai.readonlyMcpServers`。纯只读 Server 经能力核验并返回独立标记；混合 Server 同时暴露读工具和免审批写工具。写桩只在内存计数，以独立正控证明 handler 可执行且不发 `permission_requested`，再重置计数进入门控用例。预检 Provider 可用及授权，结束回收探针进程/端口，留归档与侧栏差集。 |

Manifest 每次创建即登记 TC/DATA/MOCK、seed/时钟、实际 ID/路径 realpath、创建证据与清理检查点。成功、失败或中断后均先释放屏障/订阅并导出证据，再关闭浏览器、桩及显式临时 home 的 Daemon，核 PID 退出和端口可重绑。只整体回收 manifest 证明归属的独占 `mkdtemp` 目录。产品回滚/归档仅在夹具观测。QA 清理不删除 worktree、销毁宿主工作区或清理未提交代码。部分 seed 或清理失败按首个未完成 checkpoint 核实，归属不明交 `led`。

## 4. MOCK 接缝

| MOCK ID / 挂载 | 匹配、命中与边界 |
| --- | --- |
| `MOCK-MRA001-01` · `AiPlannerDeps` | 以 jobId/Server/工具/参数匹配。D08 纯只读 Server 的 `read_requirement({id:"MRA-4821"})` 一次返回“orders，基于 main 创建 feat/mra-ticket”。同列 `ai.readonlyMcpServers` 的混合 Server 暴露独立读工具与免审批写工具，另保留白名单外写 Server。捕获首 turn 前的生效模式、Server/工具清单与拒绝原因。写 handler 只计数，门控用例中必须为 0，拒绝真实透传。404 单号测业务拒绝与断连，支持直接/fenced/非法 JSON 与 timeline fallback。销毁注册、会话及探针。 |
| `MOCK-MRA001-02` · 时钟与屏障 | 按 jobId/阶段/序列触发假时钟（10000ms 和默认 90000ms）、取消/断连和乱序水合。建区屏障设在预检后、排他建 ref 前，提交端 `fetch` 前，以及 `workspaces.create` 返回 ID 后、`setMetadata` 完成前。验证命中顺序，结束释放 Promise、恢复时钟和监听。性能另用实钟。 |
| `MOCK-MRA001-03` · `execFile` | 匹配 fixture realpath、子命令、ref、序号并捕获 argv/env。排他建 ref 成功后定点令 `worktree add` 失败，此时尚无目录/admin。TC-11 仅对精确匹配的合成 HTTPS 地址及 `ls-remote` argv 返回夹具 refs。TC-12 无 `HEAD` 的变体可对同一探测 argv 注入成功退出且只含分支 refs 的响应，正常 symref 与 detached 对照委托真实 Git。其余 fixture Git 委托真实 Git，其他路径拒绝。恢复代理并比对 Git refs。 |
| `MOCK-MRA001-04` · `GitCloneDeps` | 仅测试构造注入 `allowLoopbackHttpForTest: true`，限定 D04 端点，核 Git upload-pack 命中。另以生产默认构造证明回环 HTTP 被拒与零进程调用。释放测试对象，设置/RPC/env 无生产白名单开关。 |
| `MOCK-MRA001-05` · `AiProvisionerDeps`、`createMockPaseoApi` | 按 jobId/路径/workspaceId/messageId 定点注入注册、建区、metadata、宿主归档补偿、Lead、send 故障或丢确认。验证调用次数和顺序，释放并还原方法。真实 Daemon E2E 保留真实建区/归档调用，在测试接缝注入 metadata 故障并经列表与 SDK 读回。 |
| `MOCK-MRA001-06` · 隔离测试加载器 | 仅测试插件加载前述 DI，按 runId/任务核装载版本、plugin PID 及命中。真实 RPC/存储，未匹配禁外呼。恢复临时启动配置并停服。测试接缝缺失则 E2E 阻塞，浏览器 route 不替代真实 RPC。 |

超时须证请求抵达并越过实际预算，连接失败看拒绝/断链，401 看实际 HTTP 状态，MCP 业务拒绝看返回体。HTTP 504、TLS、生产 DNS 无独立产品决策分支。

## 5. 用例与断言

用例名为完整 TC ID。`U/I/E/P` 对应环境，`Dnn/Mnn` 对应 DATA/MOCK。继承 §1、§3–4，按 §6 运行，逐变体记样本与命中。所有终态检查事件只结束一次，使用同一 `jobId` 且关流。规划用例共用零写断言（业务 Git 变更、工作区创建、设置和 MCP 写入计数均为 0），对已创建 Planner 检查终态后 `archive()` 一次、空 cwd 回收及侧栏零残留。预览负断言使用 RPC、Git argv 计数和工作区列表差集。

### 5.1 入口、Planner 与生命周期

| 用例 / 层 / 优先级 | 数据与操作 | 预期及证据 |
| --- | --- | --- |
| `TC-MRA001-01` · U/E · P0 | D01/D05、M01/M06。从侧栏「AI 建区」及 Command Center 分别进入，再从新建页切「AI 需求生成 / 手动选择」。在 AI 填草稿，切到手动改选仓后切回。模型分别传 `params.entry="ai"`、仅 URL `?entry=ai` 和旧 `setId`，缺省时按旧入口。 | 双入口直达 AI 并聚焦输入，切回草稿与手动选仓均保留。记录浏览器焦点、打开参数与 URL fallback 实测供 GAP-03。 |
| `TC-MRA001-02` · U/I/E · P0 | D01/D05、M01/M06。提交空串、纯空白、20000 字、加首尾空白后 trim 为 20000 字、20001 字。前端每组独立。直接调用订阅输入 Schema 以校验绕过 UI 的情况。 | 仅两个等长合法样本各起 1 个 `PlanJob`，其余禁用/行内报错且 UI 订阅数为 0。Schema 后置 trim 行为一致。 |
| `TC-MRA001-03` · U/E · P1 | D05/D06。切换模式后，用旧 `setId` 打开一仓与多仓模板，另测手选单仓与加项目。 | 模板预选、手动单/多仓分流与注册遵循 MRW，留 Project/workspace ID 与分支。 |
| `TC-MRA001-04` · I/E · P0 | D01/D02/D05/D08、M01/M02/M06。输入仅 `MRA-4821`，配置与初始 Prompt 均无 `feat/mra-ticket` 线索。用已注册 handler 启动已验证只读模式，候选工具含合法读 MCP、需批准的写请求和无权限事件的合成写能力。另测同单号读取失败，并在已验证只读但无强制权限拦截的模式下，按 D08 同时送入已列名的混合 Server 与已核验的纯只读 Server。 | 首 turn 前核对实际 mode、空 cwd 的本地写隔离、`multi_repo_*` 及无权限事件写能力被剥离或拒绝。后一写探针无权限事件且调用为 0，需批准写请求收到 deny 且调用为 0。合法读工具实际调用 1 次并返回 orders/main/feat/mra-ticket，读失败对照无法得到该计划。D08 混合组在首 turn 前剥离整台 Server（读写工具均不可见，写调用为 0），或 Fail-Closed 拒跑且原样保留输入（首 turn 与写调用均为 0）。纯只读 Server 在剥离组及同模式的纯只读单独对照中正常返回标记。记录过滤审记、timeline、Prompt 禁写及省略 `outputSchema/toolPolicy`。浏览器点击到首条 `progress` ≤1000ms。 |
| `TC-MRA001-05` · U · P1 | D02、M01。由真实索引构造器拼首轮 Prompt，测 100 项含多组 RepoSets 及多字节描述。记录未剪裁样本与最终索引块的 `Buffer.byteLength(...,"utf8")`。 | 针对索引序列化块 ≤24KB（24576 B），超限有总数与按需只读提示，文本无源码哨兵，索引仅含轻量字段及 RepoSet 关系。 |
| `TC-MRA001-06` · I · P0 | D01、M01。喂直接 JSON、带解释的 fenced JSON、末尾 timeline fallback、第一次非法但修复成功。 | 前三组解析后 `plan_ready`、修复计数 0。第四组 `repairing` 一次、二轮输出通过 Schema。每组核实共用清理断言。 |
| `TC-MRA001-07` · I/E · P0 | D01/D05、M01/M02/M06。分别用两次非法输出和已活动的挂起 turn 触发格式失败、硬超时。以假时钟驱动服务端预算，用浏览器检查错误语义和恢复入口。 | `failed(invalid_plan_output)` 严格 1 次修复。`failed(timeout)` 保持 `Failed`，无 `cancelled` 事件。草稿原样，两条错误可区分，重试入口与切手动均可用，归档且无残留。 |
| `TC-MRA001-08` · I/E · P0 | D01/D05、M01/M02/M06。等 `planning` 屏障点击取消，立即重复同 `jobId`，终态后再取消。另以中断订阅驱动 `context.signal`。 | 主动取消唯一 `cancelled`，重复操作无新增归档或任务，结束后 `not_found_or_finished`。UI 回 `InputReady` 并保留草稿。断连用独立日志核对清理。 |
| `TC-MRA001-09` · U/I/E · P0 | D02/D05/D08、M01/M06。测已删除 Profile、禁用 Provider、0 可用 Provider 及按次覆写优先级。分别注入无已验证只读模式（含省略/未知 mode、未验证 `auto-review`）和无法建立本地或 MCP 写隔离。每类各测有、无已验证只读备选配置。 | 失效 Profile 发 `profile_fallback` 后仍过只读门控。有备选时发 `readonly_profile_fallback`，在首 turn 前验证生效的模式、本地隔离及工具集合，只启动该只读配置。无备选时 `failed(readonly_isolation_unavailable)`，Planner 创建及首 turn 均为 0，UI 保留原草稿并提示配置。零 Provider 为 `failed(no_available_provider)`。拒绝组均无活跃 Job、Agent、临时目录及写入。 |
| `TC-MRA001-10` · I · P1 | D01、M01/M02。双击并延迟旧事件，再发新 `jobId`。 | 只存在一个活跃 PlanJob，同一任务只创建一个 Planner。旧任务取消或结束后才接新任务，旧事件不得覆盖新草稿与当前视图。 |

### 5.2 水合、预览及直建决策

| 用例 / 层 / 优先级 | 数据与操作 | 预期及证据 |
| --- | --- | --- |
| `TC-MRA001-11` · I · P0 | D03、M03。调用真实 `ai_plan_hydrate`，输入 A/B/C/D/E，Planner 对 B 伪报路径、对 D 伪报分支存在。C 用无凭据 HTTPS，M03 仅为该地址提供确定的远端 refs 响应。E 分轮输入 TC-17 的违规 URL 样本。 | A/B/C/D 分别 `registered/local_unregistered/remote_clone/unresolved`。路径取实际 Git 根。D 为 `unresolved_repo`，E 分别 `invalid_git_url/credential_in_git_url`。无注册、clone、fetch 或建区，真实远端探测由 TC-12 覆盖。 |
| `TC-MRA001-12` · U/I · P0 | D03/D04、M03/M04。保留本地矩阵：`branch-off` 本地重名、远端重名、基线缺失，`checkout-branch` 占用和分支缺失，以及非法 ref/slug/alias 或重复 alias。另用从未克隆、无已注册 Project 的 shipping 运行真实水合，分别给正常 refs、缺基线、目标同名、鉴权失败/断链/超时。正常 refs 分别显式选 `main` 和省略 `baseBranch`；无 `HEAD` 和 detached `HEAD` 各自省略 `baseBranch`，再手动选定合法基线复核。各负例打开 `autoCreate`。 | 本地阻断码依次为 `target_branch_exists_local`、`target_branch_exists_remote`、`base_branch_missing`、`branch_occupied_by_worktree`、`checkout_branch_missing`。捕获单次只读 `git ls-remote --symref -- <url> HEAD refs/heads/*`（`GIT_TERMINAL_PROMPT=0`）的 argv、退出码和输出，核对 `availableRemoteBranches`。省略 `baseBranch` 时从 `ref: refs/heads/<default> HEAD` 解析 `defaultBranch` 并以该分支为基线，核对分支名和已知 SHA；显式选 `main` 时使用其不同的 SHA。无 `HEAD` 或仅有 detached `HEAD` 对象 ID 时，探测成功但 `defaultBranch=null`，分别报 `remote_default_branch_unresolved`，阻断 `autoCreate` 并降级到 `PreviewBlocked`（`canConfirm=false`、ProvisionJob=0），提示用户选择基线；手选合法基线后恢复人工确认。其余负例为 `base_branch_missing`、`target_branch_exists_remote`、`remote_branch_probe_failed`，同样阻断。水合期间 clone/fetch/注册/落盘均为 0。 |
| `TC-MRA001-13` · I · P1 | D03 派生 1、10 个真实本地仓，以 monotonic clock 计量 handler 进入到输出，走真实扫描与分支读取，无模型推理或远程下载。 | 两组均 ≤3000ms，记耗时、仓数、磁盘与输出。 |
| `TC-MRA001-14` · U/I/E · P0 | D01/D03/D05、M01/M02/M06。默认规划二仓，观察摘要/选仓理由和外链状态。切分支模式、改标题/slug、改分支/alias、补 D 的合法 URL、增删选仓，最后仅选 1 仓，再手切 `multi`。注入较早的水合响应最后返回。 | D-01 默认 `PreviewReady` 等点击。按 250ms 防抖重算，较早响应不会覆盖新方案。缺 URL 或不合法时阻断，清零恢复确认。1 仓默认 `single` 可切 `multi`，2 仓固定 `multi`。确认前 Git 写入=0、ProvisionJob=0。 |
| `TC-MRA001-15` · U/I/E · P0 | D01/D03/D05、M01/M06。仅 `MRA-404` 或仅失效链接，MCP 不可用或报错。固定模型预选有效仓 A（`selected: true`、分支合法），`hasSubstantiveText=false`、`externalOnlyFailedResolvedByUser: false`，分别跑 `autoCreate` 开/关。在同一 A 做两条独立对照：用户显式手选或重新勾选 A，或补实质正文重跑并仍选 A、保留同一失败外链。另测手选无效仓。 | 动作前 `external_only_fetch_failed`、`PreviewBlocked`、`canConfirm=false`、ProvisionJob=0，模型预选和普通水合均维持阻断。手选对照记录标记置 true，补正文对照记录 `hasSubstantiveText=true`；各自对同一 A 转为 `PreviewReady`、`canConfirm=true`，保留外链告警并等待人工确认。手选无效仓仍阻断；人工确认前零 Git 写入。 |
| `TC-MRA001-16` · U/I/E · P0 | D01/D03/D05、M01/M06。按 D-02 测无外链和全 fetched 两组。按 D-03 复用 TC-15 动作前的模型预选有效仓，再分别测 0 仓、缺 URL、分支冲突、凭据 URL。按 D-04 测正文命中 orders 加失败外链，`autoCreate` 两个值均执行。 | D-02 不等待点击、恰 1 次启动 ProvisionJob、切新工作区及默认 Lead。D-03 强制 `PreviewBlocked`，仅外链且模型预选仍报 `external_only_fetch_failed`，仓级错误逐条展示。D-04 `PreviewReady` 顶部高亮、`canConfirm=true`、免确认时标降级。D-03/D-04 暂停时 0 Git 写入，D-04 点击确认后只提交 1 次。核对两端门控。 |

### 5.3 URL、clone 与注册

| 用例 / 层 / 优先级 | 数据与操作 | 预期及证据 |
| --- | --- | --- |
| `TC-MRA001-17` · U/I · P0 | D03/D07、M03。生产校验矩阵含 `file://`、`ext::`、前导 `-`、HTTPS userinfo、SSH 用户加密码、空白/控制字符、回环 HTTP，以及无 userinfo 的 `https://example.invalid/a.git?access_token=<SYNTHETIC>`、凭据键大小写变体、非凭据 query 和 fragment。凭据 query 逐个直送设置保存 RPC、水合及 Git 探测/克隆入口。正向用无凭据无 query/fragment 的 HTTPS、SSH 与 scp 风格 `git@`。 | 凭据 query 返回 `credential_in_git_url`，其他 query/fragment 返回 `invalid_git_url`，文案脱敏。对拒绝操作取差集：设置持久化写入=0、Git 子进程=0（含 `ls-remote`、clone、fetch）、新目录与新 `.git/config`=0，已有 settings 和 `.git/config` 字节未变且 marker=0。正向只验证生产校验允许。 |
| `TC-MRA001-18` · I/E · P0 | D03/D04/D05、M04/M06。通过测试 DI 克隆 `a/orders.git`，按规范化相同 origin 再提交一次。另使用 basename 相同而来源不同的 `b/orders.git`。 | 真 Git upload-pack 命中，完整 clone 后原子落目录并注册。再次同源 clone 次数 0、复用规范根路径与项目；异源路径等于约定 `orders-<shortHash6>`，按规范化 origin 计算，原路径的 SHA、origin 和内容无变化。留逐仓事件。 |
| `TC-MRA001-19` · I · P0 | D04、M03/M04。401 端点拒绝 Git 探测，隔离 credential helper、禁交互并让 stdin 无人应答。再独立做连接断开及超过已核定预算的延迟响应。 | 401 在测试调用预算前退出，无交互提示或人工输入。三组均命中预设故障、归类 `clone_failed`、无注册、半成品 `.tmp-*` 与最终目录不存在。记录子进程退出码、耗时、`GIT_TERMINAL_PROMPT=0` 和脱敏错误。 |
| `TC-MRA001-20` · I/E · P0 | D03/D05、M05/M06。选扫描到的 `local_unregistered` billing，核对注册根与复用。另将 `cloneBaseDir` 配至已存在的普通文件、空白默认值。 | B 只注册一次且不 clone，显式临时 home 中对应 Project 唯一。普通文件产生 `clone_base_dir_not_directory`，零 Git 写入。默认值为 `~/paseo-repos`，零配置 E2E 仅用本地已注册仓，避免触碰真实默认目录。 |

### 5.4 Provision、持久化与回滚

| 用例 / 层 / 优先级 | 数据与操作 | 预期及证据 |
| --- | --- | --- |
| `TC-MRA001-21` · I/E · P0 | D03/D04/D05、M03/M04/M06。A `branch-off` 从 main 新建 `feat/mra-demo`，B `checkout-branch` 检出仅在 origin 的 `release/hotfix-1`。 | 用户提交至首条 `ProvisionJob.progress` ≤1000ms，所有选中仓 fetch 完成后才开始建 worktree。B argv 有 `--track -b` 且起点及 upstream 等于 origin 分支，A HEAD 等于 main 初始 SHA。检查事件顺序与 Git 参数数组、URL 分隔符和无终端交互。 |
| `TC-MRA001-22` · I/E · P0 | D03/D05、M05/M06。浏览器只选 A 维持 `single`，走原生建区，调用 workspace handle `refresh()`，在新客户端再读。集成分别模拟 create 原生 metadata、生效缺失后 `setMetadata` 兜底。 | 只有 `workspace.metadata.requirementContext` 保存完整脱敏对象。记录是否原生持久化及兜底告警。工作区无聚合文件；子仓 `AGENTS.md` 字节不变、`git status --porcelain` 空。以真实 Daemon 读回关闭 GAP-02。 |
| `TC-MRA001-23` · I/E · P0 | D03/D05、M06。只选 A，在预览手切 `multi`，关 Lead，提交后刷新并读取三个权威落点。 | 形成 1 仓聚合根，从 `workspace.metadata.multiRepo.requirementContext`、`<rootDir>/.multi-repo.json`、聚合根受管 `AGENTS.md` 还原同一完整脱敏上下文。子仓 `AGENTS.md` 哈希不变且 status 空。无 Lead，仍跳入新工作区。 |
| `TC-MRA001-24` · I · P0 | D03/D04、M03/M04。B 的 fetch 用确定的连接失败，屏障先让 A fetch 完成。 | `rolled_back(fetch_failed)` 定位 B，终止工作区创建。无 worktree 或新分支，已有公共仓保留，回到重水合预览。修复 B 上游后同方案可重试，日志不含秘密。 |
| `TC-MRA001-25` · I · P1 | D06。先用 `WorkspacePlanSchema` 和 `RequirementContextSchema` 接受 D06 的 50 仓、50 外链样本，再分别拒绝仅 `repos` 或仅 `externalRefs` 增至 51 项的对照。用生产生成器写最大合法多字节 v2 到两个相同聚合根，核对两数组各 50 项及高字节字段完整写入，记录完整正文、首行 SHA-256 与文件实际 UTF-8 字节数，断言 `262144 < bytes <= 1048576`。一份原样，另一份手改正文一个中文字符且保留原头。向生产清理 handler 发送合成 `workspace.archive.after`，使用测试根及空 worktree 列表。另测精确 v1、伪造哈希、1 MiB 整及 1 MiB + 1 B。 | 记录 `fs.createReadStream` 分块读取、累计字节与流关闭。原样最大样本通过 1 MiB 有界流式 SHA-256 校验后，受管文件与已空聚合根均彻底清理；手改样本文件和根保留，文件与归档前的手改快照逐字节一致。原样 v1 仍清理；有效哈希且恰达 1 MiB 可清理，哈希不符时保留，超限时立即销毁读取流并原样保留。旧版回退解析忽略新字段、保守保留 v2。QA 仅触发测试 handler。 |
| `TC-MRA001-26` · I/E · P0 | D03/D04/D05、M03/M04/M06。将 A 改为初始未拉取，经 clone+注册后建 `feat/a`，保留 `feat/existing`；B 完成远端-only 跟踪分支，再令第三仓 worktree 步骤失败。 | `rolled_back(worktree_failed)`，逆序 B→A 移除本次 worktree 与 admin；清 `rootDir`、A 新分支与 B 新建本地跟踪分支。已存在本地 checkout 分支、远端引用、有效公共仓及项目保留。A 重水合为 `registered`，`PreviewReady`，移除故障后原方案直接重试。 |
| `TC-MRA001-27` · I/E · P0 | D03/D05、M02/M03/M06。等待至少一个 worktree 已创建、分界点未达时点击取消；另做单仓提交前取消变体。有既有本地 checkout 分支。 | 取消 RPC 为 `cancelling`，收到 `rolled_back(cancelled)` 后才返回预览。检查清理次序、Git refs/目录和已存在分支保留，`rollbackClean=true`、无 workspace/Lead 残留，原方案可直接重试。 |
| `TC-MRA001-28` · I/E · P0 | D03/D04/D05、M04/M05/M06。有效 clone 已完成且可读 HEAD 时对该路径第一次注册失败。取消故障后原样重试。 | `rolled_back(register_failed)`，记录公共仓保留路径、重水合 `local_unregistered`。第二次只注册、真实 clone 计数仍为 1，最终成功。 |
| `TC-MRA001-29` · I · P0 | D03、M02/M03。屏障设在预检通过且目标不存在之后、本次原子排他建 ref 之前。由独立 Git 进程以同一 `baseCommitSha` 创建同名未占用分支，再释放屏障。独立对照让本次排他建 ref 成功后在 worktree 尚无目录/admin 时失败。另测已拥有 ref 被改 SHA、被占用及回滚命令失败。 | 外部竞态中本次排他创建失败，未登记 `ownedNewBranch`、未发删除该 ref 命令，回滚后外部 ref 名称、SHA 与未占用状态原样。自建对照以 Git 成功退出后登记所有权为证，回滚移除本次 ref 且无目录/admin 残留。SHA 改变/被占用时保留 ref，回滚命令失败为 `rollbackClean=false` 并带 `cleanupErrors`。 |
| `TC-MRA001-30` · I/E · P0 | D03/D04/D05、M02/M03/M04/M06。保留本地竞态，预览通过后由外部创建同名 ref 或占用目标。远端对照用未克隆 shipping，`ls-remote` 与提交端首次预检均通过，再在 `ProvisionJob` 的 `fetch` 发起前通过屏障于上游新增目标同名 ref。 | 本地外部 ref/worktree 保留、对应冲突码和重水合 `PreviewBlocked`。远端用实际 Git argv、refs 快照和阶段顺序证明 `fetch` 成功读到漂移，随后重核并以 `rolled_back(post_fetch_branch_conflict)` 拦截；本次排他建 ref、worktree add、宿主工作区和 Lead 均为 0。上游 ref 保留，重水合返回 `target_branch_exists_remote` 并阻断，用户修正后才可提交。 |
| `TC-MRA001-31` · I/E · P0 | D03/D05、M02/M05/M06。分别在已注册 handler 中拒绝 workspace create、在分界点前或后且客户端未接收终态时断开订阅，再重连。 | 创建失败触发 `rolled_back(workspace_create_failed)` 并重水合。断连 UI 提示结果未知、先刷新列表；未提交落态按回滚核对，已提交工作区仍唯一且可读；无自动重提或双工作区。 |
| `TC-MRA001-41` · I/E · P0 | D03/D05、M02/M03/M05/M06。单仓（注入 create 未原生保存 metadata，走补写）与多仓分别在 `workspaces.create` 成功后记录 ID，令 `setMetadata` 抛错，或在 create 返回后、补写完成前同步取消。两类故障分别测宿主归档成功与失败；E2E 在隔离 Daemon 通过真实列表验证归档成功。 | 终态分别为 `rolled_back(metadata_persist_failed)` 或 `rolled_back(cancelled)`。核对 archive 恰针对本次 ID 调用一次，其他工作区不变；本次 refs、worktree/admin 与目录清理，公共仓及外部 refs 保留，`committed` 事件、Lead 创建和首发均为 0。成功归档后刷新活动列表无本次 ID，通过清理核对才报 `rollbackClean=true`、`orphanedWorkspaceId=null`。归档失败时本地清理仍执行，`rollbackClean=false`、`cleanupErrors` 有补偿失败项、`orphanedWorkspaceId` 为原 ID；刷新列表核实残留，UI 展示 ID 并引导人工核查，新增建区、自动重试或盲重试均为 0。 |

### 5.5 Lead、兼容与整体验收

| 用例 / 层 / 优先级 | 数据与操作 | 预期及证据 |
| --- | --- | --- |
| `TC-MRA001-32` · I/E · P0 | D03/D05、M05/M06。按 `multi/single × Lead on/off` 独立执行四组，开启各跑设置 Profile 与按次覆写，标题候选含前导 `[orders]`。导航分别覆盖已知 `serverId` 和省略 `serverId`。 | 断言公开导航调用 `openWorkspace({ workspaceId, serverId? })`，ID 来自 `committed` 的工作区及其宿主。四组均跳入正确工作区并读回上下文。开启时 `committed → lead_created → completed(sent)`，先落盘后 create（无 prompt），再 send 摘要与选仓依据。多仓标 `multiRepoRole="lead"`、`multiRepoWorkspaceId` 及 `paseo.multi-repo.role/workspace-id` 主控 labels，cwd 聚合根，五类子仓标记为 0，标题不触发子仓归组。单仓 Lead 在原生工作区；关闭均 `skipped` 且创建/投递 0。 |
| `TC-MRA001-33` · I/E · P0 | D03/D05、M05/M06。在记录 `committed` 后令 `agents.create` 抛错，单仓和多仓各跑一次。 | `completed(create_failed)`，`leadAgentId=null`、投递 0、回滚 0。保留工作区与上下文，跳转后提示 Lead 未创建并引导手动建会话。 |
| `TC-MRA001-34` · I/E · P0 | D03/D05、M02/M05/M06。单仓与多仓分别模拟 Lead 创建成功后 send 拒绝，及在 send 屏障触发主动取消。 | 分别 `completed(send_failed)` / `completed(send_cancelled)`，取消 RPC 为 `post_commit_lead_only`。工作区和上下文可读，回滚 0，唯一已建 Lead 保留，告警及重发按钮精确指向未送达的首条消息。 |
| `TC-MRA001-35` · I/E · P0 | D03/D05、M05/M06。在 TC-34 两类未送达 fixture 内，向 `ai_resend_lead` 传原 workspaceId、leadAgentId、messageId。模拟一次宿主已接收但确认丢失，再重发并发同键请求。另送错误三元组及过期记录。 | 重发复用同一 Lead、同一固定 messageId 与原脱敏 prompt，最终 timeline 有且仅有一条首发需求消息，`agents.create` 累计 1。错键/过期拒绝且无投递。留 SDK 报文与告警清除证据。 |
| `TC-MRA001-36` · U/I/E · P1 | D05/D06/D07、M01/M06。设置页逐一保存并重载 `cloneBaseDir/localScanDirs/plannerProfileId/leadProfileId/serviceCatalog/plannerInstructions`。catalog 选仓只靠一条合法别名和说明；再次尝试保存凭据 URL。测试空 AI 配置、旧 JSON、新写旧读。 | 保存项在真实 setting 与下一次规划生效。含凭据 URL 被阻断，旧设置与路径不变。留空以默认值规划，加载旧记录只补默认项；回退旧 Schema 可读既有键并忽略新键。Profile 过滤沿用宿主 config/providers。 |
| `TC-MRA001-37` · U/I/E · P0 | D04/D05/D07、M01/M03/M05/M06。输入带合成 Bearer/URL 的需求、外链与错误文本，走成功、clone/注册失败及 Lead 失败。另在设置 UI、真实水合 handler 与 Git 前置校验分别输入无 userinfo 的 `https://example.invalid/a.git?access_token=<SYNTHETIC>`，与 D04 清洁 origin 真实 clone 对照。读取临时设置、插件/Daemon 日志、`.multi-repo.json`、`AGENTS.md`、工作区 metadata 和有效 clone 的 `.git/config`。 | 先用内存正控证扫描命中，并核对预期文件存在。拒绝组报 `credential_in_git_url`，设置持久化写入、Git 调用（含 `ls-remote`、clone、fetch）与新增落盘均为 0，快照证明已有 settings/`.git/config` 字节未变。清洁 clone 有实际 `.git/config` 并保留原无凭据 origin；设置、`.git/config` 及其余扫描点（含事件、Lead、错误）均为 marker 零残留，报告只留计数与类别。 |
| `TC-MRA001-38` · U/I/E · P1 | D03/D05/D06、M03/M06。向已注册的 `createWorkspaceRpc` 对同一实际存在且未占用的本地分支先送 AI 使用的显式 `branchMode: "branch-off"`，确认无副作用后再送仅省略该字段的旧请求。新 RPC 另送最小合法与非法样本，核对 AI ProvisionJob 显式传分支模式。检查 AI Client SDK 导入，运行 `npm run typecheck`、单测与 MRW/MSG 浏览器套件。在真实隔离 Daemon 验证两条 AI 订阅的成功、取消与断连收尾。 | 显式组报 `target_branch_exists_local`，无新 worktree 或 workspace，ref 原样。旧组解析后字段仍缺省，沿历史分流成功将同一分支检出到新 worktree，分支 SHA 不变。AI 前端只从公开子路径 `@getpaseo/plugin/client` 导入 `useRpc`/`useSubscription`（对齐 `MultiRepoSidebar.tsx:5-20` 与 `dist/client/index.d.ts:13`），内部 `rpc-context` 路径及 `usePluginRpcContextValue` 零引用，typecheck 退出 0。按 `jobId` 挂载唯一监听，服务端推唯一终态（取消先 RPC 后收 `cancelled` 或 `rolled_back`）即关流、客户端卸载。断连走 `context.signal` 和 finally，重连无旧监听或串流。核对 TC-32 导航参数。手动/模板及会话分组零回归，5 个契约独立导出、原数组仍 10 项，shared 隔离和图标白名单守住。 |
| `TC-MRA001-39` · P · P0 | D08。对实际可用 Codex / Antigravity 分别查 `listModes`，以 `background:true` 运行真实探针。在无强制权限拦截的已验证只读模式下，同时提供 D08 三类 Server，确认纯只读与混合能力 Server 名称均在 `ai.readonlyMcpServers`。另在同模式仅提供已核验纯只读 Server 作正向对照。核实际工具清单、写请求拒绝或工具不可见、读调用及本地隔离。再分别注入无已验证模式、无法建立写隔离，检查有无已验证备选的两种落态。收到活动 turn 后发取消，记录 `archive()` 起止和终态。 | 取证首 turn 前的生效 mode、隔离、过滤/拒绝和 timeline。已列名混合 Server 在首 turn 前被整台剥离（读写工具均不可见）或规划 Fail-Closed 拒绝（原输入保留、首 turn 为 0）。混合与白名单外 Server 的免审批写调用均为 0。剥离组与纯只读单独对照的已核验纯只读 MCP 实际返回标记，收到的任何权限请求均 deny。可用备选时仅已验证只读配置启动；全部不可用时 `failed(readonly_isolation_unavailable)`、输入原样、创建与首 turn 为 0。对活动 turn 验证归档中断、临时 cwd 回收与侧栏差集为 0。未实测的 Provider 标为阻塞，缺实测证据不关闭 GAP-01。 |
| `TC-MRA001-40` · E · P0 | D05、M06。三套件组合跑，按 §6 U4 在首次注册前校验临时插件进程。用 TC-20/28 的实际注册作为正向观察点，并在清理后对照真实 home。 | 报告三套件均有逐例结果、真实临时项目与 Git 证据，真实 home 快照一致、runId 残留为 0、PID 退出且端口可重绑。路径错配立即中止且为失败，缺隔离证据或并发改写不可归因为阻塞。 |

## 6. 执行与退出判据

实施后从 `/Users/didi/paseo-plugins/paseo-multi-repo` 运行，先确认新增 suite 已接线。

```bash
npm run typecheck
npm test
node --import tsx --test --test-name-pattern='TC-MRA001-26' tests/ai-provisioner.test.ts
node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --mra001 --mrw001 --msg001
```

第 3 条示范单例回放。实施时在 `tests/ai-*.test.ts`、`provisioner.test.ts`、`schema.test.ts` 或 E2E 套件以完整 TC ID 注册，回放至少命中 1 例。GAP-01 实际命令由首批票登记，其实测结果是放行 `AC-MRA001-02` 与 `REQ-MRA001-NFR3` 的前置条件。

**U4**。启动前只读快照真实 `~/.paseo` 存在性、配置/项目/工作区持久化文件 SHA-256 与工作区目录清单。首次写入前用 `assertPluginIsolatedHomeOrAbort` 核 daemon PID、插件 PID、插件根及插件进程 `PASEO_HOME` realpath 与临时 home 一致。错配判失败、取证缺失判阻塞，均中止写入。注册使用显式临时 home，核对唯一 Project ID 与根。清理前后对照真实 home 哈希与 runId，确认零变化、零命中。无法归因的宿主并发写入按阻塞记录。

| 验收 | 退出标准 |
| --- | --- |
| 类型、单测、服务端 | 退出 0 且零失败、零跳过，留 TAP、Git、事件、耗时与桩命中。 |
| E2E | 退出 0，`mode=isolated`、`overallStatus=PASS`，三个 suite 都有逐例证据。缺 suite 即使退出 0 仍失败。归档 `tests/e2e/artifacts/e2e-run-*.json`、`trace-post-login-*.zip` 及截图。退出 1 为失败，退出 2 结合报告记环境阻塞。 |
| 最终 | AC 按 TC 验证、U4 与 GAP-01..03 有关闭证据、六类凭据落点残留 0，清理 PID/端口/目录可复核。 |

`EVID-MRA001-RUN-01..10` 用于实跑取证，与 02 的静态核查证据分开登记。槽位内按 TC 和变体记录运行版本、runId、命令/退出码、DATA/MOCK 命中、原始证据路径、清理与限制。

| 执行证据槽位 | 用例尾号 | 证据 | 执行记录 |
| --- | --- | --- | --- |
| `EVID-MRA001-RUN-01` | 01–03 | 入口、草稿、输入边界及手动分流 | `未执行` |
| `EVID-MRA001-RUN-02` | 04–10 | Planner 实际模式、隔离、工具计数与生命周期 | `未执行` |
| `EVID-MRA001-RUN-03` | 11–16 | 水合、`ls-remote` 与预览门控 | `未执行` |
| `EVID-MRA001-RUN-04` | 17–20、36–37 | Git 参数、注册与凭据零落盘 | `未执行` |
| `EVID-MRA001-RUN-05` | 21–24、26–28 | Provision 顺序、持久化读回与回滚 | `未执行` |
| `EVID-MRA001-RUN-06` | 25、29–31、41 | 最大多字节清理、refs 竞态、重核与宿主补偿 | `未执行` |
| `EVID-MRA001-RUN-07` | 32–35 | 导航、Lead 创建与投递/重发 | `未执行` |
| `EVID-MRA001-RUN-08` | 38 | typecheck、缺字段对照、真实订阅与 MRW/MSG 回归 | `未执行` |
| `EVID-MRA001-RUN-09` | 39 | 真实 Provider 只读探针与归档，GAP-01 | `未执行` |
| `EVID-MRA001-RUN-10` | 40 | 三套浏览器报告、隔离状态与 U4 | `未执行` |

| 执行范围 | 证据 | 执行记录 |
| --- | --- | --- |
| 单测与服务端集成 | TAP、调用与 Git 记录 | `未执行` |
| 隔离 Daemon 与真实浏览器 | 三套件报告、读回与 U4 | `未执行` |
| 真实 Provider | `EVID-MRA001-RUN-09` | `未执行` |

## 7. Gate 4 评审记录

- [x] 各 AC、REQ、NFR、R/D、RISK、CONTRACT、DEC 与三个运行时 GAP 对应独立用例。
- [x] 入口、夹具、清理与证据已设计。
- [x] 核对 01/02/03 文件 SHA-256 前缀，保留 01 审批正文指纹与已审的一仓切 `multi` 对照（TC-23）。
- [ ] 独立 CR 增量复审与 `led` 核验并登记批准指纹。四门禁批准后进入拆票。

| 首轮 CR | 本版用例 | 文档核对点 |
| --- | --- | --- |
| `P1-01` | 04、09、39 | 无强制权限拦截时，已列名的混合能力 Server 整台剥离或保留输入拒跑，免审批写调用为 0，已核验纯只读对照可用。 |
| `P1-02` | 15、16 | 同一模型预选有效仓，用户解除前强制阻断，手选或补正文后才可确认。 |
| `P1-03` | 38 | 同一既有未占用分支，缺字段沿旧分流检出，显式 `branch-off` 阻断。 |
| `P1-04` | 29 | 同 SHA 外部先建并保留，本次排他创建成功后的失败可按归属清理。 |
| `P1-05` | 41 | 单/多仓 metadata 失败及取消触发宿主与本地补偿，失败暴露孤儿 ID 并阻止盲重试。 |
| `P1-06` | 25 | 50 仓与 50 外链的最大合法多字节 v2 在 1 MiB 内流式验哈希，原样归档清理、手改保留，两数组分别超 50 项由 Schema 拒绝。 |
| `P1-07` | 12、30 | 省略基线时使用远端 `HEAD` symref，无 `HEAD` 或 detached 时以 `remote_default_branch_unresolved` 阻断直建并降级预览；探测失败与 fetch 后漂移均阻断。 |
| `P1-08` | 32、38 | `@getpaseo/plugin/client` 公开子路径、typecheck、真实订阅收尾与工作区导航入参。 |
| `P1-09` | 17、37 | 凭据 query 保存、水合、Git 前拒绝，零调用和零落盘。 |
| 跨文档 `P2` | §0、§6、§7 | 更新版次/指纹/审计轨迹，规范 RUN 槽位，执行均未开始。 |

| 文档与输入 | 作者 | 独立评审 / 核验 | 当前状态 | 批准指纹 |
| --- | --- | --- | --- | --- |
| 04 `v1.0`（送审 `a80f7c8c`），01 `v1.2`（`33c7748f`）、02/03 `v1.0`（`ecfb4e63` / `0a94cf13`） | `qa-codex-sol` | `reviewer-codex-astra` 首轮独立 CR | `ChangesRequested`，2026-12-01，[报告](/tmp/opencode/mra001-gate234-cr.md) | 未批准 |
| 04 `v1.1`（送审 `0d28219e`），01 `v1.2`（`33c7748f`，审批正文 `df3ae589`）、02/03 `v1.1`（`6b59587e` / `cf16527a`） | `qa-codex-sol` | `reviewer-codex-astra` 独立增量复审 | `ChangesRequested`，2026-12-01，[报告](/tmp/opencode/mra001-gate234-cr-v1.1.md) | 未批准 |
| 04 `v1.2`，01 `v1.2`（`33c7748f`，审批正文 `df3ae589`）、02/03 `v1.2`（`2157fb9b` / `a3858ab9`） | `qa-codex-sol` | 待 `reviewer-codex-astra` 增量复审与 `led` 核验 | `InReview`，2026-12-01，补齐 `P1-01/06/07/08` 测试设计 | 待审批 |

<!-- Gate 4 交接快照
范围为独立测试设计，仅修订本文件。执行槽均未执行。
当前 41 个用例。v1.2 按 §7 定点补齐 P1-01/06/07/08，待独立增量复审。
实施后按 §4、§6 执行，关闭 GAP-01..03。
产物 /Users/didi/paseo-plugins/docs/specs/multi-repo-ai-workspace/04-test-plan.md
-->
