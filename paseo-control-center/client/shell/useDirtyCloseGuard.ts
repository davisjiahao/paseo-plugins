import { createElement, useCallback, useEffect, useRef, useState, type ReactElement } from "react"; // 引入 React 钩子与无 JSX 元素构造器以兼容 .ts 扩展名
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与文本原语（零 TextInput 导入）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题色板类型，全部色值从 theme.colors.* 派生
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标组件
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "./tokens"; // 引入全站统一圆角、间距与字号阶梯

// 改动原因：落地 B2a 统一未保存草稿关闭拦截状态机、React Hook 与行内确认横幅 DirtyGuardBanner；业务背景：消除弹窗误点关闭丢失草稿，零静态 hex 颜色；影响范围：client/shell/useDirtyCloseGuard.ts

export const DEFAULT_DIRTY_GUARD_PROMPT = "存在未保存改动，确认放弃未保存改动并关闭吗？"; // 默认关闭拦截提示文案

export interface DirtyCloseGuardRequestOverride { // 单次拦截请求的自定义意图与回调覆盖
  readonly prompt?: string; // 自定义确认提示（如「切换 OAuth 将清空当前表单」）
  readonly onConfirm?: () => void; // 自定义确认后执行动作（默认回落 onConfirmClose）
}

export type DirtyCloseGuardRequestArg = string | DirtyCloseGuardRequestOverride; // 支持简写文案或对象覆盖

export interface DirtyCloseGuardOptions { // 未保存关闭拦截器初始化配置
  readonly isDirty: boolean; // 当前表单是否存在未保存改动
  readonly onConfirmClose: () => void; // 放行关闭或确认放弃改动后的回调
  readonly onDiscardExtra?: () => void; // 确认放弃改动时的额外清理钩子（如重置本地临时状态）
  readonly defaultPrompt?: string; // 默认拦截提示文案
}

export interface DirtyCloseGuardState { // 拦截器只读状态快照
  readonly isDirty: boolean; // 当前脏态
  readonly guardVisible: boolean; // 是否正在展示行内确认横幅
  readonly promptMessage: string; // 当前确认横幅提示文案
}

export interface DirtyCloseGuardController { // 无 DOM 纯状态机控制器（便于单元测试与跨组件复用）
  getState(): DirtyCloseGuardState; // 读取当前状态快照
  setDirty(nextDirty: boolean): DirtyCloseGuardState; // 更新脏态（恢复干净时自动收起横幅）
  requestClose(override?: DirtyCloseGuardRequestArg): boolean; // 触发关闭请求：干净直放返回 true，脏态拦截返回 false
  continueEditing(): DirtyCloseGuardState; // 点击「继续编辑」收起横幅并保留草稿
  discardAndClose(): void; // 点击「放弃改动」收起横幅、执行清理并确认关闭
  resetGuard(): DirtyCloseGuardState; // 重置横幅与临时意图覆盖
}

function normalizeRequestOverride(
  override: DirtyCloseGuardRequestArg | undefined,
  fallbackPrompt: string,
): { prompt: string; onConfirm?: () => void } { // 归一化单次关闭请求的意图文案与动作
  if (typeof override === "string") {
    const trimmed = override.trim();
    return { prompt: trimmed.length > 0 ? trimmed : fallbackPrompt };
  }
  if (override && typeof override === "object") {
    const trimmed = override.prompt?.trim();
    return {
      prompt: trimmed && trimmed.length > 0 ? trimmed : fallbackPrompt,
      onConfirm: override.onConfirm,
    };
  }
  return { prompt: fallbackPrompt };
}

/**
 * 纯状态机控制器：干净态直接放行关闭；脏态拦截并展开行内确认横幅；
 * 当 isDirty 恢复为 false 时自动收起横幅并清理挂起动作。
 */
export function createDirtyCloseGuardController(options: DirtyCloseGuardOptions): DirtyCloseGuardController {
  const defaultPrompt = options.defaultPrompt?.trim() || DEFAULT_DIRTY_GUARD_PROMPT;
  let isDirty = Boolean(options.isDirty);
  let guardVisible = false;
  let promptMessage = defaultPrompt;
  let pendingConfirm: (() => void) | null = null;

  const snapshot = (): DirtyCloseGuardState => ({
    isDirty,
    guardVisible,
    promptMessage,
  });

  return {
    getState: snapshot,

    setDirty(nextDirty: boolean): DirtyCloseGuardState {
      isDirty = Boolean(nextDirty);
      if (!isDirty && guardVisible) {
        guardVisible = false;
        promptMessage = defaultPrompt;
        pendingConfirm = null;
      }
      return snapshot();
    },

    requestClose(override?: DirtyCloseGuardRequestArg): boolean {
      const normalized = normalizeRequestOverride(override, defaultPrompt);
      const confirmAction = normalized.onConfirm ?? options.onConfirmClose;
      if (!isDirty) {
        guardVisible = false;
        pendingConfirm = null;
        confirmAction();
        return true;
      }
      guardVisible = true;
      promptMessage = normalized.prompt;
      pendingConfirm = normalized.onConfirm ?? null;
      return false;
    },

    continueEditing(): DirtyCloseGuardState {
      guardVisible = false;
      promptMessage = defaultPrompt;
      pendingConfirm = null;
      return snapshot();
    },

    discardAndClose(): void {
      const confirmAction = pendingConfirm ?? options.onConfirmClose;
      guardVisible = false;
      promptMessage = defaultPrompt;
      pendingConfirm = null;
      options.onDiscardExtra?.();
      confirmAction();
    },

    resetGuard(): DirtyCloseGuardState {
      guardVisible = false;
      promptMessage = defaultPrompt;
      pendingConfirm = null;
      return snapshot();
    },
  };
}

export interface UseDirtyCloseGuardResult { // React Hook 返回契约
  readonly guardVisible: boolean; // 行内确认横幅显隐态
  readonly promptMessage: string; // 当前确认横幅意图文案
  readonly requestClose: (override?: DirtyCloseGuardRequestArg) => boolean; // 拦截关闭入口（返回 true 表示已放行）
  readonly continueEditing: () => void; // 收起横幅继续编辑
  readonly discardAndClose: () => void; // 放弃改动并执行确认关闭
  readonly resetGuard: () => void; // 重置横幅状态
}

export function useDirtyCloseGuard({
  isDirty,
  onConfirmClose,
  onDiscardExtra,
  defaultPrompt = DEFAULT_DIRTY_GUARD_PROMPT,
}: DirtyCloseGuardOptions): UseDirtyCloseGuardResult {
  const [guardVisible, setGuardVisible] = useState(false);
  const [promptMessage, setPromptMessage] = useState(defaultPrompt);

  const isDirtyRef = useRef(isDirty);
  const onConfirmCloseRef = useRef(onConfirmClose);
  const onDiscardExtraRef = useRef(onDiscardExtra);
  const defaultPromptRef = useRef(defaultPrompt);
  const pendingConfirmRef = useRef<(() => void) | null>(null);

  isDirtyRef.current = isDirty;
  onConfirmCloseRef.current = onConfirmClose;
  onDiscardExtraRef.current = onDiscardExtra;
  defaultPromptRef.current = defaultPrompt;

  // 一旦表单恢复干净态，自动收起确认横幅并清理待执行动作
  useEffect(() => {
    if (!isDirty && guardVisible) {
      setGuardVisible(false);
      setPromptMessage(defaultPromptRef.current);
      pendingConfirmRef.current = null;
    }
  }, [isDirty, guardVisible]);

  const requestClose = useCallback((override?: DirtyCloseGuardRequestArg): boolean => {
    const normalized = normalizeRequestOverride(override, defaultPromptRef.current);
    const confirmAction = normalized.onConfirm ?? onConfirmCloseRef.current;
    if (!isDirtyRef.current) {
      setGuardVisible(false);
      pendingConfirmRef.current = null;
      confirmAction();
      return true;
    }
    setPromptMessage(normalized.prompt);
    pendingConfirmRef.current = normalized.onConfirm ?? null;
    setGuardVisible(true);
    return false;
  }, []);

  const continueEditing = useCallback(() => {
    setGuardVisible(false);
    setPromptMessage(defaultPromptRef.current);
    pendingConfirmRef.current = null;
  }, []);

  const discardAndClose = useCallback(() => {
    const confirmAction = pendingConfirmRef.current ?? onConfirmCloseRef.current;
    setGuardVisible(false);
    setPromptMessage(defaultPromptRef.current);
    pendingConfirmRef.current = null;
    onDiscardExtraRef.current?.();
    confirmAction();
  }, []);

  const resetGuard = useCallback(() => {
    setGuardVisible(false);
    setPromptMessage(defaultPromptRef.current);
    pendingConfirmRef.current = null;
  }, []);

  return {
    guardVisible,
    promptMessage,
    requestClose,
    continueEditing,
    discardAndClose,
    resetGuard,
  };
}

const bannerStyles = StyleSheet.create({ // 行内确认横幅样式（零静态 hex，全部语义色来自 theme.colors.*）
  container: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
  },
  messageText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
    lineHeight: 17,
    flex: 1,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  buttonText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export interface DirtyGuardBannerProps { // 行内未保存确认横幅入参
  readonly theme: PluginTheme; // Paseo 宿主主题色板
  readonly visible: boolean; // 是否展示横幅
  readonly message?: string; // 确认提示文案
  readonly continueLabel?: string; // 继续编辑按钮文案（默认「继续编辑」）
  readonly discardLabel?: string; // 放弃改动按钮文案（默认「放弃改动」）
  readonly onContinue: () => void; // 继续编辑回调
  readonly onDiscard: () => void; // 放弃改动回调
  readonly testID?: string; // 横幅与按钮前缀 testID
}

export function DirtyGuardBanner({
  theme,
  visible,
  message = DEFAULT_DIRTY_GUARD_PROMPT,
  continueLabel = "继续编辑",
  discardLabel = "放弃改动",
  onContinue,
  onDiscard,
  testID = "pcc-dirty-guard-banner",
}: DirtyGuardBannerProps): ReactElement | null {
  if (!visible) {
    return null;
  }

  return createElement(
    View,
    {
      testID,
      accessibilityRole: "alert",
      accessibilityLiveRegion: "assertive",
      style: [
        bannerStyles.container,
        {
          borderColor: theme.colors.statusWarning,
          backgroundColor: theme.colors.surface2,
        },
      ],
    },
    createElement(
      View,
      { style: bannerStyles.headerRow },
      createElement(Icon, {
        name: "AlertTriangle",
        size: 15,
        color: theme.colors.statusWarning,
      }),
      createElement(
        Text,
        {
          testID: `${testID}-message`,
          style: [bannerStyles.messageText, { color: theme.colors.foreground }],
        },
        message,
      ),
    ),
    createElement(
      View,
      { style: bannerStyles.actionRow },
      createElement(
        Pressable,
        {
          testID: `${testID}-continue`,
          accessibilityRole: "button",
          accessibilityLabel: continueLabel,
          onPress: onContinue,
          style: [
            bannerStyles.button,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ],
        },
        createElement(
          Text,
          { style: [bannerStyles.buttonText, { color: theme.colors.foreground }] },
          continueLabel,
        ),
      ),
      createElement(
        Pressable,
        {
          testID: `${testID}-discard`,
          accessibilityRole: "button",
          accessibilityLabel: discardLabel,
          onPress: onDiscard,
          style: [
            bannerStyles.button,
            {
              borderColor: theme.colors.statusDanger,
              backgroundColor: theme.colors.surface1,
            },
          ],
        },
        createElement(
          Text,
          { style: [bannerStyles.buttonText, { color: theme.colors.statusDanger }] },
          discardLabel,
        ),
      ),
    ),
  );
}
