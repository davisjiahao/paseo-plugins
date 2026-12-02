import { useCallback, useEffect, useState } from "react"; // 引入 React 状态与副作用钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 组件（无 DOM lib）
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 认证管理面 RPC 钩子
import { Icon, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 图标与吐司提示组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入主题色板类型
import {
  skillsListRpc,
  skillsReadDocRpc,
  skillsSaveDocRpc,
  skillsToggleLinkRpc,
} from "../../../shared/rpc"; // 引入 T0 冻结的 4 条 Skills RPC 契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 Tab 统一属性契约
import {
  type AgyReadonlyClientView,
  CLIENT_SKILL_CLI_TARGETS,
  type ClientSkillCliTargetId,
  type ClientSkillLinkState,
  skillsAgyReadonlyClientRpc,
  skillsRepairLinkClientRpc,
} from "./rpc"; // 引入 M3 客户端扩展 RPC 声明
import { SkillDocEditorModal } from "./SkillDocEditorModal"; // 引入 SKILL.md 在线编辑器弹窗

// 改动原因：实现 M3 Skills Tab 纯 RN 视图（5-CLI 软链状态矩阵、冲突路径告警、AGY 只读多路径展示与 SKILL.md 编辑入口）；业务背景：满足 REQ-PCC-pcc-010 与 AC-PCC-pcc-013/014；影响范围：client/tabs/skills/SkillsTab.tsx

interface SkillRowItem { // 技能列表单行视图类型
  slug: string;
  name: string;
  description?: string;
  skillFilePath: string;
  links: Record<
    string,
    {
      state: ClientSkillLinkState;
      linkPath: string;
      actualTarget: string | null;
    }
  >;
}

const CLI_LABELS: Record<ClientSkillCliTargetId, string> = { // 5 CLI 展示名映射
  agy: "AGY (~/.gemini/skills)",
  codex: "Codex",
  claude: "Claude",
  pi: "Pi",
  opencode: "OpenCode",
};

const STATE_LABELS: Record<ClientSkillLinkState, string> = { // 6 态中文标签映射
  linked: "已链接",
  unlinked: "未链接",
  broken: "断链",
  drifted: "漂移",
  conflict_dir: "实体目录冲突",
  conflict_file: "普通文件冲突",
};

function stateColor(state: ClientSkillLinkState, theme: PluginTheme): string { // 6 态映射主题语义色
  switch (state) {
    case "linked":
      return theme.colors.statusSuccess;
    case "broken":
    case "drifted":
      return theme.colors.statusWarning;
    case "conflict_dir":
    case "conflict_file":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

const styles = StyleSheet.create({ // Skills Tab 专用纯 RN 样式表
  panel: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 12,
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
    gap: 8,
  },
  title: {
    fontSize: 15,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 12,
  },
  alertBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
    gap: 4,
  },
  alertTitle: {
    fontSize: 12,
    fontWeight: "700",
  },
  alertText: {
    fontSize: 11,
  },
  readonlyCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 10,
    gap: 6,
  },
  skillCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  matrixGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  cliCell: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 8,
    gap: 6,
    minWidth: 165,
    flexGrow: 1,
  },
  cliHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  cliLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  badge: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "700",
  },
  pathText: {
    fontSize: 10,
    fontFamily: "monospace",
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  buttonText: {
    fontSize: 11,
    fontWeight: "600",
  },
});

export function SkillsTab({ theme, registerRefresh }: ClientTabProps) { // M3 Skills 主面板组件（接入统一刷新注册回调）
  const toast = useToast(); // 宿主吐司提示
  const listSkills = useRpc(skillsListRpc); // 扫描权威源与 5-CLI 软链矩阵
  const toggleLink = useRpc(skillsToggleLinkRpc); // 启停单个软链
  const repairLink = useRpc(skillsRepairLinkClientRpc); // 显式修复断链或漂移
  const fetchAgyReadonly = useRpc(skillsAgyReadonlyClientRpc); // 只读拉取 AGY 扩展路径与 skills.json
  const readDoc = useRpc(skillsReadDocRpc); // 读取 SKILL.md
  const saveDoc = useRpc(skillsSaveDocRpc); // 保存 SKILL.md

  const [authorityDir, setAuthorityDir] = useState<string>("~/.agents/skills"); // 当前权威源目录路径
  const [skills, setSkills] = useState<SkillRowItem[]>([]); // 扫描到的技能列表
  const [agyReadonly, setAgyReadonly] = useState<AgyReadonlyClientView | null>(null); // AGY 只读多路径摘要
  const [loading, setLoading] = useState(false); // 扫描中标记
  const [busyKey, setBusyKey] = useState<string | null>(null); // 当前进行中的单元操作键
  const [actionAlert, setActionAlert] = useState<string | null>(null); // 最近一次冲突拒绝或错误横幅

  // SKILL.md 编辑器弹窗状态
  const [editorSlug, setEditorSlug] = useState<string | null>(null); // 正在编辑的技能 slug
  const [editorName, setEditorName] = useState(""); // 初始 name
  const [editorDesc, setEditorDesc] = useState(""); // 初始 description
  const [editorBody, setEditorBody] = useState(""); // 初始 body
  const [editorLoading, setEditorLoading] = useState(false); // 读取文档中
  const [editorSaving, setEditorSaving] = useState(false); // 保存文档中
  const [editorError, setEditorError] = useState<string | null>(null); // 编辑器错误文案

  const refreshSkills = useCallback(async () => { // 并行只读刷新 5-CLI 矩阵与 AGY 扩展路径摘要
    setLoading(true);
    try {
      const [listRes, agyRes] = await Promise.all([listSkills({}), fetchAgyReadonly({})]);
      setAuthorityDir(listRes.authorityDir); // 更新权威源目录路径
      setSkills(listRes.skills); // 更新技能列表
      setAgyReadonly(agyRes); // 更新 AGY 只读展示数据
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "扫描 Skills 软链矩阵失败");
    } finally {
      setLoading(false);
    }
  }, [fetchAgyReadonly, listSkills, toast]);

  useEffect(() => { // 首次进入 Skills Tab 时执行只读扫描
    void refreshSkills();
  }, [refreshSkills]);

  useEffect(() => { // 向壳层统一刷新按钮注册 Skills 只读加载器
    return registerRefresh?.(refreshSkills);
  }, [refreshSkills, registerRefresh]);

  const handleToggle = useCallback( // 执行单个 CLI 的软链启用或禁用
    async (slug: string, targetId: ClientSkillCliTargetId, enabled: boolean) => {
      const key = `${slug}:${targetId}`; // 单元并发防抖键
      setBusyKey(key);
      setActionAlert(null);
      try {
        const res = await toggleLink({ slug, targetId, enabled }); // 调用排他软链 RPC
        if (res.ok) {
          toast.show(`${slug} (${targetId}) 已更新为 ${res.state}`, { variant: "success" });
          await refreshSkills(); // 刷新矩阵状态
        } else {
          const msg = `[${res.code}] ${res.message}`; // 透出精确冲突类型与冲突路径
          setActionAlert(msg);
          toast.error(msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "软链操作失败";
        setActionAlert(msg);
        toast.error(msg);
      } finally {
        setBusyKey(null);
      }
    },
    [refreshSkills, toast, toggleLink],
  );

  const handleRepair = useCallback( // 执行断链或漂移软链的显式修复
    async (slug: string, targetId: ClientSkillCliTargetId) => {
      const key = `${slug}:${targetId}`;
      setBusyKey(key);
      setActionAlert(null);
      try {
        const res = await repairLink({ slug, targetId }); // 调用显式修复 RPC
        if (res.ok) {
          toast.show(`${slug} (${targetId}) 软链已修复并指向权威源`, { variant: "success" });
          await refreshSkills();
        } else {
          const msg = `[${res.code}] ${res.message}`;
          setActionAlert(msg);
          toast.error(msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "修复软链失败";
        setActionAlert(msg);
        toast.error(msg);
      } finally {
        setBusyKey(null);
      }
    },
    [refreshSkills, repairLink, toast],
  );

  const openDocEditor = useCallback( // 打开指定技能的 SKILL.md 在线编辑器
    async (skill: SkillRowItem) => {
      setEditorSlug(skill.slug);
      setEditorName(skill.name);
      setEditorDesc(skill.description ?? "");
      setEditorBody("");
      setEditorError(null);
      setEditorLoading(true);
      try {
        const res = await readDoc({ slug: skill.slug }); // 只读拉取 SKILL.md
        if (res.ok) {
          setEditorBody(res.body); // 填充剥离 front matter 后的正文
        } else {
          setEditorError(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        setEditorError(err instanceof Error ? err.message : "读取 SKILL.md 失败");
      } finally {
        setEditorLoading(false);
      }
    },
    [readDoc],
  );

  const handleSaveDoc = useCallback( // 校验并原子保存 SKILL.md（失败时保留草稿输入）
    async (draft: { slug: string; body: string; name?: string; description?: string }) => {
      setEditorSaving(true);
      setEditorError(null);
      try {
        const res = await saveDoc(draft); // 调用服务端 front matter 校验与原子保存
        if (res.ok) {
          toast.show(`已保存 ${draft.slug}/SKILL.md`, { variant: "success" });
          setEditorSlug(null); // 仅在保存成功时关闭弹窗
          await refreshSkills(); // 刷新最新元数据展示
        } else {
          setEditorError(`[${res.code}] ${res.message}`); // 失败保留弹窗与非敏感草稿输入
        }
      } catch (err) {
        setEditorError(err instanceof Error ? err.message : "保存 SKILL.md 失败");
      } finally {
        setEditorSaving(false);
      }
    },
    [refreshSkills, saveDoc, toast],
  );

  return (
    <View
      testID="pcc-tab-panel-skills"
      style={[
        styles.panel,
        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
      ]}
    >
      {/* 1. 顶部标题栏与只读刷新按钮 */}
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Icon name="Sparkles" size={18} color={theme.colors.accent} />
          <View>
            <Text style={[styles.title, { color: theme.colors.foreground }]}>
              Skills 5-CLI 软链治理矩阵（共 {skills.length} 项）
            </Text>
            <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
              权威源：{authorityDir} · 实体目录/普通文件严格零覆写保护
            </Text>
          </View>
        </View>

        <Pressable
          testID="pcc-skills-refresh-btn"
          accessibilityRole="button"
          onPress={() => {
            void refreshSkills();
          }}
          style={[
            styles.button,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
          <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
            {loading ? "扫描中..." : "刷新矩阵"}
          </Text>
        </Pressable>
      </View>

      {/* 2. 冲突拒绝或操作异常告警横幅 */}
      {actionAlert && (
        <View
          testID="pcc-skills-error-banner"
          accessibilityRole="alert"
          style={[
            styles.alertBox,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Text style={[styles.alertTitle, { color: theme.colors.statusDanger }]}>
            软链操作已拦截
          </Text>
          <Text style={[styles.alertText, { color: theme.colors.foreground }]}>{actionAlert}</Text>
        </View>
      )}

      {/* 3. AGY 多技能目录与声明式 skills.json 只读状态卡 */}
      {agyReadonly && (
        <View
          testID="pcc-skills-agy-readonly-card"
          style={[
            styles.readonlyCard,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
          ]}
        >
          <Text style={[styles.alertTitle, { color: theme.colors.foreground }]}>
            AGY 路径边界（主软链固定：{agyReadonly.primaryDir}）
          </Text>
          <Text style={[styles.alertText, { color: theme.colors.foregroundMuted }]}>
            skills.json（只读）：{agyReadonly.skillsJson.summary}
          </Text>
          {agyReadonly.extraDirs.map((extra) => (
            <Text
              key={extra.dirPath}
              style={[styles.alertText, { color: theme.colors.foregroundMuted }]}
            >
              只读目录 {extra.dirPath}：{extra.exists ? `发现 ${extra.entries.length} 项（冲突项 ${extra.entries.filter((e) => e.state === "conflict_dir" || e.state === "conflict_file" || e.conflictsWithPrimary).length}）` : "未发现"}
            </Text>
          ))}
        </View>
      )}

      {/* 4. 权威源技能列表与 5-CLI 状态矩阵 */}
      {skills.length === 0 && !loading ? (
        <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
          权威目录 {authorityDir} 下暂未发现包含 SKILL.md 的技能。
        </Text>
      ) : (
        skills.map((skill) => (
          <View
            key={skill.slug}
            testID={`pcc-skill-row-${skill.slug}`}
            style={[
              styles.skillCard,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <View style={styles.headerRow}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={[styles.cliLabel, { color: theme.colors.foreground }]}>
                  {skill.name}（{skill.slug}）
                </Text>
                {skill.description && (
                  <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
                    {skill.description}
                  </Text>
                )}
              </View>

              <Pressable
                testID={`pcc-skill-edit-${skill.slug}`}
                accessibilityRole="button"
                onPress={() => {
                  void openDocEditor(skill);
                }}
                style={[
                  styles.button,
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Icon name="Edit3" size={12} color={theme.colors.accent} />
                <Text style={[styles.buttonText, { color: theme.colors.accent }]}>编辑 SKILL.md</Text>
              </Pressable>
            </View>

            <View style={styles.matrixGrid}>
              {CLIENT_SKILL_CLI_TARGETS.map((targetId) => {
                const entry = skill.links[targetId];
                const state: ClientSkillLinkState = entry?.state ?? "unlinked";
                const tone = stateColor(state, theme);
                const cellKey = `${skill.slug}:${targetId}`;
                const isBusy = busyKey === cellKey;
                const isConflict = state === "conflict_dir" || state === "conflict_file";
                const needsRepair = state === "broken" || state === "drifted";

                return (
                  <View
                    key={targetId}
                    testID={`pcc-skill-cell-${skill.slug}-${targetId}`}
                    style={[
                      styles.cliCell,
                      {
                        borderColor: isConflict ? theme.colors.statusDanger : theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <View style={styles.cliHeader}>
                      <Text style={[styles.cliLabel, { color: theme.colors.foreground }]}>
                        {CLI_LABELS[targetId]}
                      </Text>
                      <View style={[styles.badge, { borderColor: tone }]}>
                        <Text style={[styles.badgeText, { color: tone }]}>
                          {STATE_LABELS[state]}
                        </Text>
                      </View>
                    </View>

                    {(isConflict || needsRepair) && entry?.linkPath && (
                      <Text
                        testID={`pcc-skill-path-${skill.slug}-${targetId}`}
                        style={[
                          styles.pathText,
                          { color: isConflict ? theme.colors.statusDanger : theme.colors.foregroundMuted },
                        ]}
                      >
                        {isConflict ? `冲突路径：${entry.linkPath}` : `目标：${entry.actualTarget ?? entry.linkPath}`}
                      </Text>
                    )}

                    <View style={styles.actionRow}>
                      {state === "unlinked" && (
                        <Pressable
                          testID={`pcc-skill-enable-${skill.slug}-${targetId}`}
                          accessibilityRole="button"
                          disabled={isBusy}
                          onPress={() => {
                            void handleToggle(skill.slug, targetId, true);
                          }}
                          style={[
                            styles.button,
                            { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
                          ]}
                        >
                          <Text style={[styles.buttonText, { color: theme.colors.accent }]}>
                            {isBusy ? "处理中..." : "启用软链"}
                          </Text>
                        </Pressable>
                      )}

                      {state === "linked" && (
                        <Pressable
                          testID={`pcc-skill-disable-${skill.slug}-${targetId}`}
                          accessibilityRole="button"
                          disabled={isBusy}
                          onPress={() => {
                            void handleToggle(skill.slug, targetId, false);
                          }}
                          style={[
                            styles.button,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                          ]}
                        >
                          <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
                            {isBusy ? "处理中..." : "禁用软链"}
                          </Text>
                        </Pressable>
                      )}

                      {needsRepair && (
                        <>
                          <Pressable
                            testID={`pcc-skill-repair-${skill.slug}-${targetId}`}
                            accessibilityRole="button"
                            disabled={isBusy}
                            onPress={() => {
                              void handleRepair(skill.slug, targetId);
                            }}
                            style={[
                              styles.button,
                              { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
                            ]}
                          >
                            <Text style={[styles.buttonText, { color: theme.colors.statusWarning }]}>
                              {isBusy ? "修复中..." : "修复软链"}
                            </Text>
                          </Pressable>
                          <Pressable
                            testID={`pcc-skill-remove-${skill.slug}-${targetId}`}
                            accessibilityRole="button"
                            disabled={isBusy}
                            onPress={() => {
                              void handleToggle(skill.slug, targetId, false);
                            }}
                            style={[
                              styles.button,
                              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                            ]}
                          >
                            <Text style={[styles.buttonText, { color: theme.colors.foregroundMuted }]}>
                              移除
                            </Text>
                          </Pressable>
                        </>
                      )}

                      {isConflict && (
                        <Pressable
                          testID={`pcc-skill-conflict-${skill.slug}-${targetId}`}
                          accessibilityRole="button"
                          disabled={isBusy}
                          onPress={() => {
                            void handleToggle(skill.slug, targetId, true); // 点击将由服务端明确拒绝并展示冲突类型与路径，绝不覆写
                          }}
                          style={[
                            styles.button,
                            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                          ]}
                        >
                          <Icon name="ShieldAlert" size={12} color={theme.colors.statusDanger} />
                          <Text style={[styles.buttonText, { color: theme.colors.statusDanger }]}>
                            冲突保护（不可覆写）
                          </Text>
                        </Pressable>
                      )}
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        ))
      )}

      {/* 5. SKILL.md 在线编辑器弹窗 */}
      <SkillDocEditorModal
        open={editorSlug !== null}
        theme={theme}
        slug={editorSlug}
        initialName={editorName}
        initialDescription={editorDesc}
        initialBody={editorBody}
        loading={editorLoading}
        saving={editorSaving}
        errorMessage={editorError}
        onSave={(draft) => {
          void handleSaveDoc(draft);
        }}
        onClose={() => {
          setEditorSlug(null); // 取消编辑直接关闭，零修改原文件
          setEditorError(null);
        }}
      />
    </View>
  );
}
