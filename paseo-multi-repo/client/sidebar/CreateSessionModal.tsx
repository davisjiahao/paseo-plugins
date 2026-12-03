import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { WorkspaceRef } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { MultiRepoMeta, RepoBinding } from "../../shared/schema";
import type { LastSessionSelection } from "../store/ui-store";
import {
  findConflictingWorkspaceRootTitleRepoAlias, formatProviderModelSelection, resolveDefaultProviderModel,
  type AgentLike, type ProviderModelLike, type ProviderResolveClient, type ProviderSnapshotEntryLike,
} from "./sidebar-model";
import {
  buildSessionSubmitData, filterAvailableProfiles, filterAvailableProviders, pickDefaultModelId,
  resolveInitialModalSelection, type AgentProfileLike, type ModalSessionSelection, type SessionSubmitData,
} from "./create-session-model";

interface WorkspaceTargetInfo {
  readonly id: string; readonly hostId: string; readonly name: string;
  readonly title: string | null; readonly directory: string; readonly ref: WorkspaceRef;
}

// 弹窗创建目标：区分工作区聚合根（Lead）与指定子仓
export type CreateSessionTarget =
  | { readonly kind: "workspace-root"; readonly workspace: WorkspaceTargetInfo; readonly meta: MultiRepoMeta }
  | { readonly kind: "repo"; readonly workspace: WorkspaceTargetInfo; readonly repo: RepoBinding };

export interface CreateSessionSubmitPayload extends SessionSubmitData { readonly target: CreateSessionTarget; }

export interface CreateSessionModalProps {
  readonly open: boolean; readonly onOpenChange: (open: boolean) => void;
  readonly target: CreateSessionTarget | null; readonly client: ProviderResolveClient | null;
  readonly candidateAgents: readonly Pick<AgentLike, "provider" | "model">[];
  readonly lastSelection: LastSessionSelection | null; readonly theme: PluginTheme;
  readonly onConfirm: (payload: CreateSessionSubmitPayload) => Promise<boolean | void>;
}

// 多仓工作区选智能体 / Profile 新建会话弹窗（支持聚合根 Lead 与指定子仓）
export function CreateSessionModal({
  open, onOpenChange, target, client, candidateAgents, lastSelection, theme, onConfirm,
}: CreateSessionModalProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderSnapshotEntryLike[]>([]);
  const [profiles, setProfiles] = useState<AgentProfileLike[]>([]);
  const [selection, setSelection] = useState<ModalSessionSelection | null>(null);
  const [fetchedModels, setFetchedModels] = useState<Readonly<Record<string, readonly ProviderModelLike[]>>>({});
  const [loadingModelsFor, setLoadingModelsFor] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [committed, setCommitted] = useState(false); // 改动原因：MOB001-T02 新增已提交状态锁死创建按钮 UI；业务背景：会话创建落盘后即使后置跳转失败也不允许保留弹窗重提；影响范围：CreateSessionModal canSubmit

  // 轻量序号 + 挂载态守卫：拦截关闭/切目标/卸载后的过期异步回写
  const mountedRef = useRef(true);
  const committedRef = useRef(false); // 改动原因：MOB001-T02 新增同步已提交 Ref 守卫；业务背景：防止提交成功后关闭前同帧连点触发二次创建；影响范围：CreateSessionModal handleConfirm
  const submittingRef = useRef(false); // 改动原因：Standards P1-1 新增同步提交中 Ref 锁；业务背景：阻止同一渲染快照内双击在 React 重渲染前下发两次创建 RPC；影响范围：CreateSessionModal canSubmit/handleConfirm
  const reqSeqRef = useRef({ load: 0, model: 0, submit: 0 });
  const latestRef = useRef({ client, candidateAgents, lastSelection, open, targetKey: "" });
  latestRef.current = { client, candidateAgents, lastSelection, open, targetKey: !target ? "" : target.kind === "repo" ? `repo:${target.workspace.hostId}:${target.workspace.id}:${target.repo.id}` : `root:${target.workspace.hostId}:${target.workspace.id}` };
  const invalidate = useCallback(() => {
    submittingRef.current = false; // 作废在途请求代次时同步释放提交中 Ref 锁，允许切目标或重开后重新提交
    reqSeqRef.current.load += 1; reqSeqRef.current.model += 1; reqSeqRef.current.submit += 1;
  }, []);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; invalidate(); }; }, [invalidate]);

  const targetKey = !target ? "" : target.kind === "repo"
    ? `repo:${target.workspace.hostId}:${target.workspace.id}:${target.repo.id}` : `root:${target.workspace.hostId}:${target.workspace.id}`;
  const targetCwd = !target ? "" : target.kind === "repo" ? target.repo.worktreePath : target.workspace.directory;

  // 快照无模型时按需拉取 listModels，用 reqSeqRef + mountedRef 防竞态
  const fetchModelsIfNeeded = useCallback(async (providerId: string, cwd: string, entry?: ProviderSnapshotEntryLike) => {
    const activeClient = latestRef.current.client;
    if (!activeClient?.providers.listModels || entry?.models?.length) return;
    const seq = ++reqSeqRef.current.model;
    setLoadingModelsFor(providerId);
    try {
      const listed = await activeClient.providers.listModels(providerId, { cwd });
      if (!mountedRef.current || reqSeqRef.current.model !== seq) return;
      if (listed && !listed.error && listed.models?.length) {
        const models = listed.models;
        setFetchedModels((prev) => ({ ...prev, [providerId]: models }));
        setSelection((prev) => (!prev || prev.provider !== providerId || prev.model.trim() ? prev : { ...prev, model: pickDefaultModelId(entry, undefined, models) || prev.model }));
      }
    } catch { /* 静默兜底 */ } finally {
      if (mountedRef.current && reqSeqRef.current.model === seq) setLoadingModelsFor(null);
    }
  }, []);

  // 打开或切换目标时并发拉取 Providers / Profiles 并解析默认预选
  useEffect(() => {
    invalidate(); // 作废上一目标的异步请求并释放 submittingRef
    if (open && targetKey) {
      committedRef.current = false; // 仅在弹窗以有效目标打开/切目标时重置已提交锁，防止关闭弹窗时意外解锁旧渲染按钮回调
      setCommitted(false);
    }
    setError(null); setTitle(""); setSubmitting(false); setLoadingModelsFor(null); // 改动原因：MOB001-T02/Standards P1-1 重置弹窗交互状态；业务背景：保证新目标可正常创建，旧已提交目标不可重复提交；影响范围：CreateSessionModal useEffect
    if (!open || !targetKey) { setLoading(false); return; }
    const activeClient = latestRef.current.client;
    if (!activeClient) { setError("当前宿主客户端未就绪，请稍后重试。"); setProviders([]); setProfiles([]); setSelection(null); return; }
    const seq = ++reqSeqRef.current.load;
    setLoading(true); setFetchedModels({});
    void (async () => {
      try {
        const [snapshot, availability, daemonConfig] = await Promise.all([
          activeClient.providers.snapshot({ cwd: targetCwd }).catch(() => null),
          activeClient.providers.listAvailable?.().catch(() => null) ?? Promise.resolve(null),
          activeClient.config?.get?.().catch(() => null) ?? Promise.resolve(null),
        ]);
        if (!mountedRef.current || reqSeqRef.current.load !== seq) return;
        let rawEntries = snapshot?.entries ?? [];
        let nextProviders = filterAvailableProviders(rawEntries, availability?.providers ?? null);
        const hasLoading = rawEntries.some((e) => e.enabled !== false && e.status === "loading");
        const hasModel = nextProviders.some((e) => (e.models?.length ?? 0) > 0 || Boolean(e.defaultModel?.trim()));
        if (hasLoading && !hasModel && typeof activeClient.providers.waitForReady === "function") {
          const ready = await activeClient.providers.waitForReady({ cwd: targetCwd, timeoutMs: 8_000 }).catch(() => null);
          if (!mountedRef.current || reqSeqRef.current.load !== seq) return;
          if (ready?.entries?.length) { rawEntries = ready.entries; nextProviders = filterAvailableProviders(rawEntries, null); }
        }
        const nextProfiles = filterAvailableProfiles(daemonConfig?.config?.agentProfiles, nextProviders);
        let preferredProviderModel: string | null = null;
        if (nextProfiles.length === 0 && nextProviders.length > 0) {
          preferredProviderModel = await resolveDefaultProviderModel(activeClient, targetCwd, latestRef.current.candidateAgents).catch(() => null);
          if (!mountedRef.current || reqSeqRef.current.load !== seq) return;
        }
        const initial = resolveInitialModalSelection({
          lastSelection: latestRef.current.lastSelection, availableProfiles: nextProfiles,
          availableProviders: nextProviders, candidateAgents: latestRef.current.candidateAgents, preferredProviderModel,
        });
        setProviders(nextProviders); setProfiles(nextProfiles); setSelection(initial); setLoading(false);
        const initEntry = initial ? nextProviders.find((p) => p.provider === initial.provider) : undefined;
        if (initEntry && !initEntry.models?.length) void fetchModelsIfNeeded(initEntry.provider, targetCwd, initEntry);
      } catch (err) {
        if (!mountedRef.current || reqSeqRef.current.load !== seq) return;
        setError(`加载可用智能体失败：${err instanceof Error ? err.message : String(err)}`); setLoading(false);
      }
    })();
  }, [fetchModelsIfNeeded, invalidate, open, targetCwd, targetKey]);

  const providerMap = new Map(providers.map((e) => [e.provider, e]));
  const rawModels = selection?.kind === "custom" ? (fetchedModels[selection.provider]?.length ? fetchedModels[selection.provider]! : (providerMap.get(selection.provider)?.models ?? [])) : [];
  const selectableModels = rawModels.filter((m) => m.isSelectable !== false);
  const activeModels = selectableModels.length > 0 ? selectableModels : rawModels;
  const submitData = buildSessionSubmitData({ selection, profiles, providers, fetchedModels, title });

  // 聚合根模式下校验标题前缀，避免与已知子仓 alias 冲突导致会话误落子仓
  const conflictingAlias = target?.kind === "workspace-root" ? findConflictingWorkspaceRootTitleRepoAlias(title, target.meta.repos) : null;
  const titleError = conflictingAlias ? `标题前缀 [${conflictingAlias}] 会归入子仓「${conflictingAlias}」，请修改标题后再创建。` : null;
  const canSubmit = Boolean(target && !loading && !submitting && !submittingRef.current && !committed && !committedRef.current && submitData && !titleError); // 改动原因：MOB001-T02/Standards P1-1 提交中及提交成功后同步锁死按钮；业务背景：避免同渲染双击与后置导航失败时重复创建；影响范围：CreateSessionModal canSubmit

  const handleOpenChange = (nextOpen: boolean) => { if (!nextOpen) invalidate(); onOpenChange(nextOpen); };
  const handleConfirm = async () => {
    // 同步校验提交中/已提交/当前打开目标归属，阻断同渲染双击与关闭后的陈旧按钮回调
    if (!canSubmit || !target || !submitData || submittingRef.current || committedRef.current || !latestRef.current.open || latestRef.current.targetKey !== targetKey) return;
    submittingRef.current = true; // 先于 await 同步占锁，防止同帧连续点击穿透到二次 RPC
    const seq = ++reqSeqRef.current.submit;
    setSubmitting(true); setError(null);
    try {
      const isCommitted = await onConfirm({ target, ...submitData }); // 改动原因：MOB001-T02 接收提交落盘结果；业务背景：区分创建落盘成功与过期/取消；影响范围：CreateSessionModal handleConfirm
      if (!mountedRef.current || reqSeqRef.current.submit !== seq) {
        if (reqSeqRef.current.submit === seq) submittingRef.current = false; // 卸载或过期时仅当匹配本代次才释放锁，防止误解新请求锁
        return;
      }
      if (isCommitted !== false) { // 改动原因：MOB001-T02 创建落盘成功即锁定已提交态并关闭弹窗；业务背景：即使后置 openAgent 抛错也不保留表单供重提；影响范围：CreateSessionModal handleConfirm
        committedRef.current = true; // 同步锁定已提交标志阻断同帧重提
        submittingRef.current = false; // 已移交 committedRef 锁定，清理提交中 Ref
        setCommitted(true); // 同步禁用 UI 创建按钮
        setSubmitting(false); // 结束提交中态
        handleOpenChange(false); // 立即关闭新建会话弹窗
        return; // 结束已提交分支
      } // 结束落盘锁定
      submittingRef.current = false; // 匹配当前 seq 且未落盘（如过期作废）时释放提交中锁
      setSubmitting(false); // 未落盘仅恢复提交按钮
    } catch (err) {
      if (!mountedRef.current || reqSeqRef.current.submit !== seq) {
        if (reqSeqRef.current.submit === seq) submittingRef.current = false;
        return;
      }
      submittingRef.current = false; // 创建 RPC 失败时释放同步锁，允许用户修改后立即重试
      setError(`创建失败：${err instanceof Error ? err.message : String(err)}`); setSubmitting(false);
    }
  };

  const modalTitle = !target ? "新建会话" : target.kind === "repo"
    ? `在子仓 ${target.repo.alias} 新建会话` : `在 ${target.workspace.title?.trim() || target.meta.slug || target.workspace.name} 聚合根新建会话`;
  const targetHint = !target ? "" : target.kind === "repo"
    ? `归属子仓「${target.repo.alias}」分组（实际 cwd 由宿主工作区决定）。` : "归属工作区聚合根（Lead），用于跨仓统筹与派发，不绑定单个子仓。";
  const c = theme.colors;

  return (
    <Modal open={open} onOpenChange={handleOpenChange} title={modalTitle}
      icon={<Icon name={target?.kind === "repo" ? "FolderGit2" : "Layers"} size={16} color={c.foreground} />}>
      <Modal.Content>
        <View style={styles.stack} accessibilityLabel={modalTitle}>
          {targetHint ? <Text style={[styles.hint, { color: c.foregroundMuted }]}>{targetHint}</Text> : null}
          {loading ? <Text style={[styles.hint, { color: c.foregroundMuted }]}>正在加载可用预设与智能体...</Text> : null}
          {!loading && providers.length === 0 && !error ? <Text style={[styles.err, { color: c.statusDanger }]}>未找到可用智能体，请先在 Paseo 设置中启用 Provider。</Text> : null}

          {!loading && profiles.length > 0 ? (
            <View style={styles.section}>
              <Text style={[styles.label, { color: c.foreground }]}>预设 Profile</Text>
              <ScrollView style={styles.profileScroll} contentContainerStyle={styles.list} nestedScrollEnabled>
                {profiles.map((p) => {
                  const active = selection?.kind === "profile" && selection.profileId === p.id;
                  return (
                    <Pressable key={p.id} accessibilityRole="button" accessibilityLabel={`预设 Profile ${p.name}`} accessibilityState={{ selected: active }}
                      onPress={() => {
                        setError(null); const entry = providerMap.get(p.provider), extra = fetchedModels[p.provider];
                        setSelection({ kind: "profile", profileId: p.id, provider: p.provider, model: pickDefaultModelId(entry, p.model, extra) });
                        if (!p.model?.trim() && !entry?.models?.length && !extra) void fetchModelsIfNeeded(p.provider, targetCwd, entry);
                      }}
                      style={[styles.row, { borderColor: active ? c.accent : c.border, backgroundColor: active ? c.surface2 : c.surface1 }]}>
                      <Icon name={active ? "CheckCircle2" : "Circle"} size={14} color={active ? c.accent : c.foregroundMuted} />
                      <View style={styles.flex1}>
                        <Text numberOfLines={1} style={[styles.name, { color: c.foreground }]}>{p.name}</Text>
                        <Text numberOfLines={1} style={[styles.sub, { color: c.foregroundMuted }]}>{p.model ? formatProviderModelSelection(p.provider, p.model) : p.provider}</Text>
                      </View>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}

          {!loading && providers.length > 0 ? (
            <View style={styles.section}>
              <Text style={[styles.label, { color: c.foreground }]}>自定义智能体</Text>
              <View style={styles.wrap}>
                {providers.map((entry) => {
                  const active = selection?.kind === "custom" && selection.provider === entry.provider;
                  return (
                    <Pressable key={entry.provider} accessibilityRole="button" accessibilityLabel={`自定义智能体 ${entry.provider}`} accessibilityState={{ selected: active }}
                      onPress={() => {
                        setError(null); const extra = fetchedModels[entry.provider];
                        setSelection({ kind: "custom", provider: entry.provider, model: pickDefaultModelId(entry, undefined, extra) });
                        if (!entry.models?.length && !extra) void fetchModelsIfNeeded(entry.provider, targetCwd, entry);
                      }}
                      style={[styles.chip, { borderColor: active ? c.accent : c.border, backgroundColor: active ? c.accent : c.surface1 }]}>
                      <Text numberOfLines={1} style={[styles.chipText, { color: active ? c.accentForeground : c.foreground }]}>{entry.provider}</Text>
                    </Pressable>
                  );
                })}
              </View>
              {selection?.kind === "custom" ? (
                <View style={[styles.modelBox, { borderColor: c.border, backgroundColor: c.surface1 }]}>
                  {loadingModelsFor === selection.provider ? <Text style={[styles.hint, { color: c.foregroundMuted }]}>正在加载 {selection.provider} 模型...</Text> : activeModels.length > 0 ? (
                    <ScrollView style={styles.modelScroll} contentContainerStyle={styles.wrap} nestedScrollEnabled>
                      {activeModels.map((m) => {
                        const active = selection.model === m.id;
                        return (
                          <Pressable key={m.id} accessibilityRole="button" accessibilityLabel={`选择模型 ${m.id}`} accessibilityState={{ selected: active }}
                            onPress={() => { setError(null); setSelection({ kind: "custom", provider: selection.provider, model: m.id }); }}
                            style={[styles.mChip, { borderColor: active ? c.accent : c.border, backgroundColor: active ? c.surface2 : c.surface0 }]}>
                            <Text numberOfLines={1} style={[styles.sub, { color: active ? c.accent : c.foreground }]}>{m.id}{m.isDefault ? " (默认)" : ""}</Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>
                  ) : submitData ? <Text style={[styles.hint, { color: c.foregroundMuted }]}>将使用默认模型：{submitData.providerModel}</Text>
                    : <Text style={[styles.err, { color: c.statusDanger }]}>当前智能体暂无可用模型，请切换其他智能体。</Text>}
                </View>
              ) : null}
            </View>
          ) : null}

          <View style={styles.section}>
            <Text style={[styles.label, { color: c.foreground }]}>会话标题（可选）</Text>
            <TextInput value={title} onChangeText={setTitle} accessibilityLabel="会话标题" placeholderTextColor={c.foregroundMuted}
              placeholder={target?.kind === "repo" ? `留空默认为 [${target.repo.alias}] 会话` : "留空由宿主默认命名（不添加子仓前缀）"}
              style={[styles.input, { borderColor: titleError ? c.statusDanger : c.border, backgroundColor: c.surface0, color: c.foreground }]} />
            {titleError ? <Text style={[styles.err, { color: c.statusDanger }]}>{titleError}</Text> : null}
          </View>
          {error ? <Text style={[styles.err, { color: c.statusDanger }]}>{error}</Text> : null}

          <View style={styles.footer}>
            <Pressable accessibilityRole="button" accessibilityLabel="取消新建会话" disabled={submitting} onPress={() => handleOpenChange(false)}
              style={[styles.btn, { borderColor: c.border, backgroundColor: c.surface1 }]}>
              <Text style={[styles.btnText, { color: c.foreground }]}>取消</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="创建会话" accessibilityState={{ disabled: !canSubmit }} disabled={!canSubmit}
              onPress={() => void handleConfirm()}
              style={[styles.btn, { borderColor: canSubmit ? c.accent : c.border, backgroundColor: canSubmit ? c.accent : c.surface2 }]}>
              <Text style={[styles.btnText, { color: canSubmit ? c.accentForeground : c.foregroundMuted }]}>{submitting ? "创建中..." : "创建会话"}</Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 10 }, section: { gap: 6 }, list: { gap: 6 }, flex1: { flex: 1, minWidth: 0 }, wrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  label: { fontSize: 13, fontWeight: "600" }, hint: { fontSize: 12, lineHeight: 16 }, err: { fontSize: 12, lineHeight: 16 },
  name: { fontSize: 13, fontWeight: "600" }, sub: { fontSize: 11 }, profileScroll: { maxHeight: 168 }, modelScroll: { maxHeight: 92 },
  row: { flexDirection: "row", alignItems: "center", gap: 8, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7 },
  chip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5 }, chipText: { fontSize: 12, fontWeight: "600" },
  modelBox: { borderWidth: 1, borderRadius: 8, padding: 8 }, mChip: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4 },
  input: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 7, fontSize: 13 },
  footer: { flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingTop: 4 },
  btn: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 14, paddingVertical: 8 }, btnText: { fontSize: 13, fontWeight: "600" },
});
