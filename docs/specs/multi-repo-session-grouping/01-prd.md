# 01 · 产品需求文档：多仓侧边栏按子仓挂载会话（方案 A）

> 先读 [使用与来源索引](README.md) 的落点、状态、ID 和门禁约定。本文回答业务“为什么、为谁、做到什么”，现状影响证据与技术契约分别见 [02](02-impact-analysis.md) 和 [03](03-tech-spec.md)。

## 0. 元数据与基线

| 字段 | 内容 |
| --- | --- |
| 需求号 / Tracker | `MSG-001` / 本地规划（无外部 Tracker） |
| 文档视角 / 归属服务 | `paseo-multi-repo` 插件（Client UI + Sidebar Model + UI Store + 按需 Server Hook 协同）及本机 CLI 封装脚本 `paseo-profile-run` |
| 文档 ID / 模板修订 | `DOC-MSG001-01` / `v2.0` |
| 文档版本 / 内容指纹 | `v1.0` / 基线 `0bcd924` |
| 文档状态 | `Approved` |
| 作者 / 责任人 | `led`（主控） |
| 贡献人 / 各服务设计人 | `easy`（`fast-agy-hydrogen-medium` 现状取证），`fe`（`worker-agy-neon`），`qa`（`qa-codex-sol`） |
| 独立评审人 / led 核验人 | 待 `reviewer-codex-astra` 独立只读评审 / `led` |
| 更新日期 / 来源核查日期 | `2026-11-30` / `2026-11-30` |
| 关联文档与精确版本 | [02 影响分析](02-impact-analysis.md) `v1.0`、[03 技术方案](03-tech-spec.md) `v1.0`、[04 测试方案](04-test-plan.md) `v1.0` |
| 共享总纲 / 共享契约 | N/A（单插件 + 本机 CLI 封装脚本，无跨服务远端共享契约） |
| 实际工作区 | `/Users/didi/paseo-plugins`（核心插件 `paseo-multi-repo/`，分支 `main`）；本机脚本 `/Users/didi/.local/bin/paseo-profile-run` |
| 适用 / 裁剪 | 全部核心章节适用；权限模型按本机已授权 Paseo 单用户裁剪 |
| Gate / 审批对应版本 | `Gate 1` / 用户已于 `2026-11-30 15:21` 确认 Q1–Q4 全部业务决策，待独立 CR 只读评审 |

### 0.1 来源与用户锁定决策

| 来源 ID | 来源文件 / 对话记录 | 可核实的业务事实 | 关联 REQ/AC | 备注 |
| --- | --- | --- | --- | --- |
| `SRC-01` | 用户首轮截图与反馈（`2026-11-30 14:57`） | 多仓工作区展开后会话树与下方 2 个子仓 item 割裂，子会话未挂在对应子仓下，导致两个项目 item 观感用途不明 | `REQ-MSG001-01..06` | 原始痛点 |
| `SRC-02` | 用户方案确认（`2026-11-30 15:17`） | 选定「方案 A：归属子仓的会话挂到对应项目下」 | `REQ-MSG001-01..06` | 授权方向 |
| `SRC-03` | 用户 Round 1 确认（`2026-11-30 15:21`） | 锁定 Q1（唯一归位 + 主会话副文案提示子仓会话数）、Q2（插件 UI + `paseo-profile-run --repo` 显式打标 + 标题 `[alias]` 前缀兜底）、Q3（默认展开、左箭头折叠、点击整行仍聚焦 Diff 并显示聚合状态点）、Q4（聚合主会话在上、各子仓及会话在下、子仓内会话隐藏冗余 `[alias]` 徽标） | `REQ-MSG001-01..06` | 已授权基线 |

## 1. 业务问题、目标与范围

### 1.1 现状与目标

- **当前行为**：在 `paseo-multi-repo` 侧边栏中，多仓工作区展开后先渲染全部会话的单一父子树 `agentForest`，再在下方平级渲染各子仓行（`meta.repos`）。即使点击某子仓行尾 `+` 新建会话，或通过 `multi_repo_spawn_service_agent` 为特定子仓派发子会话，该会话也仍出现在上方列表（仅在行尾贴 `[alias]` 徽标），无法归位到下方对应子仓节点下；同时日常经 `paseo-profile-run` CLI 派发单仓子任务时缺少便捷的子仓归属打标入口。
- **期望结果**：
  1. **子仓真正成为会话容器**：归属特定子仓的会话（无论来自 repo `+` 新建、插件 spawn 工具、CLI `--repo` 显式打标，还是标题显式带 `[alias]` 前缀）唯一归位并缩进展示在对应子仓行下方，去除冗余 `[alias]` 徽标；
  2. **保留聚合编排全局感**：工作区顶部继续展示聚合主会话与跨仓子会话树；当聚合主会话的下级会话被归位到子仓时，通过主会话副文案清晰提示已分配至子仓的子会话数，不丢全局任务进度；
  3. **不破坏既有 Diff 聚焦交互**：有会话的子仓默认展开，左侧提供折叠箭头，点击子仓行其余区域仍聚焦右侧 Changes 面板，并在子仓行尾显示该子仓下会话的聚合状态点；
  4. **打通日常 CLI 派发归属**：`paseo-profile-run` 支持 `--repo <alias>` 自动写入子仓归属标签，无需手拼冗长 `--label` 参数。

| 目标 ID | 成功指标与口径 | 当前基线 | 目标值 | 观察方式 | 关联 AC |
| --- | --- | --- | --- | --- | --- |
| `GOAL-01` | 归属单仓的会话挂入对应子仓行下方且不重复渲染 | 0%（全在上方 `agentForest`） | **100%**（唯一归位） | 单测 + 真实浏览器 E2E | `AC-MSG001-01`, `AC-MSG001-02` |
| `GOAL-02` | 点击子仓 `+` 新建会话后直接落在该子仓下并自动展开 | 落回上方聚合区 | **直接挂入对应子仓下** | 单测 + 真实浏览器 E2E | `AC-MSG001-05` |
| `GOAL-03` | CLI 派发支持单仓打标与标题 `[alias]` 前缀兜底 | 需手拼 `--label` 且不支持标题前缀 | `--repo <alias>` + 标题前缀双支持且多仓歧义不误归 | CLI 实测 + 单测 | `AC-MSG001-03`, `AC-MSG001-07` |

### 1.2 范围与明确不做

| 范围项 | 本期包含 | 本期不包含 | 兼容约束 | 关联 REQ |
| --- | --- | --- | --- | --- |
| 多仓侧边栏模型与 UI | 多仓（`>=2 repos`）会话按子仓唯一归位、主会话副文案展示子仓下级数、子仓可折叠（默认展开）与状态点聚合、子仓内会话隐藏 `[alias]` 徽标、点 `+` 建会话后自动展开对应子仓、搜索与全量展开/折叠协同 | 单仓工作区（含 1-repo 特例）拓扑改动；修改 Paseo 0.18.1 宿主覆写 `cwd` 的 daemon 行为；拖拽会话跨子仓改绑；主会话下与子仓下双处镜像渲染 | 保留 `ui-store` 既有存储键与字段向后兼容；保留点击子仓行聚焦 Diff 过滤行为；保留移动端 44px 触控热区 | `REQ-MSG001-01..05` |
| 归属识别与 CLI 打标 | `matchAgentRepoAlias` 新增标题前导 `[alias]` 方括号前缀兜底（排除跨仓多别名歧义）；`/Users/didi/.local/bin/paseo-profile-run` 新增 `--repo <alias>` 参数自动注入 `paseo.multi-repo.repo-alias` label | 扫描标题正文/Prompt 自由文本猜测仓库；修改 Paseo 原生二进制 `paseo` CLI；自动改写既有运行中会话的后端 metadata | 不传 `--repo` 时 `paseo-profile-run` 行为 100% 不变 | `REQ-MSG001-03`, `REQ-MSG001-06` |

## 2. 统一业务语言

| 中文术语 | 统一标识 | 定义 / 取值域 |
| --- | --- | --- |
| 聚合级/跨仓会话 | `unassigned` / 工作区直属会话 | 未归属到任意单个子仓（`repoAlias === null`）的会话，包括聚合主会话与同时跨多仓工作的子会话 |
| 子仓归属会话 | `repoSession` | 经显式元数据、显式标签、`cwd` 目录前缀或标题前导 `[alias]` 唯一命中工作区某子仓 `alias` 的会话（无论是否有 `parentAgent`） |
| 唯一归位 | `singlePlacement` | 同一 `Agent` 在多仓工作区侧边栏中严格只渲染一次：命中子仓则位于对应子仓下方，未命中则位于工作区顶部聚合区 |
| 归位下级数 | `delegatedRepoDescendantCount` | 某聚合级会话的所有后代子会话中，因命中子仓而被唯一归位至各子仓下方展示的数量（含对应运行中数量） |

## 3. 业务流程与展示拓扑

```mermaid
flowchart TD
    WS["多仓工作区（>=2 repos）"] --> TOP["上半区：聚合主会话与跨仓子会话树"]
    WS --> R1["子仓行 1（alias + 分支 + Diff + 聚合状态点 + 新建按钮）"]
    WS --> R2["子仓行 2（无会话时不显示折叠箭头）"]
    TOP --> LEAD["聚合主会话（副文案：下级会话：1 · 子仓：2）"]
    LEAD --> CROSS["跨仓子会话（无单仓归属）"]
    R1 --> S1["子仓会话 A（由 repo + 或主控派发，隐藏冗余 [alias] 徽标）"]
    S1 --> S1C["子仓会话 A 的同仓孙会话（自然嵌套）"]
```

```mermaid
stateDiagram-v2
    state "子仓无会话（无折叠箭头）" as EmptyRepo
    state "子仓有会话·展开态（默认）" as ExpandedRepo
    state "子仓有会话·折叠态（持久化）" as CollapsedRepo
    [*] --> EmptyRepo: 初始 0 会话
    [*] --> ExpandedRepo: 初始 >=1 会话且未记录折叠
    EmptyRepo --> ExpandedRepo: 新建或派发归属该子仓会话
    ExpandedRepo --> CollapsedRepo: 点击子仓左侧折叠箭头
    CollapsedRepo --> ExpandedRepo: 点击展开箭头 / 点该子仓 + 新建会话
    ExpandedRepo --> EmptyRepo: 该子仓全部会话归档
    CollapsedRepo --> EmptyRepo: 该子仓全部会话归档
```

## 4. 功能需求与业务规则

| REQ ID | 业务场景 | 必须满足的业务行为 | 优先级 | 来源 | AC |
| --- | --- | --- | --- | --- | --- |
| `REQ-MSG001-01` | 多仓会话唯一归位与分层渲染 | 多仓工作区（`>=2 repos`）展开后，先渲染未归属单仓的聚合级/跨仓会话树，再按 `meta.repos` 顺序逐个渲染子仓行及其下方缩进挂载的子仓会话树；任一会话全局只渲染 1 次，绝不重复展示；同子仓内的父子会话在对应子仓下保持嵌套层级；子仓内渲染的会话行不重复显示 `[repoAlias]` 徽标 | P0 | `SRC-02/03` | `AC-MSG001-01`, `AC-MSG001-02` |
| `REQ-MSG001-02` | 聚合主会话副文案提示子仓下级数 | 当聚合级会话存在被归位至子仓的后代子会话时，其副文案必须直观呈现跨仓直属下级数与已归位至子仓的下级数（含运行中数量感知）；当某聚合主会话仅有归位至子仓的下级而无留在主会话下的跨仓直属子会话时，不显示无效的空展开箭头，仅展示清晰副文案提示（如 `子仓会话：N` / `运行中的子仓会话：R / 共 N`） | P0 | `SRC-03` | `AC-MSG001-02` |
| `REQ-MSG001-03` | 归属识别优先级与标题 `[alias]` 前缀兜底 | 识别顺序严格向后兼容既有实现并前后端统一：`metadata.multiRepoRepoAlias` → `labels["paseo.multi-repo.repo-alias"]` → `labels["multi-repo-alias"]`（兼容旧键）→ `metadata.multiRepoRepoId` → `labels["paseo.multi-repo.repo-id"]` → `cwd` 最长目录边界前缀 → `title` 开头连续方括号 `[token]` 前缀精确匹配已知子仓 `alias`。仅匹配开头连续 `[...]` 序列（允许如 `[rd] [uranus]`、`[rd][uranus]`、`[uranus]`）；若开头多个标签命中不同已知子仓 `alias` 则判为跨仓歧义返回 `null`（且不继承父会话的单仓归属，确保落聚合区）；不扫描标题正文非前缀文本。其余无自身归属标记且无跨仓歧义的孙会话沿父会话继承同一子仓归属并嵌套在其父会话之下 | P0 | `SRC-03` | `AC-MSG001-03` |
| `REQ-MSG001-04` | 子仓行折叠交互、Diff 聚焦与状态聚合 | 有归属会话的子仓行左侧显示展开/折叠箭头（默认展开，折叠态按 `workspaceKey:repoId` 持久化于 `ui-store`）；点击箭头仅切换折叠且不触发整行点击；点击子仓行其余区域保持既有 `setFocusedRepo + onOpenWorkspace` 行为；无归属会话的子仓行不渲染折叠箭头；子仓行展示该子仓下全部会话的聚合紧急状态（如 `running`/`needs_input`/`failed`/`attention`），尤其折叠态下仍可见；点击子仓 `+` 新建会话后自动取消该子仓折叠态 | P0 | `SRC-03` | `AC-MSG001-04`, `AC-MSG001-05` |
| `REQ-MSG001-05` | 工具栏搜索与全局展开/折叠协同 | 侧边栏搜索框输入关键词命中子仓内会话（含折叠态子仓或折叠态孙会话）时，对应工作区可见且渲染期临时展开命中的子仓与祖先父会话（不改写用户持久化折叠态），清空搜索后恢复原有折叠态；点击顶部「展开子会话」时同步展开全部父会话与被折叠子仓；点击「折叠子会话」仅收起父子会话树（不强制折叠默认展开的子仓行）；既有 1-repo 特例、单仓项目分组、`.paseo-chat`、`Bots` 无回归 | P1 | `SRC-03` | `AC-MSG001-06` |
| `REQ-MSG001-06` | 本机 `paseo-profile-run` 支持 `--repo <alias>` | `/Users/didi/.local/bin/paseo-profile-run` 新增 `--repo <alias>`（兼容 `--repo=<alias>`）可选参数，自动向 `paseo run` 透传 `--label paseo.multi-repo.repo-alias=<alias>`（支持 `--dry-run` 预览）；空值或缺失值时明确报错返回非 0；不传 `--repo` 时与现网完全一致 | P0 | `SRC-03` | `AC-MSG001-07` |

## 5. 异常与边界口径

| 异常/边界场景 | 触发条件 | 期望行为 | AC |
| --- | --- | --- | --- |
| 标题前缀命中多个不同子仓 | 标题为 `[ins-matrix-public][uranus] 联调` 且无显式 label/metadata/cwd | 判为跨仓任务（`repoAlias = null`），保留在聚合区不强行归入任一子仓 | `AC-MSG001-03` |
| 标题正文含子仓名但不在前缀 | 标题为 `[easy] 调研 uranus 与外呼逻辑` | 不按正文子串猜仓，返回 `null`，归聚合区 | `AC-MSG001-03` |
| 角色前缀 + 子仓前缀组合 | 标题为 `[rd] [uranus] 修复外呼` 或 `[rd][uranus] 修复外呼` | 命中已知子仓 `uranus`，唯一归位至 `uranus` 下方 | `AC-MSG001-03` |
| 子仓会话再派未打标孙会话 | `parent` 归属 `uranus`，孙会话无显式 label/前缀且 `cwd` 在聚合根 | 孙会话沿父会话继承归属 `uranus` 并嵌套在其父会话之下 | `AC-MSG001-01`, `AC-MSG001-03` |
| 显式 `repo-alias` 指向已移除子仓 | label/metadata 的 alias 不在当前 `meta.repos` 中 | 视为无效标记继续按优先级回退，最终未命中则安全回落聚合顶层，不丢会话 | `AC-MSG001-01` |
| `paseo-profile-run --repo` 参数为空或缺失 | `paseo-profile-run --profile worker-agy-neon --repo` 或 `--repo=""` | 打印明确中文错误到 stderr 并返回非 0，不误派发 | `AC-MSG001-07` |

## 6. 验收标准与追溯

| AC ID | 关联 REQ | Given（前置条件） | When（精确动作） | Then（可观察结果与禁止结果） | 观察入口 |
| --- | --- | --- | --- | --- | --- |
| `AC-MSG001-01` | `REQ-MSG001-01` | 多仓工作区含 `repoA`、`repoB`，有 1 个聚合主会话、1 个跨仓子会话、1 个归属 `repoA` 的子会话（含 1 个同仓孙会话）、1 个归属 `repoB` 的独立根会话 | 展开该多仓工作区查看侧边栏 | 顶部聚合区仅展示聚合主会话及其跨仓子会话；`repoA` 下缩进展示 `repoA` 子会话（及孙会话）；`repoB` 下缩进展示 `repoB` 会话；所有会话均只出现 1 次且子仓内会话行不显示 `[repoA]`/`[repoB]` 徽标 | 单测 + 真实浏览器 E2E |
| `AC-MSG001-02` | `REQ-MSG001-01`, `REQ-MSG001-02` | 聚合主会话有 1 个跨仓子会话 + 2 个已归位至子仓的子会话（含 1 个运行中）；另有一场景仅有 2 个归位至子仓的子会话、0 跨仓子会话 | 渲染聚合主会话行 | 场景 1 副文案同时反映跨仓直属数与子仓下级数，展开后仅渲染 1 个跨仓子会话；场景 2 不渲染空展开箭头，副文案清晰提示子仓下级数与运行中状态 | 单测 + 真实浏览器 E2E |
| `AC-MSG001-03` | `REQ-MSG001-03` | 多仓工作区子仓为 `ins-matrix-public` 与 `uranus` | 分别测试 metadata / label / cwd / `[uranus] xxx` / `[rd] [uranus] xxx` / `[rd][uranus] xxx` / `[ins-matrix-public][uranus] xxx` / `[easy] 调研 uranus` / 孙会话继承父归属 | 显式标记优先；单仓方括号前缀精准命中；双仓歧义与正文子串均返回 `null`；未打标孙会话跟随父会话归入对应子仓 | 单测（`sidebar-model.test.ts`） |
| `AC-MSG001-04` | `REQ-MSG001-04` | `repoA` 下有运行中或需输入的会话，`repoB` 下 0 会话 | 观察默认态 → 点击 `repoA` 左箭头折叠 → 点击 `repoA` 整行 | 默认态 `repoA` 展开且左有箭头、`repoB` 无左箭头；点击 `repoA` 左箭头后仅收起 `repoA` 下会话且不触发整行导航，行尾仍可见聚合状态点；点击 `repoA` 整行仍触发 `setFocusedRepo` 与打开工作区 | 单测 + 真实浏览器 E2E |
| `AC-MSG001-05` | `REQ-MSG001-04` | `repoA` 处于折叠态（或 0 会话态） | 点击 `repoA` 行尾 `+` 新建会话 | 创建成功后会话带 `repoA` 归属标记、立即出现在 `repoA` 下方（而非上方聚合区），且 `repoA` 自动处于展开态 | 单测 + 真实浏览器 E2E |
| `AC-MSG001-06` | `REQ-MSG001-05` | 侧边栏包含多仓工作区（含子仓会话）、单仓项目组、`.paseo-chat` 与 `Bots` | 使用搜索过滤、一键展开/折叠子会话、回归单仓与 1-repo 工作区 | 搜索命中子仓会话时保留展示；全部展开/折叠行为一致；单仓、1-repo、`.paseo-chat`、`Bots` 及既有 100% 单测无回归 | `npm run typecheck && npm test` + 真实浏览器 E2E |
| `AC-MSG001-07` | `REQ-MSG001-06` | 本机已安装 `/Users/didi/.local/bin/paseo-profile-run` | 分别执行带 `--repo uranus --dry-run`、带 `--repo=ins-matrix-public --dry-run`、不带 `--repo --dry-run`、以及 `--repo` 缺值/空值 | 传入 `--repo` 时命令精确注入 `--label paseo.multi-repo.repo-alias=<alias>` 且不破坏其他参数；不传时输出不变；空/缺值时非 0 报错 | CLI 实测 + 脚本测试 |

## 7. 评审记录

| 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `v1.0` | `0bcd924`（实读 HEAD `e6d6a08`）/ 用户确认 `SRC-03` | `led` | `reviewer-codex-astra`（独立只读 CR） | `2026-11-30` | Gate 1 可放行 | `/tmp/opencode/msg001-docs-cr-report.md`（无 P0/P1） | `v1.0` |
