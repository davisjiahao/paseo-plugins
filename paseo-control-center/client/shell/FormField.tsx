import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode, type Ref } from "react"; // 引入 React 状态、记忆化与引用钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 仅引入纯 RN 布局与文本原语（严禁从 react-native 导入 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题色板类型，全部色值从 theme.colors.* 派生
import { Icon, TextInput } from "@getpaseo/plugin/client/ui"; // 所有输入框严格使用宿主 UI 套件 TextInput
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "./tokens"; // 引入全站统一圆角、间距与字号阶梯

// 改动原因：落地 B2a 全站统一表单域容器 FormField、保险库占位保护密钥输入 SecretTextInput 及失焦即时校验状态机；业务背景：消除各表单弹窗校验时机混乱与密钥误暴露风险，零静态 hex 颜色；影响范围：client/shell/FormField.tsx

export type FormFieldStatus = "idle" | "valid" | "warning" | "error"; // 表单域四态枚举

export interface FormFieldValidationOutcome { // 单次校验返回结果
  readonly status: FormFieldStatus; // 校验结果状态
  readonly message?: string | null; // 可选提示或报错文案
}

export type FieldValidator<T = string> = (value: T) => FormFieldValidationOutcome | null | undefined; // 返回 null/undefined 视为合法

export interface BlurThenLiveValidationState { // 失焦后即时校验状态快照
  readonly touched: boolean; // 是否已触发过失焦或全量提交校验
  readonly liveValidating: boolean; // 是否处于错误/告警后的实时重检态
  readonly status: FormFieldStatus; // 当前展示状态
  readonly message: string | null; // 当前提示文案
}

export type BlurThenLiveValidationEvent = "change" | "blur" | "submit" | "reset"; // 状态机驱动事件

export const INITIAL_BLUR_THEN_LIVE_VALIDATION_STATE: BlurThenLiveValidationState = { // 初始静默态
  touched: false,
  liveValidating: false,
  status: "idle",
  message: null,
};

export const VAULT_PLACEHOLDER_DEFAULT_HINT = "已存保险库 · 留空保持不变"; // 编辑态保险库占位只读提示文案

function runFieldValidator<T>(
  value: T,
  validator: FieldValidator<T>,
): { status: FormFieldStatus; message: string | null } { // 归一化校验器返回，缺省结果转为 valid
  const outcome = validator(value);
  if (!outcome) {
    return { status: "valid", message: null };
  }
  return {
    status: outcome.status,
    message: outcome.message ?? null,
  };
}

/**
 * 纯函数状态机：首次编辑未失焦前保持 idle（不敲首字就飘红）；
 * onBlur / submit 后进入 touched 并立即校验；一旦进入 error/warning，
 * 后续 onChangeText 实时重检直至恢复合法立即转 valid。
 */
export function resolveBlurThenLiveValidation<T>(
  prev: BlurThenLiveValidationState,
  event: BlurThenLiveValidationEvent,
  value: T,
  validator: FieldValidator<T>,
): BlurThenLiveValidationState {
  if (event === "reset") {
    return INITIAL_BLUR_THEN_LIVE_VALIDATION_STATE;
  }

  if (event === "blur" || event === "submit") {
    const next = runFieldValidator(value, validator);
    return {
      touched: true,
      liveValidating: next.status === "error" || next.status === "warning",
      status: next.status,
      message: next.message,
    };
  }

  // event === "change"
  const shouldValidateLive = prev.liveValidating || prev.status === "error" || prev.status === "warning";
  if (!shouldValidateLive) {
    // 未进入告警/错误态前不抢跑报错；若此前为 valid 且用户继续改写，回落 idle 待下次失焦复核
    return {
      touched: prev.touched,
      liveValidating: false,
      status: "idle",
      message: null,
    };
  }

  const next = runFieldValidator(value, validator);
  return {
    touched: true,
    liveValidating: next.status === "error" || next.status === "warning",
    status: next.status,
    message: next.message,
  };
}

export interface UseBlurThenLiveValidationResult<T = string> { // Hook 对外返回接口
  readonly state: BlurThenLiveValidationState; // 完整校验状态
  readonly status: FormFieldStatus; // 快捷字段：当前展示状态
  readonly message: string | null; // 快捷字段：当前提示文案
  readonly touched: boolean; // 快捷字段：是否已触碰
  readonly handleChange: (nextValue: T) => void; // 绑定至输入框 onChangeText
  readonly handleBlur: (currentValue?: T) => void; // 绑定至输入框 onBlur
  readonly validateNow: (currentValue?: T) => BlurThenLiveValidationState; // 供表单提交全量同步校验
  readonly reset: () => void; // 重置回初始静默态
}

export function useBlurThenLiveValidation<T = string>(
  value: T,
  validator: FieldValidator<T>,
): UseBlurThenLiveValidationResult<T> {
  const [state, setState] = useState<BlurThenLiveValidationState>(INITIAL_BLUR_THEN_LIVE_VALIDATION_STATE);
  const stateRef = useRef(state);
  const valueRef = useRef(value);
  const validatorRef = useRef(validator);

  stateRef.current = state;
  valueRef.current = value;
  validatorRef.current = validator;

  const handleChange = useCallback((nextValue: T) => {
    const next = resolveBlurThenLiveValidation(stateRef.current, "change", nextValue, validatorRef.current);
    stateRef.current = next;
    setState(next);
  }, []);

  const handleBlur = useCallback((currentValue?: T) => {
    const target = currentValue !== undefined ? currentValue : valueRef.current;
    const next = resolveBlurThenLiveValidation(stateRef.current, "blur", target, validatorRef.current);
    stateRef.current = next;
    setState(next);
  }, []);

  const validateNow = useCallback((currentValue?: T): BlurThenLiveValidationState => {
    const target = currentValue !== undefined ? currentValue : valueRef.current;
    const next = resolveBlurThenLiveValidation(stateRef.current, "submit", target, validatorRef.current);
    stateRef.current = next;
    setState(next);
    return next;
  }, []);

  const reset = useCallback(() => {
    stateRef.current = INITIAL_BLUR_THEN_LIVE_VALIDATION_STATE;
    setState(INITIAL_BLUR_THEN_LIVE_VALIDATION_STATE);
  }, []);

  return useMemo(
    () => ({
      state,
      status: state.status,
      message: state.message,
      touched: state.touched,
      handleChange,
      handleBlur,
      validateNow,
      reset,
    }),
    [state, handleChange, handleBlur, validateNow, reset],
  );
}

export interface SecretInputStateInput { // 密钥显隐安全状态机输入
  readonly value: string; // 当前输入值
  readonly vaultPlaceholder?: boolean; // 是否处于后端保险库占位编辑态
  readonly revealed: boolean; // 用户请求的明文显隐态
  readonly editable?: boolean; // 输入框是否可编辑
}

export interface ResolvedSecretInputState { // 密钥显隐安全状态机派生结果
  readonly isVaultLocked: boolean; // 保险库占位且未录入新密钥，锁定显隐
  readonly effectiveRevealed: boolean; // 实际生效的明文显示开关
  readonly secureTextEntry: boolean; // 传给 TextInput 的遮罩标记
  readonly toggleDisabled: boolean; // 显隐切换按钮禁用态
  readonly showVaultHint: boolean; // 是否展示「已存保险库 · 留空保持不变」只读提示
}

/**
 * 纯函数安全门禁：当 vaultPlaceholder 为真且用户尚未输入新字符时，
 * 强制禁用显隐切换并锁死 secureTextEntry=true，绝不尝试回显保险库占位密钥。
 */
export function resolveSecretInputState(input: SecretInputStateInput): ResolvedSecretInputState {
  const hasUserInput = input.value.length > 0;
  const isVaultLocked = Boolean(input.vaultPlaceholder) && !hasUserInput;
  const toggleDisabled = isVaultLocked || input.editable === false;
  const effectiveRevealed = !isVaultLocked && input.revealed;
  return {
    isVaultLocked,
    effectiveRevealed,
    secureTextEntry: !effectiveRevealed,
    toggleDisabled,
    showVaultHint: isVaultLocked,
  };
}

function resolveStatusColor(theme: PluginTheme, status: FormFieldStatus): string { // 严格从 theme.colors.* 派生状态语义色
  switch (status) {
    case "error":
      return theme.colors.statusDanger;
    case "warning":
      return theme.colors.statusWarning;
    case "valid":
      return theme.colors.statusSuccess;
    default:
      return theme.colors.foregroundMuted;
  }
}

function resolveBorderColor(theme: PluginTheme, status: FormFieldStatus): string { // 严格从 theme.colors.* 派生边框语义色
  switch (status) {
    case "error":
      return theme.colors.statusDanger;
    case "warning":
      return theme.colors.statusWarning;
    case "valid":
      return theme.colors.statusSuccess;
    default:
      return theme.colors.border;
  }
}

function resolveStatusIconName(status: FormFieldStatus): string | null { // 按状态匹配 Lucide 图标名
  switch (status) {
    case "error":
      return "AlertCircle";
    case "warning":
      return "AlertTriangle";
    case "valid":
      return "CheckCircle2";
    default:
      return null;
  }
}

const formStyles = StyleSheet.create({ // 表单域与密钥输入框共享样式（零静态色值）
  fieldContainer: {
    gap: PCC_SPACING.xs,
  },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
  },
  labelGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    flexShrink: 1,
  },
  labelText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  requiredMark: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  hintText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  messageRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    marginTop: 2,
  },
  messageText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
    lineHeight: 15,
    flexShrink: 1,
  },
  secretOuter: {
    gap: PCC_SPACING.xs,
  },
  secretInputRow: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingLeft: 10,
    paddingRight: 6,
    gap: PCC_SPACING.sm,
  },
  secretInput: {
    flex: 1,
    paddingVertical: PCC_SPACING.sm,
    fontSize: PCC_FONT_SIZE.cardTitle,
  },
  secretToggleButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: PCC_SPACING.xs,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  secretToggleText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  vaultHintRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  vaultHintText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
});

export interface FormFieldProps { // 统一表单域组件入参
  readonly theme: PluginTheme; // Paseo 宿主主题色板
  readonly label: string; // 字段标题
  readonly required?: boolean; // 是否展示语义危险色必填星号
  readonly hint?: string; // 辅助说明文案
  readonly status?: FormFieldStatus; // 当前校验状态
  readonly message?: string | null; // 失焦/实时内联状态提示文案
  readonly rightAccessory?: ReactNode; // 标题栏右侧附属操作槽
  readonly testID?: string; // 供单测与 E2E 定位的稳定 testID
  readonly children: ReactNode; // 表单输入控件
}

export function FormField({
  theme,
  label,
  required = false,
  hint,
  status = "idle",
  message,
  rightAccessory,
  testID,
  children,
}: FormFieldProps) {
  const statusColor = resolveStatusColor(theme, status);
  const statusIcon = resolveStatusIconName(status);
  const hasMessage = typeof message === "string" && message.trim().length > 0;
  const isAlertRole = status === "error" || status === "warning";

  return (
    <View testID={testID} style={formStyles.fieldContainer}>
      <View style={formStyles.labelRow}>
        <View style={formStyles.labelGroup}>
          <Text style={[formStyles.labelText, { color: theme.colors.foreground }]}>{label}</Text>
          {required ? (
            <Text
              accessibilityLabel="必填"
              style={[formStyles.requiredMark, { color: theme.colors.statusDanger }]}
            >
              *
            </Text>
          ) : null}
        </View>
        {rightAccessory ?? null}
      </View>

      {hint ? (
        <Text style={[formStyles.hintText, { color: theme.colors.foregroundMuted }]}>{hint}</Text>
      ) : null}

      {children}

      {hasMessage ? (
        <View
          testID={testID ? `${testID}-message` : undefined}
          accessibilityRole={isAlertRole ? "alert" : "text"}
          accessibilityLiveRegion={status === "error" ? "assertive" : "polite"}
          style={formStyles.messageRow}
        >
          {statusIcon ? <Icon name={statusIcon} size={13} color={statusColor} /> : null}
          <Text style={[formStyles.messageText, { color: statusColor }]}>{message}</Text>
        </View>
      ) : null}
    </View>
  );
}

export interface SecretTextInputProps { // 安全密钥输入组件入参
  readonly theme: PluginTheme; // Paseo 宿主主题色板
  readonly value: string; // 受控密钥草稿（仅用户本轮输入，绝非后端 Vault 明文）
  readonly onChangeText: (text: string) => void; // 文本变化回调
  readonly onBlur?: () => void; // 失焦回调（配合 useBlurThenLiveValidation）
  readonly onFocus?: () => void; // 聚焦回调
  readonly placeholder?: string; // 自定义占位文案
  readonly editable?: boolean; // 是否可编辑（提交中置 false）
  readonly vaultPlaceholder?: boolean; // 编辑态后端已存 Vault 占位标记
  readonly vaultPlaceholderHint?: string; // 自定义保险库占位提示文案
  readonly status?: FormFieldStatus; // 当前字段状态（驱动语义边框色）
  readonly testID?: string; // 输入框 testID
  readonly toggleTestID?: string; // 显隐按钮 testID
  readonly inputRef?: Ref<ComponentRef<typeof TextInput>>; // 输入框引用（如待补凭据自动聚焦）
}

export function SecretTextInput({
  theme,
  value,
  onChangeText,
  onBlur,
  onFocus,
  placeholder,
  editable = true,
  vaultPlaceholder = false,
  vaultPlaceholderHint = VAULT_PLACEHOLDER_DEFAULT_HINT,
  status = "idle",
  testID,
  toggleTestID,
  inputRef,
}: SecretTextInputProps) {
  const [revealed, setRevealed] = useState(false);

  // 清空输入恢复保险库占位态时，自动重置显隐开关防止下次输入意外明文暴露
  useEffect(() => {
    if (vaultPlaceholder && value.length === 0 && revealed) {
      setRevealed(false);
    }
  }, [vaultPlaceholder, value, revealed]);

  const resolved = resolveSecretInputState({
    value,
    vaultPlaceholder,
    revealed,
    editable,
  });

  const effectiveToggleTestID = toggleTestID ?? (testID ? `${testID}-toggle` : "pcc-secret-toggle");
  const effectiveVaultHintTestID = testID ? `${testID}-vault-hint` : "pcc-secret-vault-hint";

  const handleChangeText = (nextText: string) => {
    if (vaultPlaceholder && nextText.length === 0 && revealed) {
      setRevealed(false);
    }
    onChangeText(nextText);
  };

  const handleToggleReveal = () => {
    if (resolved.toggleDisabled) return;
    setRevealed((prev) => !prev);
  };

  return (
    <View style={formStyles.secretOuter}>
      <View
        style={[
          formStyles.secretInputRow,
          {
            borderColor: resolveBorderColor(theme, status),
            backgroundColor: theme.colors.surface0,
            opacity: editable ? 1 : 0.65,
          },
        ]}
      >
        <TextInput
          ref={inputRef}
          testID={testID}
          value={value}
          onChangeText={handleChangeText}
          onBlur={onBlur}
          onFocus={onFocus}
          editable={editable}
          secureTextEntry={resolved.secureTextEntry}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={placeholder ?? (resolved.isVaultLocked ? vaultPlaceholderHint : "输入密钥")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[formStyles.secretInput, { color: theme.colors.foreground }]}
        />

        <Pressable
          testID={effectiveToggleTestID}
          accessibilityRole="button"
          accessibilityLabel={
            resolved.isVaultLocked
              ? "密钥已存保险库，暂不支持查看"
              : resolved.effectiveRevealed
                ? "隐藏密钥"
                : "显示密钥"
          }
          accessibilityState={{ disabled: resolved.toggleDisabled }}
          disabled={resolved.toggleDisabled}
          onPress={handleToggleReveal}
          style={[
            formStyles.secretToggleButton,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              opacity: resolved.toggleDisabled ? 0.45 : 1,
            },
          ]}
        >
          <Icon
            name={resolved.effectiveRevealed ? "EyeOff" : "Eye"}
            size={13}
            color={resolved.toggleDisabled ? theme.colors.foregroundMuted : theme.colors.foreground}
          />
          <Text
            style={[
              formStyles.secretToggleText,
              { color: resolved.toggleDisabled ? theme.colors.foregroundMuted : theme.colors.foreground },
            ]}
          >
            {resolved.effectiveRevealed ? "隐藏" : "显示"}
          </Text>
        </Pressable>
      </View>

      {resolved.showVaultHint ? (
        <View testID={effectiveVaultHintTestID} style={formStyles.vaultHintRow}>
          <Icon name="Lock" size={12} color={theme.colors.foregroundMuted} />
          <Text style={[formStyles.vaultHintText, { color: theme.colors.foregroundMuted }]}>
            {vaultPlaceholderHint}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
