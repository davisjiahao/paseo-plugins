import type {
  PluginButtonContentProps,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  useAgent,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  askFollowUpRpc,
  bindSessionRpc,
  getLabStateRpc,
  ingestSyntheticEventRpc,
  labStateSubscription,
  setLabEnabledRpc,
  updateMatterActionRpc,
  watchConfigureAuthRpc,
  watchDeliverBriefingCardRpc,
  watchGetStateRpc,
  watchRevokeAuthRpc,
  watchStateSubscription,
} from "../shared/contracts";
import type { WatchPublicState } from "../shared/watch-types";
import { watchNavigationBridge } from "./watch-card-model";
import {
  DEFAULT_MATTER_ID,
  buildBindingScopeKey,
  buildContinuationDraftKey,
  omitDraftKey,
  type LabPublicState,
} from "../shared/types";

function StatusLine({
  label,
  value,
  colors,
}: {
  readonly label: string;
  readonly value: string;
  readonly colors: PluginSurfaceProps["theme"]["colors"];
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        justifyContent: "space-between",
        gap: 8,
        paddingVertical: 4,
      }}
    >
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {label}
      </Text>
      <Text
        style={{
          color: colors.foreground,
          fontSize: 12,
          fontWeight: "600",
          flexShrink: 1,
          textAlign: "right",
        }}
      >
        {value}
      </Text>
    </View>
  );
}

/** 会话页头轻量实验弹窗：用于显式绑定隔离测试会话、触发本地合成事件及换助手后重新授权续办 */
export function AssistantLabPopover(props: PluginButtonContentProps) {
  const agentId = props.context === "agent" ? props.agentId : "";
  const workspaceId =
    props.context === "agent" || props.context === "workspace"
      ? props.workspaceId
      : "";
  const liveAgent = useAgent(agentId, (agent) => ({
    title: agent.title,
    provider: agent.provider,
    status: agent.status,
  }));

  const fetchState = useRpc(getLabStateRpc);
  const setEnabled = useRpc(setLabEnabledRpc);
  const bindSession = useRpc(bindSessionRpc);
  const ingestEvent = useRpc(ingestSyntheticEventRpc);
  const runAction = useRpc(updateMatterActionRpc);
  const runAsk = useRpc(askFollowUpRpc);
  const fetchWatchState = useRpc(watchGetStateRpc);
  const configureWatchAuth = useRpc(watchConfigureAuthRpc);
  const revokeWatchAuth = useRpc(watchRevokeAuthRpc);
  const deliverWatchBriefing = useRpc(watchDeliverBriefingCardRpc);

  const [state, setState] = useState<LabPublicState | null>(null);
  const [watchState, setWatchState] = useState<WatchPublicState | null>(null);
  useSubscription(watchStateSubscription, {}, (event) => {
    setWatchState(event);
  });
  useEffect(() => {
    let active = true;
    void fetchWatchState({})
      .then((res) => {
        if (active) setWatchState(res);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [fetchWatchState]);
  const applyLatestState = (next: LabPublicState) => {
    setState((prev) =>
      !prev || next.bindingGeneration >= prev.bindingGeneration ? next : prev,
    );
  };
  useSubscription(
    labStateSubscription,
    agentId ? { agentId } : {},
    (event) => {
      applyLatestState(event);
    },
  );
  const [notice, setNotice] = useState<string>("");
  const [continuationDrafts, setContinuationDrafts] = useState<
    Record<string, string>
  >({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void fetchState(agentId ? { agentId } : {})
      .then((res) => {
        if (active) applyLatestState(res);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [fetchState, agentId]);

  // 切换会话、绑定处理者或绑定代次时立即清空全部本地续办草稿与提示，绝不跨助手/跨代次残留
  const bindingScopeKey = buildBindingScopeKey(state);
  useEffect(() => {
    setContinuationDrafts({});
    setNotice("");
  }, [agentId, bindingScopeKey]);

  const colors = props.theme.colors;
  const isBoundHere = Boolean(
    agentId &&
      state?.binding?.hostId === state?.hostId &&
      state?.binding?.agentId === agentId,
  );
  const continuableMatters = isBoundHere ? (state?.continuableMatters ?? []) : [];

  async function runOp(fn: () => Promise<string>) {
    if (busy) return;
    setBusy(true);
    try {
      const msg = await fn();
      setNotice(msg);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View
      testID="yuguang-lab-popover"
      style={{
        padding: 14,
        gap: 10,
        backgroundColor: colors.surface0,
      }}
    >
      <Text
        style={{
          color: colors.foreground,
          fontSize: 15,
          fontWeight: "700",
        }}
      >
        余光 P0 实验控制台（隔离样本）
      </Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        默认停用。仅对显式绑定的隔离会话投递虚构合成事件卡片，绝不接入真实外部服务或自动发信。
      </Text>

      <View
        style={{
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <StatusLine
          label="实验开关"
          value={state?.enabled ? "已开启" : "已停用（默认）"}
          colors={colors}
        />
        <StatusLine
          label="当前绑定会话"
          value={
            state?.binding
              ? `${state.binding.agentId.slice(0, 10)} (${state.binding.provider})`
              : "未绑定"
          }
          colors={colors}
        />
        <StatusLine
          label="已去重投递数"
          value={String(state?.deliveredKeys.length ?? 0)}
          colors={colors}
        />
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Pressable
          testID="yuguang-toggle-enabled"
          accessibilityRole="button"
          accessibilityLabel={state?.enabled ? "停用实验" : "开启实验"}
          disabled={busy}
          style={{
            paddingHorizontal: 11,
            paddingVertical: 7,
            borderRadius: 8,
            backgroundColor: state?.enabled ? colors.surface2 : colors.accent,
            borderWidth: 1,
            borderColor: colors.border,
          }}
          onPress={() =>
            void runOp(async () => {
              const next = await setEnabled({ enabled: !state?.enabled });
              setState(next);
              return next.enabled ? "已开启余光 P0 实验" : "已停用余光 P0 实验";
            })
          }
        >
          <Text
            style={{
              color: state?.enabled ? colors.foreground : colors.surface0,
              fontSize: 12,
              fontWeight: "600",
            }}
          >
            {state?.enabled ? "停用实验" : "开启实验"}
          </Text>
        </Pressable>

        {agentId ? (
          <Pressable
            testID="yuguang-bind-current"
            accessibilityRole="button"
            accessibilityLabel="绑定当前会话"
            disabled={busy}
            style={{
              paddingHorizontal: 11,
              paddingVertical: 7,
              borderRadius: 8,
              backgroundColor: isBoundHere ? colors.surface2 : colors.accent,
              borderWidth: 1,
              borderColor: colors.border,
            }}
            onPress={() =>
              void runOp(async () => {
                // 统一沿用服务端权威 hostId，与 /yuguang-bind 保持严格一致
                const res = await bindSession({
                  agentId,
                  workspaceId,
                  agentTitle: liveAgent?.title ?? "",
                  provider: liveAgent?.provider ?? "unknown",
                });
                setState(res.state);
                return res.switchedFromAgentId
                  ? "已切换绑定至当前会话（旧助手授权已清除，仅保留最小续办摘要，不带走原文/历史/草稿）"
                  : "已显式绑定当前隔离测试会话";
              })
            }
          >
            <Text
              style={{
                color: isBoundHere ? colors.foreground : colors.surface0,
                fontSize: 12,
                fontWeight: "600",
              }}
            >
              {isBoundHere ? "已绑定当前会话" : "绑定当前会话"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {continuableMatters.length > 0 ? (
        <View
          testID="yuguang-continuation-section"
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.accent,
            backgroundColor: colors.surface1,
            gap: 8,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>
            当前事项可重新授权续办（无需重放初始事件）
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
            仅展示脱敏最小摘要与版本号，不含旧助手原文、人名、授权、历史与草稿。
          </Text>
          {continuableMatters.map((cm) => {
            const draftKey = buildContinuationDraftKey(
              bindingScopeKey,
              cm.matterId,
            );
            const draftValue = continuationDrafts[draftKey] ?? "";
            return (
              <View
                key={draftKey}
                testID={`yuguang-continuable-${cm.matterId}`}
                style={{
                  padding: 8,
                  borderRadius: 7,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                  gap: 6,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  {`${cm.projectLabel} ${cm.issueRef} · v${cm.evidenceVersion} · ${cm.title}`}
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                  {cm.authorizedSummary}
                </Text>
                <TextInput
                  key={draftKey}
                  testID={`yuguang-continue-input-${cm.matterId}`}
                  accessibilityLabel="新助手续办追问"
                  placeholder="可选：输入要向当前新助手追问的问题"
                  placeholderTextColor={colors.foregroundMuted}
                  value={draftValue}
                  onChangeText={(text) =>
                    setContinuationDrafts((prev) => ({
                      ...prev,
                      [draftKey]: text,
                    }))
                  }
                  style={{
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 7,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    color: colors.foreground,
                    backgroundColor: colors.surface1,
                    fontSize: 12,
                  }}
                />
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Pressable
                    testID={`yuguang-continue-confirm-${cm.matterId}`}
                    accessibilityRole="button"
                    accessibilityLabel="重新授权并向当前助手追问"
                    disabled={busy || !state?.enabled || !isBoundHere}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 7,
                      backgroundColor: colors.accent,
                    }}
                    onPress={() => {
                      const submittedDraftKey = draftKey;
                      const submittedQuestion = draftValue.trim() || undefined;
                      const submittedGen = state?.bindingGeneration;
                      void runOp(async () => {
                        const res = await runAsk({
                          agentId,
                          matterId: cm.matterId,
                          evidenceVersion: cm.evidenceVersion,
                          confirmed: true,
                          userQuestion: submittedQuestion,
                          expectedBindingGeneration: submittedGen,
                        });
                        applyLatestState(res.state);
                        if (res.status === "sent") {
                          setContinuationDrafts((prev) =>
                            omitDraftKey(prev, submittedDraftKey),
                          );
                        }
                        return res.message;
                      });
                    }}
                  >
                    <Text style={{ color: colors.surface0, fontSize: 12, fontWeight: "600" }}>
                      重新授权并追问
                    </Text>
                  </Pressable>
                  <Pressable
                    testID={`yuguang-continue-decline-${cm.matterId}`}
                    accessibilityRole="button"
                    accessibilityLabel="暂不授权"
                    disabled={busy}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface2,
                    }}
                    onPress={() => {
                      const submittedGen = state?.bindingGeneration;
                      void runOp(async () => {
                        const res = await runAsk({
                          agentId,
                          matterId: cm.matterId,
                          evidenceVersion: cm.evidenceVersion,
                          confirmed: false,
                          expectedBindingGeneration: submittedGen,
                        });
                        applyLatestState(res.state);
                        return res.message;
                      });
                    }}
                  >
                    <Text style={{ color: colors.foreground, fontSize: 12 }}>
                      拒绝（不发送）
                    </Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      <View style={{ gap: 6 }}>
        <Text
          style={{
            color: colors.foregroundMuted,
            fontSize: 11,
            fontWeight: "700",
          }}
        >
          本地合成事件触发（通过 timeline.append 后台投递，不调用 agent.send）
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <Pressable
            testID="yuguang-trigger-v1"
            accessibilityRole="button"
            accessibilityLabel="触发初始反馈与版本错配 v1"
            disabled={busy}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
            onPress={() =>
              void runOp(async () => {
                const res = await ingestEvent({
                  eventType: "initial_feedback_mismatch",
                });
                setState(res.state);
                return `${res.status}: ${res.reason}（通知: ${res.notificationStatus}）`;
              })
            }
          >
            <Text style={{ color: colors.foreground, fontSize: 12 }}>
              触发 v1（未收录 #42）
            </Text>
          </Pressable>

          <Pressable
            testID="yuguang-trigger-v2"
            accessibilityRole="button"
            accessibilityLabel="触发 v1.9 收录 #42 跟进"
            disabled={busy}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
            onPress={() =>
              void runOp(async () => {
                const res = await ingestEvent({
                  eventType: "release_v1_9_includes_42",
                });
                setState(res.state);
                return `${res.status}: ${res.reason}（通知: ${res.notificationStatus}）`;
              })
            }
          >
            <Text style={{ color: colors.foreground, fontSize: 12 }}>
              触发 v1.9 收录 #42
            </Text>
          </Pressable>

          <Pressable
            testID="yuguang-trigger-missing"
            accessibilityRole="button"
            accessibilityLabel="触发缺证据安全降级演练"
            disabled={busy}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
            onPress={() =>
              void runOp(async () => {
                const res = await ingestEvent({
                  eventType: "missing_evidence_sample",
                });
                setState(res.state);
                return `${res.status}: ${res.reason}`;
              })
            }
          >
            <Text style={{ color: colors.foreground, fontSize: 12 }}>
              触发缺证据演练
            </Text>
          </Pressable>

          {agentId ? (
            <Pressable
              testID="yuguang-reset-demo"
              accessibilityRole="button"
              accessibilityLabel="重置当前会话演示状态"
              disabled={busy}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              }}
              onPress={() =>
                void runOp(async () => {
                  const res = await runAction({
                    agentId,
                    matterId: DEFAULT_MATTER_ID,
                    action: "reset_demo",
                  });
                  setState(res.state);
                  return res.message;
                })
              }
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                重置本会话演示
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {notice ? (
        <Text
          testID="yuguang-popover-notice"
          style={{ color: colors.accent, fontSize: 12 }}
        >
          {notice}
        </Text>
      ) : null}

      <View
        testID="yuguang-watch-popover-section"
        style={{
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          gap: 6,
        }}
      >
        <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>
          并行会话看护（隔离独立授权 · 默认关闭）
        </Text>
        <StatusLine
          label="看护状态"
          value={
            watchState?.auth.enabled
              ? `已开启（仅建议${watchState.auth.coordinationChannelMode === "isolated_mock_only" ? " + 隔离模拟演练" : ""}）`
              : "已关闭（默认）"
          }
          colors={colors}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <Pressable
            testID="yuguang-watch-toggle"
            accessibilityRole="button"
            disabled={busy || !agentId}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 7,
              backgroundColor: watchState?.auth.enabled ? colors.surface2 : colors.accent,
              borderWidth: 1,
              borderColor: colors.border,
            }}
            onPress={() =>
              void runOp(async () => {
                if (watchState?.auth.enabled) {
                  const next = await revokeWatchAuth({});
                  setWatchState(next);
                  return "已撤销并行会话看护授权。";
                }
                const next = await configureWatchAuth({
                  enabled: true,
                  assistantAgentId: agentId,
                  assistantWorkspaceId: workspaceId || undefined,
                  coordinationChannelMode: "none",
                });
                setWatchState(next);
                return "已开启隔离并行会话看护（默认仅只读建议，不操作真实会话）。";
              })
            }
          >
            <Text
              style={{
                color: watchState?.auth.enabled ? colors.foreground : colors.surface0,
                fontSize: 12,
                fontWeight: "600",
              }}
            >
              {watchState?.auth.enabled ? "撤销看护授权" : "开启隔离看护"}
            </Text>
          </Pressable>

          <Pressable
            testID="yuguang-watch-deliver-brief"
            accessibilityRole="button"
            disabled={busy || !watchState?.auth.enabled || !agentId}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
            }}
            onPress={() =>
              void runOp(async () => {
                const res = await deliverWatchBriefing({
                  agentId,
                  workspaceId: workspaceId || undefined,
                });
                setWatchState(res.state);
                return res.message;
              })
            }
          >
            <Text style={{ color: colors.foreground, fontSize: 12 }}>
              投递「离开后变化」原位卡
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

/** Settings -> Plugins -> 余光 P0 实验 设置页 */
export function AssistantLabSettingsScreen(props: PluginSurfaceProps) {
  useEffect(() => {
    if (props.navigation) {
      watchNavigationBridge.set(props.navigation);
    }
  }, [props.navigation]);
  const fetchState = useRpc(getLabStateRpc);
  const setEnabled = useRpc(setLabEnabledRpc);
  const ingestEvent = useRpc(ingestSyntheticEventRpc);
  const [state, setState] = useState<LabPublicState | null>(null);
  useSubscription(labStateSubscription, {}, (event) => {
    setState(event);
  });
  const [notice, setNotice] = useState("");
  const colors = props.theme.colors;

  useEffect(() => {
    let active = true;
    void fetchState({})
      .then((res) => {
        if (active) setState(res);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [fetchState]);

  return (
    <ScrollView
      style={{
        flex: 1,
        backgroundColor: colors.surface0,
        padding: props.layout.compact ? 14 : 22,
      }}
    >
      <View style={{ gap: 14, maxWidth: 720 }}>
        <Text
          style={{
            color: colors.foreground,
            fontSize: 18,
            fontWeight: "700",
          }}
        >
          余光 P0 实验（paseo-assistant-lab）
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
          独立原生会话主动投递与受控追问验证插件。默认停用，只使用本地虚构合成样本，不依赖 GenUI，不连接任何真实邮箱、GitHub 或公司系统。
        </Text>

        <View
          style={{
            padding: 12,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <StatusLine
            label="当前状态"
            value={state?.enabled ? "已开启" : "已停用（默认）"}
            colors={colors}
          />
          <StatusLine
            label="实验通知"
            value={state?.notificationsEnabled ? "开启" : "关闭"}
            colors={colors}
          />
          <StatusLine
            label="宿主机标识"
            value={state?.hostId ?? "isolated-lab"}
            colors={colors}
          />
          <StatusLine
            label="绑定会话"
            value={
              state?.binding
                ? `${state.binding.agentId}（${state.binding.provider}）`
                : "未绑定（请在隔离测试会话底部点「余光实验」或执行 /yuguang-bind）"
            }
            colors={colors}
          />
          <StatusLine
            label="持久化去重键数量"
            value={String(state?.deliveredKeys.length ?? 0)}
            colors={colors}
          />
          <StatusLine
            label="未确认落盘投递数"
            value={String(state?.unconfirmedDeliveries.length ?? 0)}
            colors={colors}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            style={{
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 8,
              backgroundColor: state?.enabled ? colors.surface2 : colors.accent,
              borderWidth: 1,
              borderColor: colors.border,
            }}
            onPress={() =>
              void setEnabled({ enabled: !state?.enabled }).then((res) => {
                setState(res);
                setNotice(res.enabled ? "已开启余光 P0 实验" : "已停用余光 P0 实验");
              })
            }
          >
            <Text
              style={{
                color: state?.enabled ? colors.foreground : colors.surface0,
                fontSize: 13,
                fontWeight: "600",
              }}
            >
              {state?.enabled ? "停用实验" : "开启实验"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            style={{
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 8,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
            }}
            onPress={() =>
              void ingestEvent({ eventType: "initial_feedback_mismatch" }).then(
                (res) => {
                  setState(res.state);
                  setNotice(`${res.status}: ${res.reason}`);
                },
              )
            }
          >
            <Text style={{ color: colors.foreground, fontSize: 13 }}>
              发送合成事件 v1
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            style={{
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 8,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
            }}
            onPress={() =>
              void ingestEvent({ eventType: "release_v1_9_includes_42" }).then(
                (res) => {
                  setState(res.state);
                  setNotice(`${res.status}: ${res.reason}`);
                },
              )
            }
          >
            <Text style={{ color: colors.foreground, fontSize: 13 }}>
              发送合成事件 v1.9
            </Text>
          </Pressable>
        </View>

        {notice ? (
          <Text style={{ color: colors.accent, fontSize: 13 }}>{notice}</Text>
        ) : null}

        <View
          style={{
            padding: 12,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            gap: 6,
          }}
        >
          <Text
            style={{
              color: colors.foreground,
              fontSize: 13,
              fontWeight: "700",
            }}
          >
            最近审计日志（仅展示脱敏元数据）
          </Text>
          {(state?.recentAudit ?? []).length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              暂无实验记录
            </Text>
          ) : (
            (state?.recentAudit ?? [])
              .slice(-8)
              .reverse()
              .map((entry) => (
                <Text
                  key={entry.id}
                  style={{ color: colors.foregroundMuted, fontSize: 11 }}
                >
                  {`[${entry.kind}] ${entry.detail}`}
                </Text>
              ))
          )}
        </View>
      </View>
    </ScrollView>
  );
}
