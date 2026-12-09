// 引入 Zod 类型推导工具以复用 shared/rpc.ts 的契约类型（零 Node 依赖）；业务背景：保证客户端与服务端契约严格同构；影响范围：threshold-sync-state.ts。
import type { z } from "zod";
// 引入服务端/客户端共享的 RPC 输入输出 Schema（零 Node 依赖）；业务背景：T01 已交付共享契约直接复用；影响范围：快照读取与按组保存编排。
import type {
  saveThresholdGroupInputSchema,
  saveThresholdGroupOutputSchema,
  thresholdGroupSchema,
  thresholdPairSnapshotSchema,
  thresholdSnapshotSchema,
  thresholdSourceSchema,
} from "../shared/rpc";
// 引入插件共享设置类型，仅用于构造类型安全的配置补丁；业务背景：确保仅更新本组字段不触碰其他字段；影响范围：buildThresholdPatch 与 settings.save。
import type { ContextHandoffSettings } from "../shared/settings";

// 导出阈值合法最小整数（与 shared/settings.ts 保持一致）；业务背景：防止过小阈值引发死循环；影响范围：parseStrictThresholdTokens。
export const MIN_THRESHOLD_TOKENS = 10_000;
// 导出阈值合法最大整数（与 shared/settings.ts 保持一致）；业务背景：防止超大值导致保护失效；影响范围：parseStrictThresholdTokens。
export const MAX_THRESHOLD_TOKENS = 10_000_000;
// 导出十进制整数字符串最大长度（10 位）；业务背景：拦截超长数字输入以防解析异常；影响范围：parseStrictThresholdTokens。
export const MAX_THRESHOLD_DIGITS = 10;
// 预编译严格十进制纯整数正则（拒绝小数、负数、逗号、下划线与科学计数法）；业务背景：AC-2 前端强校验契约；影响范围：parseStrictThresholdTokens。
const STRICT_DECIMAL_INT_RE = /^\d+$/;

// 导出漂移提示横幅统一中文文案，明确指出 Daemon process.env 与 .env 差异；业务背景：AC-1 漂移提示；影响范围：SettingsScreen。
export const DRIFT_BANNER_TEXT =
  "检测到当前 Daemon process.env 与 .env 文件存在漂移，点击下方保存即可统一两边。";

// 导出精确区分 4 类进程边界的说明文案数组，供设置页完整展示；业务背景：REQ-CHTS-08 / AC-8 / TC-CHTS-28 进程边界契约；影响范围：SettingsScreen 状态说明区。
export const PROCESS_BOUNDARY_NOTES: readonly string[] = [
  "1. 当前 Daemon 插件 handoff-engine 立即生效：保存时会原位更新当前 Daemon 的 process.env，下一次回合评估即按新阈值执行。",
  "2. 后续由已更新环境启动的新进程/Hook 读取新值：launchctl 同步成功后新启的 GUI/终端，或从已更新 Daemon 环境派生且无旧覆盖的新进程/Hook 将读取新阈值。",
  "3. 存量带旧 AGENT_CTX_* 环境的父进程派生的子进程/Hook 不热变：已在运行且持有旧环境变量的父进程，其后续派生子进程仍优先继承旧父进程环境。",
  "4. 未设进程环境变量的新启 Hook/进程回退读取已更新的 .env 新值：当启动环境未注入对应 AGENT_CTX_* 变量时，将直接回退读取原子更新后的 .env 文件新值。",
];

// 导出阈值分组联合类型（"main" | "sub"）；业务背景：类型安全分组操作；影响范围：全文件。
export type ThresholdGroup = z.output<typeof thresholdGroupSchema>;
// 导出单字段生效来源类型（"process.env" | "env-file" | "plugin-settings"）；业务背景：来源展示映射；影响范围：formatThresholdSourceLabel。
export type ThresholdSource = z.output<typeof thresholdSourceSchema>;
// 导出单组阈值快照类型；业务背景：UI 分组来源与漂移渲染；影响范围：SettingsScreen。
export type ThresholdPairSnapshot = z.output<typeof thresholdPairSnapshotSchema>;
// 导出完整阈值快照类型；业务背景：getThresholdSnapshotRpc 响应承载；影响范围：SettingsScreen。
export type ThresholdSnapshot = z.output<typeof thresholdSnapshotSchema>;
// 导出保存分组阈值 RPC 入参类型；业务背景：saveThresholdGroupRpc 调用类型约束；影响范围：executeSaveThresholdGroup。
export type SaveThresholdGroupInput = z.input<typeof saveThresholdGroupInputSchema>;
// 导出保存分组阈值 RPC 出参类型；业务背景：分层处理成功与失败返回；影响范围：executeSaveThresholdGroup。
export type SaveThresholdGroupOutput = z.output<typeof saveThresholdGroupOutputSchema>;

// 定义单组两个阈值输入框的文本对结构；业务背景：分离非受控基线值与实时草稿文本；影响范围：SettingsScreen 与单测。
export interface GroupThresholdInputs {
  // Handoff 阈值输入框字符串；影响范围：主/子 Handoff 输入框。
  handoff: string;
  // /compact 兜底阈值输入框字符串；影响范围：主/子 /compact 输入框。
  compact: string;
}

// 定义快照加载视图状态结构；业务背景：明确区分加载中、首次失败态（snapshot=null）与就绪快照；影响范围：SettingsScreen。
export interface ThresholdSnapshotViewState {
  // 当前是否正在请求快照 RPC；影响范围：加载提示与重试按钮禁用。
  loading: boolean;
  // 最近一次读取快照失败时的错误消息；影响范围：错误提示与重试按钮显示控制。
  error: string | null;
  // 最近一次权威快照（首次失败时保持 null，绝不以 storedSettings 充当）；影响范围：权威展示门禁。
  snapshot: ThresholdSnapshot | null;
}

// 定义非阈值设置草稿集合，与 4 个阈值草稿彻底隔离；业务背景：AC-6 与 readyValues 刷新隔离；影响范围：extractNonThresholdDrafts 与 computeSelectiveNonThresholdSync。
export interface NonThresholdDrafts {
  // 主 Agent 目标模式纯文本草稿；影响范围：主模式输入框。
  mainModeDraft: string;
  // 主 Agent 思考强度纯文本草稿；影响范围：主思考强度输入框。
  mainThinkingDraft: string;
  // 子 Agent 目标模式纯文本草稿；影响范围：子模式输入框。
  subModeDraft: string;
  // 子 Agent 思考强度纯文本草稿；影响范围：子思考强度输入框。
  subThinkingDraft: string;
  // 延迟归档分钟数草稿；影响范围：General 延迟归档输入框。
  archiveDelayDraft: string;
}

// 定义非阈值草稿字段键联合类型，用于按字段精确判断 readyValues 变化；业务背景：P1-S7 选择性同步；影响范围：NonThresholdSyncResult。
export type NonThresholdDraftKey = keyof NonThresholdDrafts;

// 定义非阈值非受控输入框重绘版本号映射，仅在实际变化字段同步时递增对应 key；业务背景：P1-S7 保证屏幕显示与草稿一致；影响范围：SettingsScreen。
export type NonThresholdInputRevisions = Record<NonThresholdDraftKey, number>;

// 定义非阈值字段选择性同步结果结构；业务背景：隔离未修改的非阈值草稿避免被阈值保存刷新覆盖；影响范围：computeSelectiveNonThresholdSync。
export interface NonThresholdSyncResult {
  // 本次最新已同步基线快照，供写入 prevSyncedNonThresholdRef；影响范围：下次变更对比。
  nextSynced: NonThresholdDrafts;
  // 仅包含相对上次基线发生实际变化的字段补丁，未变字段绝不入列；影响范围：draft 与 baseInputs 局部更新。
  changedDrafts: Partial<NonThresholdDrafts>;
  // 本次发生实际变化的字段键列表，供递增对应非受控输入框 key 版本号；影响范围：nonThresholdRevs。
  changedKeys: NonThresholdDraftKey[];
}

// 定义跨异步边界的 ref 守卫集合，防止 stale write、跨组并发重入及卸载后写 UI；业务背景：AC-7 并发与生命周期防护；影响范围：SettingsScreen 与单测。
export interface ThresholdSyncRefs {
  // 全局单调递增操作序号，用于作废更早发起的读快照回包及判断保存期间是否有更新快照返回；影响范围：operationId 守卫。
  operationIdRef: { current: number };
  // 按组单调递增的编辑版本号，用户在组内任一输入框编辑时递增；影响范围：保存期继续编辑防覆盖。
  editVersionRef: { current: Record<ThresholdGroup, number> };
  // 按组脏标记，防止后台快照回包覆盖用户未保存的编辑草稿；影响范围：脏组保护。
  dirtyGroupsRef: { current: Record<ThresholdGroup, boolean> };
  // 组件卸载标记，确保每个 await 恢复后不执行任何 setState 或 toast；影响范围：卸载守卫。
  unmountedRef: { current: boolean };
  // 保存互斥锁及当前持有者的唯一 token，仅允许持有者释放锁；影响范围：防重入与跨组锁定。
  savingGroupRef: { current: { group: ThresholdGroup; token: number } | null };
  // 单调递增的保存 token 发号器；影响范围：savingGroupRef 锁归属判定。
  nextSaveTokenRef: { current: number };
}

// 定义最小 Toast 提示接口（兼容 @getpaseo/plugin/client/ui useToast）；业务背景：解耦 RN UI 与纯状态编排便于单测；影响范围：executeSaveThresholdGroup。
export interface ToastLike {
  // 展示普通/成功/警告/信息类 toast；影响范围：保存成功与 launchctl 降级告警。
  show(message: string, options?: { variant?: "default" | "info" | "success" | "warning" | "error" }): void;
  // 展示错误 toast；影响范围：校验失败、env-file 失败与 settings.save 返回 false。
  error(message: string): void;
}

// 定义读取生效阈值快照编排函数的依赖集合；业务背景：统一挂载加载、重试与竞态守卫；影响范围：executeLoadThresholdSnapshot。
export interface LoadThresholdSnapshotDeps {
  // 异步竞态与卸载 ref 集合；影响范围：operationId / unmounted / dirty 检查。
  refs: ThresholdSyncRefs;
  // 只读快照 RPC 调用函数；影响范围：getThresholdSnapshotRpc。
  getSnapshotRpc: (input: Record<string, never>) => Promise<ThresholdSnapshot>;
  // 更新快照视图状态（loading/error/snapshot）的回调；影响范围：React 状态更新。
  setSnapshotView: (
    updater:
      | ThresholdSnapshotViewState
      | ((prev: ThresholdSnapshotViewState) => ThresholdSnapshotViewState),
  ) => void;
  // 为非脏分组回填权威基线、草稿并递增 inputRevision 的回调；影响范围：非受控 SettingsInput 刷新。
  applyGroupSnapshotValues: (group: ThresholdGroup, handoffTokens: number, compactTokens: number) => void;
}

// 定义保存并双向同步指定阈值分组编排函数的依赖集合；业务背景：解耦异步流程与 React 钩子，确保完整单测覆盖；影响范围：executeSaveThresholdGroup。
export interface SaveThresholdGroupDeps {
  // 目标保存分组（"main" 或 "sub"）；影响范围：按键与文案路由。
  group: ThresholdGroup;
  // 当前 Handoff 阈值输入草稿；影响范围：前端强校验与 RPC 入参。
  handoffRaw: string;
  // 当前 /compact 阈值输入草稿；影响范围：前端强校验与 RPC 入参。
  compactRaw: string;
  // 异步竞态、编辑版本与卸载守卫 ref 集合；影响范围：全流程防 stale write。
  refs: ThresholdSyncRefs;
  // 获取当前最新已就绪设置文档与 revision 的读取器（允许返回 null 作为防御）；影响范围：完整文档保存签名。
  getLatestSettings: () => { values: ContextHandoffSettings; revision: string } | null;
  // 获取宿主当前 saveError 错误说明的读取器；影响范围：settings.save 返回 false 时的错误提示。
  getSaveErrorMessage: () => string | null;
  // 宿主插件存储写入与重载句柄；影响范围：settings.save / settings.reload。
  settingsApi: {
    // 传入完整文档与 revision 持久化插件配置；影响范围：宿主持久化。
    save(values: ContextHandoffSettings, revision: string): Promise<boolean>;
    // 当保存返回 false 时重新拉取最新配置与 revision；影响范围：冲突恢复。
    reload(): Promise<void>;
  };
  // 服务端按组保存并同步 RPC 调用函数；影响范围：saveThresholdGroupRpc。
  saveGroupRpc: (input: SaveThresholdGroupInput) => Promise<SaveThresholdGroupOutput>;
  // Toast 提示对象；影响范围：反馈展示。
  toast: ToastLike;
  // 更新 React savingGroup 状态以驱动按钮 disabled 与「保存中...」文案；影响范围：按钮互斥状态。
  setSavingGroup: (group: ThresholdGroup | null) => void;
  // 读取当前最新快照视图状态，供反向时序下安全对齐已落地的最新权威快照（P1-S6）；影响范围：反向时序回填。
  getSnapshotView: () => ThresholdSnapshotViewState;
  // 更新快照视图状态（loading/error/snapshot），用于保存接管首次快照终态及失败恢复重试入口（P1-S4）；影响范围：状态卡与重试按钮。
  setSnapshotView: (
    updater:
      | ThresholdSnapshotViewState
      | ((prev: ThresholdSnapshotViewState) => ThresholdSnapshotViewState),
  ) => void;
  // 在未继续编辑且权威快照就绪时回写基线值、草稿并递增对应分组 inputRevision；影响范围：屏幕值刷新与干净组回填。
  applyGroupSavedValues: (group: ThresholdGroup, handoffTokens: number, compactTokens: number) => void;
}

/**
 * 创建初始阈值同步异步守卫 ref 状态对象。
 * 业务背景：统一在 React useRef 初始化与单测夹具构造时使用，保证字段完全一致。
 * 影响范围：SettingsScreen 与 tests/settings-screen-sync.test.ts。
 */
export function createInitialThresholdSyncRefs(): ThresholdSyncRefs {
  // 返回全部守卫 ref 的干净初始态；影响范围：组件初始化。
  return {
    // 全局操作序号从 0 起算，每次发起读取或保存均递增以作废旧读包；影响范围：operationId 竞态守卫。
    operationIdRef: { current: 0 },
    // 主/子分组编辑版本号初始化为 0，组内任一字符修改即递增；影响范围：保存期继续编辑保护。
    editVersionRef: { current: { main: 0, sub: 0 } },
    // 主/子分组初始均为干净态，允许首次权威快照自动回填输入框；影响范围：脏组保护。
    dirtyGroupsRef: { current: { main: false, sub: false } },
    // 组件初始处于挂载态，仅在卸载 cleanup 置为 true 阻断后续 UI 写入；影响范围：卸载守卫。
    unmountedRef: { current: false },
    // 保存互斥锁初始空闲（null），保证同帧仅允许一个保存流程在飞；影响范围：防双击重入与跨组互斥。
    savingGroupRef: { current: null },
    // 保存锁归属 token 发号器从 0 起算，防止超时或并发错释他人持有的锁；影响范围：锁释放归属校验。
    nextSaveTokenRef: { current: 0 },
  };
}

/**
 * 在用户修改指定分组任一阈值输入框时同步递增编辑版本号并标记该组为脏状态。
 * 业务背景：防止异步快照或旧保存回包覆盖用户正在编辑的输入内容（AC-7）。
 * 影响范围：SettingsInput onChangeText 回调。
 */
export function markGroupInputEdited(refs: ThresholdSyncRefs, group: ThresholdGroup): void {
  // 递增该组单调编辑版本号，供保存回包校验保存期是否发生新编辑；影响范围：editVersionRef。
  refs.editVersionRef.current[group] += 1;
  // 标记该组为脏，防止挂起的读快照回包覆盖当前草稿；影响范围：dirtyGroupsRef。
  refs.dirtyGroupsRef.current[group] = true;
}

/**
 * 严格解析十进制纯整数 token 阈值（不允许小数、负数、分隔符与超过 10 位的输入），并校验位于 [10_000, 10_000_000]。
 * 业务背景：与服务端 parseStrictThresholdToken 保持 100% 一致的输入校验规则（AC-2）。
 * 影响范围：validateThresholdPair。
 */
export function parseStrictThresholdTokens(raw: string): number | null {
  // 仅裁剪首尾空白，拒绝中间含空格、逗号、下划线或小数点；影响范围：严格数字检查。
  const trimmed = raw.trim();
  // 拦截空串、超过 10 位数字串及任何非纯十进制数字字符；影响范围：防止溢出或截断。
  if (!trimmed || trimmed.length > MAX_THRESHOLD_DIGITS || !STRICT_DECIMAL_INT_RE.test(trimmed)) {
    return null;
  }
  // 按十进制解析为整数并校验安全整数与合法闭区间；影响范围：范围校验。
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_THRESHOLD_TOKENS || parsed > MAX_THRESHOLD_TOKENS) {
    return null;
  }
  // 返回通过严格校验的整数阈值；影响范围：validateThresholdPair。
  return parsed;
}

/**
 * 前端强校验单组两个阈值输入：必须均为合法纯整数且严格满足 handoff < compact。
 * 业务背景：阻断相等或倒挂阈值触碰 .env / process.env / launchctl 或插件存储（AC-2 / TC-CHTS-04）。
 * 影响范围：executeSaveThresholdGroup。
 */
export function validateThresholdPair(
  handoffRaw: string,
  compactRaw: string,
): { ok: true; handoffTokens: number; compactTokens: number } | { ok: false; error: string } {
  // 分别严格解析 Handoff 与 /compact 输入文本；影响范围：整数区间检查。
  const handoffTokens = parseStrictThresholdTokens(handoffRaw);
  const compactTokens = parseStrictThresholdTokens(compactRaw);
  if (handoffTokens === null || compactTokens === null) {
    return {
      ok: false,
      error: "请输入 10,000 到 10,000,000 之间的纯整数 token 阈值（不含小数、符号或分隔符）",
    };
  }
  // 严格要求 Handoff 阈值小于 /compact 兜底阈值（包含相等与大于均阻断）；影响范围：有序性门禁。
  if (handoffTokens >= compactTokens) {
    return {
      ok: false,
      error: "Handoff 阈值必须严格小于 /compact 兜底阈值",
    };
  }
  // 返回校验通过的数值对；影响范围：RPC 提交入参。
  return { ok: true, handoffTokens, compactTokens };
}

/**
 * 将生效来源枚举值映射为设置页展示标签。
 * 业务背景：AC-1 来源标识标准化，便于人工识别与 E2E 断言。
 * 影响范围：formatGroupSourceText。
 */
export function formatThresholdSourceLabel(source: ThresholdSource): string {
  // 按三种权威来源分别返回规范文案；影响范围：来源徽标文本。
  switch (source) {
    case "process.env":
      return "process.env";
    case "env-file":
      return ".env 文件";
    case "plugin-settings":
      return "插件设置";
  }
}

/**
 * 格式化单组生效来源文本：组内两字段同源时显示单一来源标签，混合来源时逐项展示。
 * 业务背景：AC-1 / 03-tech-spec §4.4 同源单标签与混合逐项展示规范。
 * 影响范围：SettingsScreen 主/子分组状态区。
 */
export function formatGroupSourceText(pair: ThresholdPairSnapshot): string {
  // 若 Handoff 与 /compact 来源一致则仅输出单一来源标签；影响范围：来源展示简洁性。
  if (pair.handoffSource === pair.compactSource) {
    return `当前生效来源：${formatThresholdSourceLabel(pair.handoffSource)}`;
  }
  // 混合来源时逐项展示 Handoff 与 Compact 各自生效来源；影响范围：混合来源可观测性。
  return `当前生效来源：Handoff: ${formatThresholdSourceLabel(pair.handoffSource)} · Compact: ${formatThresholdSourceLabel(pair.compactSource)}`;
}

/**
 * 格式化目标 .env 文件路径展示文本（null 时返回「已禁用」）。
 * 业务背景：AC-1 / TC-CHTS-13 路径可观测展示。
 * 影响范围：SettingsScreen 同步状态卡。
 */
export function formatEnvFilePathText(envFilePath: string | null): string {
  // 当环境文件读取被禁用时显示明确中文状态「已禁用」；影响范围：路径展示。
  return envFilePath ?? "已禁用";
}

/**
 * 按分组构造仅包含本组 2 个阈值字段的配置补丁对象，绝不混入纯文本设置项。
 * 业务背景：AC-6 阈值保存与 modeId/thinkingOptionId 等非阈值项彻底解耦。
 * 影响范围：executeSaveThresholdGroup。
 */
export function buildThresholdPatch(
  group: ThresholdGroup,
  handoffTokens: number,
  compactTokens: number,
): Partial<ContextHandoffSettings> {
  // 主 Agent 分组仅构造主组两个阈值键，隔离主模式、思考强度与子分组字段；影响范围：settings.save 负载。
  if (group === "main") {
    return {
      // 写入主 Agent Handoff 阈值字段；影响范围：mainHandoffTokens。
      mainHandoffTokens: handoffTokens,
      // 写入主 Agent /compact 兜底阈值字段；影响范围：mainCompactTokens。
      mainCompactTokens: compactTokens,
    };
  }
  // 子 Agent 分组仅构造子组两个阈值键，隔离非阈值文本与主分组字段；影响范围：settings.save 负载。
  return {
    // 写入子 Agent Handoff 阈值字段；影响范围：subHandoffTokens。
    subHandoffTokens: handoffTokens,
    // 写入子 Agent /compact 兜底阈值字段；影响范围：subCompactTokens。
    subCompactTokens: compactTokens,
  };
}

/**
 * 在无下拉候选项时构造仅包含纯文本 modeId / thinkingOptionId 的独立保存补丁。
 * 业务背景：AC-6 / TC-CHTS-23 将纯文本设置保存与阈值同步彻底解耦，确保零调用 saveThresholdGroup。
 * 影响范围：SettingsScreen 独立「保存主/子 Agent 模式与思考强度文本」按钮。
 */
export function buildPlainTextGroupPatch(
  group: ThresholdGroup,
  input: {
    includeMode: boolean;
    modeDraft: string;
    includeThinking: boolean;
    thinkingDraft: string;
  },
): Partial<ContextHandoffSettings> {
  // 初始化空补丁对象，按需仅写入处于纯文本输入模式的字段；影响范围：applyPatch。
  const patch: Partial<ContextHandoffSettings> = {};
  if (group === "main") {
    // 仅当主模式无下拉候选处于纯文本输入时写入裁剪后的模式 ID，避免误覆盖下拉选择器值；影响范围：mainHandoffModeId。
    if (input.includeMode) {
      patch.mainHandoffModeId = input.modeDraft.trim();
    }
    // 仅当主思考强度无下拉候选处于纯文本输入时写入裁剪后的选项 ID；影响范围：mainHandoffThinkingOptionId。
    if (input.includeThinking) {
      patch.mainHandoffThinkingOptionId = input.thinkingDraft.trim();
    }
    // 返回主分组纯文本补丁；影响范围：saveMainTextSettings。
    return patch;
  }
  // 仅当子模式无下拉候选处于纯文本输入时写入裁剪后的模式 ID；影响范围：subHandoffModeId。
  if (input.includeMode) {
    patch.subHandoffModeId = input.modeDraft.trim();
  }
  // 仅当子思考强度无下拉候选处于纯文本输入时写入裁剪后的选项 ID；影响范围：subHandoffThinkingOptionId。
  if (input.includeThinking) {
    patch.subHandoffThinkingOptionId = input.thinkingDraft.trim();
  }
  // 返回子分组纯文本补丁；影响范围：saveSubTextSettings。
  return patch;
}

/**
 * 从 readyValues 中仅提取非阈值草稿字段，确保任何非阈值刷新绝不覆盖 4 个阈值草稿或输入框。
 * 业务背景：03-tech-spec §4.4 useEffect([readyValues]) 隔离契约。
 * 影响范围：SettingsScreen useEffect([readyValues]) 与 computeSelectiveNonThresholdSync。
 */
export function extractNonThresholdDrafts(values: ContextHandoffSettings): NonThresholdDrafts {
  // 仅返回模式、思考强度与延迟归档草稿，刻意排除 4 个阈值字段；影响范围：草稿同步隔离。
  return {
    // 提取主 Agent 模式文本作为基线；影响范围：主模式输入框。
    mainModeDraft: values.mainHandoffModeId,
    // 提取主 Agent 思考强度文本作为基线；影响范围：主思考强度输入框。
    mainThinkingDraft: values.mainHandoffThinkingOptionId,
    // 提取子 Agent 模式文本作为基线；影响范围：子模式输入框。
    subModeDraft: values.subHandoffModeId,
    // 提取子 Agent 思考强度文本作为基线；影响范围：子思考强度输入框。
    subThinkingDraft: values.subHandoffThinkingOptionId,
    // 将延迟归档数字转为字符串作为基线；影响范围：延迟归档输入框。
    archiveDelayDraft: String(values.archiveDelayMinutes),
  };
}

// 枚举全部非阈值草稿键顺序，确保选择性同步遍历无遗漏；业务背景：P1-S7 混合编辑隔离；影响范围：computeSelectiveNonThresholdSync。
const NON_THRESHOLD_DRAFT_KEYS: readonly NonThresholdDraftKey[] = [
  "mainModeDraft",
  "mainThinkingDraft",
  "subModeDraft",
  "subThinkingDraft",
  "archiveDelayDraft",
];

/**
 * 对比上次已同步基线与最新 readyValues，仅输出实际发生变化的非阈值字段与对应重绘 key。
 * 业务背景：解决 P1-S7 中阈值保存刷新 readyValues 时误覆盖未提交纯文本草稿、导致屏幕显示与提交值不一致的缺陷（AC-6）。
 * 影响范围：SettingsScreen useEffect([readyValues])。
 */
export function computeSelectiveNonThresholdSync(
  prevSynced: NonThresholdDrafts | null,
  readyValues: ContextHandoffSettings,
): NonThresholdSyncResult {
  // 从最新宿主设置文档提取 5 个非阈值字段规范字符串作为新基线；影响范围：变更判定基准。
  const nextSynced = extractNonThresholdDrafts(readyValues);
  // 初始化本次实际发生变化的字段草稿补丁；影响范围：按字段局部 setState。
  const changedDrafts: Partial<NonThresholdDrafts> = {};
  // 初始化本次需要递增 key 版本号的非受控输入框列表；影响范围：屏幕与草稿一致性。
  const changedKeys: NonThresholdDraftKey[] = [];

  // 逐字段比对上次基线与当前值，仅首帧（prevSynced=null）或字段真实改变时才触发同步；影响范围：保留未提交用户输入。
  for (const key of NON_THRESHOLD_DRAFT_KEYS) {
    if (prevSynced === null || prevSynced[key] !== nextSynced[key]) {
      // 仅写入发生变更的字段新值，未变字段的用户草稿保持原样；影响范围：nonThresholdDrafts 与 nonThresholdBases。
      changedDrafts[key] = nextSynced[key];
      // 记录需递增 key 的字段，驱动非受控 SettingsInput 同步显示新值；影响范围：nonThresholdRevs。
      changedKeys.push(key);
    }
  }

  // 返回新基线与增量变更集合供组件层原子更新；影响范围：SettingsScreen。
  return {
    nextSynced,
    changedDrafts,
    changedKeys,
  };
}

/**
 * 当保存操作作废了进行中的首次快照加载且自身失败时，清理悬空的 loading=true 状态并恢复非空错误提示。
 * 业务背景：防止 P1-S4 中页面卡死在 loading=true、error=null、snapshot=null 而丢失「重试获取生效阈值」入口。
 * 影响范围：executeSaveThresholdGroup 全部失败分支。
 */
function recoverPendingSnapshotOnSaveFailure(
  deps: SaveThresholdGroupDeps,
  capturedOpId: number,
  failureReason: string,
): void {
  // 组件已卸载或已有更新操作接管全局 operationId 时绝不写入快照视图；影响范围：卸载与竞态安全。
  if (deps.refs.unmountedRef.current || capturedOpId !== deps.refs.operationIdRef.current) {
    return;
  }
  // 规范化非空中文错误兜底文本，确保错误提示区与重试按钮满足渲染条件；影响范围：snapshotView.error。
  const safeReason = failureReason.trim() || "获取生效阈值快照未完成，请重试";
  deps.setSnapshotView((prev) => {
    // 若仍处于加载态或无快照且无错误信息的卡死状态，立即解除 loading 并确保 snapshot=null 时恢复非空 error；影响范围：重试入口可见性。
    if (prev.loading || (prev.snapshot === null && prev.error === null)) {
      return {
        loading: false,
        error: prev.snapshot === null ? (prev.error ?? safeReason) : prev.error,
        snapshot: prev.snapshot,
      };
    }
    // 已有明确终态且非 loading 时保持原样避免误改既有展示；影响范围：幂等保护。
    return prev;
  });
}

/**
 * 执行一次只读生效阈值快照拉取，带 operationId、unmountedRef 与脏组防覆盖守卫。
 * 业务背景：AC-1 / AC-7 / TC-CHTS-03 / TC-CHTS-24 / TC-CHTS-25。
 * 影响范围：SettingsScreen 挂载初始化与失败重试按钮。
 */
export async function executeLoadThresholdSnapshot(deps: LoadThresholdSnapshotDeps): Promise<void> {
  // 递增全局操作序号，作废所有更早发起但尚未返回的读快照请求；影响范围：operationId 竞态守卫。
  const capturedOpId = ++deps.refs.operationIdRef.current;
  // 若组件仍在挂载态，切换加载状态并清空旧错误信息（保留已存在快照如有）；影响范围：加载态渲染。
  if (!deps.refs.unmountedRef.current) {
    deps.setSnapshotView((prev) => ({
      loading: true,
      error: null,
      snapshot: prev.snapshot,
    }));
  }

  try {
    // 调用服务端只读 RPC 拉取最新权威快照；影响范围：getThresholdSnapshotRpc。
    const snapshot = await deps.getSnapshotRpc({});
    // 异步恢复后若组件已卸载或已有更新的操作序号，直接丢弃本次过时回包；影响范围：防 stale write。
    if (deps.refs.unmountedRef.current || capturedOpId !== deps.refs.operationIdRef.current) {
      return;
    }
    // 写入权威快照元数据并清除错误态；影响范围：来源、路径与漂移展示。
    deps.setSnapshotView({
      loading: false,
      error: null,
      snapshot,
    });
    // 逐组检查脏标记：仅非脏分组才更新基线值、草稿并递增 inputRevision 刷新非受控输入框；影响范围：编辑中防覆盖。
    for (const group of ["main", "sub"] as const) {
      if (!deps.refs.dirtyGroupsRef.current[group]) {
        deps.applyGroupSnapshotValues(
          group,
          snapshot[group].handoffTokens,
          snapshot[group].compactTokens,
        );
      }
    }
  } catch (caught: unknown) {
    // 异常恢复后同样校验卸载态与操作序号，防止过时失败覆盖最新成功结果；影响范围：防 stale error。
    if (deps.refs.unmountedRef.current || capturedOpId !== deps.refs.operationIdRef.current) {
      return;
    }
    // 构造安全错误提示，保留既有 snapshot（首次加载失败时仍为 null，不伪造存储值）；影响范围：首次加载失败重试 UI。
    const message =
      caught instanceof Error && caught.message.trim()
        ? caught.message
        : "获取生效阈值快照失败，请重试";
    deps.setSnapshotView((prev) => ({
      loading: false,
      error: message,
      snapshot: prev.snapshot,
    }));
  }
}

/**
 * 执行按组保存并双向同步阈值完整流程，落实强校验、防重入、就绪文档快照锁定、首次快照交叠接管、反向时序对齐与卸载收尾守卫。
 * 业务背景：AC-2 / AC-5 / AC-6 / AC-7 / P1-S4 / P1-S5 / P1-S6 / 03-tech-spec §4.4。
 * 影响范围：SettingsScreen 主/子分组阈值保存按钮。
 */
export async function executeSaveThresholdGroup(deps: SaveThresholdGroupDeps): Promise<void> {
  // 同步互斥锁拦截双击重入及跨组并发保存，避免撞 revision 冲突；影响范围：TC-CHTS-26。
  if (deps.refs.savingGroupRef.current !== null) {
    return;
  }

  // 第一步执行前端严格整数区间与 handoff < compact 校验，失败即阻断并零副作用；影响范围：TC-CHTS-04。
  const validation = validateThresholdPair(deps.handoffRaw, deps.compactRaw);
  if (!validation.ok) {
    if (!deps.refs.unmountedRef.current) {
      deps.toast.error(validation.error);
    }
    return;
  }

  // 在发起 RPC 前先获取并锁定匹配 revision 的完整就绪设置文档；若当下非 ready 则直接阻断，避免先改写 .env 后无法持久化（P1-S5）。
  const capturedReady = deps.getLatestSettings();
  if (!capturedReady) {
    // 仅在组件仍挂载时弹出错误提示，不递增 operationId 亦不调用 saveGroupRpc；影响范围：非 ready 前置门禁。
    if (!deps.refs.unmountedRef.current) {
      deps.toast.error("插件配置尚未就绪，请稍后重试保存");
    }
    return;
  }

  // 分配单调递增保存令牌，用于在 finally 精确核验锁所有权；影响范围：savingGroupRef。
  const saveToken = ++deps.refs.nextSaveTokenRef.current;
  // 捕获本次发起保存时该分组的编辑版本号，用于在异步恢复后判断用户是否继续编辑；影响范围：editVersionRef。
  const capturedEditVersion = deps.refs.editVersionRef.current[deps.group];
  // 递增全局操作序号，作废此前仍在飞的旧读快照（含首次加载或重试请求）；影响范围：operationIdRef。
  const capturedOpId = ++deps.refs.operationIdRef.current;
  // 写入互斥锁标记与持有者令牌，阻断双击重入及跨组并发保存；影响范围：savingGroupRef。
  deps.refs.savingGroupRef.current = { group: deps.group, token: saveToken };
  // 仅当组件仍处于挂载态时置位 UI 保存中分组状态（禁用按钮）；影响范围：setSavingGroup。
  if (!deps.refs.unmountedRef.current) {
    // 通知 UI 将目标分组设为保存中状态；影响范围：按钮 disabled 态。
    deps.setSavingGroup(deps.group);
  }

  try {
    // 第二步调用服务端按组原子回写 .env、原位更新 Daemon env 并尝试同步 launchctl；影响范围：saveThresholdGroupRpc。
    let result: SaveThresholdGroupOutput;
    try {
      result = await deps.saveGroupRpc({
        group: deps.group,
        handoffTokens: validation.handoffTokens,
        compactTokens: validation.compactTokens,
      });
    } catch (caught: unknown) {
      // 提取异常文案并用于 toast 提示及 P1-S4 悬空首次加载失败恢复；影响范围：TC-CHTS-19 / P1-S4。
      const message =
        caught instanceof Error && caught.message.trim()
          ? caught.message
          : "保存并同步阈值失败，请重试";
      // 若本次保存作废了正在飞的首次快照加载且无快照，必须恢复 error 状态确保重试按钮可用（P1-S4）；影响范围：重试入口。
      recoverPendingSnapshotOnSaveFailure(deps, capturedOpId, message);
      // RPC 抛错时阻断 settings.save()，仅未卸载时弹 error toast 并保留草稿与 dirty；影响范围：TC-CHTS-19。
      if (!deps.refs.unmountedRef.current) {
        deps.toast.error(message);
      }
      return;
    }

    // 若服务端返回业务校验或 .env 写失败，立即阻断 settings.save()、恢复可能被作废的首次快照重试入口并保留草稿；影响范围：TC-CHTS-19 / P1-S4。
    if (!result.ok) {
      recoverPendingSnapshotOnSaveFailure(deps, capturedOpId, result.error);
      if (!deps.refs.unmountedRef.current) {
        deps.toast.error(result.error);
      }
      return;
    }

    // 服务端 .env 写成功后优先读取最新就绪文档；若期间瞬变为 null（loading/error/invalid 或卸载前失去 ready）则回退使用进入 RPC 前锁定的 capturedReady（P1-S5）。
    const docToSave = deps.getLatestSettings() ?? capturedReady;
    // 构造仅含当前分组 2 个阈值字段的补丁，合并到完整设置文档中持久化；影响范围：宿主持久化与非阈值隔离。
    const groupPatch = buildThresholdPatch(
      deps.group,
      validation.handoffTokens,
      validation.compactTokens,
    );
    // 声明宿主持久化布尔结果变量，在统一 try/catch 内同时兜底 settingsApi.save 同步抛错与异步 reject（P1-S4）；影响范围：saved。
    let saved: boolean;
    try {
      // 发起完整文档 settings.save（同步调用阶段亦受 try/catch 保护；即使已卸载或暂非 ready 亦须完成宿主持久化闭环）；影响范围：P1-S4 / P1-S5 / TC-CHTS-25 (3)。
      const savePromise = deps.settingsApi.save(
        // 传入基于最新就绪或预锁定文档合并当前分组 2 项阈值补丁后的完整设置对象；影响范围：宿主持久化文档。
        { ...docToSave.values, ...groupPatch },
        // 传入对应配置文档的乐观锁版本号 revision 用于宿主并发冲突校验；影响范围：并发版本校验。
        docToSave.revision,
      );
      // 若发起后组件已卸载，仍放行后台 savePromise 完成持久化并吸收异步 reject，绝不再 await 触发 setState/toast；影响范围：TC-CHTS-25 (3) / P1-S5。
      if (deps.refs.unmountedRef.current) {
        // 挂载空捕获处理器防止后台保存失败引发未处理拒绝告警；影响范围：卸载静默吸收。
        void Promise.resolve(savePromise).catch(() => undefined);
        // 直接返回并由外层 finally 静默释放互斥锁（零 UI 写入）；影响范围：卸载守卫。
        return;
      }
      // 等待宿主 settings.save 返回布尔结果，异步 reject 统一进入下方 catch 恢复；影响范围：卸载安全门禁与 P1-S4。
      saved = await savePromise;
    } catch (caught: unknown) {
      // 卸载态下无论是同步抛错还是异步 reject 均静默吸收，严禁任何 UI 状态写入、toast 或 reload；影响范围：卸载守卫与 P1-S4。
      if (deps.refs.unmountedRef.current) {
        // 直接返回并由外层 finally 静默释放互斥锁；影响范围：卸载零 UI 写。
        return;
      }
      // 提取异常文案作为错误提示及首次加载失败恢复文案；影响范围：P1-S4。
      const message =
        caught instanceof Error && caught.message.trim()
          ? caught.message
          : "配置保存失败，请重试";
      // 宿主持久化异常时恢复被作废的首次快照重试入口，防止卡死在 loading=true, error=null, snapshot=null；影响范围：P1-S4。
      recoverPendingSnapshotOnSaveFailure(deps, capturedOpId, message);
      // 弹出错误提示告知用户宿主配置保存异常；影响范围：错误可观测性。
      deps.toast.error(message);
      // 触发宿主配置重载以对齐最新 revision 与文档状态（吸收潜在异步拒绝）；影响范围：P1-S4 / 版本恢复。
      void Promise.resolve(deps.settingsApi.reload()).catch(() => undefined);
      // 终止当前保存流程并由外层 finally 释放锁与保存中状态；影响范围：锁释放。
      return;
    }

    // await 恢复后再次核对卸载标志，防止卸载后写入 React state 或 toast；影响范围：TC-CHTS-25。
    if (deps.refs.unmountedRef.current) {
      return;
    }

    // 若 settings.save 返回 false（如 revision 冲突）：恢复首次快照重试入口（如有），error 优先级高于 warning 并触发 reload；影响范围：TC-CHTS-22 / P1-S4。
    if (!saved) {
      const conflictMsg =
        deps.getSaveErrorMessage() ?? "配置保存失败（可能存在版本冲突），已重新加载最新配置，请重试";
      recoverPendingSnapshotOnSaveFailure(deps, capturedOpId, conflictMsg);
      deps.toast.error(conflictMsg);
      void deps.settingsApi.reload();
      return;
    }

    // 判断保存期间是否未出现更新的读快照 B 推进 operationIdRef，按正常顺序与反向时序分别安全收尾；影响范围：P1-S4 / P1-S6 / TC-CHTS-24 (2)。
    if (capturedOpId === deps.refs.operationIdRef.current) {
      // 正常顺序：以本次保存权威返回的完整快照结束 loading/error 并更新来源、路径与漂移元数据；影响范围：P1-S4。
      deps.setSnapshotView({
        loading: false,
        error: null,
        snapshot: result.snapshot,
      });
      // 若保存期间用户未继续编辑本组（editVersion 一致），清除本组 dirty 并用权威快照回填本组输入框；影响范围：TC-CHTS-25 (2)。
      if (deps.refs.editVersionRef.current[deps.group] === capturedEditVersion) {
        deps.refs.dirtyGroupsRef.current[deps.group] = false;
        deps.applyGroupSavedValues(
          deps.group,
          result.snapshot[deps.group].handoffTokens,
          result.snapshot[deps.group].compactTokens,
        );
      }
      // 同步检查另一分组：若另一分组为干净态（如首次加载被本次保存作废且用户未编辑 sub），一并从权威快照回填其输入框与 key（P1-S4）；影响范围：消除来源与空输入框不一致。
      const otherGroup: ThresholdGroup = deps.group === "main" ? "sub" : "main";
      if (!deps.refs.dirtyGroupsRef.current[otherGroup]) {
        deps.applyGroupSavedValues(
          otherGroup,
          result.snapshot[otherGroup].handoffTokens,
          result.snapshot[otherGroup].compactTokens,
        );
      }
    } else if (deps.refs.editVersionRef.current[deps.group] === capturedEditVersion) {
      // 反向时序（P1-S6）：已有更新读快照 B 推进 operationIdRef，绝不用过时的 result.snapshot 回填输入值或覆盖元数据；影响范围：TC-CHTS-24 (2)。
      const latestView = deps.getSnapshotView();
      // 仅当最新权威读 B 已完整落地（非加载中、无错误且 snapshot 非空）时，对齐最新权威快照回填本组并清除 dirty；若最新读 B 仍在飞则保持 dirty=true 不写旧值，待读 B 返回时按 dirty 守卫保留用户草稿或由下一次操作对齐；影响范围：P1-S6。
      if (!latestView.loading && latestView.error === null && latestView.snapshot !== null) {
        // 读 B 已落地且期间用户未继续编辑，安全清除本组 dirty 标记；影响范围：dirtyGroupsRef。
        deps.refs.dirtyGroupsRef.current[deps.group] = false;
        // 用最新权威读 B 的分组阈值回填基线、草稿与输入框版本号；影响范围：applyGroupSavedValues。
        deps.applyGroupSavedValues(
          deps.group,
          latestView.snapshot[deps.group].handoffTokens,
          latestView.snapshot[deps.group].compactTokens,
        );
      }
    }

    // 根据 launchctlSynced 区分完全成功（success）与降级告警（warning）提示；影响范围：AC-5。
    const groupLabel = deps.group === "main" ? "主 Agent" : "子 Agent";
    if (result.launchctlSynced) {
      deps.toast.show(`${groupLabel}阈值已保存并同步至 context-thresholds.env 与 launchctl`, {
        variant: "success",
      });
    } else {
      const warningSuffix = result.launchctlWarning ? `（${result.launchctlWarning}）` : "";
      deps.toast.show(
        `${groupLabel}阈值已写入 .env 并在当前进程生效，但 launchctl 未同步${warningSuffix}`,
        { variant: "warning" },
      );
    }
  } finally {
    // 严格校验锁持有者 token，仅当仍由本次保存持有锁时才释放互斥锁并清理 UI 保存中态；影响范围：TC-CHTS-24 (2) / TC-CHTS-26。
    if (deps.refs.savingGroupRef.current?.token === saveToken) {
      deps.refs.savingGroupRef.current = null;
      if (!deps.refs.unmountedRef.current) {
        deps.setSavingGroup(null);
      }
    }
  }
}

/** 解析消息级「从此节点 Handoff」最近助手回复条数（仅接受 1-20 整数）；独立导出以免改动 NonThresholdDrafts 契约。 */
export function parseMessageHandoffActionCount(raw: string): number | null {
  const trimmed = raw.trim().replace(/[,_\s]/g, "");
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 20) return null;
  return parsed;
}
