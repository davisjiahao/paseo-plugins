import type { StatusBadgeMeta } from "../../shell/tokens"; // 引入全站共享中文状态徽标元数据契约
import type { PreviewFileDiff } from "../../../shared/types"; // 引入共享单文件结构化 Diff 预览类型

// 改动原因：新建 HooksTab 纯 TS 辅助函数与保存前 Diff 预览状态机（T05b）；业务背景：支撑 CLI 本地 Hook 用户组结构化条目表单↔高级 JSON 双向保真转换、全中文状态标签映射及保存前预览锚点防漂移与单调 opId 重预览守卫；影响范围：client/tabs/hooks/

export type CliHookTargetId = "agy" | "codex" | "claude" | "pi" | "opencode"; // CLI 本地 Hook 受管目标枚举
export type CliHookOwner = "user" | "herdr" | "external-unknown"; // Hook 分组归属枚举
export type HookEditorMode = "structured" | "json"; // 用户组编辑器双模式枚举
export type HookPreviewActionKind = "update" | "delete"; // 预览及保存动作枚举

export interface CliHookGroupItem { // CLI 本地 Hook 分组展示视图结构
  readonly groupId: string; // 分组唯一标识
  readonly targetId: CliHookTargetId; // 所属目标 CLI
  readonly filePath: string; // 对应物理配置文件路径
  readonly owner: CliHookOwner; // 归属分类
  readonly locked: boolean; // 是否只读硬锁
  readonly reason?: string; // 锁定或兼容性提示原因
  readonly entries: Array<Record<string, unknown>>; // 分组内条目列表
}

export interface PaseoRuleItem { // Paseo 生命周期规则展示结构
  readonly ruleId: string; // 规则唯一标识
  readonly event: string; // 挂载事件名
  readonly enabled: boolean; // 是否启用
  readonly description: string; // 规则功能说明
}

export interface PaseoLogItem { // Paseo 生命周期脱敏执行日志条目
  readonly ts: string; // 执行时间戳
  readonly ruleId: string; // 关联规则 ID
  readonly event: string; // 触发事件名
  readonly durationMs: number; // 执行耗时（毫秒）
  readonly status: "ok" | "error"; // 执行结果状态
  readonly detail?: string; // 脱敏后的详情摘要
}

export type StructuredHookCommandSource = "top_level" | "nested_hooks_first" | "unsupported"; // 命令字段来源：顶层 command、Claude/Codex 嵌套 hooks[0].command 或需高级 JSON 编辑的复杂结构

export interface StructuredHookEntryDraft { // 单条 Hook 的结构化编辑表单草稿
  readonly id: string; // 前端渲染稳定标识（写回 JSON 时忽略）
  readonly event: string; // 事件名（如 PreToolUse / PostToolUse）
  readonly matcher: string; // 匹配器表达式（如 * / Bash）
  readonly command: string; // 执行命令字符串
  readonly commandSource: StructuredHookCommandSource; // 记录命令原始层级，写回时严格对齐原层级不误造顶层 command
  readonly structuredUnsupportedReason?: string; // 复杂多子项或非标准条目提示切回高级 JSON 的原因
  readonly extraFields: Record<string, unknown>; // 保留的未识别扩展字段与内部定位键（如 __index / customMeta / timeout / hooks）
  readonly hadTopLevelEvent: boolean; // 原条目是否显式携带顶层 event 字段
  readonly hadInternalEvent: boolean; // 原条目是否显式携带 __event 定位字段
}

export interface HookPreviewAnchorPayload { // 保存前 Diff 预览结果与防漂移锚点载荷
  readonly groupId: string; // 目标分组 ID
  readonly targetId: CliHookTargetId; // 目标 CLI
  readonly action: HookPreviewActionKind; // 本次预览动作（update 或 delete）
  readonly entries: Array<Record<string, unknown>>; // 参与计算 previewDigest 的精确条目快照
  readonly file: PreviewFileDiff; // 脱敏后的单文件结构化 Diff
  readonly expectedFileSha256: string; // 写锁内比对的文件字节 SHA-256 锚点
  readonly previewDigest: string; // 写锁内比对的载荷摘要
}

export interface HookPreviewModalState { // 保存前 Diff 预览弹窗纯状态机快照
  readonly open: boolean; // 预览弹窗显隐状态
  readonly groupId: string | null; // 当前预览分组 ID
  readonly targetId: CliHookTargetId | null; // 当前预览目标 CLI
  readonly action: HookPreviewActionKind; // 当前预览动作
  readonly entries: Array<Record<string, unknown>>; // 待保存或待清空条目载荷
  readonly previewOpId: number; // 单调递增预览请求代际序号（拦截过期回包）
  readonly previewLoading: boolean; // 预览 RPC 请求进行中标记
  readonly submitting: boolean; // 确认保存 RPC 进行中标记
  readonly preview: HookPreviewAnchorPayload | null; // 最新有效预览响应与锚点
  readonly staleDetected: boolean; // 是否命中 PREVIEW_STALE 或 PREVIEW_PAYLOAD_MISMATCH 锁定态
  readonly errorMessage: string | null; // 预览或保存失败提示文案
}

export type HookPreviewModalAction = // 预览弹窗状态机合法跃迁动作联合类型
  | {
      readonly type: "OPEN_AND_BEGIN_PREVIEW";
      readonly groupId: string;
      readonly targetId: CliHookTargetId;
      readonly action: HookPreviewActionKind;
      readonly entries: Array<Record<string, unknown>>;
    }
  | { readonly type: "BEGIN_REPREVIEW" }
  | { readonly type: "PREVIEW_SUCCEEDED"; readonly opId: number; readonly preview: HookPreviewAnchorPayload }
  | { readonly type: "PREVIEW_FAILED"; readonly opId: number; readonly message: string }
  | { readonly type: "BEGIN_SUBMIT" }
  | { readonly type: "SUBMIT_SUCCEEDED" }
  | { readonly type: "SUBMIT_FAILED"; readonly code?: string; readonly message: string }
  | { readonly type: "CLOSE" };

export const HOOK_EVENT_PRESETS: readonly string[] = [ // 结构化表单常用事件快捷候选列表
  "PreToolUse",
  "PostToolUse",
  "PreInvocation",
  "Stop",
  "Notification",
];

function cloneJsonValue<T>(value: T): T { // 深拷贝纯 JSON 值，兼容无 structuredClone 边界并隔离表单草稿引用
  if (value === undefined) return value; // undefined 直接原样返回
  return JSON.parse(JSON.stringify(value)) as T; // 通过 JSON 序列化实现纯值深拷贝
}

export function getHookGroupOwnerMeta(owner: CliHookOwner): StatusBadgeMeta { // 将 Hook 分组归属枚举映射为全中文徽标与主题色调
  switch (owner) {
    case "herdr":
      return { label: "herdr 托管", tone: "danger" }; // herdr 托管组固定危险红强调只读保护
    case "external-unknown":
      return { label: "外部未知", tone: "warning" }; // 未知第三方组使用警告色标识不可写
    default:
      return { label: "用户配置", tone: "success" }; // 用户自有组可安全编辑与清空
  }
}

export function getPaseoRuleToggleMeta(enabled: boolean): StatusBadgeMeta { // 将 Paseo 规则开关态映射为全中文文案与语义色
  return enabled
    ? { label: "已开启", tone: "success" } // 开启态
    : { label: "已关闭", tone: "muted" }; // 关闭态
}

export function getPaseoLogStatusMeta(status: "ok" | "error"): StatusBadgeMeta { // 将 Paseo 环状日志执行状态映射为中文徽标
  return status === "ok"
    ? { label: "成功", tone: "success" } // 单次执行成功
    : { label: "异常", tone: "danger" }; // 单次执行异常
}

function isPlainRecord(value: unknown): value is Record<string, unknown> { // 判断值是否为非数组普通对象
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function createEmptyStructuredHookEntryDraft( // 创建一条默认可编辑的空白结构化 Hook 草稿（按目标 CLI 对齐原生层级）
  indexSeed = 0,
  targetId?: CliHookTargetId,
): StructuredHookEntryDraft {
  const isNestedEventMapTarget = targetId === "claude" || targetId === "codex"; // Claude/Codex 原生事件条目将命令存放在 hooks[0].command
  return {
    id: `hook-entry-${Date.now().toString(36)}-${indexSeed}-${Math.random().toString(36).slice(2, 6)}`, // 生成稳定唯一 React 列表键
    event: "PreToolUse", // 默认事件名
    matcher: "*", // 默认通配匹配器
    command: "", // 默认空命令待用户填写
    commandSource: isNestedEventMapTarget ? "nested_hooks_first" : "top_level",
    extraFields: isNestedEventMapTarget ? { hooks: [{ type: "command", command: "" }] } : {},
    hadTopLevelEvent: !isNestedEventMapTarget, // Claude/Codex 按 __event 分桶写回，不注入冗余顶层 event
    hadInternalEvent: isNestedEventMapTarget,
  };
}

export function hookEntriesToFormDrafts(entries: readonly Record<string, unknown>[]): StructuredHookEntryDraft[] { // 将原始 CLI Hook 条目数组转为结构化表单草稿并完整保留未知字段
  return entries.map((entry, idx) => {
    const hadTopLevelEvent = typeof entry.event === "string"; // 记录原条目是否自带顶层 event 字符串
    const hadInternalEvent = typeof entry.__event === "string"; // 记录原条目是否自带 __event 内部桶标记
    const event = hadTopLevelEvent
      ? (entry.event as string)
      : hadInternalEvent
        ? (entry.__event as string)
        : ""; // 优先读取 event，其次回退 __event
    const matcher = typeof entry.matcher === "string" ? entry.matcher : ""; // 仅提取字符串 matcher

    let command = "";
    let commandSource: StructuredHookCommandSource = "top_level";
    let structuredUnsupportedReason: string | undefined;

    if (typeof entry.command === "string") {
      command = entry.command; // AGY 或扁平格式：直接读取顶层 command
      commandSource = "top_level";
    } else if (Array.isArray(entry.hooks)) {
      if (
        entry.hooks.length === 1 &&
        isPlainRecord(entry.hooks[0]) &&
        typeof entry.hooks[0].command === "string"
      ) {
        // Claude / Codex 原生结构：{ matcher?, hooks: [{ type: "command", command: "..." }], ... }
        command = entry.hooks[0].command;
        commandSource = "nested_hooks_first";
      } else {
        commandSource = "unsupported";
        structuredUnsupportedReason =
          entry.hooks.length > 1
            ? `该条目包含 ${entry.hooks.length} 条嵌套子 Hook，请切换「高级 JSON」编辑以保留全部子项`
            : "该条目嵌套 hooks 结构不含标准单条字符串 command，请切换「高级 JSON」编辑";
      }
    } else {
      commandSource = "unsupported";
      structuredUnsupportedReason = "该条目不含标准 command 结构（如插件对象或扩展字段），请切换「高级 JSON」编辑";
    }

    const extraFields: Record<string, unknown> = {}; // 收集其余未识别扩展字段、非字符串字段及 __index 等定位键
    for (const [key, val] of Object.entries(entry)) {
      if (key === "event" && hadTopLevelEvent) continue; // 字符串 event 由表单字段接管
      if (key === "__event" && hadInternalEvent) continue; // 字符串 __event 由表单字段同步接管
      if (key === "matcher" && typeof val === "string") continue; // 字符串 matcher 由表单字段接管
      if (key === "command" && commandSource === "top_level" && typeof val === "string") continue; // 仅 top_level 模式由表单接管顶层 command
      if (val !== undefined) {
        extraFields[key] = cloneJsonValue(val); // 深拷贝保留其余一切扩展与嵌套字段（含 hooks[0].type/timeout/_source）不丢失
      }
    }

    return {
      id: `hook-entry-${idx}-${event || "item"}`, // 为既有条目生成稳定渲染键
      event,
      matcher,
      command,
      commandSource,
      ...(structuredUnsupportedReason ? { structuredUnsupportedReason } : {}),
      extraFields,
      hadTopLevelEvent,
      hadInternalEvent,
    };
  });
}

export function hasUnsupportedStructuredHookDrafts(drafts: readonly StructuredHookEntryDraft[]): boolean { // 检测是否存在需切换高级 JSON 编辑的复杂条目
  return drafts.some((draft) => draft.commandSource === "unsupported");
}

export function formDraftsToHookEntries(drafts: readonly StructuredHookEntryDraft[]): Array<Record<string, unknown>> { // 将结构化表单草稿转换回完整 JSON 条目数组（按原结构层级回写并 100% 保留未识别扩展字段）
  return drafts.map((draft) => {
    const out: Record<string, unknown> = cloneJsonValue(draft.extraFields); // 先还原全部未知扩展字段与内部定位键
    const eventTrimmed = draft.event.trim(); // 规整事件名空白
    const matcherTrimmed = draft.matcher.trim(); // 规整匹配器空白
    const commandTrimmed = draft.command.trim(); // 规整命令空白

    if (eventTrimmed.length > 0) {
      if (draft.hadTopLevelEvent || !draft.hadInternalEvent) {
        out.event = eventTrimmed; // 写回顶层 event 字段
      }
      if (draft.hadInternalEvent) {
        out.__event = eventTrimmed; // 同步更新 __event 确保服务端事件分桶逻辑准确识别变更后的事件名
      }
    }
    if (matcherTrimmed.length > 0) {
      out.matcher = matcherTrimmed; // 仅非空时写回 matcher
    }

    if (draft.commandSource === "nested_hooks_first") {
      // Claude/Codex 嵌套格式：精确写回 hooks[0].command 并保留同级 type/timeout/_source，绝不凭空注入顶层伪 command
      const existingHooks = Array.isArray(out.hooks) ? (out.hooks as unknown[]) : [];
      if (existingHooks.length > 0 && isPlainRecord(existingHooks[0])) {
        out.hooks = [
          {
            ...existingHooks[0],
            command: commandTrimmed,
          },
          ...existingHooks.slice(1),
        ];
      } else if (commandTrimmed.length > 0) {
        out.hooks = [{ type: "command", command: commandTrimmed }];
      }
      delete out.command; // 确保存储对象不残留顶层伪 command
    } else if (draft.commandSource === "top_level") {
      if (commandTrimmed.length > 0) {
        out.command = commandTrimmed; // 仅 top_level 格式写回顶层 command
      }
    }
    // commandSource === "unsupported" 时严禁生成或修改顶层 command / 嵌套 hooks

    return out; // 返回完整保留未知字段的标准条目对象
  });
}

export function formatHookEntriesJson(entries: readonly Record<string, unknown>[]): string { // 将 Hook 条目数组格式化为可读缩进 JSON
  return JSON.stringify(entries, null, 2); // 统一两空格缩进便于高级模式编辑
}

export function parseHookEntriesJson( // 解析并校验高级 JSON 文本必须为对象数组
  rawJson: string,
): { readonly ok: true; readonly entries: Array<Record<string, unknown>> } | { readonly ok: false; readonly error: string } {
  let parsed: unknown; // 临时存放 JSON 解析结果
  try {
    parsed = JSON.parse(rawJson); // 尝试解析用户输入的 JSON 文本
  } catch (err) {
    return {
      ok: false,
      error: `JSON 格式错误: ${err instanceof Error ? err.message : String(err)}`, // 返回可读语法错误原因
    };
  }
  if (!Array.isArray(parsed) || parsed.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    return {
      ok: false,
      error: "条目必须为 JSON 对象数组", // 拒绝非数组或含非对象元素的数据
    };
  }
  return {
    ok: true,
    entries: cloneJsonValue(parsed as Array<Record<string, unknown>>), // 返回隔离后的深拷贝条目数组
  };
}

export function switchHookEditorMode(params: { // 在结构化表单与高级 JSON 模式间执行安全双向切换
  readonly targetMode: HookEditorMode;
  readonly drafts: readonly StructuredHookEntryDraft[];
  readonly draftJson: string;
}):
  | { readonly ok: true; readonly mode: "json"; readonly draftJson: string }
  | { readonly ok: true; readonly mode: "structured"; readonly drafts: StructuredHookEntryDraft[] }
  | { readonly ok: false; readonly error: string } {
  if (params.targetMode === "json") {
    const serialized = formatHookEntriesJson(formDraftsToHookEntries(params.drafts)); // 结构化草稿先还原完整条目再格式化 JSON
    return { ok: true, mode: "json", draftJson: serialized }; // 切换至高级 JSON 模式
  }
  const parsed = parseHookEntriesJson(params.draftJson); // 从 JSON 切回结构化前必须先校验合法性
  if (!parsed.ok) {
    return { ok: false, error: parsed.error }; // JSON 非法时保持在 JSON 模式并报错，绝不丢失用户输入
  }
  return {
    ok: true,
    mode: "structured",
    drafts: hookEntriesToFormDrafts(parsed.entries), // 转换回结构化条目并保留所有未识别扩展字段
  };
}

export function createInitialHookPreviewModalState(): HookPreviewModalState { // 创建 Hooks 保存前 Diff 预览弹窗初始状态
  return {
    open: false,
    groupId: null,
    targetId: null,
    action: "update",
    entries: [],
    previewOpId: 0,
    previewLoading: false,
    submitting: false,
    preview: null,
    staleDetected: false,
    errorMessage: null,
  };
}

export function hookPreviewModalReducer( // Hooks 保存前 Diff 预览弹窗纯状态机（含单调 opId 防旧回包与 stale 重预览锁定）
  state: HookPreviewModalState,
  action: HookPreviewModalAction,
): HookPreviewModalState {
  switch (action.type) {
    case "OPEN_AND_BEGIN_PREVIEW":
      return {
        open: true,
        groupId: action.groupId,
        targetId: action.targetId,
        action: action.action,
        entries: cloneJsonValue(action.entries), // 冻结本次预览对应的精确条目副本
        previewOpId: state.previewOpId + 1, // 推进单调序号使历史在途预览回包立即失效
        previewLoading: true,
        submitting: false,
        preview: null,
        staleDetected: false,
        errorMessage: null,
      };
    case "BEGIN_REPREVIEW":
      if (!state.open || !state.groupId || !state.targetId) {
        return state; // 弹窗未打开时不启动重预览
      }
      return {
        ...state,
        previewOpId: state.previewOpId + 1, // 递增序号作废较早发出的重预览请求
        previewLoading: true,
        errorMessage: state.staleDetected ? state.errorMessage : null, // 命中 stale 重试期间保留错误上下文直到最新回包抵达
      };
    case "PREVIEW_SUCCEEDED":
      if (!state.open || action.opId !== state.previewOpId) {
        return state; // 严格丢弃过期或关闭后到达的旧预览回包，绝不解锁确认按钮
      }
      return {
        ...state,
        preview: {
          ...action.preview,
          entries: cloneJsonValue(action.preview.entries), // 保存经校验的精确条目快照
        },
        previewLoading: false,
        staleDetected: false, // 仅最新有效预览可解除 PREVIEW_STALE / PREVIEW_PAYLOAD_MISMATCH 锁
        errorMessage: null,
      };
    case "PREVIEW_FAILED":
      if (!state.open || action.opId !== state.previewOpId) {
        return state; // 丢弃过期预览失败回包
      }
      return {
        ...state,
        previewLoading: false,
        errorMessage: action.message,
      };
    case "BEGIN_SUBMIT":
      if (!canConfirmHookPreviewSave(state)) {
        return state; // 仅允许在有效且未锁定状态下发起保存
      }
      return {
        ...state,
        submitting: true,
        errorMessage: null,
      };
    case "SUBMIT_SUCCEEDED":
      return {
        ...createInitialHookPreviewModalState(),
        previewOpId: state.previewOpId + 1, // 关闭并递增序号清理在途上下文
      };
    case "SUBMIT_FAILED": {
      const isStaleCode = action.code === "PREVIEW_STALE" || action.code === "PREVIEW_PAYLOAD_MISMATCH"; // 识别需要原地重预览刷新锚点的错误码
      return {
        ...state,
        submitting: false,
        staleDetected: isStaleCode ? true : state.staleDetected, // 命中漂移或载荷不匹配立即锁定确认按钮
        errorMessage: action.message,
      };
    }
    case "CLOSE":
      return {
        ...createInitialHookPreviewModalState(),
        previewOpId: state.previewOpId + 1, // 关闭弹窗即作废所有未完成请求
      };
  }
}

export function canConfirmHookPreviewSave(state: HookPreviewModalState): boolean { // 判定预览弹窗当前是否允许点击确认保存
  return Boolean(
    state.open &&
      state.preview &&
      !state.previewLoading &&
      !state.submitting &&
      !state.staleDetected,
  ); // 必须具备有效预览且非加载/提交/stale 锁定态
}

export function buildHookUpdateSubmitPayload(state: HookPreviewModalState): { // 构造透传文件 SHA-256 与载荷摘要锚点的提交入参
  readonly groupId: string;
  readonly targetId: CliHookTargetId;
  readonly action: HookPreviewActionKind;
  readonly entries: Array<Record<string, unknown>>;
  readonly expectedFileSha256: string;
  readonly expectedPreviewDigest: string;
} | null {
  if (!canConfirmHookPreviewSave(state) || !state.preview) {
    return null; // 未通过守卫或无有效锚点时拒绝构造提交载荷
  }
  return {
    groupId: state.preview.groupId,
    targetId: state.preview.targetId,
    action: state.preview.action,
    entries: cloneJsonValue(state.preview.entries), // 原样透传参与 previewDigest 计算的条目数组
    expectedFileSha256: state.preview.expectedFileSha256, // 透传预期文件字节 SHA-256 锚点
    expectedPreviewDigest: state.preview.previewDigest, // 透传预期预览载荷摘要
  };
}

export const CLI_HOOK_TARGET_LABELS: Readonly<Record<CliHookTargetId, string>> = { // 受管 CLI 中文/品牌归组展示名
  claude: "Claude Code",
  codex: "Codex CLI",
  opencode: "OpenCode",
  pi: "Pi Agent",
  agy: "Antigravity",
};

export const CLI_HOOK_TARGET_ORDER: readonly CliHookTargetId[] = [ // CLI 归组固定展示顺序
  "claude",
  "codex",
  "opencode",
  "pi",
  "agy",
];

export interface CliHookTargetGroup { // 按 CLI 归组后的折叠分区视图模型
  readonly targetId: CliHookTargetId;
  readonly displayName: string;
  readonly groups: readonly CliHookGroupItem[];
  readonly totalCount: number;
  readonly editableCount: number;
  readonly lockedCount: number;
  readonly entryCount: number;
}

/**
 * 将平铺的 CLI Hook 分组按所属目标 CLI 归组（固定顺序，各 CLI 内用户可编辑组优先于只读硬锁组）。
 */
export function groupCliHookGroupsByTarget(
  groups: readonly CliHookGroupItem[],
): CliHookTargetGroup[] {
  const bucketMap = new Map<CliHookTargetId, CliHookGroupItem[]>();
  for (const group of groups) {
    const list = bucketMap.get(group.targetId);
    if (list) {
      list.push(group);
    } else {
      bucketMap.set(group.targetId, [group]);
    }
  }

  const orderedTargets: CliHookTargetId[] = [];
  for (const targetId of CLI_HOOK_TARGET_ORDER) {
    if (bucketMap.has(targetId)) {
      orderedTargets.push(targetId);
    }
  }
  for (const targetId of bucketMap.keys()) {
    if (!orderedTargets.includes(targetId)) {
      orderedTargets.push(targetId);
    }
  }

  return orderedTargets.map((targetId) => {
    const rawItems = bucketMap.get(targetId) ?? [];
    // 同 CLI 内将可编辑用户组排在只读硬锁组之前，同时保持各自原有相对顺序
    const editableItems = rawItems.filter((item) => !item.locked);
    const lockedItems = rawItems.filter((item) => item.locked);
    const sortedGroups = [...editableItems, ...lockedItems];
    const entryCount = sortedGroups.reduce((sum, item) => sum + item.entries.length, 0);

    return {
      targetId,
      displayName: CLI_HOOK_TARGET_LABELS[targetId] ?? targetId,
      groups: sortedGroups,
      totalCount: sortedGroups.length,
      editableCount: editableItems.length,
      lockedCount: lockedItems.length,
      entryCount,
    };
  });
}

export type HookLogLevelFilter = "all" | "error" | "blocked" | "allowed"; // Paseo 执行日志筛选级别枚举

export const HOOK_LOG_LEVEL_OPTIONS: ReadonlyArray<{
  readonly id: HookLogLevelFilter;
  readonly label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "error", label: "错误" },
  { id: "blocked", label: "阻断" },
  { id: "allowed", label: "放行" },
];

const BLOCKED_LOG_PATTERN = /block|blocked|deny|denied|reject|rejected|intercept|forbid|阻断|拦截|拒绝/i;

/**
 * 将单条 Paseo 脱敏日志归类为错误、阻断或放行级别，便于胶囊筛选与计数统计。
 */
export function classifyHookLogLevel(
  log: PaseoLogItem,
): Exclude<HookLogLevelFilter, "all"> {
  if (log.status === "error") {
    return "error";
  }
  const probe = `${log.detail ?? ""} ${log.ruleId} ${log.event}`;
  if (BLOCKED_LOG_PATTERN.test(probe)) {
    return "blocked";
  }
  return "allowed";
}

/**
 * 按日志级别筛选 Paseo 生命周期脱敏日志（纯函数，不修改原数组）。
 */
export function filterHookLogs(
  logs: readonly PaseoLogItem[],
  level: HookLogLevelFilter,
): PaseoLogItem[] {
  if (level === "all") return [...logs];
  return logs.filter((log) => classifyHookLogLevel(log) === level);
}

/**
 * 统计各日志筛选级别的实时条数。
 */
export function computeHookLogLevelCounts(
  logs: readonly PaseoLogItem[],
): Record<HookLogLevelFilter, number> {
  let error = 0;
  let blocked = 0;
  let allowed = 0;
  for (const log of logs) {
    const kind = classifyHookLogLevel(log);
    if (kind === "error") error += 1;
    else if (kind === "blocked") blocked += 1;
    else allowed += 1;
  }
  return {
    all: logs.length,
    error,
    blocked,
    allowed,
  };
}

/**
 * 组装供一键复制使用的脱敏日志文本。
 */
export function formatHookLogCopyText(log: PaseoLogItem): string {
  const levelLabel =
    classifyHookLogLevel(log) === "error"
      ? "错误"
      : classifyHookLogLevel(log) === "blocked"
        ? "阻断"
        : "放行";
  const header = `[${log.ts}] [${levelLabel}] ${log.ruleId} · ${log.event} · ${log.durationMs}ms`;
  return log.detail ? `${header}\n${log.detail}` : header;
}
