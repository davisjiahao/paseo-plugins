# MOB-001 规格导航与四文档规范索引

## MOB-001 实例导航与服务缩写

- **需求号 / 工作区**：`MOB-001` / `/Users/didi/.paseo/worktrees/3bg7ykgs/mobile-compat-mr-sd`（分支 `feat/mobile-compat-mr-sd`，源码基线 `9beb913d864e62d2b71ded1f98b29e5d3a367a60`）
- **服务缩写映射**：
  - `multi-repo` → `paseo-multi-repo`（Batch 1，先交付）
  - `session-dock` → `session-dock`（Batch 2，后交付）
  - `shared` → 双插件公共原则（桌面零回归、强制先后交付顺序、布局分流契约）
- **当前文档进度**：
  - `01 PRD`：[01-prd.md](01-prd.md)（`v0.4`，状态 `Approved`，已回填 `qa` PASS 报告与用户 `2026-12-02` 批准及 `S1-A` 选型记录）
  - `02 影响分析`：[02-impact-analysis.md](02-impact-analysis.md)（`v0.4`，状态 `Approved`，Gate 2 已通过并移交 Gate 3/4）
  - `03 技术方案`：[03-tech-spec.md](03-tech-spec.md)（`v0.4`，状态 `Approved`，Gate 3 已通过；已选定 `session-dock` 方案 `S1-A` 一体化滚动 Sheet）
  - `04 测试方案`：[04-test-plan.md](04-test-plan.md)（`v0.2`，状态 `Approved`，Gate 4 已通过：独立 CR `/tmp/opencode/mob001-gate4-cr-v0.2.md` `APPROVED` + `led` 核验放行，审前 SHA-256 `00131e87f0e20b160dbcf25cadc97aca0680cf4a2c6c0e242da3431d784c0351`）
  - `05 实施工单`：[05-tickets.md](05-tickets.md)（`v1.0`，基于四份已批准基线按 Batch 1 → Batch 2 严格阻塞拓扑拆分，供 `writing-plans` → TDD 逐票派发）

---

# 四份强制前置文档模板说明

这是供 FE、可选 BFF 与多个后端服务使用的全局蓝本。实际需求、数据集、Mock 桩和执行证据保存在需求所属工作区；本索引同时保留模板规范说明。模板说明中的占位符示例、未勾选项和示意图在各阶段文档中按实际需求填写，不能视为批准或实测结果。

模板修订：`v2.0`；官方来源核查日期：`2026-11-10`。这些文档参考公开一手资料并作团队适配，既非 ISO 官方 PRD 模板，也不代表已符合任一标准的全部条款。未引用付费正文；不采用旧 IEEE 830 作为现行依据。

## 先选落点与阅读路径

工作流程与跨仓归属的事实源是 [共用原则](/Users/didi/AGENTS.md) 和 [开发工作流手册](/Users/didi/.agents/workflow/dev-workflow.md)（共享总纲与服务切片见手册 §2.4）。授权、隔离、发布和证据归属按事实源执行，本索引不另建一套跨仓规则。

| 场景 | 文档落点 | 链接与阅读方式 |
| --- | --- | --- |
| 单仓 | 项目已有 bundle/spec 目录；无约定时为 `<实际worktree>/docs/specs/<req-id>/`（如 `docs/specs/mobile-android-compat/`） | 按 01→02→03→04 阅读，同目录相对链接可直接使用 |
| 跨仓共享总纲/共享契约 | 按手册 §2.4，默认在 OW 正式主题的同一需求目录 | 记录共享总纲四文档的实际链接、版本与审批基线，不把本地文件名当作 OW 路径 |
| 各服务切片 | 每个服务 actual worktree 的约定需求目录，仅含本服务四份切片 | 引用共享总纲版本与链接，说明本服务差异；共享契约只引用权威版本，不全文复制 |
| E2E、fixtures、Mock、脚本、报告、trace、日志 | 归属服务的 actual worktree 约定目录 | 用执行记录链接到具体文件；不放会话启动 cwd 或临时集成目录 |

复制四份模板时，**一并复制本 README** 作为需求目录的使用与官方来源索引，保留 S01–S14 的链接和版本信息；若项目已有等价索引，则先迁入所引用来源并将四份文档头部指针改到该真实索引，不能仅复制四份正文后留下 `README.md` 断链。服务切片也遵循这一实例化步骤，索引不复制任何真实共享契约正文。

复制模板后先选择“单仓 / 跨仓总纲 / 服务切片”视角。在每份文档元数据中填入真实关联版本：同目录四份确实存在时使用相对链接，未创建前使用具名待产出状态，不保留悬空本地链接；跨仓总纲和共享契约必须替换为权威链接。批准前逐一检查链接可达，不能留下占位链接、悬空本地链接或把另一 checkout 的证据当作本工作区证据。

| 到达的阶段 | 读取与填写 | 完成条件 |
| --- | --- | --- |
| 业务对齐 | [01 PRD](01-prd.md) | 用户确认业务含义、范围和 AC，Gate 1 对应明确文档版本 |
| 影响识别 | [02 影响分析](02-impact-analysis.md) | 当前基线、受影响服务/调用方、证据、未知项和风险处置足以支撑设计，Gate 2 完成 |
| 技术设计 | [03 技术方案](03-tech-spec.md) | 每个服务职责、契约、失败恢复、兼容与发布顺序有依据，Gate 3 完成 |
| 独立测试设计 | [04 测试方案](04-test-plan.md) | qa 独立设计，独立评审及 led 核验完成，数据/Mock/runner/清理方案可执行，Gate 4 完成 |
| 编码准备 | `to-tickets` → 每票 `writing-plans` → TDD | 四门禁全部通过后才进入编码；TDD 先记录预期失败，再写生产代码 |

qa 可从 PRD 阶段参与，提前发现不可测 AC 和风险遗漏；04 可迭代草拟，定稿与 Gate 4 需依据已通过 Gate 3 的版本。01–04 不替代工单级实施计划或 TDD。

## 共用元数据、状态与评审

四份文档的元数据字段相同，正文按职责裁剪。空白模板默认 `Draft`。状态只使用：

- `Draft`：填写中，尚未送审。
- `InReview`：评审中，记录被审版本及作者以外的评审人。
- `ChangesRequested`：需修改，保留问题、责任人和关闭依据。
- `Approved`：门禁通过，记录审批人、审批时间、精确版本及内容指纹/提交标识（有则填）。

审批绑定文档版本和关联基线。内容变更后更新版本，重新评审受影响门禁；旧版批准记录继续保留。执行记录另记 `未执行 / 通过 / 失败 / 阻塞`，不把 `Executed`、`Verified` 或测试通过填成设计文档状态。批准测试设计不代表任何测试已执行。

| 门禁 | 主责与输入 | 判定与权限边界 |
| --- | --- | --- |
| Gate 1 | led 主导 PRD；fe/rd 提供现状；qa 提供 AC 可测性输入；cr 正式只读评审 PRD | 用户确认业务含义、范围与 AC |
| Gate 2 | fe/rd 提供各服务基线证据，qa 提供风险覆盖输入，cr 正式只读评审，led 核验 | 评审当前基线的影响识别、未知项、验证计划和风险处置；不要求尚未实现的新代码实跑通过。阻碍设计正确性的未知项/未决契约需解决；非阻塞残余风险写明责任人和验收计划 |
| Gate 3 | led 主导总方案；fe/rd 负责各服务设计；qa 提供可测性输入；cr 正式只读评审技术方案 | 技术证据和已授权范围内的常规取舍由 led 核验。新增需求、公共契约取舍按既有授权交用户决策，已批范围不重复确认 |
| Gate 4 | qa 独立编写 04，cr 按独立条件只读评审，led 核验 | 设计完整、覆盖充分且可执行；不要求编码前所有测试已通过。作者不能充当自己的独立 reviewer，led 核验不自动替代独立评审 |

每份文档保留以下评审记录。缺少独立评审条件时标注限制与阻塞，不能把自检写成独立通过。

| 评审版本 | 关联版本基线 | 作者 | 评审人/角色与独立性 | 日期 | 结论 | 问题/处置证据 | 审批对应版本/指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 示例：`v0.1` | 示例：`01 v0.4` | 示例：`fe` | 示例：`cr`（非作者独立评审） | 示例：`YYYY-MM-DD` | 示例：`InReview` / `ChangesRequested` / `Approved` | 示例：评审报告路径与关闭依据 | 示例：版本与 SHA-256 |

## 可追溯 ID 与证据口径

在同一需求命名空间内使用 `<类型>-<需求号>-<服务或shared>-<序号>`（如 `REQ-MOB001-multi-repo-01`）。短表中的 `REQ-<编号>` 等均是该完整 ID 的简写。ID 在改版时保持稳定，删除或替代时保留映射；需求号、服务名不能由文件路径隐式推断。

```mermaid
flowchart LR
    R["需求 REQ 与验收 AC"] --> I["影响 IMP 与风险 RISK"]
    I --> C["契约 CONTRACT 与决策 DEC"]
    C --> T["用例 TC"]
    R --> T
    T --> D["数据 DATA"]
    T --> M["模拟桩 MOCK"]
    T --> E["各服务执行证据 EVID"]
    D --> E
    M --> E
```

| ID | 主记录位置 | 至少关联 |
| --- | --- | --- |
| `REQ`、`AC` | 01 | 业务来源、责任人、可观察结果及度量方法 |
| `IMP`、`RISK` | 02 | REQ/AC、服务/调用方、证据级别、处置人及验证计划 |
| `CONTRACT`、`DEC` | 03 | REQ/AC、IMP/RISK、契约版本或决策依据、消费方与提供方 |
| `TC` | 04 | 服务入口、AC/RISK、CONTRACT/DEC、DATA、MOCK（无则明示真实依赖）、执行证据槽位 |
| `DATA`、`MOCK` | 04 及服务工作区的实际实现 | TC、版本、runId/namespace、构造/命中验证与恢复清理方法 |
| `EVID` | 编码后的各服务执行记录 | TC、runId、版本/资产指纹、环境、命令、退出码、请求/响应/日志/报告路径、结论范围 |

证据标为 `静态核查 / 实跑观测 / 未验证`，并标明“当前基线 / 候选实现 / 实际部署版本”。静态源码、索引结果或 Mock 命中不能升级成真实提供方通过；未知调用方不能因无索引命中而排除。来源登记使用：`来源链接或文件版本 / 可核实事实 / 适用章节 / 裁剪理由 / 未确认项`。

各图表达一个问题：业务流程见 01、影响依赖见 02、技术边界及运行时行为见 03、测试隔离与数据生命周期见 04。图中文字使用中文，标识符和协议名可保留原文。Mermaid flowchart 是近似视图，需要标明视角与图例；不把容器、组件、部署层混为一张“正式 C4 图”。无对应变化的图写 `N/A：<理由与核查依据>`，不补虚构节点。

## 官方参考与适配

下列资料均于 **2026-11-10** 通过 WebSearch/HTTP 抓取核查。标准使用公开目录、摘要和出版元数据，不声称逐条符合。滚动文档不伪造出版年份或最新版本号；实施前还需锁定服务的实际工具版本与 lockfile/build 依赖。

| 编号 | 官方一手来源 | 核实的版本/年份 | 本模板适配章节与边界 |
| --- | --- | --- | --- |
| S01 | [ISO 29148](https://www.iso.org/standard/72089.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/64315)；[IEEE 同标准条目](https://standards.ieee.org/ieee/29148/6937/) | ISO/IEC/IEEE 29148:2018，第 2 版，2018-11 | 01 需求来源、业务规则、可验证 AC、质量约束及追溯；不是本团队 PRD 的官方模板 |
| S02 | [ISO 29119-3](https://www.iso.org/standard/79429.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71834) | ISO/IEC/IEEE 29119-3:2021，第 2 版，2021-10 | 04 的测试计划、设计、用例、数据/环境要求及执行记录分离；本模板为裁剪组合，非原版全文 |
| S03 | [ISO 29119-2](https://www.iso.org/standard/79428.html)；[IEC 同标准条目](https://webstore.iec.ch/en/publication/71833) | ISO/IEC/IEEE 29119-2:2021，第 2 版，2021-10 | 04 的计划、准备、执行与完成判据；四个团队门禁不是该标准规定的门禁 |
| S04 | [IEC 60812](https://webstore.iec.ch/en/publication/26359) | IEC 60812:2018，第 3.0 版，2018-08-10 | 02 失效模式、原因、影响、控制和残余风险。团队量表、优先级、是否采用 RPN 均需自行定义，非标准强制评分 |
| S05 | [C4 diagrams](https://c4model.com/diagrams) | 官方滚动文档，未标独立发布版本/年份；核查快照 2026-11-10 | 03 分别表达上下文、容器、组件，按价值裁剪。官方说明不必四层全画；本模板 Mermaid 为近似 C4 视图 |
| S06 | [arc42 overview](https://arc42.org/overview) | 官方滚动概览，页面未锁定模板发行版本/年份；核查快照 2026-11-10 | 03 上下文、构建块、运行时、部署、决策、质量与风险的组织方式；不是对 arc42 所有章节的逐项实现 |
| S07 | [OpenAPI Specification](https://spec.openapis.org/oas/v3.1.1.html) | 固定引用 OAS 3.1.1，2024-10-24；不声称为最新版本 | 03 HTTP 请求/响应、安全、Schema、示例和版本化产物；RPC/MQ 需采用相应 IDL/消息 Schema，不以 OAS 替代 |
| S08 | [Playwright mock](https://playwright.dev/docs/mock)；[BrowserContext.route](https://playwright.dev/docs/api/class-browsercontext#browser-context-route) | 官方滚动 API 文档；route 在 v1.9 前已存在；实际执行锁项目版本，核查 2026-11-10 | 04 浏览器网络拦截、命中验证、Service Worker 限制、真实网络对照；页面响应 Mock 不是服务提供方验收 |
| S09 | [WireMock faults](https://wiremock.org/docs/simulating-faults/)；[matching](https://wiremock.org/docs/request-matching/) | 官方 OSS 滚动文档，所选能力需与实际 WireMock 版本核对；核查 2026-11-10 | 04 按桩固定延迟、URL/Header/Body 匹配；延迟大于客户端读超时只支撑超时验证，不等同返回 HTTP 504 |
| S10 | [WireMock verifying](https://wiremock.org/docs/verifying/)；[stubbing/removing](https://wiremock.org/docs/stubbing/#removing-stubs) | 官方 OSS 滚动文档，核查 2026-11-10 | 04 请求日志与次数断言、按桩 UUID/本轮 metadata 删除；共享实例不使用全局 reset |
| S11 | [Spring 6.2 Bean Overriding in Tests](https://docs.spring.io/spring-framework/reference/6.2/testing/testcontext-framework/bean-overriding.html) | 固定 6.2 文档线（所读页面源码指向 v6.2.19），核查 2026-11-10（注：2026-12-02 直链返回 404 已记录；Spring 6.2 为模板通用 Java 参考，本需求 Node/RN 不适用） | 04 `src/test` 内 `@TestBean`、`@MockitoBean` 等测试上下文替换；按项目实际版本与 Bean 约束选用，不能证明真实网络行为 |
| S12 | [Testcontainers for Java](https://java.testcontainers.org/features/creating_container/) | 官方滚动文档，页面未锁依赖版本/年份；核查 2026-11-10 | 04 隔离依赖容器、镜像版本、运行时/映射端口和生命周期；测试仍需实际可用的容器运行时，不等同生产环境 |
| S13 | [Java SE 25 Networking Properties](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/net/doc-files/net-properties.html) | Java SE/JDK 25，核查 2026-11-10 | 04 代理属性的适用边界；`http.proxyHost` 不是任意 HTTP client/RPC 通用开关 |
| S14 | [Node CLI --import](https://nodejs.org/api/cli.html#--importmodule) | 官方滚动文档，核查时页面为 Node v26.13.0；不据此要求项目升级 | 04 测试 bootstrap 预加载的边界；预加载模块不自动拦截全部客户端 |

ISO 三个目录页直接 HTTP 抓取返回 403，已用官方域 WebSearch 摘要及可抓取的 IEC 同标准条目交叉确认版本与范围；该限制不扩大为已核查付费条款。未找到并采用可准确对应本模板的 Google/Uber 通用官方设计文档，因此移除泛称背书。
