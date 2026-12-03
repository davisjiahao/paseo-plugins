import { useComposers, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  formatLedgerByteSize,
  providerSwitchLedgerDataSchema,
  type ConstraintLedgerSnapshot,
} from "../shared/constraint-ledger";
import {
  createCardLedgerMonitor,
  fetchLatestConstraintLedger,
  isConstraintAttachmentPresent,
  toggleProviderSwitchCardAttachment,
  type CardLedgerMonitor,
} from "./early-constraints-controller";
import { getTimelineNoticeMetrics } from "./layout-metrics";
import type { ComposerLike, L2ClientContextLike } from "./l2-types";

export function ProviderSwitchLedgerCard(
  props: PluginTimelineItemProps<unknown> & {
    client: L2ClientContextLike;
    onAttachmentSync?: (agentId: string, attached: boolean, snapshotBytes?: number) => void;
    onTruncatedSwitchSeen?: (agentId: string) => void;
    retryDelaysMs?: readonly number[];
  },
) {
  const toast = useToast();
  const parsed = providerSwitchLedgerDataSchema.safeParse(props.item.data);
  const composers = useComposers({ agentId: props.agentId });
  const composer = (composers[0] as ComposerLike | undefined) ?? null;
  const [snapshot, setSnapshot] = useState<ConstraintLedgerSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const monitorRef = useRef<CardLedgerMonitor | null>(null);
  const mountedRef = useRef(true);
  const actionGenRef = useRef(0);

  const colors = props.theme.colors;
  const metrics = useMemo(() => getTimelineNoticeMetrics(props.layout.compact), [props.layout.compact]);
  const hitSlop = metrics.linkButtonHitSlop > 0 ? metrics.linkButtonHitSlop : undefined;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    props.onTruncatedSwitchSeen?.(props.agentId);
  }, [props.agentId, props.onTruncatedSwitchSeen]);

  useEffect(() => {
    const monitor = createCardLedgerMonitor({
      client: props.client,
      agentId: props.agentId,
      ...(props.retryDelaysMs !== undefined ? { retryDelaysMs: props.retryDelaysMs } : {}),
      onSnapshot: (res) => {
        if (mountedRef.current) setSnapshot(res);
      },
      onLoadingChange: (nextLoading) => {
        if (mountedRef.current) setLoading(nextLoading);
      },
    });
    monitorRef.current = monitor;
    void monitor.start();
    return () => {
      actionGenRef.current += 1;
      monitor.dispose();
      if (monitorRef.current === monitor) {
        monitorRef.current = null;
      }
    };
  }, [props.agentId, props.client, props.retryDelaysMs]);

  const attached = composer ? isConstraintAttachmentPresent(composer, props.agentId) : false;

  useEffect(() => {
    props.onAttachmentSync?.(props.agentId, attached, snapshot?.bytes);
  }, [props.agentId, attached, snapshot?.bytes, props.onAttachmentSync]);

  const styles = useMemo(
    () => ({
      container: {
        borderLeftWidth: 2,
        borderLeftColor: colors.statusWarning,
        paddingLeft: 12,
        paddingVertical: 6,
        marginVertical: 4,
        gap: 6,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      title: {
        color: colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      meta: {
        color: colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      actions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginTop: 2,
      },
      button: {
        ...(metrics.linkButtonMinHeight === undefined ? {} : { minHeight: metrics.linkButtonMinHeight }),
        justifyContent: "center" as const,
        alignItems: "center" as const,
        paddingVertical: metrics.linkButtonPaddingVertical,
        paddingHorizontal: metrics.linkButtonPaddingHorizontal,
        borderRadius: 6,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: attached ? colors.accent : colors.border,
      },
      buttonText: {
        color: colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
      },
    }),
    [colors, metrics, attached],
  );

  if (!parsed.success) return null;
  const data = parsed.data;
  const fromLabel = data.fromModel ? `${data.fromProvider}/${data.fromModel}` : data.fromProvider;
  const toLabel = data.toModel ? `${data.toProvider}/${data.toModel}` : data.toProvider;

  async function handleRefresh(): Promise<void> {
    if (busy || !mountedRef.current) return;
    const gen = actionGenRef.current;
    const isCancelled = () => !mountedRef.current || actionGenRef.current !== gen;
    setBusy(true);
    try {
      const latest = monitorRef.current
        ? await monitorRef.current.refreshNow()
        : await fetchLatestConstraintLedger(props.client, props.agentId);
      if (isCancelled()) return;
      if (latest) setSnapshot(latest);
      if (!latest || !latest.exists || !latest.summary.trim()) {
        props.onAttachmentSync?.(props.agentId, attached, 0);
        toast.show("暂无早期约束", { variant: "info" });
      } else {
        toast.show("已读取早期约束账本", { variant: "success" });
      }
    } catch {
      if (isCancelled()) return;
      toast.error("读取早期约束账本失败");
    } finally {
      if (!isCancelled()) {
        setBusy(false);
      }
    }
  }

  async function handleToggle(): Promise<void> {
    if (!composer || busy || !mountedRef.current) return;
    const gen = actionGenRef.current;
    const isCancelled = () => !mountedRef.current || actionGenRef.current !== gen;
    setBusy(true);
    try {
      const result = await toggleProviderSwitchCardAttachment({
        client: props.client,
        composer,
        agentId: props.agentId,
        cachedSnapshot: snapshot,
        isCancelled,
      });
      if (isCancelled() || result.cancelled) return;
      if (result.snapshot) {
        setSnapshot(result.snapshot);
      }
      if (result.emptyReason) {
        props.onAttachmentSync?.(props.agentId, false, 0);
        toast.show("暂无早期约束", { variant: "info" });
        return;
      }
      props.onAttachmentSync?.(props.agentId, result.attached, result.snapshot?.bytes ?? snapshot?.bytes);
      toast.show(result.attached ? "已附带早期约束附件" : "已移除早期约束附件", { variant: "success" });
    } catch {
      if (isCancelled()) return;
      toast.error("操作早期约束附件失败");
    } finally {
      if (!isCancelled()) {
        setBusy(false);
      }
    }
  }

  const hasValidSnapshot = Boolean(snapshot?.exists && snapshot.summary.trim().length > 0);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Icon name="ArrowRightLeft" size={14} color={colors.statusWarning} />
        <Text style={styles.title}>{`已切换模型/供应商: ${fromLabel} → ${toLabel}`}</Text>
      </View>
      <Text style={styles.meta}>
        {`切换上下文已裁剪（保留 ${data.context.includedItems} 项 · ${data.context.charCount}/${data.context.budgetChars} 字符）`}
      </Text>
      {data.context.omittedReasons && data.context.omittedReasons.length > 0 ? (
        <Text style={styles.meta}>{`裁剪原因: ${data.context.omittedReasons.join(", ")}`}</Text>
      ) : null}
      {loading ? (
        <Text style={styles.meta}>正在读取早期约束账本…</Text>
      ) : hasValidSnapshot || attached ? (
        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={attached ? "移除约束附件" : "附带早期约束"}
            hitSlop={hitSlop}
            disabled={!composer || busy}
            style={styles.button}
            onPress={() => void handleToggle()}
          >
            <Text style={styles.buttonText}>
              {attached
                ? "移除约束附件"
                : `附带早期约束 (${formatLedgerByteSize(snapshot?.bytes ?? 0)})`}
            </Text>
          </Pressable>
        </View>
      ) : (
        <View>
          <Text style={styles.meta}>暂无早期约束账本</Text>
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新早期约束"
              hitSlop={hitSlop}
              disabled={busy}
              style={styles.button}
              onPress={() => void handleRefresh()}
            >
              <Text style={styles.buttonText}>刷新早期约束</Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}
