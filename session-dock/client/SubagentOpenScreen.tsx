import type { PaseoApi } from "@getpaseo/client";
import { getPaseoClient, usePaseo, type PluginScreenParams, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { hasWebDom } from "../shared/layout";
import { confirmArchiveFromSnapshot } from "./steer-lock-store";

// 原因：固定 SubagentOpenScreen 路由 ID，统一由 NativeSessionDockSheet 与两类时间线卡片复用；业务背景：DEC-MOB001-session-dock-03；影响范围：index.client、timeline-cards 与 Sheet。
export const SUBAGENT_OPEN_SCREEN_ID = "session-dock-open-subagent";

// 原因：严格对齐 01-prd.md:256 与 03-tech-spec.md §4.2.2 固定 5 态异常枚举与顺序；业务背景：CONTRACT-MOB001-session-dock-03；影响范围：SubagentOpenScreen 与单测。
export const SUBAGENT_OPEN_STATUSES = [
  "missing_navigation",
  "navigation_error",
  "empty_agent_id",
  "confirmed_archived_or_missing",
  "status_query_unknown",
] as const;

export type SubagentOpenErrorStatus = (typeof SUBAGENT_OPEN_STATUSES)[number];
export type SubagentOpenStatus = "checking" | "navigated" | SubagentOpenErrorStatus;

// 原因：定义默认本地状态查询超时阈值（毫秒），与底层 Promise 分离以支持超时后触发可控重试并屏蔽迟到 Q1；业务背景：TC-MOB001-SD-06；影响范围：SubagentOpenScreen。
const DEFAULT_QUERY_TIMEOUT_MS = 8_000;

/** 构造传入 `client.openScreen({ screenId: SUBAGENT_OPEN_SCREEN_ID, params })` 的统一非敏感参数对象。 */
export function buildSubagentOpenParams(input: {
  readonly agentId: string;
  readonly parentAgentId?: string | null;
  readonly serverId?: string | null;
  readonly parentServerId?: string | null;
  readonly workspaceId?: string | null;
}): PluginScreenParams {
  const params: PluginScreenParams = {
    agentId: input.agentId,
  };
  const parentAgentId = input.parentAgentId?.trim();
  if (parentAgentId) {
    params.parentAgentId = parentAgentId;
  }
  const serverId = input.serverId?.trim();
  if (serverId) {
    params.serverId = serverId;
  }
  const parentServerId = input.parentServerId?.trim();
  if (parentServerId) {
    params.parentServerId = parentServerId;
  }
  const workspaceId = input.workspaceId?.trim();
  if (workspaceId) {
    params.workspaceId = workspaceId;
  }
  return params;
}

export type SubagentOpenScreenProps = PluginScreenProps & {
  readonly queryTimeoutMs?: number;
};

interface ScreenViewState {
  readonly status: SubagentOpenStatus;
  readonly detail: string;
}

/**
 * 子 Agent 跳转桥接辅助页：
 * - 先核验宿主 `navigation.openAgent` 能力，再校验 `agentId` 非空；
 * - 使用真实 `PaseoAgentHandle.current()/refresh()` + `archivedAt` 核查目标状态（冷缓存 `current()===null` 先 `await refresh()`）；
 * - 通过单调递增 `querySeq` + 单飞去重守卫彻底丢弃迟到旧请求 `Q1`，并支持跨 Host 返回主会话及双端无障碍语义。
 */
export function SubagentOpenScreen(props: SubagentOpenScreenProps) {
  const paseo = usePaseo();
  const rawAgentId = (props.params.agentId ?? "").trim();
  const parentAgentId = (props.params.parentAgentId ?? "").trim();
  const explicitServerId = (props.params.serverId ?? "").trim();
  const targetServerId = explicitServerId || props.host.id;
  const returnServerId = (props.params.parentServerId ?? "").trim() || explicitServerId || "";
  const queryTimeoutMs = props.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;

  const [viewState, setViewState] = useState<ScreenViewState>(() => ({
    status: "checking",
    detail: "",
  }));

  // 原因：维护单调递增请求序号 querySeqRef 与单飞在途锁 inFlightQueryRef，以及卸载守卫 mountedRef；业务背景：TC-MOB001-SD-06 拦截反序迟到回包；影响范围：runOpenCheck。
  const querySeqRef = useRef(0);
  const inFlightQueryRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const timeoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const headerRef = useRef<{ focus?: () => void } | null>(null);

  const clearTimeoutTimer = useCallback(() => {
    if (timeoutTimerRef.current !== null) {
      clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      querySeqRef.current += 1;
      inFlightQueryRef.current = null;
      clearTimeoutTimer();
    };
  }, [clearTimeoutTimer]);

  // 原因：Web 端进入桥接页或切换状态时将初始焦点移至可读标题/状态区；业务背景：AC-MOB001-session-dock-06；影响范围：SubagentOpenScreen Web 无障碍。
  useEffect(() => {
    if (hasWebDom(props.layout)) {
      headerRef.current?.focus?.();
    }
  }, [props.layout, viewState.status]);

  const executeCheckAndNavigate = useCallback(
    (allowInterruptInFlight: boolean) => {
      if (!mountedRef.current) return;
      if (!allowInterruptInFlight && inFlightQueryRef.current !== null) {
        return;
      }

      clearTimeoutTimer();
      const seq = (querySeqRef.current += 1);

      // ① 优先检查宿主导航注入能力（能力缺失高于空 ID 检查）
      const openAgent = props.navigation?.openAgent;
      if (typeof openAgent !== "function") {
        inFlightQueryRef.current = null;
        setViewState({
          status: "missing_navigation",
          detail: "当前宿主环境未提供打开子会话的导航接口。",
        });
        return;
      }

      // ③ 校验子 Agent 标识非空（缺失、空串、全空白均归入 empty_agent_id，0 查询 0 导航）
      if (!rawAgentId) {
        inFlightQueryRef.current = null;
        setViewState({
          status: "empty_agent_id",
          detail: "未提供有效的子 Agent 标识",
        });
        return;
      }

      inFlightQueryRef.current = seq;
      setViewState({
        status: "checking",
        detail: "正在核对子 Agent 状态并准备跳转…",
      });

      // 原因：本地超时计时器与底层 refresh() Promise 解耦，超时后允许显式重试递增 querySeq，同时保留底层迟到回包的序号丢弃守卫；业务背景：TC-MOB001-SD-06；影响范围：executeCheckAndNavigate。
      timeoutTimerRef.current = setTimeout(() => {
        timeoutTimerRef.current = null;
        if (!mountedRef.current || seq !== querySeqRef.current) {
          return;
        }
        // 原因：超时时立即递增 querySeqRef 使迟到的底层 refresh() 回包失效，防止在任何重试前把页面跳走（CR P1-3）；业务背景：TC-MOB001-SD-06；影响范围：executeCheckAndNavigate。
        querySeqRef.current += 1;
        if (inFlightQueryRef.current === seq) {
          inFlightQueryRef.current = null;
        }
        setViewState({
          status: "status_query_unknown",
          detail: "暂无法确认该子 Agent 状态（连接异常或查询超时）",
        });
      }, queryTimeoutMs);

      void (async () => {
        try {
          // 原因：支持跨 Host 查询目标子会话，目标 Host 与当前 Host 不同时使用 getPaseoClient(targetServerId)；业务背景：TC-MOB001-SD-05；影响范围：executeCheckAndNavigate。
          const api: Pick<PaseoApi, "agents"> =
            explicitServerId && explicitServerId !== props.host.id
              ? getPaseoClient(explicitServerId)
              : (paseo as unknown as Pick<PaseoApi, "agents">);
          const handle = api.agents.ref(rawAgentId);
          // 原因：新建 handle.current() 在冷缓存下可为 null，必须先 await handle.refresh() 再读取权威快照；业务背景：DEC-MOB001-session-dock-03；影响范围：executeCheckAndNavigate。
          const refreshed = await handle.refresh();

          if (!mountedRef.current || seq !== querySeqRef.current) {
            return;
          }
          clearTimeoutTimer();
          if (inFlightQueryRef.current === seq) {
            inFlightQueryRef.current = null;
          }

          const snapshot = refreshed?.agent ?? handle.current();
          const archivedAt = refreshed?.agent?.archivedAt ?? handle.archivedAt ?? snapshot?.archivedAt ?? null;
          if (archivedAt != null) {
            confirmArchiveFromSnapshot(targetServerId, rawAgentId, { archivedAt }, props.layout);
            setViewState({
              status: "confirmed_archived_or_missing",
              detail: "该子 Agent 已归档或不存在",
            });
            return;
          }

          if (!snapshot) {
            setViewState({
              status: "status_query_unknown",
              detail: "暂无法确认该子 Agent 状态（连接异常或查询超时）",
            });
            return;
          }

          // ② 调用 navigation.openAgent 同步/异步错误隔离，严禁自动重试
          try {
            const navInput = explicitServerId
              ? { agentId: rawAgentId, serverId: explicitServerId }
              : { agentId: rawAgentId };
            const maybePromise = openAgent(navInput);
            await Promise.resolve(maybePromise);
            if (!mountedRef.current || seq !== querySeqRef.current) {
              return;
            }
            setViewState({
              status: "navigated",
              detail: `已打开子 Agent ${rawAgentId}`,
            });
          } catch (navErr) {
            if (!mountedRef.current || seq !== querySeqRef.current) {
              return;
            }
            setViewState({
              status: "navigation_error",
              detail: navErr instanceof Error ? navErr.message : String(navErr),
            });
          }
        } catch {
          if (!mountedRef.current || seq !== querySeqRef.current) {
            return;
          }
          clearTimeoutTimer();
          if (inFlightQueryRef.current === seq) {
            inFlightQueryRef.current = null;
          }
          setViewState({
            status: "status_query_unknown",
            detail: "暂无法确认该子 Agent 状态（连接异常或查询超时）",
          });
        }
      })();
    },
    [
      clearTimeoutTimer,
      explicitServerId,
      paseo,
      props.host.id,
      props.layout,
      props.navigation,
      queryTimeoutMs,
      rawAgentId,
      targetServerId,
    ],
  );

  // 原因：挂载及入参变化时递增 querySeq 发起权威核对与跳转，自动作废先前的在途请求；业务背景：TC-MOB001-SD-06；影响范围：SubagentOpenScreen。
  useEffect(() => {
    executeCheckAndNavigate(true);
  }, [rawAgentId, explicitServerId, props.navigation, executeCheckAndNavigate]);

  const colors = props.theme.colors;
  const padding = props.layout.compact ? 16 : 24;
  const isChecking = viewState.status === "checking";
  const canReturnToParent = Boolean(parentAgentId && typeof props.navigation?.openAgent === "function");
  const canRetry =
    viewState.status === "status_query_unknown" || viewState.status === "navigation_error";

  const statusHeading = useMemo(() => {
    switch (viewState.status) {
      case "missing_navigation":
        return "当前环境暂不支持自动跳转子会话";
      case "navigation_error":
        return "打开子 Agent 失败";
      case "empty_agent_id":
        return "未提供有效的子 Agent 标识";
      case "confirmed_archived_or_missing":
        return "该子 Agent 已归档或不存在";
      case "status_query_unknown":
        return "暂无法确认该子 Agent 状态（连接异常或查询超时）";
      case "navigated":
        return "已请求打开子 Agent";
      default:
        return "正在打开子 Agent…";
    }
  }, [viewState.status]);

  const handleReturnParent = useCallback(() => {
    if (!parentAgentId || typeof props.navigation?.openAgent !== "function") {
      return;
    }
    // 原因：点击返回主会话前立即清理超时器并作废当前在途查询序号，阻断迟到回包再次触发跳转（CR P1-3）；业务背景：TC-MOB001-SD-06；影响范围：handleReturnParent。
    clearTimeoutTimer();
    inFlightQueryRef.current = null;
    querySeqRef.current += 1;
    props.navigation.openAgent(
      returnServerId
        ? { agentId: parentAgentId, serverId: returnServerId }
        : { agentId: parentAgentId },
    );
  }, [clearTimeoutTimer, parentAgentId, props.navigation, returnServerId]);

  const handleRetry = useCallback(() => {
    if (isChecking || inFlightQueryRef.current !== null) {
      return;
    }
    executeCheckAndNavigate(false);
  }, [executeCheckAndNavigate, isChecking]);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding, gap: 12 }}
    >
      <View
        data-status={viewState.status}
        style={{
          backgroundColor: colors.surface1,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: colors.border,
          padding: 16,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="GitBranch" size={16} color={colors.accent} />
          <Text
            ref={(node: unknown) => {
              headerRef.current = node as { focus?: () => void } | null;
            }}
            accessibilityRole="header"
            style={{ color: colors.foreground, fontSize: 16, fontWeight: "600", flexShrink: 1 }}
          >
            {statusHeading}
          </Text>
        </View>

        <View accessibilityLiveRegion="polite" style={{ gap: 6 }}>
          <Text selectable style={{ color: colors.foregroundMuted, fontSize: 13 }}>
            子 Agent ID: {rawAgentId || "未提供"}
          </Text>
          {parentAgentId ? (
            <Text selectable style={{ color: colors.foregroundMuted, fontSize: 13 }}>
              主会话 ID: {parentAgentId}
            </Text>
          ) : null}
          {viewState.detail ? (
            <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>
              {viewState.detail}
            </Text>
          ) : null}
          {!canReturnToParent ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              请使用左上角返回按钮或系统返回键返回主会话
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 4 }}>
          {canRetry || isChecking ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试检查/跳转"
              accessibilityState={{ disabled: isChecking }}
              disabled={isChecking}
              onPress={handleRetry}
              style={{
                minHeight: 44,
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface2,
                justifyContent: "center",
                alignItems: "center",
                opacity: isChecking ? 0.5 : 1,
              }}
            >
              <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>
                重试检查/跳转
              </Text>
            </Pressable>
          ) : null}

          {canReturnToParent ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="返回主会话"
              onPress={handleReturnParent}
              style={{
                minHeight: 44,
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface2,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                返回主会话
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </ScrollView>
  );
}
