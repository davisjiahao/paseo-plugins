# 04 · 独立测试方案与用例设计（paseo-multi-repo Phase 2）

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求 / 文档 | `MRP2-001`（本地跟踪） / `DOC-MRP2001-04` v1.2 / 工作流模板 v2.0 |
| 状态 / 日期 | `Draft` / 2026-11-30 |
| 归属 / 实际工作区 | 单仓单插件 Client UI + Plugin Server RPC / `/Users/didi/paseo-plugins/paseo-multi-repo` |
| 基线 | `main @ 2872701`，工作区含前序 `MSG-001`、`MRW-001` 未提交改动。执行使用同时包含两项前序功能的集成候选版本，记录实际分支、SHA、dirty 文件及变更指纹。 |
| v1.2 输入绑定 | SHA-256 前八位：[README v1.2](README.md) `23863c53`、[01 v1.3](01-prd.md) `f3d36c3b`、[02 v1.2](02-impact-analysis.md) `47d32916`、[03 v1.3](03-tech-spec.md) `cd68d878`（仅同步现行 `04 v1.2` 链接，正文与 CR R3 批准内容一致）。 |
| v1.1 输入绑定 | SHA-256 前八位：[README v1.1](README.md) `5b0cef32`、[01 v1.2](01-prd.md) `716e5431`、[02 v1.1](02-impact-analysis.md) `4824f34e`、[03 v1.2](03-tech-spec.md) `07f04f17`。Gate 1–3 文档均为 Draft。 |
| v1.0 首审历史 | QA 起草绑定：README `71269774`、01 v1.0 `5982572d`、02 v1.0 `a8c8b558`、03 v1.0 `ed32d2a3`。独立 CR R1 实审绑定：README `71269774`、01 v1.1 `1f1e2088`、02 v1.0 `a8c8b558`、03 v1.1 `4372a7bf`，Gate 4 为 `ChangesRequested`。详见 [CR R1 报告](file:///tmp/opencode/mrp2001-docs-cr-r1.md)。 |
| 责任 | 独立 QA 起草，与 led（01 作者）和 FE（02/03 与实现）分工。独立复核由 `reviewer-codex-astra` 承担，led 核验约定及证据。 |
| 审批 | Gate 4 待独立增量复审。由外部送审记录绑定本文 SHA-256 与 v1.2 输入版本，相关契约变更后重核受影响的 TC。 |
| 裁剪 | 插件使用 Paseo RPC/Zod、本地 Git、宿主元数据和本机存储。独立 HTTP 服务、数据库、跨租户与公网 Git 认证不适用。Web/Electron 共享组件做真 Chrome 宽窄验证，原生移动端兼容以静态约束为证据。 |

## 1. 策略与覆盖

共 **42 个 TC**。11 个纯真实 Git 集成，5 个混合集成（真实临时仓 + 宿主/时序接缝），10 个单测（纯逻辑或替身），4 个契约/静态/回归门禁，12 个真 Chrome E2E（11 个功能或前序回归，1 个清理控制面）。参数化变体、两个视口和响应转移分别记录子结果。P0 用于数据安全、公共历史、错发/打断 Agent 与三条关键用户链路，P1 用于状态恢复、性能和兼容。执行判据见 §7。

```mermaid
flowchart LR
  subgraph Real["真实链路"]
    PW["Playwright + 真 Chrome"] --> UI["Changes / Diff / Fix comments"]
    UI --> D["隔离 Paseo daemon + 实际 RPC / SDK"]
    D --> S["实际 Plugin Server"]
    D --> A["隔离会话 / 受控本地 provider"]
    GITTEST["Node 真实 Git 集成"] --> S
    S --> G["真实 Git CLI"]
    G --> W["临时 Git 仓 / 索引 / 工作树"]
    G --> B["本地 bare remote"]
  end
  subgraph Doubles["测试替身链路"]
    ST["Server 测试入口"] -.-> M1["Mock ProvisionerPaseoApi"]
    ST -.-> M2["watchFs / 刷新屏障"]
    ST -.-> M3["模拟含 token 的 Git stderr"]
    FE["客户端纯函数 / store"] -.-> M4["Mock SDK send / create / agents 快照"]
    FE -.-> M5["Mock localStorage"]
  end
```

### 1.1 反向追溯

每个编号带两位后缀与其前缀组成完整 ID，例如 `AC-MRP2001-01`、`TC-MRP2001-01`。对应 REQ 见 [01 §7](01-prd.md#7-验收标准与追溯)，每条 TC 的入口、输入、断言与依赖见 §5。

| 来源 | 逐项绑定 TC 后缀 |
| --- | --- |
| `AC-MRP2001-*`（13/13） | 01→01/06/07/31，02→02/03/04/32，03→05/06/33，04→08/18/34，05→09/10/19/35，06→11/19/36，07→12/15/37，08→13/14/15/38，09→13/14/38，10→20/21/22/39，11→23/24/26/39，12→24/25/26/39，13→16/27/28/29/30/40/41 |
| `RISK-MRP2001-*`（9/9） | 01→23/24/25/26/39，02→05/06/07/31/33，03→02/03/04/17/32/33，04→08/09/10/11/18/34/35/36，05→12/13/14/15/16/37/38，06→20/21/22/27/28/29/39/41，07→16/28/40，08→17/19/35/36，09→23/24/27/30/37/39/41/42 |
| `CONTRACT-MRP2001-*`（6/6） | 01→01–10/17–19/27/31–35，02→11/19/27/36，03→12/15/27/37，04→13–15/27/38，05→08/13/16/18/27/28/37/38/40，06→20–26/28/39 |
| `DEC-MRP2001-*`（5/5） | 01→27/28/41，02→13/14/15/38，03→02/05/06/07/08/09/10/17/18/19，04→16/28/40，05→20–26/29/39 |
| `NFR-MRP2001-*`（4/4） | 01→16/40，02→03/05/06/07/08/09/18/24/25，03→29/40，04→27/30/41 |

## 2. 环境、入口与复跑

| 环境 | 入口、预检与版本 | 计划命令与产物 |
| --- | --- | --- |
| ENV-GIT | 候选 worktree 中的插件目录，真实 Git CLI。以实际插件处理函数 + 对应 Zod 输入/输出来跑 in-process 集成。真实 RPC 注册与传输由 ENV-CHROME 复核。 | `npm test`。单用例使用 `node --import tsx --test --test-name-pattern='TC-MRP2001-07' tests/git-actions.test.ts`，用例文件按 §5 的入口归属。 |
| ENV-UNIT | 同插件目录。记录 `node --version`、`git --version`、macOS、时区、候选 SHA、依赖锁文件与 Git/测试相关配置指纹；SDK `@getpaseo/client`、`@getpaseo/plugin` 均锁定 0.18.1。 | `npm run typecheck`、`npm test`。`tests/schema.test.ts`、`tests/client-icons.test.ts` 及前序套件为现有入口；新增 suite 文件名见 §5。 |
| ENV-CHROME | Playwright 驱动真实 Google Chrome。记录 Playwright 实际安装版本、Chrome `browser.version()`、Paseo CLI/daemon 版本、插件运行状态、实际 App URL 与静态资产摘要。先核验 0.18.1 宿主与 0.18.1 SDK 配对，再确认受控本地 provider 可正常建立会话并可观测收件与忙闲；连不上或资产/隔离身份不符时记阻塞。 | 待实现入口 `node tests/e2e/paseo-multi-repo.e2e.mjs --isolated --mrp2001`。计划加 `--case=TC-MRP2001-35 --viewport=390x844` 支持独立复跑，单例也跑统一 teardown。产物在插件 `tests/e2e/artifacts/mrp2001/<runId>/`，单测/集成报告在同插件 `tests/artifacts/mrp2001/<runId>/`。 |

现有 harness 的 `--isolated`、`probeFreeLoopbackPort`、`startIsolatedDaemon`、注册前隔离守卫、Chrome 启动和报告接线可复用。当前 `--isolated` 会隐式进入 MRW 流程，默认视口为 1440×900 且已有归档用例。实现 **MRP 独占分支**，`--mrp2001` 强制隔离且只装配 `tests/e2e/mrp2001-cases.mjs`，前序回归由该模块显式编排。隔离守卫直接挂在 MRP 模式上，避免沿用目前仅由 `RUN_MRW001` 控制的分支。MRP 分支复用启动/配对/取证守卫，跳过旧 runner 的归档与 worktree 删除路径，清理只对专属临时根进行。基线脚本的 `PASEO_E2E_PLAYWRIGHT_PATH`、`PASEO_E2E_CHROME_PATH` 可传真实安装位置；隔离模式锁定 `127.0.0.1`、动态端口、`PASEO_HOME` 与 CLI `--home` 均指向 manifest 的临时 home，关闭 relay，禁止继承已连接真实宿主的配对 URL。验证 daemon、插件进程与前端连接目标一致后才注册工作区。隔离启动先登记预计路径和端口，捕获 daemon 和插件进程的 PID、启动时间与所属 home，避免启动中途失败时跳过清理。 [现有 harness](../../../paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs)

E2E 按用例和视口顺序执行，100% 使用新夹具。实际连接、Git、RPC、SDK、Chrome 均保持实链路。Fix comments 用真实 daemon 启动的受控本地 provider 会话接收合成文本，provider 只回显带 `runId` 的确认并在需要时由测试屏障维持忙碌，不执行代码修改。以真实会话消息和宿主确认作为观察点，避免仅凭 toast 判定送达。页面用仓别名/路径限定行、按 role 与 accessible name 寻址。真实 Git 终态另外通过 CLI 查询。监听目标响应、订阅或状态变更后再断言，无固定延时。启动预算 45 s，单例普通动作 5 s、Git 等待按 03 的 15 s / Push 60 s 且单例总预算 150 s，清理预算 30 s。默认零自动重试，保留首次失败；人工复跑用新 `runId` 和相同 fixture seed。

## 3. DATA 构造、隔离与恢复

所有 DATA 使用同一版本 v1。每次运行用 `mkdtemp` 建立新临时根，`runId=时间戳-UUID`，每个 `TC/variant/viewport` 使用独占子目录或内存 namespace。Git 作者 `MRP QA <qa@example.invalid>`、提交日期 `2026-01-01T00:00:00Z`、`TZ=UTC`、`LC_ALL=C`、`core.autocrlf=false` 和 `diff.context=3` 固定，忽略系统 Git 配置并隔离全局配置，网络目的地限本地夹具/回环 daemon 和已核验的 App 资产。创建时逐项记录 `runId, caseId, dataId, seedVersion, realRoot, exactPathOrId, ownerProof, pid, port, cleanupState` 到运行证据目录；敏感值不进清单。重复 seed 仅复用 manifest 匹配且内容/状态验真的对象；同一用例变更过的夹具以新 namespace 重建。

| DATA ID | 构造与隔离 | 幂等与清理 |
| --- | --- | --- |
| `DATA-MRP2001-01` | 每个子目录独立 `git init -b main`；A/B/C 别名 `api/web/worker`。初始提交含 `foo.ts`、`keep.txt`；用例追加 `api changed\n`，创建 `new.txt` 内容 `new\n`。需要混合索引时先暂存 `index\n` 再写 `disk\n`。 | 核对初始 HEAD 和 porcelain 后才复用未使用 seed。停 Git 子进程后按 manifest 清理该测试目录。 |
| `DATA-MRP2001-02` | 在独占仓生成 40 行 `L01…L40`，第 6/36 行改为 `changed-06/36`，第 5/35 行置空作为上下文。CRLF 和末行无换行分别运行，末行变体修改第 40 行。另建含 NUL 的 `bin.dat`、独立命中行数和字节上限的文本 diff、纯 chmod、暂存的纯 rename（保留 old/new 路径）、`diff.noprefix=true`，以及写命中标志的本地 `diff.external`。 | 验证基准字节和原始 hunks，配置仅写本用例仓。记录并结束子进程，再清理对应配置、脚本和仓。 |
| `DATA-MRP2001-03` | 仅在临时根内设工作树外 `outside.txt`（内容 `sentinel\n`）及兄弟目录。工作树内造 `link.txt` 指向哨兵、`link-dir` 指向兄弟目录。另独立夹具用独占创建写入 `.git/index.lock`，内容为本次 runId。 | 锁仅由创建者持 inode/内容证明释放。链接以 `lstat` 校验、删除链接自身，哨兵指纹复核后再清理归属本轮的父目录。 |
| `DATA-MRP2001-04` | `git init --bare` 加 A 工作仓和推进远端用第二克隆。基准推至 `origin/main`，第二克隆提交 `remote ahead` 后推送制造分叉。按 TC-08 构造 Amend 状态；B 仓使用独占 `core.hooksPath`，`pre-commit` 输出 `qa hook rejected` 并退出 1。 | 核验三方 ref 与 hook 指纹；重试时只移除本轮 hook 或在夹具内同步分支。停止 Git 后清理这个用例的克隆、bare、hook。 |
| `DATA-MRP2001-05` | A 仓创建 `develop`（与 `main` 指向不同提交）和 `refs/remotes/origin/review-base`；`no-such-branch` 缺失，`qa-tag` 是仅 tag 的对照，另记录有效裸 SHA 及同名 tag 和 branch 指向不同提交的对照。为 A/B 构造 `workspace.metadata.multiRepo` 及临时 `.multi-repo.json`，读写故障由本轮独占镜像路径制造。 | 双读两份元数据与 ID 校验；故障撤销后重试并核对两侧相同。最后关闭订阅并清理该临时镜像及仓。 |
| `DATA-MRP2001-06` | 旧 v1 JSON 使用现有 store 的合法折叠、Diff 视图与单仓字段，省略新字段；A/B 两个工作区各建记录，正文用 `'x'.repeat(n)`，数量用 199/200/201 条唯一 ID。会话快照用 A 旧 idle、A 新 running、B Worker、聚合 Lead、closed 与 archived，UTC 依序相差 1 s。 | 每例重建 store 与 SDK 调用记录，注册清理后再替换 global/module 接缝；finally 恢复原值并清空测试内存。 |
| `DATA-MRP2001-07` | 每个 E2E `TC × viewport` 用 01/02/04/05 生成所需仓，在专属 home 创建工作区、项目和会话；宽屏 1280×800，窄屏 390×844 使用独立触摸 context（`hasTouch:true`，断言实际 CSS 视口）。断言面板实测宽度分处 680 px 两侧，必要时通过折叠宿主侧栏取得宽屏面板。每次生成独立临时 Chrome profile；本地会话用正文 `QA-<runId>-<caseId>` 且无真实资料。 | 保存 PID/端口、实际 home、子路径、返回 ID 与会话 transcript 的脱敏摘要。依下图关停，用原始 manifest 精确判断归属。 |
| `DATA-MRP2001-08` | 已阅夹具用 01 的文本为基底，按 TC-13 生成 7 个状态变体，另建 symlink、chmod 及大小为 `10*1024*1024-1`、`10*1024*1024`、`10*1024*1024+1` 的 3 个常规文件。每个常规文件以等长不同字节改写，并用 `utimes` 恢复同一固定 UTC mtime，独立流式 SHA-256 作为内容对照。 | 实测改写前后 `stat.size`、`stat.mtimeMs` 相等且内容散列不同，核对 Git 初态。恢复阶段按 TC-14 保留兄弟 key，关闭文件流和订阅后精确清理仓及镜像。 |

```mermaid
flowchart LR
  P["预检候选版本、回环地址、临时根"] --> S["专属 runId seed 并即时写 manifest"]
  S --> X["运行 TC 并采集脱敏证据"]
  S -->|部分成功或中断| F["finally"]
  X --> F
  F --> C["关闭 trace、context、Chrome 与本轮 provider"]
  C --> D["停专属 daemon 与子进程、验证 PID 退出和端口可重绑"]
  D --> R["验证归属后删除专属临时 home、profile、夹具根"]
  R --> Z{"路径已消失且真实宿主只读摘要核验通过"}
  Z -->|是| E["留存报告和清理凭证"]
  Z -->|否| B["保留检查点，按原 manifest 续清理"]
  B --> F
```

所有清理均由 fixture 的 `after` 或 runner 外层 `finally` 负责（包括启动部分成功、断言失败和收到可捕获的中断）。仅允许 manifest 精确登记且对 `realpath` / 父路径归属验证通过的本轮资源，保护仓根、任意宿主工作区与真实 `~/.paseo`。禁止调用 workspace archive、`git worktree remove`、`git clean` 或 `git reset --hard`。隔离路径或 PID 归属不能证明、端口无法释放、真实 home 对照受外部并发影响时保留证据并标记失败/阻塞，执行 QA 依原 manifest 从最后检查点恢复。专属根删除后保留已脱敏报告，默认保留 7 天。

## 4. MOCK 合同

以下替身均为 v1，隔离在各 TC 子进程或测试实例。未匹配调用失败并报告调用签名，拒绝默默转至宿主。Browser E2E 沿真实 SDK/RPC，受控 provider 仅为本地会话执行环境。公网认证、真实旧版宿主拒绝文案和生产网络故障超出本方案观察范围。

| MOCK ID / TC | 挂载、精确匹配与行为 | 命中与恢复 / 真实对照 |
| --- | --- | --- |
| `MOCK-MRP2001-01` / 12–15 | 复用 `ProvisionerPaseoApi`，仅接收本轮 manifest 的 workspaceId。`get/list` 返回深拷贝；`setMetadata` 拒绝越界 key，记录每个版本且按需持屏障。镜像失败用真实临时路径改成不可写目标，补偿失败时仅第二次命中 `setMetadata` 抛错。 | 变更每次 1 写、幂等分支 0 写、两并发成功共 2 写、单次镜像失败 1 写 + 1 补偿尝试；权限拒绝 0 写。断言读取发生在锁内。finally 释放屏障、恢复测试路径并销毁实例；37/38 对照真实 daemon 双写。 |
| `MOCK-MRP2001-02` / 16 | 用 `watchFs` 控制首轮刷新，以 deferred 屏障在其采到旧元数据后保持 `inFlight`。更新元数据夹具并触发两次 `notifyWorkspace`。订阅回调只被动记录实际 watcher 发出的 `WorkspaceSummary`。 | 两订阅各收 1 次含新 `metaFingerprint` 的加急重跑事件，无额外 350 ms 防抖，另工作区及取消订阅后均 0 次。释放屏障并核对句柄收回。T4 先验证首轮阻塞接缝，TC-40 对照真实 Chrome/daemon。 |
| `MOCK-MRP2001-03` / 23–26 | 按 SDK 0.18.1 签名替换 `paseo.agents.ref(id).send` 与 `paseo.workspaces.ref(ws).agents.create({ ...options, prompt })`。用 `PaseoWorkspaceAgentCreateOptions` 校验实际字段，用 `PaseoAgentHandle` 形状返回 `handle.id`，拒绝顶层 create、`initialPrompt`、外层 `cwd`/`workspaceId`。按 Worker/Lead 分别校验构造器输出，捕获最终 `prompt`。可替换最新 agents 列表、延迟 resolve 或按例拒绝。 | 取消/状态冲突 0 次，正常直发/显式模式/新建各恰 1 次。确认 `sentToAgentId` 来自目标 id 或返回的 `handle.id`，部分失败只重试 B。`queue`、隐式 `interrupt`、提前 `sent` 各 0 次。等待 deferred 后销毁 SDK 与快照。TC-39 对照真实 0.18.1，旧宿主仅验证消费方降级。 |
| `MOCK-MRP2001-04` / 20–22 | 安装内存 `window.localStorage`，精确匹配 `paseo-multi-repo.ui-state.v1`。初始化返回旧/损坏 JSON。保留 `client/web.ts` 中真实 `writeLocalJson` 实现，配额例仅在底层目标键下一次 `setItem` 抛 `DOMException('quota','QuotaExceededError')`。 | 初始化读取目标键恰 1 次（不计明确重载）。观察真实入口返回 `false` 时有 1 次失败写及 0 次后台重试，下一次有效变更返回 `true` 且成功写 1 次。finally 还原 descriptor 并销毁 store 与存储对象，TC-39 用真浏览器 localStorage 对照持久化。 |
| `MOCK-MRP2001-05` / 17–19 | 测试进程私有 PATH 中的 Git 委托脚本，仅拦本轮 cwd 的目标 argv。超时例为不退出的子进程；Amend 探测例让预定探测退出 128；脱敏例 Git 退出 1，stderr 仅用合成 token：URL user/password、token-only URL、`Authorization: Bearer qa-auth-secret` 与 `Authorization: Basic qa-basic-secret`。其余委托真实 Git。 | 每个故障点 1 次命中、0 次自动重放。校验超时子进程退出、退出码分类和多个出口脱敏，并保留无敏感信息的失败原因。finally 还原进程环境、结束进程、清理临时脚本；09/10/11 的 bare/hook 提供真实对照。 |
| `MOCK-MRP2001-06` / 28 | 测试侧 QueryClient/SDK adapter 用准确的 host/workspace/repo key 记录 cache 更新；旧 Server 对四个新 RPC 每次显式调用仅抛一次 RPC not found。 | 每动作只命中 03 §4.7 对应缓存集合，未列兄弟仓 0 次；旧 Server 单动作 1 次错误、0 自动重试。finally 清客户端缓存并恢复 SDK 引用；37/38/40 对照真链路。 |

## 5. 用例矩阵（输入、操作与独立判据）

每行继承 §2 的环境/命令和 §3–4 的 seed、恢复、证据规范。DATA、MOCK 列中的数字均为两位后缀。表中 Git 写入前记 `HEAD`、`git write-tree` 输出（在无冲突索引中）/索引条目、porcelain 和目标字节；失败以发起动作前的快照断言零误写。每条矩阵行按照 EVID 规则保留独立结果。

### 5.1 Server：真实 Git 与宿主接缝

规划入口：01–11/17–19 用 `tests/git-actions.test.ts`，12–15 用 `tests/provisioner.test.ts`（可复用 Git 夹具），16 用 `tests/git-watcher.test.ts`。未列 MOCK 的用例使用独占真实 Git。直接 RPC 负例走协议 schema 与处理入口，浏览器例复核 daemon 传输。

| TC / 优先级 | DATA / MOCK | 前置、动作及期望 |
| --- | --- | --- |
| `TC-MRP2001-01` P0 | 01 | 对 `foo.ts` 和 `new.txt` 分别 `stageFile`，验证 porcelain 从工作树 M/?? 到索引 M/A，重复 Stage 幂等；`unstageFile` 两者还原分组、文件字节不变。补已追踪删除及 unborn 先 Stage 再 Unstage，验证只删索引条目而保留未跟踪文件。 |
| `TC-MRP2001-02` P0 | 02 | 对普通文本、空行上下文、CRLF、无尾换行及自定义 diff 配置各自用 `getFileDiff` 返回的 hash 操作 Hunk 0 或末行变体。Stage 仅将目标变化写进 index，Unstage 仅撤出目标索引变化，Discard 仅逆作 unstaged 目标；逐一比较 index blob、工作树 Buffer 与未选 hunk。包含两个不同起止行数的 hunks，且 `diff.external` 命中 0 次。 |
| `TC-MRP2001-03` P0 | 02 | 按 staged/unstaged 分别取得 `expectedDiffHash`，再经测试 CLI 或文件写入改变对应快照。旧 hash 调三类 Hunk 写均 `HUNK_STALE`；正确 hash + `hunkIndex=99` 同样拒绝。确认 Git 状态以外部编辑后的基线为准，重读新 Diff 并用新 hash 重试成功。 |
| `TC-MRP2001-04` P0 | 02 | 独立提交五组请求。① 暂存纯 rename，在夹具仓设置 `status.renames=false`，确认不带覆盖参数的 `status` 报新增与删除。对新路径请求 `unstageHunk`，确认服务端显式传入 `-c status.renames=true`，从完整 `status` 正确识别纯 rename 的 old/new 路径，并以双路径 cached diff 确认无内容 Hunk（另记录单路径 diff 的 `@@` 假象）。② 纯 chmod，无内容 Hunk。③ 内容行数超过 `maxLines=1500`、原始 diff ≤512 KiB。④ 原始 diff >512 KiB、内容行数在上限内。前四组均用越界 `hunkIndex` 验证资格判断优先，返回 `BINARY_OR_TRUNCATED`。⑤ 对完整可见且有 Hunk 的文本使用正确 hash 与 `hunkIndex=hunks.length`，返回 `HUNK_STALE`。含 NUL 的二进制也返回 `BINARY_OR_TRUNCATED`。所有拒绝组 `git apply`（含 `--check`）调用为 0，HEAD、索引、工作树和已阅数据零写入。另验证边界内文本及相应文件级 Stage/Unstage 可用。 |
| `TC-MRP2001-05` P0 | 01/03 | 对同时 staged+unstaged 的 `foo.ts` 调 `discardFile`，工作树等于索引且原 staged 保留。`new.txt` 正常删除，伪造 `isUntracked` 不影响服务端分类。另对含已跟踪子项及未暂存改动的目录调用 `discardFile`，返回 `INVALID_PATH` 且目录、索引和子项原样。对 `file*.ts`、`file?.ts`、`file[ab].ts` 各建可被旧 pathspec 误命中的兄弟文件；分别确认 `discardFile` 只还原字面目标，兄弟文件及索引保持原值。Untracked `link.txt` 指向工作树外哨兵时允许 Discard，`lstat` 仅该链接消失，兄弟文件及外部哨兵内容和 inode 保持原值。 |
| `TC-MRP2001-06` P0 | 01/03 | 向文件/Hunk 写与已阅入口提交 `../outside.txt`、绝对路径、NUL、`link-dir/outside.txt` 越界祖先路径及不属于该工作区的 repoId、未知 workspaceId。验证 schema/业务拒绝，无 Git 写且哨兵/索引/镜像原样。批量入口混入外仓时在第一仓写入前拒绝。另对已跟踪目录走 `stageFile`/`unstageFile`，返回 `INVALID_PATH` 且所有子项零写。另用独立夹具令索引跟踪 `entry/child`，移走工作树中的 `entry` 目录并在原处建普通文件 `entry`，确认 porcelain 同时报 `D entry/child` 与 `?? entry`。对 `entry` 执行单文件 `stageFile`，因索引祖先/后代路径冲突返回 `INVALID_PATH`，前后索引字节及条目完全一致。复用 TC-05 含 `*`/`?`/`[` 的字面夹具，逐一检查 Stage/Unstage 只变更目标索引条目，工作树和兄弟条目原样。对外指叶子链接 Stage/Unstage 时只变更链接索引条目，对有改动链接标已阅时仅用链接文本计算摘要，兄弟文件和哨兵内容/inode 原样。 |
| `TC-MRP2001-07` P0 | 01/03 | 同一 `repoRoot` 两调用用可控屏障同时放行，验证两份真实修改都按入锁次序写完且同仓任务体从未重叠；另仓能独立推进。外部 fixture 持 `.git/index.lock` 时返回 `GIT_LOCKED`，锁 inode、内容原样；创建者释锁后重试成功，验证失败后队列继续运行。 |
| `TC-MRP2001-08` P0 | 04 | 逐个采集快照及直调 Amend。8 组期望：unborn 否，纯本地已有首提交 是，有 upstream 已推 否/未推且未被任何远端跟踪分支包含 是，无 upstream 指向已推 base 否/有未推本地新提交 是，detached 已推与未推均 否。允许时检查消息与内容变更、提交计数不增。另建本地 bare `backup` 并 fetch，证明相对 `origin/main` ahead=1 且 `backup/review` 包含 HEAD。快照须为 `canAmend=false` 且缺 `lastCommitMessage`，直调返回 `AMEND_FORBIDDEN`。禁止组不调用 `git commit --amend`，HEAD/refs/索引不动。另验状态加载后才推送的旧 UI 仍由服务端拒绝。 |
| `TC-MRP2001-09` P0 | 04 | 用两个本地 bare（`origin`/`backup`）、第二克隆及旁支构建对照，对两侧 `for-each-ref` 取前后快照。无特殊配置、无 upstream 且仅配置 `origin` 时首次显式 Push 建跟踪成功，随后正常快进仅更新目标 ref，bare 目标等于 HEAD、未推为 0。启用 `push.followTags=true`，在本地新提交上创建可从待推 HEAD 到达且目的仓尚无的 annotated tag `t`。普通快进的 argv 须显式带 `--no-follow-tags`，比对目的仓全部 refs，确认仅 `refs/heads/<targetBranch>` 更新且未新增 `refs/tags/t`。另以独立快进夹具给目标 remote 配置两个不同且有效的 `remote.<r>.pushurl`，分别指向两个本地 bare，确保两侧均能快进。请求须在执行 `git push` 前返回 `PUSH_CONFIG_UNSUPPORTED`，两目的仓全部 refs 与请求前一致。将 `origin` 目标造成分叉，再分别配置 `remote.pushDefault=backup`、自定义推送 refspec（Git 键 `remote.origin.push`，包含强制旁支映射）及两者组合。显式 Push 仍只尝试 `origin` 的目标分支并返回 `PUSH_REJECTED`，分叉目标、旁支、`backup` 全部 refs 与本地 HEAD 原样。目标 remote 配置 `remote.<r>.mirror=true` 时无需启动 Push 即返回 `PUSH_CONFIG_UNSUPPORTED`，两侧 refs 原样。argv 必须有明确 remote 和单一 `refs/heads/<curBranch>:refs/heads/<targetBranch>`，禁止 `--force`、`--force-with-lease`、`-f`、`--mirror`、`--all` 和前导 `+`。无 remote 返回 `NO_UPSTREAM`，detached HEAD 或只有非 `origin` 且无显式目标返回 `PUSH_CONFIG_UNSUPPORTED`。 |
| `TC-MRP2001-10` P0 | 01/04 | `commit(push=true)` 覆盖成功、Commit 失败和 Commit 成功/Push 被拒。空白、16385 字符或无暂存拒绝；短消息 `QA: stage & review\nbody (A)`（含真实换行）及 16384 字符边界应经 stdin 原样提交（按 Git 正常消息清理规则比对）。成功只提交 staged，留未暂存变化。若 Commit 失败则 0 次 Push；若 Push 失败，断言 `commit.ok/sha` 与 `push.ok/code` 分步返回、bare ref 保持。同步隔离远端后仅独立 Push，提交次数不增。 |
| `TC-MRP2001-11` P0 | 01/04 | `batchCommit(repoIds=[A,B,A,C])`，B 装失败 hook。结果按去重后顺序 A 成功/B 失败/C 继续成功，2/1 计数、无回滚/无 push。B hook 解除后只传 B 重试，A/C SHA 不变。另测 0/51 个 ID 被拒、无暂存仓返回独立失败。 |
| `TC-MRP2001-12` P0 | 05 / 01 | `setBaseBranch` 选 `develop` 与 `origin/review-base`，核对 metadata/mirror 双写，重复同值返回 `changed:false` 且 0 次写。构造同名 `refs/heads/<name>` 与 `refs/tags/<name>` 指向不同提交，确保两条 Commit 范围的 SHA 序列不同。设 Base 为 `<name>` 后，从真实 `getRepoChanges` 读取 Commits，比较 `git log refs/heads/<name>..HEAD` 的提交 SHA 序列并排除 tag 对照结果。缺失分支、仅 tag、裸 SHA 均带 `[BRANCH_NOT_FOUND]` 拒绝，两份元数据、现有 Commits 不动。再将仅 tag/裸 SHA 分别植入独立旧元数据夹具，确认读取回退无 Base，未将 tag/SHA 用作范围。各组当前分支、HEAD、索引与工作树原样，argv 无 checkout/rebase/merge。 |
| `TC-MRP2001-13` P1 | 08 / 01 | 按 02 EVID-03 复测 7 项：unborn/普通 tracked 的 Stage/Unstage 同 hash、unborn/普通 tracked 改内容变 hash、600 KiB NUL 二进制 Stage/Unstage 同 hash、已删路径 Stage/Unstage 同 hash、rename 新路径 Unstage 前后同 hash。另测普通 Untracked、叶子链接只改目标文件内容时 hash 相同/改链接文本时 hash 变化、chmod 变 hash。用独立流式 SHA-256 对照所有常规文件原始字节，按 03 §4.6 验证 16 位组合摘要以及标记与 `getRepoChanges.worktreeHashes` 同源。对 DATA-08 的三种尺寸分别标记已阅，验证 Stage/Unstage 保持内容和已阅。再做同尺寸、同 mtime 的内容改写，各组 `worktreeHash` 必须变化且原已阅变 stale，包含 >10 MiB 组，允许漏报数为 0。 |
| `TC-MRP2001-14` P1 | 01/05/08 / 01 | 已阅记录双写且重载能读，重复设置与取消幂等，历史/无改动文件返回 `FILE_NOT_CHANGED`。分别用单仓/批量 Commit、文件/Hunk Discard 清空最后改动并回收对应 key。目标文件仍有 staged/unstaged 或兄弟仓仍有改动时保留其 key。注入 `pruneRepoReviewedHashes` 镜像写失败，断言仅有脱敏告警，Git 成功保留且补偿后旧 key 仍可观察。撤销故障后刷新面板，已无改动的文件不再显示。再对同仓另一条有效改动执行一次成功 `discardFile`，经正常写后入口重触发 `pruneRepoReviewedHashes`，断言两份元数据清除残余 key、兄弟仓 key 保留且提交/丢弃结果无需重做。 |
| `TC-MRP2001-15` P0 | 05 / 01 | 同工作区并发 `setFileReviewed(A)` 与 `setBaseBranch(B)`，通过第一次 metadata write 的屏障验证第二调用尚未进入写段，释放后两项都持久化且两份完全一致；再测两个不同 key 的已阅并发及和回收并发。镜像写失败恢复旧 metadata；补偿也失败时有明确结构化错误，客户端重开读取可用快照而无“成功”回显，故障撤销后可显式重试。 |
| `TC-MRP2001-16` P1 | 01/05 / 02 | 先订阅并收旧快照，再在保留旧快照的首轮刷新处持住 `inFlight`。保持仓集合与 Git fingerprint 不变，分别更新已阅或切换 Base，调用 `notifyWorkspace` 两次后释放屏障。用调度记录确认首轮结束后在 `finally` 经 `urgentRerun` 立即重扫并由实际订阅回调收到含新 `metaFingerprint` 的 `WorkspaceSummary`，对照 03 §4.7 算法及最新元数据，且每个目标订阅只收 1 次该新值。服务端以同一单调时钟记录空闲 `notifyWorkspace` 至实际推送、在途屏障释放至实际推送，两者各 `<300ms` 且无额外 350 ms 防抖。另工作区 0 事件，退订后 0 残留。 |

### 5.2 客户端与契约：单测、静态检查及回归

规划入口：17–19 `tests/git-actions.test.ts`，20–22 `tests/ui-store.test.ts`，23–26 新增 `tests/review-comments-model.test.ts`，27 `tests/schema.test.ts`，28 计划新增 `tests/changes-write-cache.test.ts`，29 `tests/client-icons.test.ts` 与同套 TypeScript AST 静态审计，30 原有全量入口。

| TC / 优先级 | DATA / MOCK | 前置、动作及期望 |
| --- | --- | --- |
| `TC-MRP2001-17` P0 | 02 / 05 | 对 `runGitWithStdin` 的 Buffer stdin 用含 CRLF/无尾换行的小样本校验原字节。模拟有效 hash 但 `apply --check` 失败时正式 apply 0 次，返回 `HUNK_STALE`。注入短测试超时预算覆盖 `GIT_TIMEOUT`、一次拒绝、子进程和锁释放；真实点位默认预算以实参检查 15 s/60 s。 |
| `TC-MRP2001-18` P0 | 04 / 05 | 在本可 Amend 状态令 HEAD、上游比较、远端包含探测分别异常；每个注入命中 1 次，`canAmend=false`、无 `lastCommitMessage`、真实 `git commit --amend` 0 次，HEAD 保持。区分无 upstream 的正常退出与探测故障。 |
| `TC-MRP2001-19` P0 | 04 / 05 | 将同一合成 stderr 送进常规 Git 错误、stdin executor、Push/分步 Push 和批量结果；检测嵌套字段、结构化异常、daemon 日志及消费方错误展示入参。原 token/Authorization 凭据命中 0 次，失败分类与可用原因仍在。Bearer/Basic 的完整值遮盖见 QA-03。 |
| `TC-MRP2001-20` P1 | 06 / 04 | 读取旧 v1 快照，原折叠/视图/单仓偏好一致，新字段 `{}`；非对象字段、非法记录与旧偏好同时出现时只剔非法记录。保存 A/B 草稿，重新创建 store 恢复本工作区；编辑/删除/重新打开/清空 sent 只影响目标项，待发计数一致。 |
| `TC-MRP2001-21` P1 | 06 / 04 | 纯空白拒绝，4000 字符保存。4001 字符的前台新增、编辑均拒绝保存并提示超限，保留编辑器中完整 4001 字符及原持久稿。用带唯一尾字符的 4001 字符历史正文重载，断言同一 ID 的记录及其余字段保留，正文精确等于原 `body.slice(0, 4000)`。199→200 接受，200→201 拒绝并提示清理已发，B 工作区仍可新增。 |
| `TC-MRP2001-22` P1 | 06 / 04 | 从 store 编辑动作进入真实 `client/web.ts` 的 `writeLocalJson`。仅让底层目标键的 `localStorage.setItem` 抛一次 `QuotaExceededError`，观察真实 `writeLocalJson` 返回 `false`、当前草稿保留在内存、`storageDegraded=true` 及面板提示可见，无未捕获异常和后台重试。用独立存储快照重载证明此时持久层仍是上次成功状态。恢复底层后在原 store 下一次有效编辑，观察 `writeLocalJson` 返回 `true`、`storageDegraded=false`、横幅消失，重新加载恢复最新稿件。 |
| `TC-MRP2001-23` P0 | 06 / 03 | 验证默认路由优先 A 最近会话（更新的 running 优先于更旧 idle，二者均可改选），B 无专属则选最近 Lead。分别构造全无会话及仅有兄弟 Worker 两组，目标仓均默认 `create-repo-session`，兄弟 Worker 零投递。过滤 closed/archived。 |
| `TC-MRP2001-24` P0 | 06 / 03 | Unified/Split 分别抽样新增和删除行，校验 old/new、文件边界前后最多三行，Prompt 每仓只含该仓所选 draft。取消 0 调用。idle `send(prompt)`，忙碌显式 steer/interrupt 各 1 次，全程 queue 0。新建经 `paseo.workspaces.ref(ws).agents.create({ ...options, prompt })`，返回 `PaseoAgentHandle`，用与夹具目标键不同的 `handle.id` 核对 `sentToAgentId`，`initialPrompt`/顶层 create/外层 `cwd` 或 `workspaceId` 调用均为 0。Worker 比对 `buildRepoSessionCreateOptions` 的 `config/title/metadata/labels`，核对 `multiRepoWorkspaceId`、`multiRepoRepoId`、`multiRepoRepoAlias`、`multiRepoWorktreePath`、`multiRepoRole:"service-worker"` 及子仓标签；Lead 仅传根构造器的 `config/title` 和 `prompt`，无子仓 metadata/labels。分别在批注正文及代码上下文植入各自的合成 URL 凭据、Authorization Bearer/Basic 值与独立令牌，在 `send`、两类 `create` 的实际参数及弹窗最终预览检查明文零命中。按 03 §4.8 精确断言认证值和令牌为 `[REDACTED]`，URL 凭据为 `://***@`。核对文件、行号、绝对路径/分支、普通批注意见与正常上下文完整，预览和实际投递 Prompt 逐字相同。 |
| `TC-MRP2001-25` P0 | 06 / 03 | 开弹窗时 idle，确认前分别切 running/initializing/有后台工作/closed/消失。确认瞬间重读快照并阻断该仓，保留 draft，前三者显示三选一且首次推荐 steer，其余提示换目标。用户明确选 steer 后模拟旧宿主抛错，保 draft、改推新建/interrupt，0 自动调用；再次明确选新建/interrupt 才发。 |
| `TC-MRP2001-26` P0 | 06 / 03 | A 投递成功，B send 超时或 create 拒绝。仅 A 标 sent，B 保 draft；超时提示核对记录，不能断定没投递。屏障中双击确认仅触发每仓 1 次；显式重试只调用 B 一次。确保失败 toast、日志无合成凭据/整段代码，全部调用无 queue。 |
| `TC-MRP2001-27` P1 | 01/05 | 对照候选基线的 `multiRepoContracts` 原 10 个键、传输名与构造种类，四个新 RPC 独立导出且实际注册。核验四新 RPC 输入边界、结构化分步输出、batch 去重计数、Base/已阅镜像返回、`RepoChangesItemSchema` 的 6 个可选字段及 `WorkspaceSummarySchema` 可选 `metaFingerprint`，覆盖缺省、合法与类型错误。相同包运行时可处理旧响应与新版响应，shared 无 Node/React/Client/Server 越界导入。 |
| `TC-MRP2001-28` P1 | 01/05 / 06 | 按 03 §4.7 逐动作验证目标 cache key，额外校验 Commit 成功而 Push 失败仍刷新提交状态、HUNK_STALE 自动刷新目标 Diff、batch 仅成功仓刷新、兄弟仓未重抓。旧 Server 返回缺省字段时用 `canAmend=false`/`worktreeHashes={}`，新 RPC 缺失时提示重载且 UI 不崩。旧 Client 读新快照、v1 镜像与 store 时仍可使用一期字段和原偏好。 |
| `TC-MRP2001-29` P1 | 源码候选 | 跑图标白名单并确认新增 Minus/Undo2/GitCommitHorizontal/Upload/Eye/MessageSquarePlus/MessageSquareText/Send/Check 在宿主导出与代码白名单一致。对 `client/` 除 `web.ts` 外做 AST 核查，小写 HTML JSX、DOM 全局/调用、DOM 类型与绕过 JSX 的 createElement 字符串违规数为 0。新组件颜色来自 `theme.colors.*`，核查 RN 组件与 accessibilityLabel。 |
| `TC-MRP2001-30` P1 | 候选版本 | 执行 `npm run typecheck` 与 `npm test`，记录完整日志和退出码，另用 Node TAP 输出归档逐用例结果。用候选对比保有 Phase 1、MSG-001、MRW-001 套件的基线测试名，原有用例全部保留并通过，类型错误 0；忽略或跳过原用例不得计为通过。 |

### 5.3 双视口真实 Chrome E2E

31–41 每条在 1280×800 和 390×844 独立跑。以真实三仓 cwd 为准，Chrome 前台交互后立即验证可见反馈与对应的 Git、元数据或会话终态。42 是共用 runner 控制面，正常与异常清理各至少一轮，异常选窄屏。用例中“发送成功”由实际会话回执、目标 ID 与本地批注状态共同确认。

| TC / 优先级 | DATA | 操作、观察点及恢复 |
| --- | --- | --- |
| `TC-MRP2001-31` P0 | 07+01 | 用实际 Changes UI 对 A 的 tracked/untracked 点 Stage、Unstage，等待分组与新 Diff；同时核实真实 porcelain 与未改字节。以同进程受控 pending 响应窗口验证发起后按钮禁用，连续点击不多出写 RPC。 |
| `TC-MRP2001-32` P0 | 07+02 | 打开两 Hunk Diff，Hunk 0 Stage → 从 staged Diff Unstage，检查其他 Hunk。通过真实 RPC transport 的测试侧请求屏障先持住本次 Hunk 请求，再从外部 fixture 编辑文件，随后原样放行请求；观察拒绝/自动刷新与实际索引不变。二进制/截断 Diff 无可用 Hunk 写入口。 |
| `TC-MRP2001-33` P0 | 07+01/02/03 | Hunk、tracked 文件、Untracked 三类逐一测试 Discard 二次确认。弹窗列出仓/路径/动作，Untracked 明示永久删除，初焦点在取消。先取消且工作树/索引不变，再确认且仅目标变更消失。用可访问树确认没有整仓 Discard。 |
| `TC-MRP2001-34` P0 | 07+04 | 已推 HEAD 时 Amend 禁用并有理由；空消息禁提交。有 staged 的正常 Commit 执行后显示 SHA、输入清空且 unstaged 保留；随后启用 Amend，改提交说明与 staged 内容，比对 SHA 变/提交数不增与真实 Git 内容。 |
| `TC-MRP2001-35` P0 | 07+04 | 分开构造快进与分叉。点击 Commit & Push 验证前者两步成功、未推归零，后者“Commit 已成功/Push 失败”、SHA 可查、清空输入、远端不动；隔离夹具先同步，再点独立 Push，仅新增 push 调用，无新 Commit。复核日志和 UI 无合成凭据。 |
| `TC-MRP2001-36` P0 | 07+01/04 | 批量提交对话框只列出有 staged 的仓，未选或消息空禁用。A/B 均选，B hook 失败，摘要各有结果，B 保持选中及消息；撤掉 B hook 后点“重试失败仓”，A 的 SHA 原样，B 提交成功。批量动作只 Commit，随后通过各仓独立 Push 验证本地 bare 结果。 |
| `TC-MRP2001-37` P1 | 07+05 | 由 Base 胶囊选 develop，检查新 Commits、未推计数口径与两份元数据；当前分支/HEAD/工作区不变。分支列表展开后外部删除待选 ref，再选择，期待明确错误且原 Base 保留。 |
| `TC-MRP2001-38` P1 | 07+01/08 | 标记 `foo.ts` 已阅并刷新，确认已阅勾选与两份持久化值一致；Stage/Unstage 后仍已阅。外部追加字节，等待订阅+界面标“已变更”，重标更新。分别在 Commit/Discard 完全清掉改动后确认对应 key 回收，兄弟仓记录保留。 |
| `TC-MRP2001-39` P0 | 07+06 | Unified/Split 对 old/new 行新增批注，刷新、编辑/删除并核对计数与上下文。A Worker/B 走既有 Lead，确认弹窗展示数量与目标，取消时会话记录零变化。另验证 idle 及显式 steer/interrupt 分别真实送达。独立选择 `create-repo-session` 与 `create-workspace-session`，从真实 SDK 返回和工作区列表对照新 id。Worker 必须归入目标子仓，带 `service-worker`、子仓 metadata 和标签；Lead 必须归入聚合根，无 `service-worker` 及子仓 metadata/标签。两例分别从实际会话 transcript 核对首条合成消息完整匹配确认预览（含仓绝对路径、分支、文件及行号），对应批注 `sentToAgentId` 等于新会话 id，兄弟会话无投递。宿主不支持 steer 的降级及确认瞬间竞态由 TC-25 覆盖。 |
| `TC-MRP2001-40` P1 | 07+01/02/05/08 | 两个 Chrome context A/B 订阅同一真实三仓工作区并预热元数据缓存，记录基线 `metaFingerprint`。A 分别 Stage/Unstage/Discard、标记已阅、取消已阅、切换 Base，每动作每视口 5 次独立样本。后三组仓 ID 集合、Git 工作树状态及 Git fingerprint 保持原样。B 全程无本地操作，必须收到对应的新 `metaFingerprint` 事件，观察 `MULTI_REPO_WORKSPACES_QUERY_KEY` 失效及实际元数据重读，随后显示新已阅或 Base 值。另在每个视口从独立的冷启动夹具让 B 以空 `summary` 缓存启动（`prevMetaFingerprintRef.current === undefined`），预置过期元数据，让有效订阅事件 `F0` 先于 `summary` 查询回填。B 收到 `F0` 时建立指纹基线，断言 `MULTI_REPO_WORKSPACES_QUERY_KEY` 立即失效，实际重读元数据并同步显示。随后 A 标记已阅，触发指纹不同于 `F0` 的第二次真实事件 `F1`，仓 ID 集合和 Git fingerprint 均不变。确认 B 全程无本地操作，在收到 `F1` 后再次失效同一查询键、重读元数据并显示新已阅状态。分别计时：服务端 `notifyWorkspace`（在途组从屏障释放）至实际推送 `<300ms`，A 在同一单调时钟下从匹配 RPC 返回至新画面 `<=300ms`，B 从收到匹配事件至新画面另行记录并断言自动更新。以被动 transport/测试侧缓存观察器与 MutationObserver 或 RAF 取样，记录 min/median/max 及采样方法。A 若乐观更新先于响应，核验返回后新值保持并记 0 ms。验证 Phase 1 旧文案在空选与选中均无，宽屏双栏与窄屏抽屉可操作。窄屏逐类测文件/Hunk、已阅、批注、提交区及主要确认按钮可用热区宽高各 ≥44 CSS px。若用 hitSlop，实测热区边缘及相邻触控。 |
| `TC-MRP2001-41` P1 | 07 | 在同一隔离机制新建单仓对照与多仓，实测 Changes 只读视图、历史 Commit/Diff、侧栏切换、MSG-001 归组/子仓创建与 MRW-001 创建/挂载/分支选择。逐项确认前序受影响入口（复用不涉及归档的现有断言），真实宿主无写入。 |
| `TC-MRP2001-42` P0 | 07 | 分别在正常结束、daemon 已开但 seed 部分完成、Chrome 断言失败和可捕获中断注入 runner 控制流故障。核实 finally 中已创建的 context/trace/浏览器/临时 daemon/子进程均关闭，PID 已退出且端口重绑探测成功，home/profile/fixture 路径消失，真实 home 的登记对照无污染，保留原失败与清理判据。 |

## 6. 独立可测性评审（01 / 03）和 Gate 4

13 项 AC 均有可观察入口及试验判据。下表保留 v1.0 可测性首审问题及 v1.1 处置。QA-01 至 QA-06 的文档契约已统一，运行验证见 §7。QA-07 的接缝实证排入实施工单 T4。

| 评审项 | 来源与发现 | 判据、责任人及影响 |
| --- | --- | --- |
| QA-01 · 公共历史 | v1.0 首审：当前 upstream ahead 与另一远端分支包含 HEAD 可同时成立，旧规则冲突。 | **已由 01 v1.2 / 03 v1.2 关闭。** 任意远端跟踪分支包含 HEAD 即拒绝 Amend，TC-08 固定 `backup/review` 向量，TC-18 验探测失败时保守拒绝。 |
| QA-02 · Base 只允许分支 | v1.0 首审：裸 ref 校验可放行 tag/裸 SHA，读写口径可能不同。 | **已由 01 v1.2 / 03 v1.2 关闭。** 读写均按完整分支 ref 顺序解析，TC-12/37 验分支优先及非分支拒绝。 |
| QA-03 · Authorization 脱敏 | v1.0 首审：仅覆盖认证 scheme 会留下 Bearer/Basic 凭据。 | **已由 01 v1.2 / 03 v1.2 关闭。** 遮盖完整 Authorization 值，TC-19 验 RPC/UI/日志，TC-24 验最终 Prompt。 |
| QA-04 · 路由与运行态 | v1.0 首审：仅有兄弟 Worker 时路由不明，旧宿主 steer 能力无法预探测。 | **已由 01 v1.2 / 03 v1.2 关闭。** 无目标仓 Worker 且无聚合 Lead 时默认新建目标 Worker，首次忙碌推荐 steer，实际失败后才推荐降级。见 TC-23/25。 |
| QA-05 · 批注上限 | v1.0 首审：前台超限与旧快照超限缺少确定判据。 | **已由 01 v1.2 / 03 v1.2 关闭。** 前台拒绝 4001 字符且保留编辑正文，历史快照保留同一记录的前 4000 字符。见 TC-21。 |
| QA-06 · 已阅通知与计时 | v1.0 首审：已阅远端消费缺失，服务端与客户端时间起点不同。 | **已由 01 v1.2 / 03 v1.2 关闭。** `notifyWorkspace` 经加急路径推送 `metaFingerprint`，接收端失效 `MULTI_REPO_WORKSPACES_QUERY_KEY`。TC-16/40 分别记录服务端推送 `<300ms`、发起端 RPC 返回至画面 `<=300ms` 及接收端事件至画面。 |
| QA-07 · E2E 签收与在途接缝 | 待验证 0.18.1 隔离本地 provider 忙闲与回执、被动 transport 观察和请求屏障、watcher 首轮阻塞点。 | **`led` 已批准移至实施工单 T4，作为独立前置接缝验证节点。** FE/QA 在编码期先验接缝和资产版本，再执行 E2E。缺接缝时，受影响的 `TC-16/32/39/40` 保持 `BLOCKED`，按真实 Git/SDK 采集替代证据，例如 Git 索引/工作树快照、SDK 会话记录、可取得的实际订阅事件与 UI 终态。替代证据与缺失断言一并记录，用例保持阻塞。 |

CR R1 追溯：`P1-01` → TC-05/06，`P1-02` → TC-09，`P1-03` → MOCK-03 与 TC-24/39，`P1-04` → TC-16/40，`P1-05` → TC-08/12，`P1-06` → TC-04，`P1-07` → DATA-08 与 TC-13，`P1-08` → MOCK-04 与 TC-22，`P1-09` → TC-24，`P1-10` → §0、TC-21 和本节。P2 的回收恢复判据见 TC-14。

Gate 4 待独立增量复审对照 §0 的 v1.2 输入绑定，核对 §1 覆盖、§3/4 夹具及恢复、§5 用例与 R1/R2 处置，再由 `led` 核验外部记录绑定的文档指纹。QA-07 的接缝验证在 Gate 4 后拆入 T4，按该票前置节点执行。本文保持 `Draft`。

## 7. 编码后执行记录（未执行）

| 证据槽位 | 入口与拟采集证据 | 当前结果 |
| --- | --- | --- |
| `EVID-MRP2001-101` 至 `EVID-MRP2001-116` | TC-01–16 的 Git CLI 终态、RPC/schema 结果、索引/文件摘要、Mock 调用和屏障计时记录。 | 未执行 |
| `EVID-MRP2001-117` 至 `EVID-MRP2001-130` | TC-17–30 的 TAP、类型检查日志、错误脱敏/调用计数、AST 违规计数。 | 未执行 |
| `EVID-MRP2001-131` 至 `EVID-MRP2001-142` | TC-31–42 的 `report.json`、视口截图、登录后 Playwright trace、Git/会话摘要、时序样本和 `manifest.json` 清理凭证。 | 未执行 |

每条 EVID 的编号为 100 + TC 后缀；执行后记录 `runId`、TC 与 variant、DATA/MOCK 版本、运行的 commit/环境/资产摘要、原命令/退出码、关键断言和脱敏附件路径、清理状态及支持的结论。浏览器只在连接完成后抓取 trace，报告不留配对密钥、凭据、完整用户 Diff 或批注。普通断言失败退出 1，环境/接缝阻塞退出 2，全部计划断言及清理验证完成退出 0。功能断言、真实连接范围和清理证据同时满足才可给对应入口通过；替身覆盖以及未测范围单独记录。
