// 引入 Paseo 客户端钩子与表面属性类型，新增 useRpc 用于绑定服务端阈值双向同步 RPC；业务背景：AC-1~AC-7；影响范围：SettingsScreen。
import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
// 引入 React 钩子（新增 useCallback 与 useRef 维护异步守卫、互斥锁与非受控输入版本）；业务背景：AC-7 竞态防护；影响范围：SettingsScreen。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
// 引入 T01 已交付的共享 RPC 契约对象（零 Node 依赖）；业务背景：直接复用定义避免协议漂移；影响范围：getThresholdSnapshotRpc 与 saveThresholdGroupRpc。
import { getThresholdSnapshotRpc, saveThresholdGroupRpc } from "../shared/rpc";
import {
  contextHandoffSettings,
  // 引入插件默认配置常量，用于初始化非阈值草稿与基线状态；业务背景：P1-S7 混合编辑隔离；影响范围：SettingsScreen 非阈值状态初始值。
  DEFAULT_SETTINGS,
  resolveMainHandoffTriggerMode,
  type AutoHandoffPromptDisplay,
  type ContextHandoffSettings,
  type HandoffStrategy,
  type MainHandoffTriggerMode,
} from "../shared/settings";
import { useModeOptions, useModelCatalog, withCurrent } from "./models";
import { OptionPicker, type PickerOption } from "./option-picker";
// 引入纯前端阈值同步状态编排与格式化模块（零 Node 依赖）；业务背景：状态机可测性与竞态守卫复用；影响范围：SettingsScreen。
import {
  buildPlainTextGroupPatch,
  // 引入非阈值字段选择性同步纯函数，仅同步实际变更字段以保护未提交纯文本草稿；业务背景：P1-S7；影响范围：useEffect([readyValues])。
  computeSelectiveNonThresholdSync,
  createInitialThresholdSyncRefs,
  DRIFT_BANNER_TEXT,
  executeLoadThresholdSnapshot,
  executeSaveThresholdGroup,
  extractNonThresholdDrafts,
  formatEnvFilePathText,
  formatGroupSourceText,
  type GroupThresholdInputs,
  markGroupInputEdited,
  // 引入非阈值草稿与非受控输入框版本号类型，用于精确驱动局部重绘；业务背景：P1-S7；影响范围：SettingsScreen。
  type NonThresholdDraftKey,
  type NonThresholdDrafts,
  type NonThresholdInputRevisions,
  parseMessageHandoffActionCount,
  PROCESS_BOUNDARY_NOTES,
  type ThresholdGroup,
  type ThresholdSnapshotViewState,
  type ThresholdSyncRefs,
} from "./threshold-sync-state";

const INHERIT_OPTION: PickerOption = {
  label: "inherit / 沿用原会话",
  value: "",
  detail: "不指定固定目标，沿用触发 Handoff 时的原会话配置",
};

const HANDOFF_STRATEGY_OPTIONS: readonly PickerOption[] = [
  {
    label: "auto / 优先原会话（不可用时新建）",
    value: "auto",
    detail: "优先在原会话切换 Provider，同模型可通过配对 ID 开启新上下文。确认无法原地交接时再新建会话",
  },
  {
    label: "new-session / 新建接力会话",
    value: "new-session",
    detail: "始终沿用既有方式创建新接力会话，不执行原地交接",
  },
  {
    label: "in-place / 仅原会话（禁新建）",
    value: "in-place",
    detail: "仅在原会话内交接，禁止新建接力会话；原地不可用或失败/未确认时发出通知",
  },
];

const MAIN_HANDOFF_TRIGGER_MODE_OPTIONS: readonly PickerOption[] = [
  {
    label: "smart / 智能分流（推荐）",
    value: "smart",
    detail: "流程进行中自动切并继续；AGY 会话已收口时直接回车自动原地切换，非 AGY 可在输入框底栏点切换",
  },
  {
    label: "auto / 总是自动续跑",
    value: "auto",
    detail: "达阈值一律立即自动切换并续跑",
  },
  {
    label: "silent / 总是静默待切",
    value: "silent",
    detail: "正常完成回合始终静默待切（盘中强刹与失败中断仍自动续跑）",
  },
];

const AUTO_HANDOFF_PROMPT_DISPLAY_OPTIONS: readonly PickerOption[] = [
  {
    label: "折叠成单行可点开查看（推荐）",
    value: "collapsed",
    detail: "将自动 Handoff 与 Context Route 接力 Prompt 收起为 1 行紧凑条，点击即可原地展开原文与复制",
  },
  {
    label: "彻底隐藏不占位",
    value: "hidden",
    detail: "在时间线中完全隐藏自动注入的接力 Prompt（0px 占位），不干扰对话阅读",
  },
  {
    label: "展开显示原文",
    value: "expanded",
    detail: "默认在受控滚动预览框内展开完整接力 Prompt 原文，可随时复制或收起",
  },
];

/** 解析延迟归档分钟数输入：允许 >= -1 的整数（-1=永不自动归档，0=立即归档，>0=延迟分钟）；影响范围：设置页校验。 */
function parseArchiveDelayMinutes(raw: string): number | null {
  const trimmed = raw.trim().replace(/[,_\s]/g, "");
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < -1) return null;
  return parsed;
}

/**
 * Settings -> Plugins -> Context Handoff 设置页。
 * 支持启用/归档开关、主/子 Agent 阈值双向同步与环境变量边界展示，以及目标 provider/model、modeId、thinkingOptionId 选择。
 */
export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(contextHandoffSettings);
  const toast = useToast();
  const catalog = useModelCatalog();
  // 绑定只读生效阈值快照 RPC，用于挂载拉取与失败重试；业务背景：AC-1 权威生效值展示；影响范围：SettingsScreen。
  const getSnapshotRpc = useRpc(getThresholdSnapshotRpc);
  // 绑定按组保存并双向同步阈值 RPC；业务背景：AC-2~AC-5 原子回写 .env、更新 Daemon env 与同步 launchctl；影响范围：SettingsScreen。
  const saveGroupRpc = useRpc(saveThresholdGroupRpc);

  const readyValues = settings.status === "ready" ? settings.values : null;

  // 持有跨异步边界的 operationId、editVersion、dirty、unmounted 与保存互斥锁；业务背景：AC-7 防 stale write；影响范围：异步读写守卫。
  const syncRefsContainer = useRef<ThresholdSyncRefs | null>(null);
  // 懒初始化 ref 容器，避免每次重渲染创建多余对象；影响范围：getSyncRefs。
  const getSyncRefs = useCallback((): ThresholdSyncRefs => {
    if (!syncRefsContainer.current) {
      syncRefsContainer.current = createInitialThresholdSyncRefs();
    }
    return syncRefsContainer.current;
  }, []);

  // 持有最新 RPC 与 Toast 函数引用，确保挂载 useEffect 与异步回调始终使用最新实例；影响范围：异步守卫。
  const getSnapshotRpcRef = useRef(getSnapshotRpc);
  getSnapshotRpcRef.current = getSnapshotRpc;
  const saveGroupRpcRef = useRef(saveGroupRpc);
  saveGroupRpcRef.current = saveGroupRpc;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  // 持有最新已就绪设置文档与 revision，供异步保存收尾读取避免闭包过期；影响范围：settings.save 完整文档签名。
  const latestSettingsRef = useRef<{ values: ContextHandoffSettings; revision: string } | null>(null);
  latestSettingsRef.current =
    settings.status === "ready" ? { values: settings.values, revision: settings.revision } : null;
  // 持有最新宿主 saveError，供 settings.save 返回 false 时展示准确错误文案；影响范围：TC-CHTS-22。
  const latestSaveErrorRef = useRef<string | null>(null);
  latestSaveErrorRef.current = settings.saveError;
  // 持有最新 settings.save / settings.reload 接口引用，供异步编排稳定调用；影响范围：宿主持久化收尾。
  const settingsApiRef = useRef({ save: settings.save, reload: settings.reload });
  settingsApiRef.current = { save: settings.save, reload: settings.reload };

  // 维护权威生效阈值快照视图状态（初始为加载中且 snapshot=null，绝不把 storedSettings 伪装为生效快照）；业务背景：TC-CHTS-03；影响范围：状态区与重试按钮。
  const [snapshotView, setSnapshotViewState] = useState<ThresholdSnapshotViewState>({
    loading: true,
    error: null,
    snapshot: null,
  });
  // 持有最新快照视图状态 ref，确保同一微任务轮次内跨 load/save 异步恢复能同步读到最新权威快照（P1-S4/P1-S6）；影响范围：getSnapshotView。
  const snapshotViewRef = useRef<ThresholdSnapshotViewState>(snapshotView);
  // 封装快照视图更新函数：同步刷新 snapshotViewRef 与 React state，避免批处理延迟引发 stale 读取；影响范围：loadSnapshot 与 handleSaveThresholdGroup。
  const updateSnapshotView = useCallback(
    (
      updater:
        | ThresholdSnapshotViewState
        | ((prev: ThresholdSnapshotViewState) => ThresholdSnapshotViewState),
    ) => {
      // 基于最新 ref 计算下一状态，保证连续异步回调链状态不丢失；影响范围：snapshotViewRef。
      const next = typeof updater === "function" ? updater(snapshotViewRef.current) : updater;
      // 同步写入 ref，供同轮次随后恢复的保存协程立即读取；影响范围：P1-S6 反向时序对齐。
      snapshotViewRef.current = next;
      // 提交 React 状态更新触发界面重渲染；影响范围：状态卡与重试按钮。
      setSnapshotViewState(next);
    },
    [],
  );
  // 维护当前正在保存的分组状态，驱动主/子两组阈值保存按钮禁用与「保存中...」文案；业务背景：TC-CHTS-26；影响范围：SettingsAction。
  const [savingGroup, setSavingGroup] = useState<ThresholdGroup | null>(null);

  // 为非受控 SettingsInput 维护按组独立重绘版本号，仅在干净回填或未继续编辑的保存成功时递增；业务背景：03-tech-spec §4.4；影响范围：4 个阈值输入框 key。
  const [mainInputRev, setMainInputRev] = useState(0);
  const [subInputRev, setSubInputRev] = useState(0);
  // 维护 4 个阈值输入框的实时草稿状态，确保非 ready 早退卸载重挂后 initialValue 与提交草稿 100% 一致（P1-S7）；影响范围：阈值 SettingsInput initialValue。
  const [mainHandoffDraft, setMainHandoffDraft] = useState("");
  // 维护主 Agent /compact 阈值实时草稿状态；影响范围：主 /compact SettingsInput initialValue。
  const [mainCompactDraft, setMainCompactDraft] = useState("");
  // 维护子 Agent Handoff 阈值实时草稿状态；影响范围：子 Handoff SettingsInput initialValue。
  const [subHandoffDraft, setSubHandoffDraft] = useState("");
  // 维护子 Agent /compact 阈值实时草稿状态；影响范围：子 /compact SettingsInput initialValue。
  const [subCompactDraft, setSubCompactDraft] = useState("");
  // 维护用户输入的实时阈值草稿 ref（确保同帧点击保存可同步读取最新键入值）；业务背景：草稿与基线隔离；影响范围：阈值保存校验。
  const thresholdDraftsRef = useRef<Record<ThresholdGroup, GroupThresholdInputs>>({
    main: { handoff: "", compact: "" },
    sub: { handoff: "", compact: "" },
  });

  // 记录上一次从 readyValues 同步过的非阈值基线值，用于检测各字段是否发生真实变化（P1-S7）；影响范围：useEffect([readyValues]) 选择性同步。
  const prevSyncedNonThresholdRef = useRef<NonThresholdDrafts | null>(null);
  // 维护非阈值纯文本实时草稿状态，既作为按钮提交数据源也作为重挂时的 initialValue，彻底隔离无关 readyValues 刷新并防止早退重挂回退旧值；业务背景：AC-6 / P1-S7；影响范围：纯文本与延迟归档输入与保存。
  const [nonThresholdDrafts, setNonThresholdDrafts] = useState<NonThresholdDrafts>(() =>
    extractNonThresholdDrafts(DEFAULT_SETTINGS),
  );
  // 为 5 个非阈值纯文本输入框维护独立 key 版本号，仅在对应字段外部/已保存变更时递增；业务背景：P1-S7 保证屏幕可见文本与草稿一致；影响范围：5 个非阈值 SettingsInput。
  const [nonThresholdRevs, setNonThresholdRevs] = useState<NonThresholdInputRevisions>({
    mainModeDraft: 0,
    mainThinkingDraft: 0,
    subModeDraft: 0,
    subThinkingDraft: 0,
    archiveDelayDraft: 0,
  });

  // 独立管理消息级「从此节点 Handoff」展示条数草稿与版本号，严禁向 NonThresholdDrafts 加键以免破坏既有一致性断言。
  const prevSyncedMessageCountRef = useRef<string | null>(null);
  const [messageActionCountDraft, setMessageActionCountDraft] = useState(
    String(DEFAULT_SETTINGS.messageHandoffActionCount),
  );
  const [messageActionCountRev, setMessageActionCountRev] = useState(0);

  // 封装单字段非阈值草稿更新回调，供 5 个非阈值输入框 onChangeText 复用；业务背景：P1-S7；影响范围：nonThresholdDrafts。
  const updateNonThresholdDraft = useCallback((key: NonThresholdDraftKey, text: string) => {
    // 仅更新目标纯文本字段草稿，不触碰其他字段或阈值状态；影响范围：纯文本输入响应。
    setNonThresholdDrafts((prev) => ({ ...prev, [key]: text }));
  }, []);

  // 封装单组权威值回填与非受控输入框刷新逻辑，供快照读取与保存成功复用；业务背景：消除重复状态更新代码；影响范围：主/子基线与草稿同步。
  const applyGroupThresholdValues = useCallback(
    (group: ThresholdGroup, handoffTokens: number, compactTokens: number) => {
      // 将权威整数阈值转为十进制字符串，作为非受控输入框基线与实时草稿初值；影响范围：SettingsInput initialValue。
      const nextInputs: GroupThresholdInputs = {
        // 格式化 Handoff 阈值为字符串；影响范围：主/子 Handoff 输入框。
        handoff: String(handoffTokens),
        // 格式化 /compact 兜底阈值为字符串；影响范围：主/子 /compact 输入框。
        compact: String(compactTokens),
      };
      // 同步写入实时草稿 ref 副本，避免后续同帧点击保存读取到旧草稿；影响范围：thresholdDraftsRef。
      thresholdDraftsRef.current[group] = { ...nextInputs };
      // 按主/子分组分别更新实时草稿状态并递增非受控输入框 key 版本号；影响范围：受控刷新边界。
      if (group === "main") {
        // 同步更新主 Handoff 实时草稿供重建/重挂时呈现权威值；影响范围：mainHandoffDraft。
        setMainHandoffDraft(nextInputs.handoff);
        // 同步更新主 /compact 实时草稿供重建/重挂时呈现权威值；影响范围：mainCompactDraft。
        setMainCompactDraft(nextInputs.compact);
        // 递增主分组输入版本号强制重建主分组输入框以呈现权威值；影响范围：mainInputRev。
        setMainInputRev((rev) => rev + 1);
      } else {
        // 同步更新子 Handoff 实时草稿供重建/重挂时呈现权威值；影响范围：subHandoffDraft。
        setSubHandoffDraft(nextInputs.handoff);
        // 同步更新子 /compact 实时草稿供重建/重挂时呈现权威值；影响范围：subCompactDraft。
        setSubCompactDraft(nextInputs.compact);
        // 递增子分组输入版本号强制重建子分组输入框以呈现权威值；影响范围：subInputRev。
        setSubInputRev((rev) => rev + 1);
      }
    },
    [],
  );

  // 封装快照加载/重试动作，统一接入 operationId 与未挂载/脏组守卫；业务背景：TC-CHTS-03/24/25；影响范围：挂载拉取与重试按钮。
  const loadSnapshot = useCallback(async () => {
    await executeLoadThresholdSnapshot({
      refs: getSyncRefs(),
      getSnapshotRpc: (input) => getSnapshotRpcRef.current(input),
      setSnapshotView: updateSnapshotView,
      applyGroupSnapshotValues: applyGroupThresholdValues,
    });
  }, [applyGroupThresholdValues, getSyncRefs, updateSnapshotView]);

  // 组件挂载时拉取权威生效阈值快照，并在卸载 cleanup 置位 unmountedRef；业务背景：AC-1 与卸载守卫；影响范围：全生命周期异步安全。
  useEffect(() => {
    const refs = getSyncRefs();
    refs.unmountedRef.current = false;
    void loadSnapshot();
    return () => {
      refs.unmountedRef.current = true;
    };
  }, [getSyncRefs, loadSnapshot]);

  // readyValues 变更时仅选择性同步发生实际变化的非阈值字段，绝不覆盖未提交的纯文本草稿或 4 个阈值输入框（P1-S7）；业务背景：AC-6 与 03-tech-spec §4.4；影响范围：混合编辑防覆盖。
  useEffect(() => {
    // 宿主设置尚未就绪时跳过同步，保留已有基准与用户草稿；影响范围：loading/error/invalid 瞬态。
    if (!readyValues) return;
    // 计算相对上次同步基线真正发生变化的非阈值字段及需递增的输入框 key；影响范围：computeSelectiveNonThresholdSync。
    const sync = computeSelectiveNonThresholdSync(prevSyncedNonThresholdRef.current, readyValues);
    // 记录本次最新已同步基线，供下一次 readyValues 刷新对比；影响范围：prevSyncedNonThresholdRef。
    prevSyncedNonThresholdRef.current = sync.nextSynced;
    // 若 5 个非阈值字段均未变化（如刚保存了阈值），直接跳过所有非阈值状态更新；影响范围：保护未提交纯文本草稿。
    if (sync.changedKeys.length === 0) {
      return;
    }
    // 仅将发生变化的非阈值字段更新到草稿，确保未提交草稿与重挂初值 100% 保留；影响范围：nonThresholdDrafts。
    setNonThresholdDrafts((prev) => ({ ...prev, ...sync.changedDrafts }));
    // 仅递增发生变化的非阈值输入框 key，保证屏幕显示文字与草稿一致；影响范围：nonThresholdRevs。
    setNonThresholdRevs((prev) => {
      // 浅拷贝上一轮输入框版本号映射；影响范围：next。
      const next = { ...prev };
      // 逐个遍历本次真实发生基线变更的非阈值字段键；影响范围：sync.changedKeys。
      for (const key of sync.changedKeys) {
        // 将对应字段的输入框版本号加 1 以重建非受控输入呈现最新已保存值；影响范围：next[key]。
        next[key] += 1;
      }
      // 返回更新后的版本号映射；影响范围：nonThresholdRevs。
      return next;
    });
  }, [readyValues]);

  // 独立同步消息级「从此节点 Handoff」条数草稿，不触碰 NonThresholdDrafts。
  useEffect(() => {
    if (!readyValues) return;
    const nextDraft = String(readyValues.messageHandoffActionCount);
    if (prevSyncedMessageCountRef.current !== nextDraft) {
      prevSyncedMessageCountRef.current = nextDraft;
      setMessageActionCountDraft(nextDraft);
      setMessageActionCountRev((rev) => rev + 1);
    }
  }, [readyValues]);

  const mainModes = useModeOptions(readyValues?.mainHandoffProviderModel ?? "");
  const subModes = useModeOptions(readyValues?.subHandoffProviderModel ?? "");

  const mainModelOptions = useMemo(
    () => [INHERIT_OPTION, ...withCurrent(catalog.options, readyValues?.mainHandoffProviderModel ?? "")],
    [catalog.options, readyValues?.mainHandoffProviderModel],
  );

  const subModelOptions = useMemo(
    () => [INHERIT_OPTION, ...withCurrent(catalog.options, readyValues?.subHandoffProviderModel ?? "")],
    [catalog.options, readyValues?.subHandoffProviderModel],
  );

  const mainModeOptions = useMemo(
    () => [
      { label: "inherit / 沿用原会话或默认", value: "" },
      ...withCurrent(mainModes.options, readyValues?.mainHandoffModeId ?? ""),
    ],
    [mainModes.options, readyValues?.mainHandoffModeId],
  );

  const subModeOptions = useMemo(
    () => [
      { label: "inherit / 沿用原会话或默认", value: "" },
      ...withCurrent(subModes.options, readyValues?.subHandoffModeId ?? ""),
    ],
    [subModes.options, readyValues?.subHandoffModeId],
  );

  const mainThinkingList = useMemo(() => {
    const key = readyValues?.mainHandoffProviderModel ?? "";
    return catalog.thinkingByProviderModel[key] ?? [];
  }, [catalog.thinkingByProviderModel, readyValues?.mainHandoffProviderModel]);

  const subThinkingList = useMemo(() => {
    const key = readyValues?.subHandoffProviderModel ?? "";
    return catalog.thinkingByProviderModel[key] ?? [];
  }, [catalog.thinkingByProviderModel, readyValues?.subHandoffProviderModel]);

  const mainThinkingOptions = useMemo(
    () => [
      { label: "inherit / 沿用原会话或模型默认", value: "" },
      ...withCurrent(mainThinkingList, readyValues?.mainHandoffThinkingOptionId ?? ""),
    ],
    [mainThinkingList, readyValues?.mainHandoffThinkingOptionId],
  );

  const subThinkingOptions = useMemo(
    () => [
      { label: "inherit / 沿用原会话或模型默认", value: "" },
      ...withCurrent(subThinkingList, readyValues?.subHandoffThinkingOptionId ?? ""),
    ],
    [subThinkingList, readyValues?.subHandoffThinkingOptionId],
  );

  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: layout.compact ? 12 : 20, gap: 16 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 13 },
      error: { color: theme.colors.statusDanger, fontSize: 13 },
      // 复用主题状态区与告警色定义漂移横幅样式（不引入外部 UI 库）；业务背景：AC-1 漂移可观测展示；影响范围：漂移提示 Banner。
      warningBanner: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
      },
      // 漂移提示文案使用主题告警前景色保证深浅色主题可读性；影响范围：漂移提示文字。
      warningText: { color: theme.colors.statusWarning, fontSize: 13 },
      // 进程边界说明容器样式，沿用现有表面色与边框变量；业务背景：AC-8 进程边界区分；影响范围：边界说明区。
      boundaryBox: {
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 4,
      },
      // 进程边界标题使用主体前景色提高层次感；影响范围：边界说明标题。
      boundaryTitle: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
    }),
    [theme, layout.compact],
  );

  if (settings.status === "loading") {
    return (
      <View style={[styles.screen, { padding: 20 }]}>
        <Text style={styles.muted}>正在加载 Context Handoff 配置...</Text>
      </View>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View style={[styles.screen, { padding: 20, gap: 12 }]}>
        <Text style={styles.error}>{settings.error}</Text>
        <SettingsAction
          label="配置加载失败"
          actionLabel="重新加载"
          onPress={() => {
            void settings.reload();
          }}
        />
      </View>
    );
  }

  const { values } = settings;

  // 统一处理非阈值配置补丁保存（零调用 saveThresholdGroup，零碰 .env/launchctl），并带卸载守卫与冲突 reload；业务背景：AC-6；影响范围：非阈值设置保存。
  function applyPatch(patch: Partial<ContextHandoffSettings>, successMessage: string): void {
    // 读取最新已就绪设置文档与 revision，防止并发修改使用过期 revision；影响范围：settings.save。
    const latest = latestSettingsRef.current;
    // 设置尚未就绪时安全跳过本次非阈值保存；影响范围：边界保护。
    if (!latest) return;
    // 将增量补丁合并到完整文档后持久化到宿主存储；影响范围：settings.save。
    void settingsApiRef.current
      .save({ ...latest.values, ...patch }, latest.revision)
      .then((ok) => {
        // 组件卸载后阻断一切 toast 或状态刷新；影响范围：卸载安全守卫。
        if (getSyncRefs().unmountedRef.current) return;
        if (ok) {
          // 保存成功弹出明确成功提示；影响范围：用户反馈。
          toastRef.current.show(successMessage, { variant: "success" });
        } else {
          // 保存返回 false（如 revision 冲突）时弹出错误提示并触发重新加载最新配置；影响范围：冲突恢复。
          toastRef.current.error(latestSaveErrorRef.current ?? "配置保存失败，请重试");
          void settingsApiRef.current.reload();
        }
      })
      .catch((caught: unknown) => {
        // 异步异常恢复后同样核对卸载标志；影响范围：卸载安全守卫。
        if (getSyncRefs().unmountedRef.current) return;
        // 将底层异常文案通过错误 toast 暴露给用户；影响范围：错误可观测性。
        toastRef.current.error(caught instanceof Error ? caught.message : String(caught));
      });
  }

  // 处理 4 个阈值输入框任一字符变更：同步更新草稿 ref、editVersion 与 dirty 标志；业务背景：AC-7 保存期继续编辑保护；影响范围：4 个阈值 SettingsInput。
  function handleThresholdChange(
    group: ThresholdGroup,
    field: "handoff" | "compact",
    text: string,
  ): void {
    // 将最新输入文本同步写入 ref，确保同帧点击保存按钮时直接校验最新值；影响范围：thresholdDraftsRef。
    thresholdDraftsRef.current[group][field] = text;
    // 同步更新对应阈值实时草稿 state，保证页面因非 ready 早退卸载重挂后仍还原最新键入文本（P1-S7）；影响范围：4 个阈值 SettingsInput initialValue。
    if (group === "main") {
      // 区分主分组 Handoff 与 /compact 字段分别写入对应草稿 state；影响范围：mainHandoffDraft / mainCompactDraft。
      if (field === "handoff") {
        // 更新主 Handoff 实时草稿；影响范围：mainHandoffDraft。
        setMainHandoffDraft(text);
      } else {
        // 更新主 /compact 实时草稿；影响范围：mainCompactDraft。
        setMainCompactDraft(text);
      }
    } else if (field === "handoff") {
      // 更新子 Handoff 实时草稿；影响范围：subHandoffDraft。
      setSubHandoffDraft(text);
    } else {
      // 更新子 /compact 实时草稿；影响范围：subCompactDraft。
      setSubCompactDraft(text);
    }
    // 递增该分组 editVersion 并置位 dirty 标志，防止后台快照回包覆盖草稿；影响范围：editVersionRef 与 dirtyGroupsRef。
    markGroupInputEdited(getSyncRefs(), group);
  }

  // 处理主/子分组阈值保存与双向同步动作，严格经由状态机执行全部竞态与卸载守卫；业务背景：AC-2/5/7；影响范围：主/子阈值保存按钮。
  async function handleSaveThresholdGroup(group: ThresholdGroup): Promise<void> {
    // 直接读取同步草稿 ref，确保清空为 "" 时不会被旧 React state 回退掩盖；影响范围：空串校验准确性。
    const currentDrafts = thresholdDraftsRef.current[group];
    await executeSaveThresholdGroup({
      // 指定本次保存目标分组（"main" 或 "sub"）；影响范围：按键与 RPC 路由。
      group,
      // 传入实时读取的 Handoff 阈值草稿字符串；影响范围：前端严格整型校验。
      handoffRaw: currentDrafts.handoff,
      // 传入实时读取的 /compact 阈值草稿字符串；影响范围：前端严格有序校验。
      compactRaw: currentDrafts.compact,
      // 传入全部跨异步守卫 ref 容器；影响范围：operationId/editVersion/dirty/unmounted/互斥锁。
      refs: getSyncRefs(),
      // 动态读取最新就绪设置文档与 revision，供 RPC 前锁定及成功后优先持久化（P1-S5）；影响范围：完整文档保存。
      getLatestSettings: () => latestSettingsRef.current,
      // 动态读取宿主最新 saveError 文案；影响范围：保存失败冲突提示。
      getSaveErrorMessage: () => latestSaveErrorRef.current,
      // 包装稳定代理以始终调用最新的 settings.save / settings.reload 实例；影响范围：宿主持久化与冲突重载。
      settingsApi: {
        // 透传最新 settings.save 避免跨重渲染闭包过期；影响范围：宿主持久化。
        save: (nextValues, revision) => settingsApiRef.current.save(nextValues, revision),
        // 透传最新 settings.reload；影响范围：revision 冲突恢复。
        reload: () => settingsApiRef.current.reload(),
      },
      // 透传最新 saveThresholdGroupRpc 调用句柄；影响范围：服务端双向同步 RPC。
      saveGroupRpc: (input) => saveGroupRpcRef.current(input),
      // 透传最新 toast 实例；影响范围：成功/降级告警/错误反馈。
      toast: toastRef.current,
      // 透传分组保存状态写入回调控制按钮禁用；影响范围：主/子保存按钮。
      setSavingGroup,
      // 同步读取最新快照视图状态 ref，供反向时序对齐最新权威快照（P1-S6）；影响范围：反向时序回填。
      getSnapshotView: () => snapshotViewRef.current,
      // 使用同步更新封装刷新快照视图并同步写入 ref（P1-S4/P1-S6）；影响范围：状态卡与重试按钮。
      setSnapshotView: updateSnapshotView,
      // 传入干净组权威阈值回填函数；影响范围：主/子基线与非受控输入框刷新。
      applyGroupSavedValues: applyGroupThresholdValues,
    });
  }

  // 独立保存主 Agent 纯文本模式与思考强度（仅在下拉列表为空时展示，零调用 saveThresholdGroup）；业务背景：AC-6 按钮解耦；影响范围：主分组纯文本保存按钮。
  function saveMainTextSettings(): void {
    applyPatch(
      buildPlainTextGroupPatch("main", {
        // 仅当主模式无下拉候选（以纯文本框呈现）时纳入 modeId 补丁；影响范围：mainHandoffModeId。
        includeMode: mainModes.options.length === 0,
        // 读取未被阈值刷新覆盖的主模式实时草稿（P1-S7）；影响范围：提交值与屏幕文本一致性。
        modeDraft: nonThresholdDrafts.mainModeDraft,
        // 仅当主思考强度无下拉候选（以纯文本框呈现）时纳入 thinkingOptionId 补丁；影响范围：mainHandoffThinkingOptionId。
        includeThinking: mainThinkingList.length === 0,
        // 读取未被阈值刷新覆盖的主思考强度实时草稿（P1-S7）；影响范围：提交值与屏幕文本一致性。
        thinkingDraft: nonThresholdDrafts.mainThinkingDraft,
      }),
      "已保存主 Agent 模式与思考强度文本",
    );
  }

  // 独立保存子 Agent 纯文本模式与思考强度（仅在下拉列表为空时展示，零调用 saveThresholdGroup）；业务背景：AC-6 按钮解耦；影响范围：子分组纯文本保存按钮。
  function saveSubTextSettings(): void {
    applyPatch(
      buildPlainTextGroupPatch("sub", {
        // 仅当子模式无下拉候选（以纯文本框呈现）时纳入 modeId 补丁；影响范围：subHandoffModeId。
        includeMode: subModes.options.length === 0,
        // 读取未被阈值刷新覆盖的子模式实时草稿（P1-S7）；影响范围：提交值与屏幕文本一致性。
        modeDraft: nonThresholdDrafts.subModeDraft,
        // 仅当子思考强度无下拉候选（以纯文本框呈现）时纳入 thinkingOptionId 补丁；影响范围：subHandoffThinkingOptionId。
        includeThinking: subThinkingList.length === 0,
        // 读取未被阈值刷新覆盖的子思考强度实时草稿（P1-S7）；影响范围：提交值与屏幕文本一致性。
        thinkingDraft: nonThresholdDrafts.subThinkingDraft,
      }),
      "已保存子 Agent 模式与思考强度文本",
    );
  }

  // 独立保存延迟归档分钟数，读取选择性同步隔离后的 archiveDelayDraft（P1-S7）；影响范围：General 延迟归档保存按钮。
  function saveArchiveDelay(): void {
    // 按整数 >= -1 规则解析用户最新输入的延迟归档分钟数草稿；影响范围：表单合法性校验。
    const minutes = parseArchiveDelayMinutes(nonThresholdDrafts.archiveDelayDraft);
    if (minutes === null) {
      toast.error("请输入大于等于 -1 的整数分钟数（0=立即归档，-1=永不自动归档）");
      return;
    }
    // 仅提交 archiveDelayMinutes 补丁，零调用阈值 RPC；影响范围：延迟归档持久化。
    applyPatch({ archiveDelayMinutes: minutes }, "已保存延迟归档配置");
  }

  // 独立校验并保存消息级「从此节点 Fork」最近助手回复条数（1-20）。
  function saveMessageHandoffActionCount(): void {
    const count = parseMessageHandoffActionCount(messageActionCountDraft);
    if (count === null) {
      toast.error("请输入 1 到 20 之间的整数条数");
      return;
    }
    applyPatch({ messageHandoffActionCount: count }, "已更新消息级 Fork 按钮条数");
  }

  // 计算当前是否已加载权威快照与是否存在任一分组漂移，供同步状态卡展示；影响范围：顶部同步状态区。
  const currentSnapshot = snapshotView.snapshot;
  const anyDrift = Boolean(currentSnapshot && (currentSnapshot.main.hasDrift || currentSnapshot.sub.hasDrift));

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} automaticallyAdjustKeyboardInsets>
      {/* 新增生效阈值同步状态与 4 类进程边界说明区，首屏展示权威路径、失败重试及边界提示；业务背景：AC-1/8；影响范围：顶部状态卡。 */}
      <SettingsSection
        title="生效阈值同步状态与进程边界"
        info={
          <Text style={styles.muted}>
            展示当前 Daemon 实际生效的上下文阈值来源、.env 文件路径、漂移状态与进程环境继承边界。
          </Text>
        }
      >
        <SettingsCard>
          {/* 展示当前权威生效的目标 .env 文件路径（或已禁用状态），首屏未到达时显示「待获取」；影响范围：AC-1 路径可观测性。 */}
          <Text style={styles.muted}>
            {`目标 .env 路径：${currentSnapshot ? formatEnvFilePathText(currentSnapshot.envFilePath) : "待获取"}`}
          </Text>
          {/* 仅在尚无权威快照且处于请求中时展示加载提示文案；影响范围：首屏与重试加载状态。 */}
          {snapshotView.loading && !currentSnapshot ? (
            <Text style={styles.muted}>正在从 Daemon 获取权威生效阈值快照...</Text>
          ) : null}
          {/* 快照加载失败时展示明确错误原因与「重试获取生效阈值」入口，绝不以存储值冒充权威快照；影响范围：TC-CHTS-03 / P1-S4。 */}
          {snapshotView.error !== null ? (
            <View style={{ gap: 8 }}>
              {/* 展示具体快照获取失败原因文案；影响范围：错误诊断提示。 */}
              <Text style={styles.error}>{`生效阈值快照加载失败：${snapshotView.error}`}</Text>
              {/* 渲染重试操作按钮，加载中禁用防重入，保存失败恢复后立即可点击（P1-S4）；影响范围：重试获取生效阈值。 */}
              <SettingsAction
                label="无法获取权威生效阈值"
                hint="当前不将插件本地存储值作为权威生效快照展示，请重试获取。"
                actionLabel={snapshotView.loading ? "加载中..." : "重试获取生效阈值"}
                disabled={snapshotView.loading}
                onPress={() => {
                  // 点击重试重新发起带 operationId 守卫的权威快照拉取；影响范围：loadSnapshot。
                  void loadSnapshot();
                }}
              />
            </View>
          ) : null}
          {/* 权威快照已就绪时分别展示主/子 Agent 的生效来源标签（同源单标签或混合逐项展示）；影响范围：AC-1 来源可观测性。 */}
          {currentSnapshot ? (
            <View style={{ gap: 4 }}>
              <Text style={styles.muted}>{`主 Agent · ${formatGroupSourceText(currentSnapshot.main)}`}</Text>
              <Text style={styles.muted}>{`子 Agent · ${formatGroupSourceText(currentSnapshot.sub)}`}</Text>
            </View>
          ) : null}
          {/* 当主或子分组存在 Daemon process.env 与 .env 漂移时展示统一告警横幅；影响范围：AC-1 漂移提示。 */}
          {anyDrift ? (
            <View style={styles.warningBanner}>
              <Text style={styles.warningText}>{DRIFT_BANNER_TEXT}</Text>
            </View>
          ) : null}
          {/* 完整展示 4 类进程与环境边界说明，帮助用户准确理解立即生效与派生继承范围；影响范围：AC-8 / TC-CHTS-28。 */}
          <View style={styles.boundaryBox}>
            <Text style={styles.boundaryTitle}>进程生效边界说明</Text>
            {PROCESS_BOUNDARY_NOTES.map((note) => (
              <Text key={note} style={styles.muted}>
                {note}
              </Text>
            ))}
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="全局开关 (General)"
        info={
          <Text style={styles.muted}>
            在每次正常回合结束后检测上下文 token 用量，自动执行 Handoff 交接并按需触发 /compact 压缩兜底。
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用 Context Handoff"
            hint="关闭后停止自动 Handoff 与 /compact 兜底，已有设置和历史交接文件保留。"
            value={values.enabled}
            onValueChange={(enabled) => applyPatch({ enabled }, enabled ? "已启用 Context Handoff" : "已暂停 Context Handoff")}
          />
          {/* 使用 nonThresholdRevs.archiveDelayDraft 驱动 key（仅基线变化时重挂），initialValue 直绑实时草稿 nonThresholdDrafts.archiveDelayDraft（防非 ready 重挂回退旧值）；影响范围：延迟归档输入框。 */}
          <SettingsInput
            // 仅在延迟归档外部基线变化时递增 key，正常打字绝不重挂不丢光标；影响范围：nonThresholdRevs.archiveDelayDraft。
            key={`archive-delay-${nonThresholdRevs.archiveDelayDraft}`}
            label="旧会话延迟归档分钟数 (Archive Delay Minutes)"
            hint="默认 30（接力会话完成首轮后开始计时）；0 表示立即归档，-1 表示永不自动归档。仅在对应归档开关开启时生效。"
            // 直接绑定实时草稿，确保页面因 loading/error/invalid 早退重挂后 100% 还原当前键入文本（P1-S7）；影响范围：nonThresholdDrafts.archiveDelayDraft。
            initialValue={nonThresholdDrafts.archiveDelayDraft}
            placeholder="30"
            // 仅更新延迟归档实时草稿，不递增 key 且零触碰阈值状态；影响范围：updateNonThresholdDraft。
            onChangeText={(text) => updateNonThresholdDraft("archiveDelayDraft", text)}
          />
          <SettingsAction
            label="保存延迟归档分钟数"
            actionLabel="保存延迟归档设置"
            onPress={saveArchiveDelay}
          />
          <SettingsSwitch
            label="显示消息级 Fork 按钮（从此节点 Fork）"
            hint="开启后在最近 N 条已完成助手回复下方附加「从此节点 Fork」快捷按钮，保留原消息完整渲染。"
            value={values.showMessageHandoffAction}
            onValueChange={(showMessageHandoffAction) =>
              applyPatch({ showMessageHandoffAction }, "已更新消息级 Fork 按钮开关")
            }
          />
          <SettingsInput
            key={`msg-action-count-${messageActionCountRev}`}
            label="最近助手回复 Fork 按钮条数 (1-20)"
            hint="默认 5；仅对最近 N 条已完成助手回复展示「从此节点 Fork」入口。"
            initialValue={messageActionCountDraft}
            placeholder="5"
            disabled={!values.showMessageHandoffAction}
            onChangeText={setMessageActionCountDraft}
          />
          <SettingsAction
            label="保存消息级 Fork 按钮条数"
            actionLabel="保存条数"
            disabled={!values.showMessageHandoffAction}
            onPress={saveMessageHandoffActionCount}
          />
          <OptionPicker
            label="自动交接 Prompt 展示方式"
            title="选择自动交接 Prompt 展示方式"
            hint="仅影响时间线展示，不影响模型接收完整上下文，且对历史会话即时生效。"
            value={values.autoHandoffPromptDisplay}
            options={AUTO_HANDOFF_PROMPT_DISPLAY_OPTIONS}
            searchPlaceholder="筛选展示方式..."
            onSelect={(selected) =>
              applyPatch(
                { autoHandoffPromptDisplay: selected as AutoHandoffPromptDisplay },
                "已更新自动交接 Prompt 展示方式",
              )
            }
            theme={theme}
            compact={layout.compact}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="主 Agent Handoff 与压缩兜底"
        info={
          <Text style={styles.muted}>
            默认策略 auto：达到阈值时优先在原会话原地交接（跨 Provider 复用本地原生切换、同 Provider 确认 /compact 回落后注入精简摘要），仅在确定不可用或明确失败时回退新建主会话；也可切换为 new-session 或 in-place。
          </Text>
        }
      >
        <SettingsCard>
          <OptionPicker
            label="主会话 300K 交接触发方式"
            title="选择主会话 300K 交接触发方式"
            hint="smart（默认）：流程进行中自动切并继续，AGY 会话已收口时直接回车自动原地切换，非 AGY 可在输入框底栏点切换；auto：达阈值一律立即自动切换并续跑；silent：正常完成回合始终静默待切（盘中强刹与失败中断仍自动续跑）。"
            value={resolveMainHandoffTriggerMode(values)}
            options={MAIN_HANDOFF_TRIGGER_MODE_OPTIONS}
            searchPlaceholder="筛选触发方式..."
            onSelect={(selected) => {
              const mode = selected as MainHandoffTriggerMode;
              void applyPatch(
                {
                  mainHandoffTriggerMode: mode,
                  silentMainHandoff: mode === "silent",
                },
                mode === "smart"
                  ? "已切换为主会话智能分流（进行中自动续跑，已收口静默待切）"
                  : mode === "auto"
                    ? "已切换为主会话总是自动续跑"
                    : "已切换为主会话总是静默待切",
              );
            }}
            theme={theme}
            compact={layout.compact}
          />
          <OptionPicker
            label="自动 Handoff 策略"
            title="选择主 Agent 自动 Handoff 策略"
            hint="默认 auto：优先原会话交接，确定不可用或明确失败才新建会话；new-session 沿用新建会话；in-place 禁止新建并失败通知（不影响手动 Fork）。"
            value={values.mainHandoffStrategy}
            options={HANDOFF_STRATEGY_OPTIONS}
            searchPlaceholder="筛选策略..."
            onSelect={(selected) =>
              applyPatch(
                { mainHandoffStrategy: selected as HandoffStrategy },
                "已更新主 Agent Handoff 策略",
              )
            }
            theme={theme}
            compact={layout.compact}
          />
          {/* 在主 Agent 卡片内就近展示权威来源与主分组漂移提示；业务背景：AC-1 可观测性；影响范围：主 Agent 设置卡。 */}
          {currentSnapshot ? (
            <Text style={styles.muted}>{formatGroupSourceText(currentSnapshot.main)}</Text>
          ) : null}
          {currentSnapshot?.main.hasDrift ? (
            <View style={styles.warningBanner}>
              <Text style={styles.warningText}>{DRIFT_BANNER_TEXT}</Text>
            </View>
          ) : null}
          {/* 使用 mainInputRev 驱动非受控 key 并在重挂时用 mainHandoffDraft 还原实时草稿，彻底隔离 readyValues 刷新；业务背景：03-tech-spec §4.4 / P1-S7；影响范围：主 Handoff 输入框。 */}
          <SettingsInput
            // 仅在权威快照回填或干净保存成功时递增 key；影响范围：mainInputRev。
            key={`main-handoff-${mainInputRev}`}
            label="主 Agent Handoff 阈值 (tokens)"
            // 对齐主 Agent Handoff 默认显示文案为 250000；业务背景：统一默认阈值基线 250K/300K；影响范围：主 Handoff 提示与占位符。
            hint="默认 250000；达到后自动提取上下文落盘并创建新主会话。"
            // 绑定实时草稿 mainHandoffDraft，保证早退重挂后可见文本与提交草稿 100% 一致（P1-S7）；影响范围：mainHandoffDraft。
            initialValue={mainHandoffDraft}
            // 对齐主 Agent Handoff 占位符为 250000；业务背景：统一默认阈值基线；影响范围：主 Handoff 输入框。
            placeholder={currentSnapshot ? "250000" : "等待生效快照..."}
            // 同步更新阈值草稿 ref、实时草稿 state 与脏标记；影响范围：handleThresholdChange。
            onChangeText={(text) => handleThresholdChange("main", "handoff", text)}
          />
          {/* 使用 mainInputRev 驱动非受控 key 并在重挂时用 mainCompactDraft 还原实时草稿；业务背景：03-tech-spec §4.4 / P1-S7；影响范围：主 /compact 输入框。 */}
          <SettingsInput
            // 仅在权威快照回填或干净保存成功时递增 key；影响范围：mainInputRev。
            key={`main-compact-${mainInputRev}`}
            label="主 Agent /compact 兜底阈值 (tokens)"
            // 对齐主 Agent /compact 默认显示文案为 300000；业务背景：统一默认阈值基线 250K/300K；影响范围：主 /compact 提示与占位符。
            hint="默认 300000；旧主会话未归档且支持 /compact 时触发（须严格大于 Handoff 阈值）。"
            // 绑定实时草稿 mainCompactDraft，保证早退重挂后可见文本与提交草稿 100% 一致（P1-S7）；影响范围：mainCompactDraft。
            initialValue={mainCompactDraft}
            // 对齐主 Agent /compact 占位符为 300000；业务背景：统一默认阈值基线；影响范围：主 /compact 输入框。
            placeholder={currentSnapshot ? "300000" : "等待生效快照..."}
            // 同步更新阈值草稿 ref、实时草稿 state 与脏标记；影响范围：handleThresholdChange。
            onChangeText={(text) => handleThresholdChange("main", "compact", text)}
          />
          {/* 主分组阈值独立保存并双向同步按钮，保存中锁定主/子两组按钮；业务背景：AC-2/5/6/7；影响范围：主阈值保存。 */}
          <SettingsAction
            label="保存主 Agent 阈值并同步环境"
            hint="仅校验并保存主 Agent Handoff 与 /compact 阈值，同时回写 .env、更新当前 Daemon env 并同步 launchctl。"
            actionLabel={savingGroup === "main" ? "保存中..." : "保存并同步主 Agent 阈值"}
            disabled={savingGroup !== null}
            onPress={() => {
              void handleSaveThresholdGroup("main");
            }}
          />
          <OptionPicker
            label="目标模型 (provider/model)"
            title="选择主 Agent Handoff 目标模型"
            hint="选 inherit 表示沿用原主会话的 provider 与 model。"
            value={values.mainHandoffProviderModel}
            options={mainModelOptions}
            searchPlaceholder={catalog.loading ? "正在加载可用模型..." : "搜索 provider 或模型"}
            onSelect={(selected) =>
              applyPatch(
                {
                  mainHandoffProviderModel: selected,
                  mainHandoffModeId: "",
                  mainHandoffThinkingOptionId: "",
                },
                "已更新主 Agent 目标模型",
              )
            }
            theme={theme}
            compact={layout.compact}
          />
          {mainModes.options.length > 0 ? (
            <OptionPicker
              label="目标权限模式 (modeId)"
              title="选择主 Agent 目标权限模式"
              hint="切换 provider 时建议选定目标支持的 modeId，留空则自动兼容或用默认值。"
              value={values.mainHandoffModeId}
              options={mainModeOptions}
              onSelect={(selected) => applyPatch({ mainHandoffModeId: selected }, "已更新主 Agent 目标模式")}
              theme={theme}
              compact={layout.compact}
            />
          ) : (
            /* 使用 nonThresholdRevs.mainModeDraft 驱动 key 且 initialValue 绑定实时草稿，确保阈值保存与非 ready 重挂后显示与提交值 100% 一致（P1-S7）；影响范围：主模式输入框。 */
            <SettingsInput
              // 仅在主模式外部基线变化时递增 key，普通输入不重挂丢光标；影响范围：nonThresholdRevs.mainModeDraft。
              key={`main-mode-${nonThresholdRevs.mainModeDraft}`}
              label="目标权限模式 (modeId)"
              hint="留空表示沿用原会话模式（跨 provider 时自动用目标默认模式）。"
              // 直接绑定实时草稿，保证早退重挂后 100% 还原用户键入文本（P1-S7）；影响范围：nonThresholdDrafts.mainModeDraft。
              initialValue={nonThresholdDrafts.mainModeDraft}
              placeholder="留空表示沿用/默认"
              // 仅更新主模式实时草稿，不递增 key；影响范围：updateNonThresholdDraft。
              onChangeText={(text) => updateNonThresholdDraft("mainModeDraft", text)}
            />
          )}
          {mainThinkingList.length > 0 ? (
            <OptionPicker
              label="目标思考强度 (thinkingOptionId)"
              title="选择主 Agent 目标思考强度"
              hint="仅列出当前所选模型支持的思考强度选项。"
              value={values.mainHandoffThinkingOptionId}
              options={mainThinkingOptions}
              onSelect={(selected) =>
                applyPatch({ mainHandoffThinkingOptionId: selected }, "已更新主 Agent 思考强度")
              }
              theme={theme}
              compact={layout.compact}
            />
          ) : (
            /* 使用 nonThresholdRevs.mainThinkingDraft 驱动 key 且 initialValue 绑定实时草稿，确保重挂与阈值保存后均不丢失未提交输入（P1-S7）；影响范围：主思考强度输入框。 */
            <SettingsInput
              // 仅在主思考强度外部基线变化时递增 key，普通输入不重挂丢光标；影响范围：nonThresholdRevs.mainThinkingDraft。
              key={`main-thinking-${nonThresholdRevs.mainThinkingDraft}`}
              label="目标思考强度 (thinkingOptionId)"
              hint="留空表示沿用原会话或模型默认；创建不兼容时会自动降级重试。"
              // 直接绑定实时草稿，保证早退重挂后 100% 还原用户键入文本（P1-S7）；影响范围：nonThresholdDrafts.mainThinkingDraft。
              initialValue={nonThresholdDrafts.mainThinkingDraft}
              placeholder="留空表示沿用/默认"
              // 仅更新主思考强度实时草稿，不递增 key；影响范围：updateNonThresholdDraft。
              onChangeText={(text) => updateNonThresholdDraft("mainThinkingDraft", text)}
            />
          )}
          {/* 无候选项时渲染独立纯文本保存按钮，彻底与阈值同步解耦且零副作用；业务背景：AC-6 / TC-CHTS-23；影响范围：主模式与思考强度文本项。 */}
          {mainModes.options.length === 0 || mainThinkingList.length === 0 ? (
            <SettingsAction
              label="保存主 Agent 模式与思考强度文本"
              hint="仅保存上方纯文本模式与思考强度，不修改阈值、.env 或 launchctl。"
              actionLabel="保存主 Agent 文本项"
              onPress={saveMainTextSettings}
            />
          ) : null}
          <SettingsSwitch
            label="Handoff 后归档旧主会话"
            hint="默认关闭，保留旧主会话以便查看历史或继续作为兜底上下文。"
            value={values.archiveOldMainOnHandoff}
            onValueChange={(archiveOldMainOnHandoff) =>
              applyPatch({ archiveOldMainOnHandoff }, "已更新旧主会话归档策略")
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="子 Agent Handoff 与压缩兜底"
        info={
          <Text style={styles.muted}>
            默认策略 new-session：达到阈值时以相同父 Agent ID 嵌套创建接力子会话并通知父 Agent；也可独立切换为 auto（优先原地）或 in-place（仅原地禁新建），与主会话策略互不影响。
          </Text>
        }
      >
        <SettingsCard>
          <OptionPicker
            label="自动 Handoff 策略"
            title="选择子 Agent 自动 Handoff 策略"
            hint="默认 new-session：兼容既有新建同父接力子会话；auto 优先原会话交接；in-place 仅原会话交接且禁止新建（与主 Agent 独立）。"
            value={values.subHandoffStrategy}
            options={HANDOFF_STRATEGY_OPTIONS}
            searchPlaceholder="筛选策略..."
            onSelect={(selected) =>
              applyPatch(
                { subHandoffStrategy: selected as HandoffStrategy },
                "已更新子 Agent Handoff 策略",
              )
            }
            theme={theme}
            compact={layout.compact}
          />
          {/* 在子 Agent 卡片内就近展示权威来源与子分组漂移提示；业务背景：AC-1 可观测性；影响范围：子 Agent 设置卡。 */}
          {currentSnapshot ? (
            <Text style={styles.muted}>{formatGroupSourceText(currentSnapshot.sub)}</Text>
          ) : null}
          {currentSnapshot?.sub.hasDrift ? (
            <View style={styles.warningBanner}>
              <Text style={styles.warningText}>{DRIFT_BANNER_TEXT}</Text>
            </View>
          ) : null}
          {/* 使用 subInputRev 驱动非受控 key 并在重挂时用 subHandoffDraft 还原实时草稿，彻底隔离 readyValues 刷新；业务背景：03-tech-spec §4.4 / P1-S7；影响范围：子 Handoff 输入框。 */}
          <SettingsInput
            // 仅在权威快照回填或干净保存成功时递增 key；影响范围：subInputRev。
            key={`sub-handoff-${subInputRev}`}
            label="子 Agent Handoff 阈值 (tokens)"
            // 对齐子 Agent Handoff 默认显示文案为 200000；业务背景：统一子 Agent 默认阈值基线 200K/250K；影响范围：子 Handoff 提示与占位符。
            hint="默认 200000；达到后自动创建同父接力子会话并通知父 Agent。"
            // 绑定实时草稿 subHandoffDraft，保证早退重挂后可见文本与提交草稿 100% 一致（P1-S7）；影响范围：subHandoffDraft。
            initialValue={subHandoffDraft}
            // 对齐子 Agent Handoff 占位符为 200000；业务背景：统一子 Agent 默认阈值基线；影响范围：子 Handoff 输入框。
            placeholder={currentSnapshot ? "200000" : "等待生效快照..."}
            // 同步更新阈值草稿 ref、实时草稿 state 与脏标记；影响范围：handleThresholdChange。
            onChangeText={(text) => handleThresholdChange("sub", "handoff", text)}
          />
          {/* 使用 subInputRev 驱动非受控 key 并在重挂时用 subCompactDraft 还原实时草稿；业务背景：03-tech-spec §4.4 / P1-S7；影响范围：子 /compact 输入框。 */}
          <SettingsInput
            // 仅在权威快照回填或干净保存成功时递增 key；影响范围：subInputRev。
            key={`sub-compact-${subInputRev}`}
            label="子 Agent /compact 兜底阈值 (tokens)"
            // 对齐子 Agent /compact 默认显示文案为 250000；业务背景：统一子 Agent 默认阈值基线 200K/250K；影响范围：子 /compact 提示与占位符。
            hint="默认 250000；当未归档旧子会话或跳过 Handoff 时触发（须严格大于 Handoff 阈值）。"
            // 绑定实时草稿 subCompactDraft，保证早退重挂后可见文本与提交草稿 100% 一致（P1-S7）；影响范围：subCompactDraft。
            initialValue={subCompactDraft}
            // 对齐子 Agent /compact 占位符为 250000；业务背景：统一子 Agent 默认阈值基线；影响范围：子 /compact 输入框。
            placeholder={currentSnapshot ? "250000" : "等待生效快照..."}
            // 同步更新阈值草稿 ref、实时草稿 state 与脏标记；影响范围：handleThresholdChange。
            onChangeText={(text) => handleThresholdChange("sub", "compact", text)}
          />
          {/* 子分组阈值独立保存并双向同步按钮，保存中锁定主/子两组按钮；业务背景：AC-2/5/6/7；影响范围：子阈值保存。 */}
          <SettingsAction
            label="保存子 Agent 阈值并同步环境"
            hint="仅校验并保存子 Agent Handoff 与 /compact 阈值，同时回写 .env、更新当前 Daemon env 并同步 launchctl。"
            actionLabel={savingGroup === "sub" ? "保存中..." : "保存并同步子 Agent 阈值"}
            disabled={savingGroup !== null}
            onPress={() => {
              void handleSaveThresholdGroup("sub");
            }}
          />
          <OptionPicker
            label="目标模型 (provider/model)"
            title="选择子 Agent Handoff 目标模型"
            hint="选 inherit 表示沿用原分子 Agent 的 provider 与 model。"
            value={values.subHandoffProviderModel}
            options={subModelOptions}
            searchPlaceholder={catalog.loading ? "正在加载可用模型..." : "搜索 provider 或模型"}
            onSelect={(selected) =>
              applyPatch(
                {
                  subHandoffProviderModel: selected,
                  subHandoffModeId: "",
                  subHandoffThinkingOptionId: "",
                },
                "已更新子 Agent 目标模型",
              )
            }
            theme={theme}
            compact={layout.compact}
          />
          {subModes.options.length > 0 ? (
            <OptionPicker
              label="目标权限模式 (modeId)"
              title="选择子 Agent 目标权限模式"
              hint="切换 provider 时建议选定目标支持的 modeId，留空则自动兼容或用默认值。"
              value={values.subHandoffModeId}
              options={subModeOptions}
              onSelect={(selected) => applyPatch({ subHandoffModeId: selected }, "已更新子 Agent 目标模式")}
              theme={theme}
              compact={layout.compact}
            />
          ) : (
            /* 使用 nonThresholdRevs.subModeDraft 驱动 key 且 initialValue 绑定实时草稿，隔离阈值保存引起的 readyValues 刷新与非 ready 重挂（P1-S7）；影响范围：子模式输入框。 */
            <SettingsInput
              // 仅在子模式外部基线变化时递增 key，普通输入不重挂丢光标；影响范围：nonThresholdRevs.subModeDraft。
              key={`sub-mode-${nonThresholdRevs.subModeDraft}`}
              label="目标权限模式 (modeId)"
              hint="留空表示沿用原会话模式（跨 provider 时自动用目标默认模式）。"
              // 直接绑定实时草稿，保证早退重挂后 100% 还原用户键入文本（P1-S7）；影响范围：nonThresholdDrafts.subModeDraft。
              initialValue={nonThresholdDrafts.subModeDraft}
              placeholder="留空表示沿用/默认"
              // 仅更新子模式实时草稿，不递增 key；影响范围：updateNonThresholdDraft。
              onChangeText={(text) => updateNonThresholdDraft("subModeDraft", text)}
            />
          )}
          {subThinkingList.length > 0 ? (
            <OptionPicker
              label="目标思考强度 (thinkingOptionId)"
              title="选择子 Agent 目标思考强度"
              hint="仅列出当前所选模型支持的思考强度选项。"
              value={values.subHandoffThinkingOptionId}
              options={subThinkingOptions}
              onSelect={(selected) =>
                applyPatch({ subHandoffThinkingOptionId: selected }, "已更新子 Agent 思考强度")
              }
              theme={theme}
              compact={layout.compact}
            />
          ) : (
            /* 使用 nonThresholdRevs.subThinkingDraft 驱动 key 且 initialValue 绑定实时草稿，确保重挂后屏幕文字与独立按钮提交值一致（P1-S7）；影响范围：子思考强度输入框。 */
            <SettingsInput
              // 仅在子思考强度外部基线变化时递增 key，普通输入不重挂丢光标；影响范围：nonThresholdRevs.subThinkingDraft。
              key={`sub-thinking-${nonThresholdRevs.subThinkingDraft}`}
              label="目标思考强度 (thinkingOptionId)"
              hint="留空表示沿用原会话或模型默认；创建不兼容时会自动降级重试。"
              // 直接绑定实时草稿，保证早退重挂后 100% 还原用户键入文本（P1-S7）；影响范围：nonThresholdDrafts.subThinkingDraft。
              initialValue={nonThresholdDrafts.subThinkingDraft}
              placeholder="留空表示沿用/默认"
              // 仅更新子思考强度实时草稿，不递增 key；影响范围：updateNonThresholdDraft。
              onChangeText={(text) => updateNonThresholdDraft("subThinkingDraft", text)}
            />
          )}
          {/* 无候选项时渲染独立纯文本保存按钮，彻底与阈值同步解耦且零副作用；业务背景：AC-6 / TC-CHTS-23；影响范围：子模式与思考强度文本项。 */}
          {subModes.options.length === 0 || subThinkingList.length === 0 ? (
            <SettingsAction
              label="保存子 Agent 模式与思考强度文本"
              hint="仅保存上方纯文本模式与思考强度，不修改阈值、.env 或 launchctl。"
              actionLabel="保存子 Agent 文本项"
              onPress={saveSubTextSettings}
            />
          ) : null}
          <SettingsSwitch
            label="Handoff 后归档旧子会话"
            hint="默认开启，防止父 Agent 误向旧子 Agent 继续派发后续消息。"
            value={values.archiveOldSubagentOnHandoff}
            onValueChange={(archiveOldSubagentOnHandoff) =>
              applyPatch({ archiveOldSubagentOnHandoff }, "已更新旧子会话归档策略")
            }
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
