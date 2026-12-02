import { useCallback, useEffect, useState } from "react"; // 引入 React 状态与回调钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 核心组件（无 DOM lib）
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主 UI 控件与图标
import { hooksListRpc, hooksTogglePaseoRuleRpc, hooksUpdateCliGroupRpc } from "../../../shared/rpc"; // 引入 T0 冻结 Hooks RPC 契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 T0 冻结 Tab 组件统一属性类型
import { RetirementPanel } from "./RetirementPanel"; // 引入 Magpie 退场清单面板

// 改动原因：实现 M4 HooksTab 主视图（双层 Hooks 展示、herdr/external-unknown 锁徽标 pcc-hook-lock-badge-<id> 与禁用 Edit/Delete、用户组写前快照编辑、Paseo 生命周期规则启停与脱敏环状日志、内嵌 Magpie 退场面板）；业务背景：满足 Ticket 05 与 TC-023/024/025 UI 契约；影响范围：client/tabs/hooks/

interface CliHookGroupItem { // CLI 本地 Hook 分组展示结构
  groupId: string;
  targetId: "agy" | "codex" | "claude" | "pi" | "opencode";
  filePath: string;
  owner: "user" | "herdr" | "external-unknown";
  locked: boolean;
  reason?: string;
  entries: Array<Record<string, unknown>>;
}

interface PaseoRuleItem { // Paseo 生命周期规则展示结构
  ruleId: string;
  event: string;
  enabled: boolean;
  description: string;
}

interface PaseoLogItem { // Paseo 生命周期脱敏执行日志条目
  ts: string;
  ruleId: string;
  event: string;
  durationMs: number;
  status: "ok" | "error";
  detail?: string;
}

export function HooksTab({ theme, runtimeStatus, onRefreshRuntime, registerRefresh }: ClientTabProps) { // Hooks & Magpie Retirement Tab 主组件（接入统一刷新注册回调）
  const toast = useToast(); // 宿主提示吐司
  const fetchHooksList = useRpc(hooksListRpc); // 绑定 pcc.hooks.list 只读拉取 RPC
  const updateCliGroup = useRpc(hooksUpdateCliGroupRpc); // 绑定 pcc.hooks.update_cli_group 受控编辑 RPC
  const togglePaseoRule = useRpc(hooksTogglePaseoRuleRpc); // 绑定 pcc.hooks.toggle_paseo_rule 启停 RPC

  const [cliGroups, setCliGroups] = useState<CliHookGroupItem[]>([]); // 5 CLI 本地 Hooks 分组列表
  const [paseoRules, setPaseoRules] = useState<PaseoRuleItem[]>([]); // Paseo 生命周期规则列表
  const [recentLogs, setRecentLogs] = useState<PaseoLogItem[]>([]); // Paseo 环状脱敏日志
  const [loading, setLoading] = useState(false); // 刷新中状态
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null); // 当前处于编辑态的用户组 ID
  const [draftJson, setDraftJson] = useState(""); // 用户组编辑草稿 JSON 文本
  const [savingGroup, setSavingGroup] = useState(false); // 保存中防连点锁
  const [editError, setEditError] = useState<string | null>(null); // 表单校验或后端拒绝文案
  const [retirementRefreshToken, setRetirementRefreshToken] = useState(0); // 联动退场面板刷新序号

  const loadHooks = useCallback(async () => { // 只读刷新双层 Hooks 与日志（0 写盘）
    setLoading(true);
    try {
      const res = await fetchHooksList({});
      setCliGroups(res.cliGroups);
      setPaseoRules(res.paseoRules);
      setRecentLogs(res.recentLogs);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载 Hooks 列表失败");
    } finally {
      setLoading(false);
    }
  }, [fetchHooksList, toast]);

  useEffect(() => { // 首次进入 Hooks Tab 时只读拉取双层 Hooks 状态
    void loadHooks();
  }, [loadHooks]);

  useEffect(() => { // 向壳层统一刷新按钮注册 Hooks 只读加载器
    return registerRefresh?.(loadHooks);
  }, [loadHooks, registerRefresh]);

  const handleStartEdit = useCallback((group: CliHookGroupItem) => { // 打开非锁定用户组的编辑面板（锁定组绝不响应）
    if (group.locked) return; // UI 层第一道硬锁守卫
    setEditingGroupId(group.groupId);
    setDraftJson(JSON.stringify(group.entries, null, 2));
    setEditError(null);
  }, []);

  const handleSaveUserGroup = useCallback( // 保存用户组（后端强制先拍 Takeover Snapshot 并保真保留受保护条目）
    async (group: CliHookGroupItem) => {
      if (group.locked) return; // 二次前端守卫
      let parsed: unknown;
      try {
        parsed = JSON.parse(draftJson);
      } catch (err) {
        setEditError(`JSON 格式错误: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (!Array.isArray(parsed) || parsed.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
        setEditError("条目必须为 JSON 对象数组");
        return;
      }

      setSavingGroup(true);
      setEditError(null);
      try {
        const res = await updateCliGroup({
          groupId: group.groupId,
          targetId: group.targetId,
          entries: parsed as Array<Record<string, unknown>>,
        });
        if (res.ok) {
          toast.show(`已保存用户组 ${group.groupId}（写前快照 ${res.snapshotId}）`, { variant: "success" });
          setEditingGroupId(null);
          await loadHooks();
          setRetirementRefreshToken((n) => n + 1); // 同步刷新退场状态
          onRefreshRuntime();
        } else {
          setEditError(`[${res.code}] ${res.message}`);
          toast.error(res.message);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存用户组失败";
        setEditError(msg);
        toast.error(msg);
      } finally {
        setSavingGroup(false);
      }
    },
    [draftJson, loadHooks, onRefreshRuntime, toast, updateCliGroup],
  );

  const handleDeleteUserGroup = useCallback( // 清空非锁定用户组条目（后端自动拍 Takeover Snapshot 并保真保留受保护组）
    async (group: CliHookGroupItem) => {
      if (group.locked) return; // 前端硬锁守卫
      setSavingGroup(true);
      setEditError(null);
      try {
        const res = await updateCliGroup({
          groupId: group.groupId,
          targetId: group.targetId,
          entries: [],
        });
        if (res.ok) {
          toast.show(`已清空用户组 ${group.groupId}（快照 ${res.snapshotId}）`, { variant: "success" });
          if (editingGroupId === group.groupId) setEditingGroupId(null);
          await loadHooks();
          setRetirementRefreshToken((n) => n + 1);
          onRefreshRuntime();
        } else {
          toast.error(res.message);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "清空用户组失败");
      } finally {
        setSavingGroup(false);
      }
    },
    [editingGroupId, loadHooks, onRefreshRuntime, toast, updateCliGroup],
  );

  const handleTogglePaseoRule = useCallback( // 切换 Paseo 生命周期规则启停状态
    async (rule: PaseoRuleItem) => {
      try {
        const nextEnabled = !rule.enabled;
        const res = await togglePaseoRule({ ruleId: rule.ruleId, enabled: nextEnabled });
        if (res.ok) {
          toast.show(`${rule.ruleId} 已${res.enabled ? "启用" : "停用"}`, { variant: "info" });
          await loadHooks();
        } else {
          toast.error(res.message);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换 Paseo 规则失败");
      }
    },
    [loadHooks, toast, togglePaseoRule],
  );

  return (
    <View testID="pcc-tab-panel-hooks" style={styles.root}>
      {/* ==================== 1. CLI 本地 Hooks 层（含 herdr & external-unknown 硬锁） ==================== */}
      <View
        style={[
          styles.sectionCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.titleGroup}>
            <Icon name="Webhook" size={18} color={theme.colors.accent} />
            <View>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                CLI 本地 Hooks（herdr 与未知外部组默认硬只读锁定）
              </Text>
              <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
                编辑用户组前自动拍摄 Takeover Snapshot，受保护条目与 Pi 独立扩展文件 100% 原样保留
              </Text>
            </View>
          </View>

          <Pressable
            testID="pcc-hooks-refresh-btn"
            accessibilityRole="button"
            disabled={loading}
            onPress={() => {
              void loadHooks();
              setRetirementRefreshToken((n) => n + 1);
            }}
            style={[
              styles.button,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
            ]}
          >
            <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
            <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
              {loading ? "扫描中..." : "刷新 Hooks"}
            </Text>
          </Pressable>
        </View>

        {cliGroups.length === 0 ? (
          <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
            当前沙箱或本机 5 CLI 路径下未发现本地 Hooks 配置。
          </Text>
        ) : (
          cliGroups.map((group) => {
            const isEditing = editingGroupId === group.groupId && !group.locked;
            return (
              <View
                key={group.groupId}
                testID={`pcc-hook-group-${group.groupId}`}
                style={[
                  styles.groupCard,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <View style={styles.headerRow}>
                  <View style={styles.titleGroup}>
                    <Text style={[styles.groupTitle, { color: theme.colors.foreground }]}>
                      {group.groupId}
                    </Text>
                    <View
                      style={[
                        styles.badge,
                        {
                          borderColor:
                            group.owner === "herdr"
                              ? theme.colors.statusDanger
                              : group.owner === "external-unknown"
                                ? theme.colors.statusWarning
                                : theme.colors.statusSuccess,
                          backgroundColor: theme.colors.surface2,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.badgeText,
                          {
                            color:
                              group.owner === "herdr"
                                ? theme.colors.statusDanger
                                : group.owner === "external-unknown"
                                  ? theme.colors.statusWarning
                                  : theme.colors.statusSuccess,
                          },
                        ]}
                      >
                        {group.owner}
                      </Text>
                    </View>

                    {group.locked && (
                      <View
                        testID={`pcc-hook-lock-badge-${group.groupId}`}
                        style={[
                          styles.badge,
                          styles.lockBadge,
                          { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Icon name="Lock" size={11} color={theme.colors.statusDanger} />
                        <Text style={[styles.badgeText, { color: theme.colors.statusDanger }]}>
                          只读硬锁
                        </Text>
                      </View>
                    )}
                  </View>

                  <View style={styles.actionRow}>
                    <Pressable
                      testID={`pcc-hook-edit-btn-${group.groupId}`}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: group.locked }}
                      disabled={group.locked}
                      onPress={() => handleStartEdit(group)}
                      style={[
                        styles.button,
                        {
                          borderColor: group.locked ? theme.colors.border : theme.colors.accent,
                          backgroundColor: theme.colors.surface2,
                          opacity: group.locked ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Icon name="Edit" size={13} color={group.locked ? theme.colors.foregroundMuted : theme.colors.accent} />
                      <Text
                        style={[
                          styles.buttonText,
                          { color: group.locked ? theme.colors.foregroundMuted : theme.colors.accent },
                        ]}
                      >
                        编辑
                      </Text>
                    </Pressable>

                    <Pressable
                      testID={`pcc-hook-delete-btn-${group.groupId}`}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: group.locked || savingGroup }}
                      disabled={group.locked || savingGroup}
                      onPress={() => {
                        void handleDeleteUserGroup(group);
                      }}
                      style={[
                        styles.button,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface2,
                          opacity: group.locked ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Icon name="Trash2" size={13} color={group.locked ? theme.colors.foregroundMuted : theme.colors.statusDanger} />
                      <Text
                        style={[
                          styles.buttonText,
                          { color: group.locked ? theme.colors.foregroundMuted : theme.colors.statusDanger },
                        ]}
                      >
                        删除
                      </Text>
                    </Pressable>
                  </View>
                </View>

                <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
                  文件：{group.filePath} · 条目数：{group.entries.length}
                </Text>
                {group.reason && (
                  <Text style={[styles.subText, { color: group.locked ? theme.colors.statusWarning : theme.colors.foregroundMuted }]}>
                    {group.reason}
                  </Text>
                )}

                {isEditing && (
                  <View style={styles.editorBox}>
                    <TextInput
                      testID={`pcc-hook-editor-${group.groupId}`}
                      multiline
                      value={draftJson}
                      onChangeText={setDraftJson}
                      style={[
                        styles.codeInput,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                          color: theme.colors.foreground,
                        },
                      ]}
                    />
                    {editError && (
                      <Text style={[styles.subText, { color: theme.colors.statusDanger }]}>{editError}</Text>
                    )}
                    <View style={styles.actionRow}>
                      <Pressable
                        testID={`pcc-hook-save-btn-${group.groupId}`}
                        accessibilityRole="button"
                        disabled={savingGroup}
                        onPress={() => {
                          void handleSaveUserGroup(group);
                        }}
                        style={[
                          styles.button,
                          { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Text style={[styles.buttonText, { color: theme.colors.accent }]}>
                          {savingGroup ? "保存中..." : "保存并自动拍快照"}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => {
                          setEditingGroupId(null);
                          setEditError(null);
                        }}
                        style={[
                          styles.button,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>取消</Text>
                      </Pressable>
                    </View>
                  </View>
                )}
              </View>
            );
          })
        )}
      </View>

      {/* ==================== 2. Paseo 生命周期 Hooks 层（可启停规则 + 脱敏环状日志） ==================== */}
      <View
        style={[
          styles.sectionCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.titleGroup}>
          <Icon name="Zap" size={18} color={theme.colors.accent} />
          <View>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              Paseo 生命周期规则（server.addHook 探针与脱敏日志）
            </Text>
            <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
              关闭时彻底注销 addHook 零执行，开启时按事件单次触发并输出 Redactor 脱敏环状日志
            </Text>
          </View>
        </View>

        {paseoRules.map((rule) => (
          <View
            key={rule.ruleId}
            testID={`pcc-paseo-rule-${rule.ruleId}`}
            style={[
              styles.groupCard,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <View style={styles.headerRow}>
              <View style={{ flexShrink: 1, gap: 2 }}>
                <Text style={[styles.groupTitle, { color: theme.colors.foreground }]}>
                  {rule.ruleId} ({rule.event})
                </Text>
                <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>{rule.description}</Text>
              </View>

              <Pressable
                testID={`pcc-paseo-rule-toggle-${rule.ruleId}`}
                accessibilityRole="switch"
                accessibilityState={{ checked: rule.enabled }}
                onPress={() => {
                  void handleTogglePaseoRule(rule);
                }}
                style={[
                  styles.button,
                  {
                    borderColor: rule.enabled ? theme.colors.statusSuccess : theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.buttonText,
                    { color: rule.enabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted },
                  ]}
                >
                  {rule.enabled ? "已开启" : "已关闭"}
                </Text>
              </Pressable>
            </View>
          </View>
        ))}

        <View
          testID="pcc-paseo-hook-logs"
          style={[
            styles.logBox,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
          ]}
        >
          <Text style={[styles.groupTitle, { color: theme.colors.foreground }]}>
            最近脱敏执行日志（{recentLogs.length} 条）
          </Text>
          {recentLogs.length === 0 ? (
            <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>暂无生命周期规则执行记录。</Text>
          ) : (
            recentLogs.slice(-20).reverse().map((log, idx) => (
              <View key={`${log.ts}-${log.ruleId}-${idx}`} style={styles.logLine}>
                <Text style={[styles.codeText, { color: theme.colors.foreground }]}>
                  [{log.ts}] {log.ruleId} · {log.event} · {log.status} · {log.durationMs}ms
                </Text>
                {log.detail && (
                  <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>{log.detail}</Text>
                )}
              </View>
            ))
          )}
        </View>
      </View>

      {/* ==================== 3. Magpie 安全退场清单面板 ==================== */}
      <RetirementPanel
        theme={theme}
        runtimeStatus={runtimeStatus}
        refreshToken={retirementRefreshToken}
      />
    </View>
  );
}

const styles = StyleSheet.create({ // 纯 React Native 样式表
  root: {
    gap: 16,
  },
  sectionCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flexShrink: 1,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  groupCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 6,
  },
  groupTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  subText: {
    fontSize: 12,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  lockBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  buttonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  editorBox: {
    marginTop: 6,
    gap: 8,
  },
  codeInput: {
    minHeight: 110,
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    fontSize: 11,
    fontFamily: "monospace",
  },
  logBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
    gap: 6,
  },
  logLine: {
    gap: 2,
  },
  codeText: {
    fontSize: 11,
    fontFamily: "monospace",
  },
});
