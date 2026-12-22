// 改动原因：新增 MRA-001 T4 客户端 AI 工作区向导纯模型（零 React/RN/Node 依赖）；业务背景：承载 6 态 UI 状态机、1..20000 需求校验、双通道入口解析、乱序水合防覆盖、纯外链失败人工解除与设置页 AI 草稿校验；影响范围：AiWorkspacePanel.tsx、CreateWorkspaceScreen.tsx、RepoSetsScreen.tsx 与 tests/ai-workspace-model.test.ts
import {
  AiWorkspaceSettingsSchema, // 校验完整 AI 设置结构并补齐默认值
  DEFAULT_CLONE_BASE_DIR, // 默认公共克隆目录常量 ~/paseo-repos
  SafeAliasSchema, // 校验服务目录与子仓别名合法性
  SafeBranchNameSchema, // 校验默认基准分支合法性
  evaluatePlanGate, // 前后端共用门控裁定函数（D-01..D-04）
  resolveWorkspacePlanningPhase, // MRA-002：解析工作区规划阶段（缺失默认回退 ready）
  validateGitUrlBase, // 跨端共享无凭据 Git URL 基础校验（R-02 / DEC-MRA001-04）
  type AiPlanEvent, // 规划订阅事件类型
  type AiProvisionEvent, // 落盘订阅事件类型
  type AiWorkspaceSettings, // AI 设置持久化类型
  type BatchProgress, // MRA-002：后台建仓实时进度类型
  type GetPlanningStateOutput, // MRA-002：规划面板初始查询出参类型
  type LeadDeliveryStatus, // Lead 投递五态枚举
  type MultiRepoMeta, // MRA-002：多仓元数据权威类型
  type PendingPlan, // MRA-002：待确认提案类型
  type PlanGateDecision, // 规划门控裁定结果类型
  type PlanningProgressEvent, // MRA-002：实时进度订阅事件类型
  type ServiceCatalogEntry, // 服务目录单条配置类型
  type WorkspacePlan, // 规划方案 DTO 类型
  type WorkspacePlanRepo, // 规划单仓 DTO 类型
  type WorkspacePlanningPhase, // MRA-002：五态规划阶段枚举
} from "../../shared/schema"; // 从零宿主依赖共享 Schema 导入

export const MAX_REQUIREMENT_TEXT_LENGTH = 20_000; // R-01：trim 后需求文本最大允许字符数
export type CreateScreenEntryMode = "manual" | "ai"; // 新建工作区页顶部双模式枚举
export type AiWizardPhase = "InputReady" | "Planning" | "PreviewReady" | "PreviewBlocked" | "Provisioning" | "Done"; // 01 §3.1 六态 UI 状态机枚举

export interface RequirementValidationResult { // 需求输入校验结果结构
  readonly valid: boolean; // 是否允许发起规划
  readonly code: "ok" | "empty" | "too_long"; // 结构化校验码
  readonly trimmedText: string; // 去除首尾空白后的权威文本
  readonly trimmedLength: number; // trim 后字符长度
  readonly message: string | null; // 面向用户的中文阻断提示
}

export interface PlanStageRecord { // 规划阶段进度条目
  readonly stage: string; // 阶段枚举名
  readonly message: string; // 脱敏进度说明
  readonly timestamp: string; // ISO 时间戳
}

export interface ProvisionStageRecord { // 落盘阶段进度条目
  readonly stage: string; // 阶段枚举名
  readonly repoKey?: string; // 所属仓库 key
  readonly message: string; // 脱敏进度说明
  readonly completedRepos: number; // 已完成仓数
  readonly totalRepos: number; // 总仓数
  readonly timestamp: string; // ISO 时间戳
}

export interface AiNoticeItem { // 非阻断告警条目
  readonly code: string; // 告警码
  readonly message: string; // 脱敏说明
}

export interface AiRollbackNotice { // 分界点前回滚通知结构
  readonly reason: string; // 回滚原因码
  readonly failedRepoKey: string | null; // 触发失败的仓 key
  readonly message: string; // 脱敏错误说明
  readonly rollbackClean: boolean; // 是否完全干净回滚
  readonly orphanedWorkspaceId: string | null; // 宿主 archive 补偿失败时暴露的孤儿工作区 ID
  readonly cleanupErrors: readonly string[]; // 回滚/补偿失败明细
  readonly preservedClonedPaths: readonly string[]; // 保留的有效公共克隆仓目录列表
}

export interface AiDoneResult { // 越过分界点后的工作区与 Lead 终态结构
  readonly workspaceId: string; // 已提交工作区 ID
  readonly workspaceKind: "single" | "multi"; // 工作区形态
  readonly rootDir: string; // 工作区根目录
  readonly leadStatus: LeadDeliveryStatus; // Lead 投递状态
  readonly leadAgentId: string | null; // 唯一 Lead Agent ID（跳过或创建失败为 null）
  readonly leadMessageId: string | null; // 固定幂等消息 ID（供失败重发复用）
  readonly leadWarning: string | null; // 非阻断告警文案
}

export interface ActivePlanJobSnapshot { // 改动原因：将规划活跃订阅快照提升进受控状态机（CR-P1-02）；业务背景：切换「手动配置」卸载面板后仍由顶层宿主持有订阅入参，防止丢订阅与丢终态；影响范围：ai-workspace-model.ts、AiWorkspacePanel.tsx、CreateWorkspaceScreen.tsx
  readonly jobId: string; // 活跃规划任务 ID
  readonly requirementText: string; // 提交瞬间锁定的需求文本（已 trim）
  readonly autoCreate: boolean; // 提交瞬间锁定的免确认开关
  readonly plannerProfileIdOverride: string | null; // 提交瞬间锁定的 Planner Profile 覆写
} // 结束 ActivePlanJobSnapshot

export interface ActiveProvisionJobSnapshot { // 改动原因：将落盘活跃订阅快照提升进受控状态机（CR-P1-02）；业务背景：落盘期间切换模式绝不卸载订阅，保证 completed / rolled_back 终态唯一消费；影响范围：ai-workspace-model.ts、AiWorkspacePanel.tsx、CreateWorkspaceScreen.tsx
  readonly jobId: string; // 活跃落盘任务 ID
  readonly plan: WorkspacePlan; // 提交瞬间锁定的权威规划方案
  readonly startLead: boolean; // 提交瞬间锁定的 Lead 启动开关
  readonly leadProfileIdOverride: string | null; // 提交瞬间锁定的 Lead Profile 覆写
} // 结束 ActiveProvisionJobSnapshot

export interface AiWorkspaceWizardState { // AI 向导完整受控状态
  readonly phase: AiWizardPhase; // 当前 UI 六态
  readonly requirementText: string; // 需求输入草稿（切 Tab、取消、失败均保留）
  readonly autoCreate: boolean; // 免确认全自动直建开关（默认关）
  readonly startLead: boolean; // 建区后自动启动 Lead 会话开关（默认开）
  readonly plannerProfileIdOverride: string | null; // 按次覆写 Planner Profile ID
  readonly leadProfileIdOverride: string | null; // 按次覆写 Lead Profile ID
  readonly advancedOptionsExpanded: boolean; // 输入区可选覆写折叠态
  readonly activePlanJobId: string | null; // 当前活跃规划任务 ID
  readonly activePlanSnapshot: ActivePlanJobSnapshot | null; // 改动原因：持久化活跃规划订阅入参快照（CR-P1-02）；业务背景：脱离面板本地 ref 生命周期，切模式不丢失订阅；影响范围：ai-workspace-model.ts、AiWorkspacePanel.tsx
  readonly planStages: readonly PlanStageRecord[]; // 规划阶段日志
  readonly planWarnings: readonly AiNoticeItem[]; // 规划非阻断告警
  readonly planError: { readonly code: string; readonly message: string } | null; // 规划失败错误
  readonly planNotice: string | null; // 规划取消等提示
  readonly usedProvider: string | null; // 实际执行规划的 Provider
  readonly usedModeId: string | null; // 实际生效的只读模式 ID
  readonly cancellingPlan: boolean; // 是否正在取消规划
  readonly plan: WorkspacePlan | null; // 当前预览/落盘方案
  readonly gate: PlanGateDecision | null; // 当前门控裁定结果
  readonly hydrating: boolean; // 是否正在执行确定性水合预检
  readonly hydrateRevision: number; // 编辑递增版本号（防乱序水合回包覆盖新方案）
  readonly hydrateError: string | null; // 水合调用异常文案
  readonly dirtySinceHydrate: boolean; // 编辑后是否尚未完成最新水合预检
  readonly activeProvisionJobId: string | null; // 当前活跃落盘任务 ID
  readonly activeProvisionSnapshot: ActiveProvisionJobSnapshot | null; // 改动原因：持久化活跃落盘订阅入参快照（CR-P1-02）；业务背景：落盘期间切换「手动配置」仍保持单实例订阅不中断；影响范围：ai-workspace-model.ts、AiWorkspacePanel.tsx
  readonly provisionStages: readonly ProvisionStageRecord[]; // 落盘阶段日志
  readonly provisionWarnings: readonly AiNoticeItem[]; // 落盘告警
  readonly committed: { readonly workspaceId: string; readonly workspaceKind: "single" | "multi"; readonly rootDir: string } | null; // 分界点已越过记录
  readonly leadCreated: { readonly workspaceId: string; readonly leadAgentId: string } | null; // 唯一 Lead 已创建记录
  readonly cancellingProvision: boolean; // 是否正在取消落盘
  readonly rollbackNotice: AiRollbackNotice | null; // 分界点前回滚通知
  readonly disconnectNotice: string | null; // 订阅断连不确定结果提示（禁自动重提）
  readonly doneResult: AiDoneResult | null; // 越过分界点终态结果
  readonly resendState: { readonly sending: boolean; readonly sent: boolean; readonly error: string | null }; // 分界点后重发 Lead 状态
}

export type AiWorkspaceAction = // 全部状态机动作联合类型
  | { readonly type: "SET_REQUIREMENT_TEXT"; readonly text: string }
  | { readonly type: "SET_AUTO_CREATE"; readonly value: boolean }
  | { readonly type: "SET_START_LEAD"; readonly value: boolean }
  | { readonly type: "SET_PLANNER_PROFILE_OVERRIDE"; readonly profileId: string | null }
  | { readonly type: "SET_LEAD_PROFILE_OVERRIDE"; readonly profileId: string | null }
  | { readonly type: "TOGGLE_ADVANCED_OPTIONS" }
  | { readonly type: "START_PLAN"; readonly jobId: string }
  | { readonly type: "MARK_PLAN_CANCELLING" }
  | { readonly type: "PLAN_EVENT"; readonly event: AiPlanEvent; readonly autoProvisionJobId?: string }
  | { readonly type: "PLAN_DISCONNECTED"; readonly message?: string }
  | { readonly type: "RETURN_TO_INPUT" }
  | { readonly type: "UPDATE_PLAN_META"; readonly patch: Partial<Pick<WorkspacePlan, "title" | "slug">> }
  | { readonly type: "SET_WORKSPACE_KIND"; readonly kind: "single" | "multi" }
  | { readonly type: "TOGGLE_REPO_SELECTED"; readonly repoKey: string; readonly selected: boolean }
  | { readonly type: "UPDATE_REPO"; readonly repoKey: string; readonly patch: Partial<Pick<WorkspacePlanRepo, "alias" | "branchMode" | "baseBranch" | "branch" | "gitUrl" | "serviceName">> }
  | { readonly type: "ADD_PLAN_REPO"; readonly repo: WorkspacePlanRepo }
  | { readonly type: "REMOVE_PLAN_REPO"; readonly repoKey: string }
  | { readonly type: "CONFIRM_EXTERNAL_ONLY_MANUAL" }
  | { readonly type: "HYDRATE_STARTED"; readonly revision: number }
  | { readonly type: "HYDRATE_SUCCEEDED"; readonly revision: number; readonly plan: WorkspacePlan; readonly gate: PlanGateDecision }
  | { readonly type: "HYDRATE_FAILED"; readonly revision: number; readonly error: string }
  | { readonly type: "START_PROVISION"; readonly jobId: string }
  | { readonly type: "MARK_PROVISION_CANCELLING" }
  | { readonly type: "PROVISION_EVENT"; readonly event: AiProvisionEvent }
  | { readonly type: "PROVISION_DISCONNECTED"; readonly message?: string }
  | { readonly type: "RESEND_LEAD_STARTED" }
  | { readonly type: "RESEND_LEAD_FINISHED"; readonly sent: boolean; readonly error: string | null }
  | { readonly type: "RESET_AFTER_DONE" };

/** 构造新建 AI 向导初始状态。 */
export function createInitialAiWorkspaceState(): AiWorkspaceWizardState {
  return {
    phase: "InputReady", // 默认停在输入就绪态
    requirementText: "", // 空需求草稿
    autoCreate: false, // 默认关闭免确认直建（D-01）
    startLead: true, // 默认建区后自动启动 Lead
    plannerProfileIdOverride: null, // 默认沿用设置或宿主推荐
    leadProfileIdOverride: null, // 默认沿用设置或宿主推荐
    advancedOptionsExpanded: false, // 可选覆写默认折叠
    activePlanJobId: null, // 无活跃规划任务
    activePlanSnapshot: null, // 改动原因：初始化空规划订阅快照（CR-P1-02）；业务背景：与 activePlanJobId 保持严格同步；影响范围：ai-workspace-model.ts
    planStages: [], // 空进度列表
    planWarnings: [], // 空告警列表
    planError: null, // 无规划错误
    planNotice: null, // 无规划提示
    usedProvider: null, // 未执行规划
    usedModeId: null, // 未执行规划
    cancellingPlan: false, // 非取消中
    plan: null, // 暂无方案
    gate: null, // 暂无门控裁定
    hydrating: false, // 非水合中
    hydrateRevision: 0, // 初始版本号 0
    hydrateError: null, // 无水合错误
    dirtySinceHydrate: false, // 未编辑
    activeProvisionJobId: null, // 无活跃落盘任务
    activeProvisionSnapshot: null, // 改动原因：初始化空落盘订阅快照（CR-P1-02）；业务背景：与 activeProvisionJobId 保持严格同步；影响范围：ai-workspace-model.ts
    provisionStages: [], // 空落盘阶段
    provisionWarnings: [], // 空落盘告警
    committed: null, // 未越过分界点
    leadCreated: null, // 尚未创建 Lead
    cancellingProvision: false, // 非取消中
    rollbackNotice: null, // 无回滚提示
    disconnectNotice: null, // 无断连提示
    doneResult: null, // 无终态结果
    resendState: { sending: false, sent: false, error: null }, // 初始重发态
  };
}

/** 生成客户端唯一任务 ID（零 Node 依赖）。 */
export function createAiJobId(prefix: "plan" | "prov"): string {
  return `mra-${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; // 组合时间戳与短随机串满足 1..64 长度约束
}

/** 双通道解析新建页初始模式：优先 `params.entry`，缺失时兜底 URL query `?entry=ai`，旧 `setId`/缺省保持 `manual`（TC-MRA001-01 / GAP-03）。 */
export function resolveInitialEntryMode(input: {
  readonly params?: Readonly<Record<string, string | undefined>>; // 宿主传入屏幕参数
  readonly search?: string | null; // 可选 URL search 字符串（测试注入或 window.location.search）
}): CreateScreenEntryMode {
  const paramEntry = input.params?.entry?.trim().toLowerCase(); // 读取路由参数 entry
  if (paramEntry === "ai") return "ai"; // params.entry=ai 直达 AI 模式
  if (paramEntry === "manual") return "manual"; // 显式 manual 覆盖 URL query
  const globalLoc = typeof globalThis !== "undefined" && "location" in globalThis ? (globalThis as unknown as { location?: { search?: string } }).location : undefined; // 通过 unknown 断言安全读取浏览器 location 对象，避免无 DOM lib 时触发 TS2352
  const rawSearch = input.search ?? (typeof globalLoc?.search === "string" ? globalLoc.search : ""); // 浏览器环境读取 URL query 兜底，非浏览器回退空串
  if (rawSearch) {
    const cleaned = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch; // 剥离前导问号
    for (const pair of cleaned.split("&")) { // 逐项解析 query 键值避免额外依赖
      const eqIdx = pair.indexOf("="); // 查找键值分隔符
      if (eqIdx === -1) continue; // 忽略无值段
      const key = pair.slice(0, eqIdx).trim().toLowerCase(); // 提取键名
      if (key !== "entry") continue; // 仅关注 entry 参数
      const val = decodeURIComponent(pair.slice(eqIdx + 1)).trim().toLowerCase(); // 解码参数值
      if (val === "ai") return "ai"; // URL ?entry=ai 兜底直达 AI 模式
      if (val === "manual") return "manual"; // URL ?entry=manual 明确手动模式
    }
  }
  return "manual"; // 缺省与旧 setId 路由保持手动模式，零破坏 MRW-001
}

/** R-01：按共享 Schema 同口径校验需求文本（trim 后 1..20000 字符）。 */
export function validateRequirementText(rawText: string): RequirementValidationResult {
  const trimmedText = rawText.trim(); // 与 AiPlanWatchInputSchema 后置 trim 保持一致
  const trimmedLength = trimmedText.length; // 统计有效字符数
  if (trimmedLength === 0) {
    return { valid: false, code: "empty", trimmedText, trimmedLength, message: "请输入需求描述、单号或文档链接" }; // 拦截空串与纯空白
  }
  if (trimmedLength > MAX_REQUIREMENT_TEXT_LENGTH) {
    return {
      valid: false,
      code: "too_long",
      trimmedText,
      trimmedLength,
      message: `需求描述超过 ${MAX_REQUIREMENT_TEXT_LENGTH} 字符上限（当前 ${trimmedLength} 字），请精简或改贴文档链接`, // 给出精确长度引导
    };
  }
  return { valid: true, code: "ok", trimmedText, trimmedLength, message: null }; // 合法放行
}

/** 按当前已选仓数与锁定态推导工作区形态（R-04：>=2 仓固定 multi；1 仓默认 single，可手切锁定 multi）。 */
export function normalizeWorkspaceKindForSelection(
  repos: readonly WorkspacePlanRepo[], // 当前方案仓库列表
  lockedMulti: boolean, // 用户是否手动锁定 multi
): { readonly workspaceKind: "single" | "multi"; readonly workspaceKindLockedMulti: boolean } {
  const selectedCount = repos.filter((r) => r.selected).length; // 统计有效勾选仓数
  if (selectedCount >= 2) return { workspaceKind: "multi", workspaceKindLockedMulti: false }; // 多仓自动归 multi 并解除单仓锁定标志
  if (selectedCount === 1) return { workspaceKind: lockedMulti ? "multi" : "single", workspaceKindLockedMulti: lockedMulti }; // 单仓尊重锁定标记
  return { workspaceKind: lockedMulti ? "multi" : "single", workspaceKindLockedMulti: lockedMulti }; // 0 仓保持当前倾向
}

// 内部辅助：基于编辑后的方案递增版本号并本地重算乐观门控（仍需服务端 aiPlanHydrateRpc 权威确认）
function applyPlanEdit(state: AiWorkspaceWizardState, nextPlan: WorkspacePlan): AiWorkspaceWizardState {
  const nextGate = evaluatePlanGate(nextPlan, false); // 预览页内编辑一律停留在预览态重算门控
  return {
    ...state,
    plan: nextPlan, // 写入编辑后方案
    gate: nextGate, // 更新乐观门控裁定
    phase: nextGate.targetState === "PreviewBlocked" ? "PreviewBlocked" : "PreviewReady", // 同步预览阻塞/就绪态
    hydrateRevision: state.hydrateRevision + 1, // 递增版本号防旧水合回包覆盖
    dirtySinceHydrate: true, // 标记待服务端水合权威校验
    hydrateError: null, // 清除旧水合错误
    rollbackNotice: null, // 编辑后清除旧回滚横幅
    disconnectNotice: null, // 清除旧断连提示
  };
}

/** 6 态 AI 工作区向导纯 Reducer（严守状态机迁移、乱序保护与草稿保留）。 */
export function aiWorkspaceReducer(state: AiWorkspaceWizardState, action: AiWorkspaceAction): AiWorkspaceWizardState {
  switch (action.type) {
    case "SET_REQUIREMENT_TEXT":
      return { ...state, requirementText: action.text, planError: null, planNotice: null }; // 更新草稿并清除旧错误提示
    case "SET_AUTO_CREATE":
      return { ...state, autoCreate: action.value }; // 切换免确认直建开关
    case "SET_START_LEAD":
      return { ...state, startLead: action.value }; // 切换自动启动 Lead 开关
    case "SET_PLANNER_PROFILE_OVERRIDE":
      return { ...state, plannerProfileIdOverride: action.profileId }; // 覆写 Planner Profile
    case "SET_LEAD_PROFILE_OVERRIDE":
      return { ...state, leadProfileIdOverride: action.profileId }; // 覆写 Lead Profile
    case "TOGGLE_ADVANCED_OPTIONS":
      return { ...state, advancedOptionsExpanded: !state.advancedOptionsExpanded }; // 切换可选覆写折叠态
    case "START_PLAN": {
      const check = validateRequirementText(state.requirementText); // 提交前强制复核 R-01 边界
      if (!check.valid || state.activePlanJobId || state.activeProvisionJobId) return state; // 非法输入或存在活跃任务时阻断
      return {
        ...state,
        phase: "Planning", // 进入规划中态
        activePlanJobId: action.jobId, // 绑定唯一活跃规划任务 ID
        activePlanSnapshot: { // 改动原因：在状态机内锁定不可变规划订阅快照（CR-P1-02）；业务背景：由模式切换外层的 AiJobSubscriptionHost 消费，面板卸载不丢订阅；影响范围：ai-workspace-model.ts
          jobId: action.jobId, // 绑定本次规划任务 ID
          requirementText: check.trimmedText, // 锁定 trim 后需求文本
          autoCreate: state.autoCreate, // 锁定提交瞬间免确认开关
          plannerProfileIdOverride: state.plannerProfileIdOverride, // 锁定 Planner Profile 覆写
        }, // 结束规划快照写入
        planStages: [], // 重置阶段流
        planWarnings: [], // 重置规划告警
        planError: null, // 清除历史错误
        planNotice: null, // 清除历史取消提示
        cancellingPlan: false, // 重置取消态
        disconnectNotice: null, // 清除历史断连提示
      };
    }
    case "MARK_PLAN_CANCELLING":
      return state.activePlanJobId ? { ...state, cancellingPlan: true } : state; // 标记取消受理中
    case "PLAN_EVENT": {
      const { event } = action;
      if (!state.activePlanJobId || event.jobId !== state.activePlanJobId) return state; // 丢弃过期旧任务事件（TC-MRA001-10）
      if (event.type === "progress") {
        return { ...state, planStages: [...state.planStages, { stage: event.stage, message: event.message, timestamp: event.timestamp }] }; // 追加规划阶段进度
      }
      if (event.type === "warning") {
        return { ...state, planWarnings: [...state.planWarnings, { code: event.code, message: event.message }] }; // 记录非阻断规划告警
      }
      if (event.type === "cancelled") {
        return {
          ...state,
          phase: "InputReady", // 主动取消回到输入态并保留全部草稿
          activePlanJobId: null, // 解除活跃订阅
          activePlanSnapshot: null, // 改动原因：终态同步清空规划订阅快照（CR-P1-02）；业务背景：保证订阅卸载且终态仅消费一次；影响范围：ai-workspace-model.ts
          cancellingPlan: false, // 复位取消态
          planNotice: event.message || "已取消规划", // 展示明确取消反馈
        };
      }
      if (event.type === "failed") {
        return {
          ...state,
          phase: "InputReady", // 失败/超时回到输入态并保留全部草稿
          activePlanJobId: null, // 解除活跃订阅
          activePlanSnapshot: null, // 改动原因：终态同步清空规划订阅快照（CR-P1-02）；业务背景：保证订阅卸载且终态仅消费一次；影响范围：ai-workspace-model.ts
          cancellingPlan: false, // 复位取消态
          planError: { code: event.code, message: event.message }, // 保留精确错误码以区分超时与格式异常
        };
      }
      // plan_ready：按权威 gate 裁定流转（D-01..D-04）
      const lockedAutoCreate = state.activePlanSnapshot?.autoCreate ?? state.autoCreate; // 改动原因：优先采用提交瞬间锁定的免确认快照（CR-P1-02）；业务背景：避免运行期状态波动导致直建行为漂移；影响范围：ai-workspace-model.ts
      const authoritativeGate = evaluatePlanGate(event.plan, lockedAutoCreate); // 两端对齐复核门控裁定
      const finalGate: PlanGateDecision = event.gate.targetState === "PreviewBlocked" || authoritativeGate.targetState === "PreviewBlocked"
        ? (authoritativeGate.targetState === "PreviewBlocked" ? authoritativeGate : event.gate) // 任一端阻断即从严取阻断
        : event.gate; // 否则沿用服务端权威裁定
      if (finalGate.targetState === "Provisioning" && lockedAutoCreate && action.autoProvisionJobId) {
        return {
          ...state,
          phase: "Provisioning", // D-02：免确认 0 阻断 0 外链失败直接落盘
          activePlanJobId: null, // 关闭规划订阅
          activePlanSnapshot: null, // 改动原因：规划终态清空规划快照（CR-P1-02）；业务背景：确保规划订阅立即卸载；影响范围：ai-workspace-model.ts
          cancellingPlan: false, // 复位取消态
          plan: event.plan, // 写入方案
          gate: finalGate, // 写入裁定
          usedProvider: event.usedProvider, // 记录实际 Provider
          usedModeId: event.usedModeId, // 记录实际只读模式
          dirtySinceHydrate: false, // 刚完成服务端水合
          hydrating: false, // 非水合中
          activeProvisionJobId: action.autoProvisionJobId, // 立即挂载唯一 ProvisionJob 订阅
          activeProvisionSnapshot: { // 改动原因：同步锁定免确认直建的落盘订阅快照（CR-P1-02）；业务背景：即便用户此时停留在「手动配置」页也能无缝续跑落盘并消费唯一终态；影响范围：ai-workspace-model.ts
            jobId: action.autoProvisionJobId, // 落盘任务 ID
            plan: event.plan, // 锁定权威方案
            startLead: state.startLead, // 锁定 Lead 启动开关
            leadProfileIdOverride: state.leadProfileIdOverride, // 锁定 Lead Profile 覆写
          }, // 结束落盘快照写入
          provisionStages: [], // 重置落盘进度
          provisionWarnings: [], // 重置落盘告警
          committed: null, // 重置分界点状态
          leadCreated: null, // 重置 Lead 状态
          rollbackNotice: null, // 清空旧回滚提示
        };
      }
      return {
        ...state,
        phase: finalGate.targetState === "PreviewBlocked" ? "PreviewBlocked" : "PreviewReady", // D-01 / D-03 / D-04 停在对应预览态
        activePlanJobId: null, // 关闭规划订阅
        activePlanSnapshot: null, // 改动原因：规划终态清空规划快照（CR-P1-02）；业务背景：卸载规划订阅并阻止重复消费；影响范围：ai-workspace-model.ts
        cancellingPlan: false, // 复位取消态
        plan: event.plan, // 写入方案
        gate: finalGate, // 写入门控裁定
        usedProvider: event.usedProvider, // 记录实际 Provider
        usedModeId: event.usedModeId, // 记录实际只读模式
        dirtySinceHydrate: false, // 刚完成服务端水合
        hydrating: false, // 非水合中
      };
    }
    case "PLAN_DISCONNECTED":
      return {
        ...state,
        phase: "InputReady", // 规划流断连退回输入态并保留草稿
        activePlanJobId: null, // 清除活跃任务
        activePlanSnapshot: null, // 改动原因：断连时清空规划订阅快照（CR-P1-02）；业务背景：防止重渲染重建已中断任务；影响范围：ai-workspace-model.ts
        cancellingPlan: false, // 复位取消态
        disconnectNotice: action.message ?? "规划连接已断开，请重试规划（已保留全部输入）", // 清晰提示用户手动重试
      };
    case "RETURN_TO_INPUT":
      if (state.phase !== "PreviewReady" && state.phase !== "PreviewBlocked") return state; // 仅预览态可退回输入修改重跑
      return { ...state, phase: "InputReady", planError: null, planNotice: null, hydrateError: null }; // 保留原草稿回到输入态
    case "UPDATE_PLAN_META": {
      if (!state.plan) return state; // 无方案时忽略
      return applyPlanEdit(state, { ...state.plan, ...action.patch }); // 更新标题/slug 并触发重检版本号
    }
    case "SET_WORKSPACE_KIND": {
      if (!state.plan) return state; // 无方案时忽略
      const selectedCount = state.plan.repos.filter((r) => r.selected).length; // 统计选中仓数
      if (selectedCount >= 2 && action.kind === "single") return state; // >=2 仓固定 multi 禁止切 single
      const nextLockedMulti = selectedCount === 1 && action.kind === "multi"; // 单仓切 multi 时记录锁定标记
      return applyPlanEdit(state, { ...state.plan, workspaceKind: action.kind, workspaceKindLockedMulti: nextLockedMulti }); // 写回并触发重检
    }
    case "TOGGLE_REPO_SELECTED": {
      if (!state.plan) return state; // 无方案时忽略
      const nextRepos = state.plan.repos.map((r) => (r.key === action.repoKey ? { ...r, selected: action.selected } : r)); // 更新勾选态
      const kindInfo = normalizeWorkspaceKindForSelection(nextRepos, state.plan.workspaceKindLockedMulti); // 自动重算形态
      const resolvedByUser = state.plan.externalOnlyFailedResolvedByUser || action.selected; // 用户主动勾选仓库即显式解除纯外链失败阻断（TC-MRA001-15）
      return applyPlanEdit(state, {
        ...state.plan,
        repos: nextRepos,
        workspaceKind: kindInfo.workspaceKind,
        workspaceKindLockedMulti: kindInfo.workspaceKindLockedMulti,
        externalOnlyFailedResolvedByUser: resolvedByUser,
      });
    }
    case "UPDATE_REPO": {
      if (!state.plan) return state; // 无方案时忽略
      const nextRepos = state.plan.repos.map((r) => (r.key === action.repoKey ? { ...r, ...action.patch } : r)); // 精准更新目标仓配置
      return applyPlanEdit(state, { ...state.plan, repos: nextRepos }); // 触发防抖水合重算
    }
    case "ADD_PLAN_REPO": {
      if (!state.plan) return state; // 无方案时忽略
      const exists = state.plan.repos.some((r) => r.key === action.repo.key || (r.repoRoot && action.repo.repoRoot && r.repoRoot === action.repo.repoRoot)); // 避免重复添加同一仓
      const nextRepos = exists
        ? state.plan.repos.map((r) => (r.key === action.repo.key || (r.repoRoot && r.repoRoot === action.repo.repoRoot) ? { ...r, selected: true } : r)) // 已存在则确保勾选
        : [...state.plan.repos, { ...action.repo, selected: true }]; // 不存在则追加并勾选
      const kindInfo = normalizeWorkspaceKindForSelection(nextRepos, state.plan.workspaceKindLockedMulti); // 重算单/多仓形态
      return applyPlanEdit(state, {
        ...state.plan,
        repos: nextRepos,
        workspaceKind: kindInfo.workspaceKind,
        workspaceKindLockedMulti: kindInfo.workspaceKindLockedMulti,
        externalOnlyFailedResolvedByUser: true, // 用户主动新增/选入仓库即显式解除纯外链失败阻断（P1-02）
      });
    }
    case "REMOVE_PLAN_REPO": {
      if (!state.plan) return state; // 无方案时忽略
      const nextRepos = state.plan.repos.filter((r) => r.key !== action.repoKey); // 移除目标仓
      const kindInfo = normalizeWorkspaceKindForSelection(nextRepos, state.plan.workspaceKindLockedMulti); // 重算形态
      return applyPlanEdit(state, {
        ...state.plan,
        repos: nextRepos,
        workspaceKind: kindInfo.workspaceKind,
        workspaceKindLockedMulti: kindInfo.workspaceKindLockedMulti,
      });
    }
    case "CONFIRM_EXTERNAL_ONLY_MANUAL": {
      if (!state.plan) return state; // 无方案时忽略
      return applyPlanEdit(state, { ...state.plan, externalOnlyFailedResolvedByUser: true }); // 用户显式确认已选仓库以解除 D-03 纯外链失败阻断
    }
    case "HYDRATE_STARTED":
      return action.revision === state.hydrateRevision ? { ...state, hydrating: true, hydrateError: null } : state; // 仅最新版本号置加载态
    case "HYDRATE_SUCCEEDED": {
      if (action.revision !== state.hydrateRevision) return state; // 丢弃乱序迟到的旧水合响应（TC-MRA001-14）
      const nextGate = action.gate; // 采纳服务端权威门控裁定
      return {
        ...state,
        plan: action.plan, // 写入服务端最新水合方案
        gate: nextGate, // 写入最新门控裁定
        phase: nextGate.targetState === "PreviewBlocked" ? "PreviewBlocked" : "PreviewReady", // 同步预览状态
        hydrating: false, // 结束加载态
        dirtySinceHydrate: false, // 标记与服务端水合同步
        hydrateError: null, // 清除旧错误
      };
    }
    case "HYDRATE_FAILED":
      if (action.revision !== state.hydrateRevision) return state; // 忽略过期失败
      return { ...state, hydrating: false, hydrateError: action.error }; // 保留 dirtySinceHydrate 允许一键重试预检
    case "START_PROVISION": {
      if (!canConfirmProvision(state) || !state.plan) return state; // 严格门控：仅 0 阻断且已完成最新水合时放行
      return {
        ...state,
        phase: "Provisioning", // 进入确定性落盘态
        activeProvisionJobId: action.jobId, // 绑定唯一落盘任务 ID
        activeProvisionSnapshot: { // 改动原因：在状态机内锁定不可变落盘订阅快照（CR-P1-02）；业务背景：由模式切换外层的 AiJobSubscriptionHost 持久化挂载，切换「手动配置」不丢订阅；影响范围：ai-workspace-model.ts
          jobId: action.jobId, // 落盘任务 ID
          plan: state.plan, // 锁定用户确认后的权威方案
          startLead: state.startLead, // 锁定 Lead 启动开关
          leadProfileIdOverride: state.leadProfileIdOverride, // 锁定 Lead Profile 覆写
        }, // 结束落盘快照写入
        provisionStages: [], // 重置阶段流
        provisionWarnings: [], // 重置告警
        committed: null, // 重置分界点记录
        leadCreated: null, // 重置 Lead 记录
        cancellingProvision: false, // 重置取消态
        rollbackNotice: null, // 清空旧回滚提示
        disconnectNotice: null, // 清空旧断连提示
      };
    }
    case "MARK_PROVISION_CANCELLING":
      return state.activeProvisionJobId ? { ...state, cancellingProvision: true } : state; // 标记取消受理中
    case "PROVISION_EVENT": {
      const { event } = action;
      if (!state.activeProvisionJobId || event.jobId !== state.activeProvisionJobId) return state; // 丢弃非当前任务事件
      if (event.type === "progress") {
        return {
          ...state,
          provisionStages: [
            ...state.provisionStages,
            {
              stage: event.stage,
              repoKey: event.repoKey,
              message: event.message,
              completedRepos: event.completedRepos,
              totalRepos: event.totalRepos,
              timestamp: event.timestamp,
            },
          ],
        };
      }
      if (event.type === "warning") {
        return { ...state, provisionWarnings: [...state.provisionWarnings, { code: event.code, message: event.message }] };
      }
      if (event.type === "committed") {
        return {
          ...state,
          committed: { workspaceId: event.workspaceId, workspaceKind: event.workspaceKind, rootDir: event.rootDir }, // 标记已越过 ProvisionCommitPoint
        };
      }
      if (event.type === "lead_created") {
        return { ...state, leadCreated: { workspaceId: event.workspaceId, leadAgentId: event.leadAgentId } }; // 记录唯一已建 Lead
      }
      if (event.type === "completed") {
        return {
          ...state,
          phase: "Done", // 进入已建区完成态（含分界点后告警态）
          activeProvisionJobId: null, // 关闭落盘订阅
          activeProvisionSnapshot: null, // 改动原因：落盘完成终态清空快照（CR-P1-02）；业务背景：保证订阅卸载且终态唯一消费；影响范围：ai-workspace-model.ts
          cancellingProvision: false, // 复位取消态
          committed: { workspaceId: event.workspaceId, workspaceKind: event.workspaceKind, rootDir: event.rootDir }, // 确保保留工作区坐标
          doneResult: {
            workspaceId: event.workspaceId,
            workspaceKind: event.workspaceKind,
            rootDir: event.rootDir,
            leadStatus: event.leadStatus,
            leadAgentId: event.leadAgentId,
            leadMessageId: event.leadMessageId,
            leadWarning: event.leadWarning,
          },
          resendState: { sending: false, sent: event.leadStatus === "sent", error: null }, // 初始化分界点后重发态
        };
      }
      // rolled_back：分界点前失败或取消回滚后，按重新水合方案退回预览页
      return {
        ...state,
        phase: event.rehydratedGate.targetState === "PreviewBlocked" ? "PreviewBlocked" : "PreviewReady", // 落回对应预览态
        activeProvisionJobId: null, // 关闭订阅
        activeProvisionSnapshot: null, // 改动原因：回滚终态清空落盘快照（CR-P1-02）；业务背景：卸载订阅并防止重复消费终态；影响范围：ai-workspace-model.ts
        cancellingProvision: false, // 复位取消态
        plan: event.rehydratedPlan, // 写入自动重新水合的最新方案
        gate: event.rehydratedGate, // 写入最新门控裁定
        dirtySinceHydrate: false, // 已由服务端完成重水合
        hydrating: false, // 非水合中
        rollbackNotice: {
          reason: event.reason,
          failedRepoKey: event.failedRepoKey,
          message: event.message,
          rollbackClean: event.rollbackClean,
          orphanedWorkspaceId: event.orphanedWorkspaceId ?? null,
          cleanupErrors: event.cleanupErrors,
          preservedClonedPaths: event.preservedClonedPaths,
        },
      };
    }
    case "PROVISION_DISCONNECTED":
      return {
        ...state,
        activeProvisionJobId: null, // 卸载异常订阅
        activeProvisionSnapshot: null, // 改动原因：断连清空落盘快照（CR-P1-02）；业务背景：严禁切回模式自动重提落盘；影响范围：ai-workspace-model.ts
        cancellingProvision: false, // 复位取消态
        disconnectNotice: action.message ?? "连接已断开，请刷新侧边栏核实工作区是否已创建（请勿盲目重复提交）", // 01 §5 断连不确定口径
      };
    case "RESEND_LEAD_STARTED":
      return { ...state, resendState: { ...state.resendState, sending: true, error: null } }; // 标记幂等重发中
    case "RESEND_LEAD_FINISHED":
      return {
        ...state,
        doneResult: state.doneResult && action.sent
          ? { ...state.doneResult, leadStatus: "sent", leadWarning: null } // 送达后清除非阻断告警
          : state.doneResult,
        resendState: { sending: false, sent: action.sent, error: action.error }, // 记录重发结果
      };
    case "RESET_AFTER_DONE":
      return {
        ...createInitialAiWorkspaceState(),
        autoCreate: state.autoCreate, // 保留本次偏好
        startLead: state.startLead, // 保留本次偏好
      };
    default:
      return state;
  }
}

/** 衍生选择器：当前是否允许发起智能规划。 */
export function canSubmitPlan(state: AiWorkspaceWizardState): boolean {
  return state.phase === "InputReady" && !state.activePlanJobId && !state.activeProvisionJobId && validateRequirementText(state.requirementText).valid;
}

/** 改动原因：新增活跃 AI 任务判定选择器（CR-P1-02）；业务背景：供顶层向导页判断规划或落盘订阅是否在后台持续运行；影响范围：CreateWorkspaceScreen.tsx、ai-workspace-model.ts。 */
export function hasActiveAiJob(state: AiWorkspaceWizardState): boolean { // 判定是否存在活跃规划或落盘订阅任务
  return Boolean(state.activePlanSnapshot || state.activeProvisionSnapshot); // 以持久化快照为准判断活跃订阅
} // 结束 hasActiveAiJob

/** 改动原因：抽取与手动向导 100% 一致的宿主工作区导航参数构造器（CR-P1-01）；业务背景：锁死自动导航与「打开工作区」按钮向 navigation.openWorkspace 传递的 { workspaceId, serverId } 契约并纳入单测回归；影响范围：AiWorkspacePanel.tsx、tests/ai-workspace-model.test.ts。 */
export function buildOpenWorkspaceTarget( // 构造标准 navigation.openWorkspace 目标参数
  workspaceId: string | null | undefined, // 目标工作区 ID
  serverId: string, // 目标主机 ID（host.id）
): { readonly workspaceId: string; readonly serverId: string } | null { // 返回精确目标参数或空
  const cleanWorkspaceId = typeof workspaceId === "string" ? workspaceId.trim() : ""; // 清理并校验工作区 ID 非空
  const cleanServerId = typeof serverId === "string" ? serverId.trim() : ""; // 清理并校验主机 ID 非空
  if (!cleanWorkspaceId || !cleanServerId) return null; // 任一关键坐标缺失时拒绝导航
  return { workspaceId: cleanWorkspaceId, serverId: cleanServerId }; // 严格对齐 PluginScreenProps.navigation.openWorkspace 签名
} // 结束 buildOpenWorkspaceTarget

/** 衍生选择器：当前是否允许点击「确认创建」。 */
export function canConfirmProvision(state: AiWorkspaceWizardState): boolean {
  return (
    state.phase === "PreviewReady" &&
    state.plan !== null &&
    state.gate !== null &&
    state.gate.canConfirm &&
    !state.hydrating &&
    !state.dirtySinceHydrate &&
    !state.activeProvisionJobId
  );
}

/** 衍生选择器：越过分界点后是否允许单点幂等重发首条 Lead 需求消息（绝不重复建第二个 Lead）。 */
export function canResendLead(state: AiWorkspaceWizardState): boolean {
  const res = state.doneResult;
  if (state.phase !== "Done" || !res) return false;
  const retryableStatus = res.leadStatus === "send_failed" || res.leadStatus === "send_cancelled"; // 仅首条消息未送达且 Lead 已存在时允许重发
  return retryableStatus && Boolean(res.leadAgentId) && Boolean(res.leadMessageId) && !state.resendState.sending;
}

/** 衍生选择器：精确区分分界点后「未创建 Lead」与「Lead 已创建但首条消息未送达」非阻断告警文案（AC-MRA001-10）。 */
export function getPostCommitLeadBanner(doneResult: AiDoneResult | null): string | null {
  if (!doneResult) return null;
  if (doneResult.leadStatus === "create_failed") {
    return doneResult.leadWarning
      ? `工作区已就绪，Lead 会话创建失败，请手动新建会话（${doneResult.leadWarning}）` // 场景 ①：未创建 Lead
      : "工作区已就绪，Lead 会话创建失败，请手动新建会话";
  }
  if (doneResult.leadStatus === "send_failed" || doneResult.leadStatus === "send_cancelled") {
    return doneResult.leadWarning
      ? `工作区与 Lead 会话已就绪，首条需求消息未送达，可重试发送或手动开始（${doneResult.leadWarning}）` // 场景 ②：已建唯一 Lead 但消息未送达
      : "工作区与 Lead 会话已就绪，首条需求消息未送达，可重试发送或手动开始";
  }
  return null; // sent 或 skipped 无需告警
}

/** 插件设置页 AI 配置表单草稿结构。 */
export interface AiSettingsFormDraft {
  readonly cloneBaseDir: string; // 公共克隆目录输入
  readonly localScanDirsText: string; // 本地附加扫描目录（每行一个）
  readonly plannerProfileId: string; // 默认 Planner Profile ID（空串表示自动）
  readonly leadProfileId: string; // 默认 Lead Profile ID（空串表示自动）
  readonly readonlyMcpServersText: string; // 只读 MCP 白名单（逗号或换行分隔）
  readonly plannerInstructions: string; // 附加给 Planner 的自定义指令
  readonly requireServiceMapSource: boolean; // 规划强制必查服务地图/本体硬门禁开关
  readonly serviceCatalog: readonly {
    readonly alias: string; // 子仓别名
    readonly name: string; // 服务展示名
    readonly description: string; // 服务描述
    readonly gitUrl: string; // 可选无凭据远端克隆地址
    readonly defaultBaseBranch: string; // 可选默认基准分支
    readonly localPath: string; // 可选本地仓路径提示
  }[];
}

/** 将持久化 `AiWorkspaceSettings` 转为设置页受控草稿。 */
export function aiSettingsToFormDraft(ai: AiWorkspaceSettings): AiSettingsFormDraft {
  return {
    cloneBaseDir: ai.cloneBaseDir || DEFAULT_CLONE_BASE_DIR, // 回填克隆根目录
    localScanDirsText: ai.localScanDirs.join("\n"), // 多行文本展示本地扫描目录
    plannerProfileId: ai.plannerProfileId ?? "", // null 映射为空串表示自动
    leadProfileId: ai.leadProfileId ?? "", // null 映射为空串表示自动
    readonlyMcpServersText: ai.readonlyMcpServers.join(", "), // 逗号分隔展示候选只读 MCP
    plannerInstructions: ai.plannerInstructions ?? "", // 附加规划指令
    requireServiceMapSource: ai.requireServiceMapSource === true, // 硬门禁开关（缺省 false）
    serviceCatalog: ai.serviceCatalog.map((item) => ({
      alias: item.alias,
      name: item.name,
      description: item.description ?? "",
      gitUrl: item.gitUrl ?? "",
      defaultBaseBranch: item.defaultBaseBranch ?? "",
      localPath: item.localPath ?? "",
    })),
  };
}

/** 校验并归一化插件设置页 AI 配置草稿：严格调用 `validateGitUrlBase` 拦截含凭据/非法 URL 且绝不回显明文凭据（TC-MRA001-36/37）。 */
export function validateAiSettingsDraft(
  draft: AiSettingsFormDraft, // 表单草稿
): { readonly ok: true; readonly value: AiWorkspaceSettings } | { readonly ok: false; readonly error: string } {
  const cloneBaseDir = draft.cloneBaseDir.trim() || DEFAULT_CLONE_BASE_DIR; // 留空自动补默认 ~/paseo-repos
  const localScanDirs = Array.from(
    new Set(draft.localScanDirsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)), // 逐行去重清理空白
  );
  const readonlyMcpServers = Array.from(
    new Set(draft.readonlyMcpServersText.split(/[\r\n,，]+/).map((item) => item.trim()).filter(Boolean)), // 支持逗号或换行分隔去重
  );

  const normalizedCatalog: ServiceCatalogEntry[] = []; // 归一化后的服务目录列表
  const seenAliases = new Set<string>(); // 防止目录内重复别名
  for (let i = 0; i < draft.serviceCatalog.length; i += 1) {
    const row = draft.serviceCatalog[i]!;
    const rowLabel = `服务目录第 ${i + 1} 项`; // 脱敏定位标识
    const aliasCheck = SafeAliasSchema.safeParse(row.alias); // 校验别名安全性
    if (!aliasCheck.success) return { ok: false, error: `${rowLabel} 别名不合法：${aliasCheck.error.issues[0]?.message ?? ""}` };
    const lowerAlias = aliasCheck.data.toLowerCase();
    if (seenAliases.has(lowerAlias)) return { ok: false, error: `${rowLabel} 别名 "${aliasCheck.data}" 重复` };
    seenAliases.add(lowerAlias);

    const name = row.name.trim(); // 校验服务展示名非空
    if (!name) return { ok: false, error: `${rowLabel} 服务名称不能为空` };

    const gitUrl = row.gitUrl.trim(); // 校验可选远端地址（拦截凭据与非法协议）
    if (gitUrl) {
      const urlCheck = validateGitUrlBase(gitUrl); // 使用共享安全校验器，错误文案保证零凭据回显
      if (!urlCheck.ok) return { ok: false, error: `${rowLabel} (${aliasCheck.data})：${urlCheck.message}` };
    }

    const defaultBaseBranch = row.defaultBaseBranch.trim(); // 校验可选默认基准分支
    if (defaultBaseBranch && !SafeBranchNameSchema.safeParse(defaultBaseBranch).success) {
      return { ok: false, error: `${rowLabel} (${aliasCheck.data}) 默认基准分支格式不合法` };
    }

    const localPath = row.localPath.trim(); // 可选本地仓路径提示
    normalizedCatalog.push({
      alias: aliasCheck.data,
      name,
      description: row.description.trim(),
      ...(gitUrl ? { gitUrl } : {}),
      ...(defaultBaseBranch ? { defaultBaseBranch } : {}),
      ...(localPath ? { localPath } : {}),
    });
  }

  const parsed = AiWorkspaceSettingsSchema.safeParse({
    cloneBaseDir,
    localScanDirs,
    plannerProfileId: draft.plannerProfileId.trim() || null,
    leadProfileId: draft.leadProfileId.trim() || null,
    readonlyMcpServers,
    serviceCatalog: normalizedCatalog,
    plannerInstructions: draft.plannerInstructions,
    requireServiceMapSource: draft.requireServiceMapSource === true,
  });
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "AI 工作区规划配置校验失败" }; // 兜底 Schema 报错
  }
  return { ok: true, value: parsed.data }; // 校验通过返回权威结构
}

// ============================================================================
// MRA-002：空多仓工作区规划面板纯状态与流转辅助（零 React/RN/Node 依赖）
// ============================================================================

/** 工作区规划面板本地受控状态快照。 */
export interface WorkspacePlanningViewState {
  readonly workspaceId: string;
  readonly planningOrigin?: "ai-session" | "manual";
  readonly planningPhase: WorkspacePlanningPhase;
  readonly meta: MultiRepoMeta;
  readonly notice: string | null;
  readonly lastEventMessage: string | null;
}

/** 规划面板按当前阶段与草稿衍生出的可用操作矩阵。 */
export interface PlanningPanelActions {
  readonly phase: WorkspacePlanningPhase;
  readonly canOpenPlanningSession: boolean;
  readonly canRetryPlanningSession: boolean;
  readonly canEditProposal: boolean;
  readonly canSupplementRequirement: boolean;
  readonly canToggleManualOverride: boolean;
  readonly canApprovePlan: boolean;
  readonly canCancelBatchAttach: boolean;
  readonly canRetryBatchAttach: boolean;
  readonly canAbandonEmptyWorkspace: boolean;
  readonly canSkipProvisionAndUnlock: boolean;
  readonly canOpenDevLead: boolean;
  readonly canRetryDevLead: boolean;
  readonly canOpenChanges: boolean;
  readonly selectedReposCount: number;
  readonly externalLinkBlocked: boolean;
  readonly approveDisabledReason: string | null;
}

/** 从 `getPlanningStateRpc` 响应初始化规划面板状态快照。 */
export function initPlanningViewState(output: GetPlanningStateOutput): WorkspacePlanningViewState {
  return {
    workspaceId: output.workspaceId,
    planningOrigin: output.planningOrigin ?? output.meta.planningOrigin,
    planningPhase: output.planningPhase ?? resolveWorkspacePlanningPhase(output.meta),
    meta: output.meta,
    notice: output.notice ?? null,
    lastEventMessage: null,
  };
}

/**
 * 规划面板纯状态协调快照（QA + CR P1-4）：
 * 分离「初始化查询序号 `refreshEpoch`」与「已初始化态变更序号 `mutationEpoch`」，
 * 保证未初始化阶段到达的实时事件不会误杀首次 `getPlanningState` 权威快照，
 * 同时防止迟到的确认/操作 RPC 回包覆盖已经推送落盘的 `completed` / `failed` 终态。
 */
export interface PlanningPanelSyncState {
  readonly workspaceId: string;
  readonly viewState: WorkspacePlanningViewState | null;
  readonly hasInitialized: boolean;
  readonly refreshEpoch: number;
  readonly mutationEpoch: number;
}

export interface PlanningRefreshRequest {
  readonly workspaceId: string;
  readonly refreshEpoch: number;
  readonly mutationEpoch: number;
}

export interface PlanningMutationRequest {
  readonly workspaceId: string;
  readonly mutationEpoch: number;
}

/** 构造规划面板初始同步状态。 */
export function createPlanningPanelSyncState(workspaceId: string): PlanningPanelSyncState {
  return {
    workspaceId,
    viewState: null,
    hasInitialized: false,
    refreshEpoch: 0,
    mutationEpoch: 0,
  };
}

/** 切仓或重置面板时推进双序号并清空既有视图状态，隔离在途旧请求。 */
export function resetPlanningPanelSyncState(
  prev: PlanningPanelSyncState | null,
  workspaceId: string,
): PlanningPanelSyncState {
  return {
    workspaceId,
    viewState: null,
    hasInitialized: false,
    refreshEpoch: (prev?.refreshEpoch ?? 0) + 1,
    mutationEpoch: (prev?.mutationEpoch ?? 0) + 1,
  };
}

/** 发起 `getPlanningState` 查询前递增 `refreshEpoch` 并捕获当前 `mutationEpoch`。 */
export function beginPlanningRefresh(state: PlanningPanelSyncState): {
  readonly nextState: PlanningPanelSyncState;
  readonly request: PlanningRefreshRequest;
} {
  const nextRefreshEpoch = state.refreshEpoch + 1;
  return {
    nextState: {
      ...state,
      refreshEpoch: nextRefreshEpoch,
    },
    request: {
      workspaceId: state.workspaceId,
      refreshEpoch: nextRefreshEpoch,
      mutationEpoch: state.mutationEpoch,
    },
  };
}

/** 协调 `getPlanningState` 回包：仅当自身为最新查询且等待期间未被已初始化变更超越时落盘。 */
export function reconcilePlanningRefreshResult(
  state: PlanningPanelSyncState,
  request: PlanningRefreshRequest,
  output: GetPlanningStateOutput,
): { readonly nextState: PlanningPanelSyncState; readonly applied: boolean } {
  if (
    state.workspaceId !== request.workspaceId ||
    state.refreshEpoch !== request.refreshEpoch ||
    state.mutationEpoch !== request.mutationEpoch
  ) {
    return { nextState: state, applied: false };
  }
  return {
    nextState: {
      ...state,
      viewState: initPlanningViewState(output),
      hasInitialized: true,
      mutationEpoch: state.mutationEpoch + 1,
    },
    applied: true,
  };
}

/** 判断 `getPlanningState` 失败是否仍属于当前有效请求，避免过时查询报错覆盖当前状态。 */
export function shouldAcceptPlanningRefreshError(
  state: PlanningPanelSyncState,
  request: PlanningRefreshRequest,
): boolean {
  return (
    state.workspaceId === request.workspaceId &&
    state.refreshEpoch === request.refreshEpoch &&
    state.mutationEpoch === request.mutationEpoch
  );
}

/**
 * 协调实时 `PlanningProgressEvent` 推送：
 * - 未初始化（`!hasInitialized`）时绝不递增 `mutationEpoch`，避免丢弃首次 `getPlanningState`；
 * - 已初始化后收到同仓事件时合入 `viewState` 并递增 `mutationEpoch`，使迟到旧回包自动失效。
 */
export function reconcilePlanningProgressEvent(
  state: PlanningPanelSyncState,
  event: PlanningProgressEvent,
): { readonly nextState: PlanningPanelSyncState; readonly applied: boolean } {
  if (!state.hasInitialized || event.workspaceId !== state.workspaceId) {
    return { nextState: state, applied: false };
  }
  const nextViewState = applyPlanningProgressEvent(state.viewState, event);
  if (!nextViewState) {
    return { nextState: state, applied: false };
  }
  return {
    nextState: {
      ...state,
      viewState: nextViewState,
      mutationEpoch: state.mutationEpoch + 1,
    },
    applied: true,
  };
}

/** 发起确认建仓/补充需求/重试/取消等变更 RPC 前捕获 `mutationEpoch`。 */
export function beginPlanningMutation(state: PlanningPanelSyncState): PlanningMutationRequest {
  return {
    workspaceId: state.workspaceId,
    mutationEpoch: state.mutationEpoch,
  };
}

/** 协调变更类 RPC 回包：若等待期间已有更新事件或新查询推进了 `mutationEpoch`，丢弃旧回包避免覆盖终态。 */
export function reconcilePlanningMutationResult(
  state: PlanningPanelSyncState,
  request: PlanningMutationRequest,
  patch: {
    readonly planningPhase: WorkspacePlanningPhase;
    readonly meta: MultiRepoMeta;
  },
): { readonly nextState: PlanningPanelSyncState; readonly applied: boolean } {
  if (
    state.workspaceId !== request.workspaceId ||
    state.mutationEpoch !== request.mutationEpoch ||
    !state.viewState
  ) {
    return { nextState: state, applied: false };
  }
  return {
    nextState: {
      ...state,
      viewState: {
        ...state.viewState,
        planningPhase: patch.planningPhase,
        meta: patch.meta,
      },
      hasInitialized: true,
      mutationEpoch: state.mutationEpoch + 1,
    },
    applied: true,
  };
}

/**
 * 将实时 `PlanningProgressEvent` 增量合入当前规划面板状态：
 * 严格校对 `event.workspaceId === current.workspaceId`，切仓时自动丢弃迟到事件防串态。
 */
export function applyPlanningProgressEvent(
  current: WorkspacePlanningViewState | null,
  event: PlanningProgressEvent,
): WorkspacePlanningViewState | null {
  if (!current || event.workspaceId !== current.workspaceId) return current;
  const nextMeta: MultiRepoMeta = {
    ...current.meta,
    planningPhase: event.planningPhase,
    // 改动原因：合入事件推送的权威 repos，避免 completed 到达后面板仍显示 0 仓（CR P1-6）
    ...(event.repos !== undefined ? { repos: event.repos } : {}),
    ...(event.planningSession !== undefined ? { planningSession: event.planningSession } : {}),
    ...(event.pendingPlan !== undefined ? { pendingPlan: event.pendingPlan } : {}),
    ...(event.batchProgress !== undefined ? { batchProgress: event.batchProgress } : {}),
    ...(event.devLeadSession !== undefined ? { devLeadSession: event.devLeadSession } : {}),
  };
  return {
    ...current,
    planningPhase: event.planningPhase,
    meta: nextMeta,
    lastEventMessage: event.message ?? current.lastEventMessage,
  };
}

/**
 * 判定当前宿主布局是否需将多仓规划入口路由至独立 Screen（CR P1-7）：
 * Paseo 0.18.1 在 compact 或非 Web 端不支持 `addWorkspacePanel`（`compactSheet: null`），需改用 `openScreen`。
 */
export function shouldRoutePlanningToScreen(
  layout?: { readonly compact: boolean; readonly platform: "ios" | "android" | "web" } | null,
): boolean {
  return Boolean(layout && (layout.compact || layout.platform !== "web"));
}

/**
 * 判断后台建仓批次是否所有仓库均已真实完成（无失败/取消且 total > 0）。
 * 防止面板在 `1/1 已完成` 瞬间仍短暂停留在 `准备中` 并暴露 `取消建仓` 按钮。
 */
export function isBatchProvisionAllDone(
  batchProgress?: Pick<BatchProgress, "status" | "total" | "completed" | "steps"> | null,
): boolean {
  if (!batchProgress) return false;
  if (batchProgress.status === "failed" || batchProgress.status === "cancelled") {
    return false;
  }
  const steps = batchProgress.steps ?? [];
  const total = batchProgress.total > 0 ? batchProgress.total : steps.length;
  if (total <= 0) return false;
  const hasFailedOrCancelledStep = steps.some((step) => step.status === "failed" || step.status === "cancelled");
  if (hasFailedOrCancelledStep) return false;
  const allStepsDone = steps.length > 0 && steps.length >= total && steps.every((step) => step.status === "done");
  const countDone = batchProgress.completed >= total && (steps.length === 0 || steps.every((step) => step.status === "done"));
  return batchProgress.status === "completed" || allStepsDone || countDone;
}

/**
 * 解析面向 UI 呈现的有效规划阶段：
 * 当 `planningPhase === "provisioning"` 且 `done === total && total > 0`（无失败/取消）时，
 * 立即切入 `"ready"` 终态以消除「1/1 已完成」与「准备中 + 取消建仓」并存矛盾。
 */
export function resolveEffectivePlanningPhase(
  planningPhase: WorkspacePlanningPhase,
  batchProgress?: Pick<BatchProgress, "status" | "total" | "completed" | "steps"> | null,
): WorkspacePlanningPhase {
  if (planningPhase === "provisioning" && isBatchProvisionAllDone(batchProgress)) {
    return "ready";
  }
  return planningPhase;
}

/** 衍生规划面板各阶段可执行操作与门控状态。 */
export function derivePlanningPanelActions(
  state: WorkspacePlanningViewState | null,
  draftRepos?: readonly WorkspacePlanRepo[],
  manualOverrideConfirmed?: boolean,
): PlanningPanelActions {
  if (!state) {
    return {
      phase: "ready",
      canOpenPlanningSession: false,
      canRetryPlanningSession: false,
      canEditProposal: false,
      canSupplementRequirement: false,
      canToggleManualOverride: false,
      canApprovePlan: false,
      canCancelBatchAttach: false,
      canRetryBatchAttach: false,
      canAbandonEmptyWorkspace: false,
      canSkipProvisionAndUnlock: false,
      canOpenDevLead: false,
      canRetryDevLead: false,
      canOpenChanges: false,
      selectedReposCount: 0,
      externalLinkBlocked: false,
      approveDisabledReason: null,
    };
  }
  const phase = resolveWorkspacePlanningPhase({ planningPhase: state.planningPhase });
  const pendingPlan = state.meta.pendingPlan;
  const activeRepos = draftRepos ?? pendingPlan?.repos ?? [];
  const selectedReposCount = activeRepos.filter((r) => r.selected).length;
  const externalLinkBlocked = Boolean(pendingPlan?.externalLinkBlocked);
  const overrideOk = Boolean(manualOverrideConfirmed ?? pendingPlan?.manualOverrideConfirmed);
  const planningSession = state.meta.planningSession;
  const batchProgress = state.meta.batchProgress;
  const devLeadSession = state.meta.devLeadSession;
  const draftValidation = phase === "proposal_ready" ? validateDraftPlanReposForCommit(activeRepos) : null;
  const canApprovePlan =
    phase === "proposal_ready" &&
    selectedReposCount > 0 &&
    (!externalLinkBlocked || overrideOk) &&
    Boolean(draftValidation?.valid);

  let approveDisabledReason: string | null = null;
  if (phase === "proposal_ready" && !canApprovePlan) {
    if (externalLinkBlocked && !overrideOk) {
      approveDisabledReason = "当前需求仅含外部链接且缺乏实质正文，请先补充需求说明或勾选人工确认";
    } else if (selectedReposCount === 0) {
      approveDisabledReason = "请至少勾选 1 个仓库后再确认建仓";
    } else if (draftValidation && !draftValidation.valid) {
      approveDisabledReason = draftValidation.message ?? "当前仓库配置校验未通过，请修正后再确认建仓";
    }
  }

  return {
    phase,
    canOpenPlanningSession: Boolean(planningSession?.agentId),
    canRetryPlanningSession:
      (phase === "planning" || phase === "failed") &&
      (planningSession?.status === "failed" ||
        planningSession?.status === "creating" ||
        (phase === "failed" && state.meta.repos.length === 0 && batchProgress?.status !== "failed")),
    canEditProposal: phase === "proposal_ready",
    canSupplementRequirement: phase === "proposal_ready",
    canToggleManualOverride: phase === "proposal_ready" && externalLinkBlocked,
    canApprovePlan,
    canCancelBatchAttach:
      phase === "provisioning" &&
      batchProgress?.status === "running" &&
      !isBatchProvisionAllDone(batchProgress),
    canRetryBatchAttach:
      phase === "failed" && Boolean(pendingPlan && pendingPlan.repos.some((r) => r.selected)),
    canAbandonEmptyWorkspace: state.meta.repos.length === 0 && phase !== "provisioning",
    canSkipProvisionAndUnlock:
      state.meta.repos.length === 0 &&
      (phase === "planning" || phase === "proposal_ready" || phase === "failed"),
    canOpenDevLead: phase === "ready" && Boolean(devLeadSession?.agentId),
    canRetryDevLead: phase === "ready" && devLeadSession?.status === "failed",
    canOpenChanges: phase === "ready" && state.meta.repos.length > 0,
    selectedReposCount,
    externalLinkBlocked,
    approveDisabledReason,
  };
}

/** 切换提案中指定仓库行的勾选纳入状态。 */
export function togglePlanRepoSelected(
  repos: readonly WorkspacePlanRepo[],
  key: string,
): WorkspacePlanRepo[] {
  return repos.map((repo) => (repo.key === key ? { ...repo, selected: !repo.selected } : repo));
}

/** 更新提案中指定仓库行的可编辑字段（alias / branch / baseBranch / branchMode / role）。 */
export function updatePlanRepoField(
  repos: readonly WorkspacePlanRepo[],
  key: string,
  patch: Partial<Pick<WorkspacePlanRepo, "alias" | "branch" | "baseBranch" | "branchMode" | "role">>,
): WorkspacePlanRepo[] {
  return repos.map((repo) => {
    if (repo.key !== key) return repo;
    const next: WorkspacePlanRepo = { ...repo, ...patch };
    if (
      (patch.role === "write" || patch.role === "downstream-verify") &&
      patch.branch === undefined
    ) {
      const currentBranch = repo.branch.trim();
      const baseBranch = (patch.baseBranch !== undefined ? patch.baseBranch : repo.baseBranch)?.trim() ?? "";
      if (!currentBranch || (baseBranch && currentBranch === baseBranch)) {
        const rawAlias = (patch.alias !== undefined ? patch.alias : repo.alias).trim() || repo.key;
        const candidate = `feat/${rawAlias}`;
        const fallback = `feat/${repo.key}`;
        if (SafeBranchNameSchema.safeParse(candidate).success && candidate !== baseBranch) {
          next.branch = candidate;
        } else if (SafeBranchNameSchema.safeParse(fallback).success && fallback !== baseBranch) {
          next.branch = fallback;
        } else {
          next.branch = "feat/workspace";
        }
      }
    }
    return next;
  });
}

// ============================================================================
// AI 建区展示与交互拦截纯模型（Batch 1，零 React/RN/Node 依赖）
// ============================================================================

/**
 * 识别仅包含外部 URL 且去除 URL、空白与标点后缺乏实质正文（有效字符 < 8）的输入。
 * 空串或无 URL 的普通短文本均返回 `false`。
 */
export function isPureExternalLinkRequirement(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (!/(?:https?:\/\/|www\.)[^\s<>()\[\]"']+/i.test(trimmed)) return false;

  const stripped = trimmed
    .replace(/\[[^\]]*\]\((?:https?:\/\/|www\.)[^)\s]+\)/gi, " ")
    .replace(/<\s*(?:https?:\/\/|www\.)[^>\s]+\s*>/gi, " ")
    .replace(/(?:https?:\/\/|www\.)[^\s<>()\[\]"']+/gi, " ")
    .replace(/[\s\p{P}\p{S}]+/gu, "");
  return stripped.length < 8;
}

/** 需求预览提取结果结构。 */
export interface RequirementPreview {
  readonly preview: string;
  readonly hasProtocolHeader: boolean;
  readonly isTruncated: boolean;
  readonly totalLength: number;
}

function extractQuestionFromTrailingJson(segment: string): string | null {
  const qMarker = segment.lastIndexOf('"question"');
  if (qMarker === -1) return null;

  // 从 "question" 向前尝试最多 12 个 '{'，匹配字符串感知的平衡花括号后 JSON.parse，避免贪婪正则或嵌套对象失败
  let searchEnd = qMarker;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const openIdx = segment.lastIndexOf("{", searchEnd - 1);
    if (openIdx === -1) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closeIdx = -1;
    for (let i = openIdx; i < segment.length; i += 1) {
      const ch = segment[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx > qMarker) {
      try {
        const parsed = JSON.parse(segment.slice(openIdx, closeIdx + 1)) as Record<string, unknown>;
        if (typeof parsed.question === "string" && parsed.question.trim().length > 0) {
          return parsed.question.trim();
        }
      } catch {
        // 继续向外层 '{' 尝试
      }
    }
    searchEnd = openIdx;
  }

  // 兜底：尾部 JSON 被截断时按 JSON 字符串转义语法提取 question 值
  const fallbackMatch = /"question"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(segment.slice(qMarker));
  if (fallbackMatch?.[1] !== undefined) {
    try {
      const decoded = JSON.parse(`"${fallbackMatch[1]}"`) as unknown;
      if (typeof decoded === "string" && decoded.trim().length > 0) {
        return decoded.trim();
      }
    } catch {
      return fallbackMatch[1].trim() || null;
    }
  }
  return null;
}

/**
 * 提取可读的需求预览文本：
 * - 含 `[DCHAT_TOPIC]` 等内部协议头时自动隐藏协议长文，优先提取首行标题 + 尾部 JSON 中的 `question` 字段；
 * - 无协议头时按 `maxChars`（默认 160）截断并准确标记 `isTruncated`。
 */
export function extractRequirementPreview(
  text: string | undefined,
  maxChars = 160,
): RequirementPreview {
  if (!text) {
    return { preview: "", hasProtocolHeader: false, isTruncated: false, totalLength: 0 };
  }
  const totalLength = text.length;
  const trimmed = text.trim();
  if (!trimmed) {
    return { preview: "", hasProtocolHeader: false, isTruncated: false, totalLength };
  }

  const safeMax = Math.max(1, maxChars);
  const markerIdx = trimmed.indexOf("[DCHAT_TOPIC]");
  if (markerIdx !== -1) {
    const headerPart = trimmed.slice(0, markerIdx).trim();
    const firstLine = headerPart
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? "";
    const question = extractQuestionFromTrailingJson(trimmed.slice(markerIdx));
    let combined = "";
    if (firstLine && question) {
      combined = firstLine.includes(question) ? firstLine : `${firstLine}\n${question}`;
    } else {
      combined = question || firstLine || headerPart;
    }
    const preview =
      combined.length > safeMax ? `${combined.slice(0, safeMax).trimEnd()}…` : combined;
    return {
      preview,
      hasProtocolHeader: true,
      isTruncated: true,
      totalLength,
    };
  }

  if (trimmed.length > safeMax) {
    return {
      preview: `${trimmed.slice(0, safeMax).trimEnd()}…`,
      hasProtocolHeader: false,
      isTruncated: true,
      totalLength,
    };
  }
  return {
    preview: trimmed,
    hasProtocolHeader: false,
    isTruncated: false,
    totalLength,
  };
}

/** 放弃空多仓二次确认弹窗守卫入参。 */
export interface AbandonEmptyGuardInput {
  readonly hasActivePlanningSession: boolean;
  readonly hasPendingPlan: boolean;
  readonly planningPhase: WorkspacePlanningPhase;
  readonly riskAcknowledged: boolean;
  readonly isSubmitting: boolean;
}

/** 放弃空多仓二次确认弹窗守卫输出。 */
export interface AbandonEmptyGuardResult {
  readonly requiresRiskAck: boolean;
  readonly canConfirm: boolean;
  readonly preferCancelFocus: true;
  readonly allowEnterConfirm: false;
}

/**
 * 判定工作区是否存在创建中或活跃的规划会话 / 已解锁会话 / 开发 Lead 会话。
 * 供放弃空工作区弹窗统一门控风险确认复选框，避免已解锁 0 仓工作区绕过二次确认。
 */
export function hasActiveWorkspaceSession(meta: MultiRepoMeta | null | undefined): boolean {
  const planningSession = meta?.planningSession;
  const devLeadSession = meta?.devLeadSession;
  return Boolean(
    planningSession?.status === "creating" ||
      ((planningSession?.status === "active" || planningSession?.status === "unlocked") &&
        Boolean(planningSession.agentId)) ||
      (devLeadSession?.status === "active" && Boolean(devLeadSession.agentId)),
  );
}

/**
 * 判定 AI 建区后是否把工作区路由跳转委托给 `onOpenPlanningPanel`。
 * 仅桌面端且宿主 `openPanel` 自带跳转（如 Paseo 0.18.x）时返回 `true`；
 * Paseo 0.19+/0.22.1 `workspaceLayout(id).open` 仅开面板不跳路由，必须返回 `false` 以便调用 `navigation.openWorkspace`。
 */
export function shouldDelegateWorkspaceNavigationToPlanningPanel(input: {
  readonly useScreenMode: boolean;
  readonly hasOpenPlanningPanel: boolean;
  readonly planningPanelNavigatesWorkspace: boolean;
}): boolean {
  return !input.useScreenMode && input.hasOpenPlanningPanel && input.planningPanelNavigatesWorkspace;
}

/** 计算放弃空多仓高危确认弹窗的防误触守卫状态（默认聚焦取消、禁 Enter 提交、有活跃会话或提案时强勾风险确认）。 */
export function evaluateAbandonEmptyGuard(
  input: AbandonEmptyGuardInput,
): AbandonEmptyGuardResult {
  const requiresRiskAck = input.hasActivePlanningSession || input.hasPendingPlan;
  const canConfirm =
    !input.isSubmitting &&
    input.planningPhase !== "provisioning" &&
    (!requiresRiskAck || input.riskAcknowledged);
  return {
    requiresRiskAck,
    canConfirm,
    preferCancelFocus: true,
    allowEnterConfirm: false,
  };
}

/**
 * 按服务端 `planVersion` 同步本地可编辑提案草稿：
 * 版本未变时保留用户尚未提交的编辑；版本号递增时采纳服务端最新提案。
 */
export function syncDraftReposWithPlanVersion(
  currentDraft: { readonly planVersion: number; readonly repos: readonly WorkspacePlanRepo[] } | null,
  serverPlan: PendingPlan | undefined,
): { readonly planVersion: number; readonly repos: readonly WorkspacePlanRepo[] } | null {
  if (!serverPlan) return null;
  if (currentDraft && currentDraft.planVersion === serverPlan.planVersion) {
    return currentDraft;
  }
  return {
    planVersion: serverPlan.planVersion,
    repos: serverPlan.repos.map((r) => ({ ...r })),
  };
}

/** 提交批量建仓前校验用户勾选与编辑后的提案行合法性（别名唯一/分支合法/至少 1 仓）。 */
export function validateDraftPlanReposForCommit(
  repos: readonly WorkspacePlanRepo[],
): { readonly valid: boolean; readonly message: string | null } {
  const selected = repos.filter((r) => r.selected);
  if (selected.length === 0) {
    return { valid: false, message: "请至少勾选 1 个仓库后再确认建仓" };
  }
  const seenAliases = new Set<string>();
  for (const repo of selected) {
    const aliasCheck = SafeAliasSchema.safeParse(repo.alias.trim());
    if (!aliasCheck.success) {
      return {
        valid: false,
        message: `仓库 ${repo.serviceName || repo.key} 别名不合法：${aliasCheck.error.issues[0]?.message ?? ""}`,
      };
    }
    const lower = aliasCheck.data.toLowerCase();
    if (seenAliases.has(lower)) {
      return { valid: false, message: `存在重复子仓别名 "${aliasCheck.data}"，请修改后再提交` };
    }
    seenAliases.add(lower);

    const trimmedBranch = repo.branch.trim();
    if (!(repo.role === "reference" && trimmedBranch === "") && !SafeBranchNameSchema.safeParse(trimmedBranch).success) {
      return {
        valid: false,
        message: `仓库 ${aliasCheck.data} 目标分支 "${repo.branch}" 格式不合法`,
      };
    }
    if (repo.baseBranch && !SafeBranchNameSchema.safeParse(repo.baseBranch.trim()).success) {
      return {
        valid: false,
        message: `仓库 ${aliasCheck.data} 基准分支 "${repo.baseBranch}" 格式不合法`,
      };
    }
  }
  return { valid: true, message: null };
}
