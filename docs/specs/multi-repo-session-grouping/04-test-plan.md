# 04 · 多仓侧边栏按子仓挂载会话（方案 A）测试方案

| 字段 | 内容 |
| --- | --- |
| 需求 / 文档 | `MSG-001` / `DOC-MSG001-04`（Gate 4，模板 `v2.0`） |
| 版本 / 状态 | `v1.2` / `Approved` |
| 作者 / 日期 | `qa`（`qa-codex-sol`）/ `2026-11-30` |
| 关联基线 | [01 PRD](01-prd.md) `v1.0`、[02 影响分析](02-impact-analysis.md) `v1.1`（`RISK-MSG001-01..06`）、[03 技术方案](03-tech-spec.md) `v1.1`。历史测试基线 `0bcd924`，设计核查工作区 `/Users/didi/paseo-plugins`（`main`，`e6d6a08`）。 |
| 范围 / 执行状态 | `paseo-multi-repo` 与本机 `paseo-profile-run`。设计阶段，以下用例均 **未执行**。 |

## 1. 测试入口与真实依赖

```mermaid
flowchart LR
    M["Node 纯函数单测"] --> MF["真实 sidebar-model + 内存 Agent 与 RepoBinding"]
    U["Node 状态单测"] --> UF["真实 ui-store + FakeWindow 与 React Native stub"]
    G["Node Bridge 单测"] --> GF["真实 agent.open.before + 真实 Git worktree"]
    GF --> GM["Mock PaseoApi 句柄"]
    C["真实 Python CLI 进程"] --> CF["候选 wrapper + 临时配置 + dry-run 或参数错误"]
    CF --> CM["仅 PATH 门哨替身，记录意外派发"]
    E["Playwright + 真实 Chrome"] --> W["Paseo Web App + 实际插件 UI"]
    W -->|真实 WebSocket| D["回环隔离 Paseo Daemon + 插件 Server"]
    D --> T["真实临时 Git worktree 与会话快照"]
    S["SDK fixture 创建与只读查验"] --> D
```

在 `paseo-multi-repo/` 执行类型检查、定向用例和全套回归，逐条保留退出码和输出。定向 runner 沿用 `package.json` 的 Node 和 `tsx`。

```bash
npm run typecheck
node --import tsx --test --test-concurrency=2 tests/sidebar-model.test.ts tests/ui-store.test.ts tests/agent-bridge.test.ts
npm test
```

## 2. 真实浏览器验收路径

**`UNK-MSG001-01` 设计核查关闭。** 现有 runner 可复用启动、建仓、导航、取证与清理接缝。Case 2 创建真实多仓工作区并定位 ID 和根路径，Case 3 已读侧栏与 `localStorage`、校验 Diff 聚焦，Case 4 可提供分仓文件与 Changes 面板。Case 3 的父子会话断言允许无 fixture 时跳过，脚本目前只有 Case 1–5。实施阶段须在 Case 4 完成后、Case 5 归档前增加会话 seed 和强制断言，并把新增项纳入 `report.cases`。[E2E README](../../../paseo-multi-repo/tests/e2e/README.md) · [现有 runner](../../../paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs)

1. 从仓根串行执行 `env -u PASEO_DAEMON_HOST -u PASEO_DAEMON_PORT -u PASEO_DAEMON_PASSWORD -u PASEO_PAIRING_URL node paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs --isolated`。沿用 README 的 Playwright 与本机 Chrome 入口。确认回环端口、临时 Paseo home、插件 `running/yes`、可用测试 Provider/Model、浏览器连接真实 Daemon，以及 Case 2 的工作区 ID 和两个真实 worktree。记录实际 Chrome、Playwright、Node、Paseo 版本与被加载插件的 commit/工作树差异。
2. 用 `@getpaseo/client/internal/daemon-client` 的 `DaemonClient` 连接 runner 的回环 `/ws`，用 `createAgent({ workspaceId, cwd, provider, model, title, labels, callerAgentId })` 构造 DATA-05。子会话的 `callerAgentId` 传入父 ID。用 `fetchAgent` 查验实际父 ID、标题、标签、`cwd`、工作区和状态。标题兜底样本须在真实快照中确认无有效子仓 metadata/label 且 `cwd` 仍为聚合根，确保标题是唯一归属依据。连接与 seed 加入现有 `try/finally`。先在 A 有会话、B 尚空时执行空仓和折叠断言，再补齐 B 会话执行拓扑、文案与搜索。
3. 用精确 aria 名称、工作区及子仓容器限定定位，断言标题唯一、树归属、折叠、点按和副文案。分别让两个主会话各有一个归位后代经测试 Provider 进入运行态，等待 Daemon 事件，再在相应运行窗口校验 UI 和快照中的状态。完成计数与搜索后，再执行会改变会话数量的 `+` 和触控场景。点 `+` 以前后快照 ID 差集锁定新增会话，核对真实归属标记及 UI 所在子仓。断言使用有界等待。若 Provider、父边、状态或标题样本前置不成立，记录阻塞与具体字段。
4. 复用 `captureAndInspect` 与登录后 trace。证据存入 `paseo-multi-repo/tests/e2e/artifacts/`，按 run ID 保留 JSON（每个 TC 状态、快照字段、DOM 与状态存储断言、清理结果）、trace ZIP，以及归位展开、折叠后 Diff、创建后展开、触控四组截图。现有 runner 启动会删除顶层旧 PNG/JSON/trace，复跑前保留所需旧证据到该目录的 run ID 子目录。

## 3. 用例矩阵

追溯列用数字后缀对应 [01](01-prd.md) 的 `AC-MSG001-01..07`、[02](02-impact-analysis.md) 的 `RISK-MSG001-01..06` 和 [03](03-tech-spec.md) 的 `CONTRACT-MSG001-01..07`。

| 用例 | 层级 / 数据 | 动作与通过判据 | 追溯 |
| --- | --- | --- | --- |
| `TC-MSG001-01` | 模型 / 01 | 给 metadata alias、label 标准 alias、label 旧键 `multi-repo-alias`、metadata ID、label ID、cwd、标题配置互斥结果，按 §6 校验优先级。冲突样本 1 的 `cwd` 为聚合根，携带指向 A 的 `labels["paseo.multi-repo.repo-alias"]` 和指向 B 的 `metadata.multiRepoRepoId`；冲突样本 2 将标准键换为旧键 `labels["multi-repo-alias"]` 指向 A 保持 B 的 `metadata.multiRepoRepoId`，断言两样本均返回 A。逐一覆盖有效值、已移除子仓和空值，并以无 `title` 字段的对象、字符串 `cwd` 两种旧签名调用，断言均保留原匹配结果。用嵌套 worktree 校验最长路径和目录边界，`repo-a-old` 不命中 `repo-a`。 | AC03，RISK02/05/06，CONTRACT01 |
| `TC-MSG001-02` | 模型 / 01 | 分别输入 `[uranus]`、`[rd] [uranus]`、`[rd][uranus]`、前置空格与重复同 alias，均命中 `uranus`。未知 token、大小写差异、破损括号、正文命中、双仓前缀均返回 `null`。已有有效标记时保留显式归属。 | AC03，RISK02，CONTRACT01 |
| `TC-MSG001-03` | 模型 / 01 | 分区聚合父会话、跨仓子会话、A 子会话、无标记 A 孙会话、带 B 显式标记的跨仓后代、B 根会话与无效标签孤儿。给已归属 A 的父会话增加一个无 metadata/label/cwd 命中、标题为 `[A][B]` 的子节点，断言该子节点跳过父仓继承并落入聚合区。按 `meta.repos` 顺序验证桶，递归比对全部 Host scoped key 集合与数量。A 内保持父子嵌套，跨桶会话提升到所属桶根。变体增加同 ID 双 Host、缺失父节点与环，保证有限结束且没有跨 Host 继承或丢条目。 | AC01/03，RISK03，CONTRACT02 |
| `TC-MSG001-04` | 模型 / 01 | 跑 `buildUnifiedSidebarModel` 与 caption 真值表六行。聚合祖先的归位总数与运行数覆盖多代；混合场景各计一次，仅归位场景不把主会话纳入 `allParentKeys`。覆盖空值与旧调用的折叠/展开、运行/空闲文案，核对旧 `agentForest` 仍含全部会话。 | AC01/02，RISK03/05，CONTRACT02/03 |
| `TC-MSG001-05` | 模型 / 01 | 以子仓名、只存在于子仓会话的标题关键词和未命中词分别查询，对照可见工作区和 `allParentKeys`。夹带单仓、1-repo、`.paseo-chat`、Bots，复核既有分组与 `buildRepoSessionCreateOptions` 入参中的 workspaceId、repo-id/alias 和 worker 标记。 | AC05/06，RISK05，CONTRACT02/05 |
| `TC-MSG001-06` | Store / 02 | 读旧版 v1 快照（缺新字段），新字段默认空且其他字段保留。存入新旧字段和坏值，仅接受 `true`；键按 Host/工作区/仓库隔离。验证 toggle、单仓 expand、全展开、重复 expand 无通知，刷新与 `storage` 事件同步。用基线旧 store 读合成新快照，核对旧字段可读。 | AC04/05/06，RISK04/05，CONTRACT04 |
| `TC-MSG001-07` | Bridge / 03 | 从聚合根提交仅带 repo-alias、仅带 repo-id 的请求，并复用 `TC-MSG001-01` 的两份冲突输入（冲突样本 1：`labels["paseo.multi-repo.repo-alias"]` 指向 A + `metadata.multiRepoRepoId` 指向 B；冲突样本 2：旧键 `labels["multi-repo-alias"]` 指向 A + `metadata.multiRepoRepoId` 指向 B），断言 Bridge 的 Worker 目标仓均锁定为 A，与前端展示仓一致。断言锁定正确绑定、命名空间和 Worker role，可见工具集合仅含 `multi_repo_list`，且 `multi_repo_spawn_service_agent` 缺席。无效 repo hint 验证权限维持收紧。 | AC05/07（打标链路），RISK01/06，CONTRACT06 |
| `TC-MSG001-08` | Bridge / 03 | 对照聚合根无任何标记、显式 Lead 带 repo hint、显式 Worker 及普通单仓。验证应为 Lead 的请求保留派发工具；Worker 的工具仍受限，单仓 hook 保持原返回。现有 Lead spawn 测试同时核对子件的 parent 与 repo 标记。 | AC01/07（链路回归），RISK01/05，CONTRACT06 |
| `TC-MSG001-09` | CLI / 04 | 实跑 `--repo uranus` 与 `--repo=ins-matrix-public` 的 dry-run。以 `shlex.split` 比对 argv，两个标签各出现一次且位于透传选项区前段，profile 的 provider/model/mode/thinking 和带空格 prompt 完整保留。 | AC07，RISK01，CONTRACT07 |
| `TC-MSG001-10` | CLI / 04 | 分别显式传 alias、role、两者，组合 `--label k=v` 与 `--label=k=v`。每个显式值原样保留，仅补缺失项；分隔符后的形似 `--label=...` 与 `--repo=...` 的 prompt 原样保留且不参与识别。 `--help` 显示新增参数。 | AC07，RISK01，CONTRACT07 |
| `TC-MSG001-11` | CLI / 04 | 实跑末尾缺值、`--repo=""`、空白、`--repo --dry-run`、`--repo --`、重复同值与异值。各变体 stderr 给出中文 `--repo` 错误、exit 2、stdout 无命令、门哨零触发。 | AC07，RISK01，CONTRACT07 |
| `TC-MSG001-12` | CLI / 04 | 基线副本与候选脚本对同一合成配置执行无 `--repo` 的 dry-run，含 `--home`、显式标签和 `--` 后的 prompt。比对 argv、stdout/stderr 与退出码。 | AC07，RISK05，CONTRACT07 |
| `TC-MSG001-13` | Chrome / 05 | 展开工作区及可展开的父会话。断言聚合区位于子仓列表上方；带标签 A 子会话与无标记同仓孙会话位于 A，标题前缀 B 根会话位于 B。所有会话标题在侧栏各一处，子仓行中的递归会话隐藏单独 alias 徽标，保留标题自带的前缀。 | AC01/03，RISK02/03，CONTRACT01/02/05 |
| `TC-MSG001-14` | Chrome / 05 | 用 1 个跨仓子会话 + 2 个归位后代（其中 1 个运行中）验证混合副文案，展开主会话仅出现跨仓子会话。第二个主会话有 2 个归位后代且无本地子节点，核对归位数、运行态配色、无箭头且副文案无折叠操作。另设嵌套变体，聚合主会话下的跨仓子会话派出 1 个运行中的 A 仓任务，且无本地子节点。展开主会话，检查该跨仓子会话的递归 `SubAgentBranch` 行显示纯文本副文案 `子仓运行中：1 · 子仓会话：1`，使用 `palette.running` 配色且无折叠箭头。 | AC02，RISK03/05，CONTRACT02/03/05 |
| `TC-MSG001-15` | Chrome / 05 | A 有会话、B 空时检查默认展开和空仓无箭头。准备 A/B 不同文件并先将 Changes 聚焦 B，再点 A 箭头，核对路由、Diff 选中仓及 `focusedRepoByWorkspace` 均保持，A 会话隐藏而 A 与工作区状态点仍反映 A 后代的紧急状态。刷新后 A 仍折叠；点击 A 行正文后打开工作区、只呈现 A 文件、A 仍折叠。 | AC04，RISK04/05，CONTRACT04/05 |
| `TC-MSG001-16` | Chrome / 05 | 分别在 A 折叠、B 空仓的独立状态点击目标 `+`，两次各新增一个带目标 repo 标记的会话，只在目标仓出现且仓自动展开。记录该仓折叠键清除、其他仓键保持，并确认切到新会话而非仅触发行导航。 | AC05，RISK04，CONTRACT04/05 |
| `TC-MSG001-17` | Chrome / 05 | 在侧栏可显示的窄屏（如 390×844）与 touch context 分别对箭头、行正文、`+` 使用 `touchscreen.tap`。量测行尾 `+` 有效热区至少 44×44 CSS px（测中心与四向边缘），箭头包含约定 hitSlop。逐点检查只触发目标动作，报告点位、可达范围、布局与事件结果。 | AC04/05，RISK04，CONTRACT05 |
| `TC-MSG001-18` | Chrome / 05 | 分别按子仓名和 A 孙会话标题查询。标题查询前确认工作区、A 子仓、孙会话的父会话三层均折叠。命中时断言三层临时展开、孙会话可见；清空后恢复原列表和三层原折叠态，核对 `ui-store` 的 `paseo-multi-repo.ui-state.v1` 在搜索及清空期间均无写入、键值保持原样。验证工具栏「展开子会话」同时展开子仓与父子会话树，并覆盖仅有子仓折叠键而 `allParentKeys` 为空的情况。设置一个展开、一个折叠的子仓后，点击「折叠子会话」，断言仅收起父子会话树，`collapsedMultiRepos` 无新增或改写。复核普通单仓、1-repo、`.paseo-chat`、Bots 的原入口与分组。 | AC06，RISK03/05，CONTRACT02/04/05 |

## 4. 数据、Mock 与清理

| 数据 | 最低构造与清理要求 |
| --- | --- |
| `DATA-MSG001-01` | 复用 `sidebar-model.test.ts` 的内存 fixture。仓库 `ins-matrix-public`、`uranus` 设不同 ID 与真实目录边界形态，Agent 带 Host、父链、标题和状态。每个变体独立构造。 |
| `DATA-MSG001-02` / `MOCK-MSG001-01` | 复用 `ui-store.test.ts` 的 FakeWindow 与 React Native stub。按旧版 v1 schema 合成 JSON，以 Host 同裸 ID 做键隔离。每例 reset store，释放监听器并恢复测试全局变量。 |
| `DATA-MSG001-03` / `MOCK-MSG001-02` | 复用 `agent-bridge.test.ts` 的临时根、`initRepoWithWorktree`、`MultiRepoMetaSchema` 和 mock `PaseoApi`；只在临时仓内提交和建立真实 worktree。关闭 Git watcher 或进程后按测试根路径清理。夹具受全局 hook 阻塞时，仅在该测试进程设置 `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null`，记录与基线的配置差异。 |
| `DATA-MSG001-04` / `MOCK-MSG001-03` | 变更前保存基线 wrapper 副本及 SHA-256，在临时目录执行候选与基线副本。合成 `daemon.agentProfiles`（如 `id: "qa-fixture", provider: "codex", model: "gpt-5.4", modeId: "full-access", thinkingOptionId: "high"`），用 `--home "$qa_home"` 定向读取。临时 PATH 首位放记录调用后立即失败的 `paseo` 门哨。每次记录 stdout/stderr/退出码及门哨调用次数；清理临时副本、配置和门哨，检查原脚本内容与预期版本一致、软链目标和权限保持。 |
| `DATA-MSG001-05` | 复用 runner 的 `svc-a`、`svc-b`、`single-svc`、临时 bare remote 与多仓向导。用 run ID 为聚合 Lead、无归属跨仓 child、A label child、A 未打标 grandchild、B 标题前缀 root、仅有归位后代的第二 Lead 和对应两子会话命名。在子场景间分批 seed，空仓先断言，再创建 B 样本；可归档 B 样本恢复空仓以验证 `+`。1-repo 对照走同一插件向导；聊天与 Bots 在临时 Daemon 通过各自入口构造最小可见样本。归档前列出并比对本轮项目、工作区与 Agent ID。 |

CLI 调用形态为 `python3 "$qa_candidate" --home "$qa_home" --profile qa-fixture --repo uranus --dry-run -- "测试 prompt"`。参数错误用例和正常 dry-run 均须通过门哨确认没有进入派发。仅在已授权安装阶段核对本机生效版本，备份与恢复由安装流程按记录的权限和哈希执行。QA 运行直接读取候选副本。

E2E 使用新 Chrome context、临时 home、回环 Daemon 和临时 Git 数据。所有 CLI 通过 `paseoArgs` 绑定该 home。记录 run ID、实际根路径与资源 ID，用 `try/finally` 关闭 SDK 和浏览器，停止并清理本轮会话、归档工作区和项目、移除 Repository Set，停止临时 Daemon 并确认端口释放后清理临时目录。启动中途失败也按本轮 home 回收。清理脚本只处理经 `realpath` 校验的本轮临时根及清单资源；失败保留证据和待清理 ID。用户真实 `~/.paseo`、Git 全局配置与 wrapper 原路径保持只读。

## 5. 执行门禁与证据

类型检查、定向及新增用例、CLI 实测、真实 Chrome E2E 均须通过。全量回归对照 02 的 `86 pass / 3 fail`，其中 watcher Case 6 为本机 `[CCM]` hook，Case 7 为 EMFILE 降级场景 5 s 超时，第三项为这两个子项导致的父套组失败。仅在同环境核对测试名与错误签名一致且确认范围无影响时登记为既有失败。新增失败、不同签名和真实 E2E 的 Changes 失败须独立判定，缺失证据或清理失败登记为阻塞。类型、单测和 CLI 日志及版本清单存入 `/tmp/opencode/msg001/<run-id>/`，E2E 证据保存在 §2 所列服务目录。

## 6. 已决口径

- [01 PRD](01-prd.md) `REQ-MSG001-03` 与 [03 技术方案](03-tech-spec.md) `CONTRACT-MSG001-01/02/06` 确定 label alias 优先于 metadata ID，前端和 Bridge 同序。无 metadata/label/cwd 命中的双 alias 标题落聚合区，跳过父仓继承。见 `TC-MSG001-01/03/07`。
- [03 技术方案](03-tech-spec.md) `CONTRACT-MSG001-05` 确定搜索临时展开工作区、子仓与祖先父会话，清空搜索后恢复原折叠态，持久化表保持原值。工具栏「折叠子会话」仅收起父子会话树，保留子仓折叠态。见 `TC-MSG001-18`。
- 本矩阵按 [01 PRD](01-prd.md) 与[索引](README.md) 的 `AC-MSG001-01..07` 追溯。

## 7. 评审记录

| 评审版本 | 基线 | 作者 | 独立评审人 | 结论 | 审批 |
| --- | --- | --- | --- | --- | --- |
| `v1.0` | `01/02/03 v1.0` | `qa`（`qa-codex-sol`） | `reviewer-codex-astra`，独立只读 CR | `ChangesRequested`，见 `/tmp/opencode/msg001-docs-cr-report.md` | 待核验 |
| `v1.1` | `01 v1.0`、`02/03 v1.1` | `qa`（`qa-codex-sol`） | `reviewer-codex-astra`，独立只读 CR | 待增量复核 P1-1 至 P1-4 | 待审批 |
