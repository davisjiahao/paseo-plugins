import type {
  ManagedTargetId,
  PreviewFileDiff,
  PreviewTakeoverResult,
  TakeoverDimension,
} from "../../shared/types"; // 引入接管预览与维度共享类型
import {
  createInitialTxReconcileState,
  isSubmitBlockedByTxReconcile,
  txReconcileReducer,
  type TxReconcileOutcome,
  type TxReconcileState,
} from "./takeover-tx-reconcile"; // 引入超时/未知事务对账纯状态机与提交守卫

// 改动原因：抽出纯 TS TakeoverModal 状态机与 Diff 降级分析器；业务背景：保证 previewOpId 单调守卫（旧回包不解锁）、PREVIEW_STALE 弹窗内重预览与 3 种 diffMode/旧服务端降级可被 L1 单测精确验证（03 §6.3, §7.1 / TC-011）；影响范围：client/shell/TakeoverModal.tsx, DiffPreviewContent.tsx, ControlCenterScreen.tsx

export interface TakeoverModalState { // TakeoverModal 纯状态机快照
  readonly targetId: ManagedTargetId | null; // 当前弹窗绑定目标 ID
  readonly selectedDimensions: readonly TakeoverDimension[]; // 用户已勾选维度（重预览时必须保留）
  readonly previewOpId: number; // 单调递增预览请求代际序号
  readonly preview: PreviewTakeoverResult | null; // 最新有效预览响应
  readonly previewLoading: boolean; // 预览请求进行中标记
  readonly submitting: boolean; // 接管事务提交中标记
  readonly staleDetected: boolean; // 是否命中 PREVIEW_STALE（锁定确认直到最新重新预览完成）
  readonly errorMessage: string | null; // 弹窗错误提示文本
  readonly txReconcile: TxReconcileState; // 超时或未知态事务的 pcc.tx.get 对账状态（含单调 reconcileOpId）
}

export type TakeoverModalAction = // 状态机合法跃迁动作联合类型
  | {
      readonly type: "OPEN";
      readonly targetId: ManagedTargetId;
      readonly dimensions: readonly TakeoverDimension[];
    }
  | { readonly type: "CLOSE" }
  | { readonly type: "SET_DIMENSIONS"; readonly dimensions: readonly TakeoverDimension[] }
  | { readonly type: "BEGIN_PREVIEW" }
  | { readonly type: "PREVIEW_SUCCEEDED"; readonly opId: number; readonly preview: PreviewTakeoverResult }
  | { readonly type: "PREVIEW_FAILED"; readonly opId: number; readonly message: string }
  | { readonly type: "BEGIN_SUBMIT" }
  | { readonly type: "SUBMIT_COMMITTED" }
  | { readonly type: "SUBMIT_REJECTED"; readonly code: string; readonly message: string }
  | { readonly type: "SUBMIT_FAILED"; readonly message: string }
  | { readonly type: "BEGIN_TX_RECONCILE"; readonly txId: string; readonly triggerReason?: string | null }
  | { readonly type: "TX_RECONCILE_RESOLVED"; readonly reconcileOpId: number; readonly outcome: TxReconcileOutcome };

export function createInitialTakeoverModalState( // 创建 TakeoverModal 初始状态
  targetId: ManagedTargetId | null = null,
  dimensions: readonly TakeoverDimension[] = [],
): TakeoverModalState {
  return {
    targetId,
    selectedDimensions: [...dimensions],
    previewOpId: 0,
    preview: null,
    previewLoading: false,
    submitting: false,
    staleDetected: false,
    errorMessage: null,
    txReconcile: createInitialTxReconcileState("takeover"),
  };
}

export function takeoverModalReducer( // TakeoverModal 纯状态迁移函数（确保旧预览回包永不污染新状态或解锁按钮）
  state: TakeoverModalState,
  action: TakeoverModalAction,
): TakeoverModalState {
  switch (action.type) {
    case "OPEN": // 打开弹窗重置上下文并保留初始勾选维度
      return {
        targetId: action.targetId,
        selectedDimensions: [...action.dimensions],
        previewOpId: state.previewOpId + 1, // 推进代际使旧弹窗遗留请求自动作废
        preview: null,
        previewLoading: false,
        submitting: false,
        staleDetected: false,
        errorMessage: null,
        txReconcile: txReconcileReducer(state.txReconcile, { type: "RESET" }),
      };
    case "CLOSE": // 关闭弹窗清空上下文并推进序号作废全部在途预览与对账
      return {
        targetId: null,
        selectedDimensions: [],
        previewOpId: state.previewOpId + 1,
        preview: null,
        previewLoading: false,
        submitting: false,
        staleDetected: false,
        errorMessage: null,
        txReconcile: txReconcileReducer(state.txReconcile, { type: "RESET" }),
      };
    case "SET_DIMENSIONS": // 更新维度勾选（若清空维度则同步清理预览，同时递增序号作废在途预览与旧对账）
      return {
        ...state,
        selectedDimensions: [...action.dimensions],
        previewOpId: action.dimensions.length === 0 ? state.previewOpId + 1 : state.previewOpId,
        preview: action.dimensions.length === 0 ? null : state.preview,
        previewLoading: action.dimensions.length === 0 ? false : state.previewLoading,
        staleDetected: false,
        errorMessage: null,
        txReconcile: txReconcileReducer(state.txReconcile, { type: "RESET" }),
      };
    case "BEGIN_PREVIEW": { // 启动新一次预览或原地重新预览（递增 previewOpId 并置 loading 锁定确认按钮）
      const keepInProgressReconcile =
        state.txReconcile.reconciling || state.txReconcile.outcome?.category === "in_progress";
      return {
        ...state,
        previewOpId: state.previewOpId + 1,
        previewLoading: true,
        errorMessage: state.staleDetected ? state.errorMessage : null, // PREVIEW_STALE 重试期间保留告警上下文直到最新预览到达
        txReconcile: keepInProgressReconcile
          ? state.txReconcile
          : txReconcileReducer(state.txReconcile, { type: "RESET" }),
      };
    }
    case "PREVIEW_SUCCEEDED": // 仅当 opId 精确匹配当前代际时才接纳结果并解除 stale 锁定
      if (action.opId !== state.previewOpId) {
        return state; // 丢弃迟到的旧预览响应，严禁解锁确认按钮
      }
      return {
        ...state,
        preview: action.preview,
        previewLoading: false,
        staleDetected: false,
        errorMessage: null,
      };
    case "PREVIEW_FAILED": // 仅当 opId 匹配当前代际时才结束加载并提示错误
      if (action.opId !== state.previewOpId) {
        return state; // 丢弃过期失败回包
      }
      return {
        ...state,
        previewLoading: false,
        errorMessage: action.message,
      };
    case "BEGIN_SUBMIT": // 开始提交接管事务并清理旧对账上下文
      return {
        ...state,
        submitting: true,
        errorMessage: null,
        txReconcile: txReconcileReducer(state.txReconcile, { type: "RESET" }),
      };
    case "SUBMIT_COMMITTED": // 提交成功（弹窗通常随后关闭）
      return {
        ...state,
        submitting: false,
        staleDetected: false,
        errorMessage: null,
      };
    case "SUBMIT_REJECTED": // 锁内前置拒绝（如 PREVIEW_STALE）
      return {
        ...state,
        submitting: false,
        staleDetected: action.code === "PREVIEW_STALE" ? true : state.staleDetected, // PREVIEW_STALE 强制进入原地重预览锁定态
        errorMessage: `[${action.code}] ${action.message}`,
      };
    case "SUBMIT_FAILED": // 回滚、部分失败或传输异常
      return {
        ...state,
        submitting: false,
        errorMessage: action.message,
      };
    case "BEGIN_TX_RECONCILE": // 超时或未知态进入 pcc.tx.get 对账（结束提交等待并递增单调 reconcileOpId）
      return {
        ...state,
        submitting: false,
        errorMessage: null,
        txReconcile: txReconcileReducer(state.txReconcile, {
          type: "BEGIN_RECONCILE",
          txId: action.txId,
          kind: "takeover",
          targetId: state.targetId,
          triggerReason: action.triggerReason,
        }),
      };
    case "TX_RECONCILE_RESOLVED": { // 仅接纳匹配最新 reconcileOpId 的对账结果，丢弃晚回包
      const nextReconcile = txReconcileReducer(state.txReconcile, {
        type: "RECONCILE_RESOLVED",
        reconcileOpId: action.reconcileOpId,
        outcome: action.outcome,
      });
      if (nextReconcile === state.txReconcile) {
        return state;
      }
      return {
        ...state,
        txReconcile: nextReconcile,
      };
    }
    default:
      return state;
  }
}

export function canConfirmTakeover(state: TakeoverModalState): boolean { // 严格判定是否允许点击「确认接管」按钮（含对账态防盲目重复提交守卫）
  return Boolean(
    state.targetId &&
      !state.previewLoading &&
      !state.submitting &&
      !state.staleDetected &&
      !isSubmitBlockedByTxReconcile(state.txReconcile) &&
      state.selectedDimensions.length > 0 &&
      state.preview &&
      state.preview.allowed,
  );
}

export interface TakeoverSubmitPayload { // cliTakeover RPC 提交载荷结构
  readonly opId: string;
  readonly targetId: ManagedTargetId;
  readonly dimensions: TakeoverDimension[];
  readonly expectedFiles: Array<{ path: string; existed: boolean; sha256: string | null }>;
  readonly planFingerprint?: string;
}

export function buildTakeoverSubmitPayload( // 构造提交载荷：新服务端返回 planFingerprint 时必传，旧服务端缺省时省略
  state: TakeoverModalState,
  opId: string,
): TakeoverSubmitPayload | null {
  if (!state.targetId || !state.preview || !state.preview.allowed || state.selectedDimensions.length === 0) {
    return null;
  }
  const basePayload: TakeoverSubmitPayload = {
    opId,
    targetId: state.targetId,
    dimensions: [...state.selectedDimensions],
    expectedFiles: state.preview.expectedFiles.map((anchor) => ({ ...anchor })),
  };
  if (typeof state.preview.planFingerprint === "string" && state.preview.planFingerprint.length > 0) {
    return {
      ...basePayload,
      planFingerprint: state.preview.planFingerprint, // 仅在服务端提供指纹时透传，保证兼容旧服务端
    };
  }
  return basePayload; // 旧服务端缺 planFingerprint 时严格省略该键
}

export type DiffRenderKind = "empty" | "safe_summary" | "unified" | "legacy_redacted_diff"; // 单文件 Diff 渲染分支枚举

export interface AnalyzedDiffFile { // 单文件结构化分析结果
  readonly file: PreviewFileDiff; // 原始文件对象
  readonly renderKind: DiffRenderKind; // 判定后的安全渲染分支
  readonly truncated: boolean; // 是否触发有界 LCS 截断降级
  readonly hasBeforeAfter: boolean; // 是否具备修改前后对比正文
}

export interface DiffPreviewAnalysis { // 跨文件汇总分析结果
  readonly totalFiles: number; // 受影响文件总数
  readonly totalAdded: number; // 累计新增行数
  readonly totalRemoved: number; // 累计删除行数
  readonly totalRedacted: number; // 累计脱敏处数
  readonly isLegacyFallback: boolean; // 是否全部文件均缺少结构化扩展字段（旧服务端响应）
  readonly entries: readonly AnalyzedDiffFile[]; // 逐文件渲染指令
}

function hasAnyStructuredField(file: PreviewFileDiff): boolean { // 检测服务端是否返回任一结构化扩展字段
  return (
    file.diffMode !== undefined ||
    file.hasChanges !== undefined ||
    file.hunks !== undefined ||
    file.beforeRedacted !== undefined ||
    file.afterRedacted !== undefined ||
    file.summaryItems !== undefined ||
    file.addedLines !== undefined ||
    file.removedLines !== undefined ||
    file.truncated !== undefined
  );
}

export function analyzeDiffPreviewFiles(files: readonly PreviewFileDiff[]): DiffPreviewAnalysis { // 分析预览文件列表并决定安全渲染分支与降级标志
  let totalAdded = 0;
  let totalRemoved = 0;
  let totalRedacted = 0;
  let hasStructured = false;

  const entries: AnalyzedDiffFile[] = files.map((file) => {
    if (hasAnyStructuredField(file)) {
      hasStructured = true;
    }
    totalAdded += file.addedLines ?? 0;
    totalRemoved += file.removedLines ?? 0;
    totalRedacted += file.redactedCount ?? 0;

    let renderKind: DiffRenderKind;
    if (file.diffMode === "empty" || file.hasChanges === false) {
      renderKind = "empty"; // 无实质内容变更直接展示空态，禁走 hunk 解析
    } else if (file.diffMode === "safe_summary") {
      renderKind = "safe_summary"; // 安全摘要态直接展示脱敏摘要横幅，禁走 hunk 解析
    } else if (file.hunks !== undefined || file.diffMode === "unified") {
      renderKind = "unified"; // 结构化 Unified Diff
    } else {
      renderKind = "legacy_redacted_diff"; // 旧服务端仅返回 redactedDiff 时的优雅降级分支
    }

    const hasBeforeAfter =
      renderKind === "unified" && (file.beforeRedacted !== undefined || file.afterRedacted !== undefined);

    return {
      file,
      renderKind,
      truncated: Boolean(file.truncated),
      hasBeforeAfter,
    };
  });

  return {
    totalFiles: files.length,
    totalAdded,
    totalRemoved,
    totalRedacted,
    isLegacyFallback: files.length > 0 && !hasStructured, // 所有文件都缺扩展字段时自动降级单视图
    entries,
  };
}
