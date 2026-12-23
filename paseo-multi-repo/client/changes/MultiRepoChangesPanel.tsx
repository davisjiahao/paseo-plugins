import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 改动原因：引入 useRef 跟踪 metaFingerprint 基线与同步锁；业务背景：Phase 2 跨端刷新与防并发连点；影响范围：MultiRepoChangesBody
import { Platform, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import * as pluginClient from "@getpaseo/plugin/client";
import {
  useAgents, // 改动原因：订阅当前工作区实时 Agent 快照列表；业务背景：为 Fix comments 3 级路由与确认瞬间二次复核提供实时运行态数据；影响范围：MultiRepoChangesBody
  usePaseo,
  useRpc,
  useSubscription,
  useWorkspace,
  useWorkspaces,
  type PluginHostSummary,
  type PluginWorkspacePanelProps,
  type WorkspaceRef, // 改动原因：引入 WorkspaceRef 类型；业务背景：向 FixCommentsModal 传递精确工作区句柄；影响范围：MultiRepoChangesBodyProps
} from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui"; // 改动原因：引入 Modal 与 useToast；业务背景：承接切换 Base 分支弹窗及写操作即时反馈；影响范围：MultiRepoChangesPanel
import {
  batchCommitRpc, // 改动原因：接入跨仓批量提交 RPC；业务背景：CONTRACT-MRP2001-02；影响范围：批量提交弹窗
  dropPendingMemberRpc, // Phase 2：移除失败/中断成员占位 RPC
  getFileDiffRpc,
  getRepoChangesRpc,
  getWorkspaceSummaryRpc,
  gitActionRpc, // 改动原因：接入单仓 Git 写操作 RPC；业务背景：CONTRACT-MRP2001-01；影响范围：文件/Hunk/提交/推送
  listBranchesRpc, // 改动原因：接入分支列表 RPC；业务背景：切换对比基准分支复用 BranchPicker；影响范围：Base Branch 切换弹窗
  listMultiRepoWorkspacesRpc,
  retryPendingMemberRpc, // Phase 2：单仓局部重试 pendingMember RPC
  retryPlanningSessionRpc, // MRA-002：无 agentId 规划失败态恢复重试 RPC
  setBaseBranchRpc, // 改动原因：接入切换对比基准 RPC；业务背景：CONTRACT-MRP2001-03；影响范围：子仓头部 Base 胶囊
  setFileReviewedRpc, // 改动原因：接入文件已阅状态 RPC；业务背景：CONTRACT-MRP2001-04；影响范围：文件行与 Diff 头已阅按钮
  watchSummarySubscription,
} from "../../shared/rpc";
import {
  resolveWorkspacePlanningPhase, // MRA-002：识别空多仓规划态工作区并引导至独立规划面板
  type BatchCommitOutput, // 改动原因：引入批量提交出参类型；业务背景：类型化 BatchCommitModal 回调；影响范围：MultiRepoChangesBody
  ChangedFileItem,
  ChangedFileStatus,
  GitActionOutput, // 改动原因：引入单仓写操作出参类型；业务背景：处理 HUNK_STALE 与半成功恢复；影响范围：MultiRepoChangesBody
  GitActionRawInput, // 改动原因：引入单仓写操作原始入参类型；业务背景：统一 runGitAction 签名；影响范围：MultiRepoChangesBody
  ListMultiRepoWorkspacesOutput, // 改动原因：引入工作区列表输出类型；业务背景：setQueryData 即时回写 detail 元数据缓存；影响范围：MultiRepoChangesBody
  MultiRepoMeta,
  type PendingRepoMember, // Phase 2：局部容错挂起成员类型
  RepoBinding,
  RepoChangesItem,
  RepoCommitItem,
  RepoSummary,
  WorkspaceSummary,
} from "../../shared/schema";
import {
  DiffStat,
  WorktreeBar,
  createAtriumPalette,
  withHexAlpha,
  worktreeColor,
  type AtriumPalette,
} from "../sidebar/atrium-primitives";
import {
  resolveCurrentHostId,
  resolveDefaultProviderModel, // 改动原因：复用默认 Provider/Model 解析函数；业务背景：Fix comments 新建子仓/聚合会话时解析默认模型；影响范围：MultiRepoChangesBody
  toHostScopedKey,
} from "../sidebar/sidebar-model";
import {
  addReviewComment, // 改动原因：接入新增行级 Review 批注动作；业务背景：REQ-MRP2001-07；影响范围：DiffViewer 回调
  cleanupDetachedRepoUiState, // 改动原因：引入移除子仓局部状态原子清理动作（MRS-001 切片 5）；业务背景：跨端或 Agent 移除聚焦仓时同步回退焦点并清理残留批注与折叠态；影响范围：MultiRepoChangesBody
  clearSentReviewComments, // 改动原因：接入清空已发批注动作；业务背景：允许用户清理已派修记录释放 200 条额度；影响范围：顶栏清理入口
  deleteReviewComment, // 改动原因：接入单条批注删除动作；业务背景：DiffViewer 批注卡片删除按钮；影响范围：DiffViewer 回调
  getFileReviewComments, // 改动原因：按 repoId/filePath/scope/commitSha 读取当前文件批注；业务背景：向 DiffViewer 透传行级批注；影响范围：MultiRepoChangesBody
  getWorkspaceReviewComments, // 改动原因：读取工作区全量批注列表；业务背景：驱动 FixCommentsModal 与已发计数；影响范围：MultiRepoChangesBody
  markReviewCommentsSent, // 改动原因：单仓投递成功后标记对应批注为 sent 并记录真实 Agent ID；业务背景：FixCommentsModal 回调；影响范围：MultiRepoChangesBody
  reconcileWorkspaceReposUiState, // 改动原因：MRS-001 F2 P1-06 引入权威成员清单对账清理动作；业务背景：覆盖跨端/Agent 移除非聚焦子仓时同步清理该仓批注与折叠键；影响范围：MultiRepoChangesBody
  reopenReviewComment, // 改动原因：接入已发批注重开为草稿动作；业务背景：DiffViewer 已发批注卡片重开按钮；影响范围：DiffViewer 回调
  setDiffViewMode,
  setDiffWrapLines,
  setFocusedRepo,
  updateReviewComment, // 改动原因：接入编辑单条批注正文动作；业务背景：DiffViewer 行内编辑保存；影响范围：DiffViewer 回调
  useUiStore,
} from "../store/ui-store";
import { DeviceUiStoreSync } from "../store/use-device-ui-store-sync"; // 合并保留本地未提交：非 Web 端挂载设备级 UI Store 持久化同步桥（Web 端返回 null 零开销）
import { AbandonEmptyWorkspaceModal } from "../wizard/AbandonEmptyWorkspaceModal";
import { runRetryPlanningSession, sanitizePlanningError } from "../wizard/ai-workspace-model";
import { BranchPicker } from "../wizard/BranchPicker"; // 改动原因：复用公共可搜索分支选择器；业务背景：REQ-MRP2001-05 切换对比基准分支；影响范围：切 Base 弹窗
import { reconcileChangesPanelReposState } from "../wizard/detach-repo-model"; // 改动原因：引入 Diff 面板子仓移除状态回退纯函数（MRS-001 切片 5）；业务背景：移除聚焦子仓后回退过滤/焦点并清空失效选区与弹窗；影响范围：MultiRepoChangesBody
import { BatchCommitModal } from "./BatchCommitModal"; // 改动原因：接入跨仓批量提交弹窗；业务背景：REQ-MRP2001-04；影响范围：MultiRepoChangesBody
import { ConfirmDiscardModal, type DiscardTarget } from "./ConfirmDiscardModal"; // 改动原因：接入安全二次确认 Discard 弹窗；业务背景：REQ-MRP2001-02；影响范围：文件/Hunk Discard
import {
  DiffViewer,
  type DiffAddReviewCommentPayload, // 合并保留 Phase 2（MRP2-001）：引入新增行级批注回调载荷类型
  type DiffHunkActionPayload, // 合并保留 Phase 2（MRP2-001）：透传 Hunk 级写操作回调类型
} from "./DiffViewer"; // 复用统一 DiffViewer 组件及 Phase 2 扩展类型
import type { DiffReviewComment } from "../store/ui-store";
import { FixCommentsModal } from "./FixCommentsModal"; // 合并保留 Phase 2（MRP2-001）：挂载 Fix comments 跨仓批注派修确认弹窗
import { PrFeedbackSection } from "./PrFeedbackSection"; // Phase 3：按需拉取单仓 PR Checks & Review 评论并一键派修
import { RepoCommitBox, type RepoCommitFeedback } from "./RepoCommitBox"; // 合并保留 Phase 2（MRP2-001）：接入单仓提交与推送区
import { RepoQuickStrip } from "./RepoQuickStrip"; // Phase 1：顶部横滑切仓胶囊条
import { buildRepoStripItems } from "./repo-quick-strip-model"; // Phase 1：顶部切仓胶囊纯模型构造器
import type { FixCommentAgentSnapshot, FixCommentsDispatchSdk } from "./review-comments-model"; // 合并保留 Phase 2（MRP2-001）：引入 Agent 快照投影与最小 SDK 投递接口类型
import {
  NARROW_TOUCH_TARGET_SIZE, // 改动原因：引入 44px 窄屏触控热区常量；业务背景：NFR-MRP2001-03；影响范围：窄屏主操作按钮
  WIDE_LAYOUT_BREAKPOINT, // 改动原因：复用统一的 680px 宽窄屏断点常量；业务背景：REQ-MRP2001-09；影响范围：MultiRepoChangesBody
  buildRepoChangesDetailQueryKey, // 改动原因：引入含 baseBranch 的明细查询键构造器；业务背景：修复 QA-D01 迟到响应回跳与 QA-D07 跨端切 Base 不重拉明细；影响范围：repoQueries
  buildSummaryQueryKey, // 改动原因：复用统一摘要查询键构造器；业务背景：03 §4.7 缓存一致性；影响范围：summaryQuery 与订阅回写
  canToggleFileReview, // 改动原因：引入作用域已阅判定函数；业务背景：仅工作区变更允许切换已阅；影响范围：Diff 头部已阅按钮
  computeCacheInvalidationKeys, // 改动原因：引入逐写操作缓存失效矩阵；业务背景：03 §4.7 精准失效不误扫兄弟仓；影响范围：MultiRepoChangesBody
  countRepoReviewStats, // 改动原因：引入单仓去重未阅/已变更计数函数；业务背景：REQ-MRP2001-06；影响范围：RepoChangesSection
  evaluateMetaFingerprintUpdate, // 改动原因：引入 metaFingerprint 冷启动与跨端变更状态机；业务背景：03 §4.7 L715；影响范围：watchSummarySubscription
  formatPhase2RpcError, // 改动原因：引入旧服务端缺 RPC 提示与客户端兜底脱敏；业务背景：03 §6 兼容与安全；影响范围：所有 Phase 2 RPC 调用
  getBatchCommitEligibleRepos, // 改动原因：引入仅含 Staged 子仓筛选函数；业务背景：AC-MRP2001-06；影响范围：顶栏批量提交入口
  resolveEffectiveBaseBranch, // 改动原因：引入权威 Base 分支解析函数；业务背景：修复 QA-D01/QA-D07 旧明细缓存覆盖 Base 胶囊展示；影响范围：RepoChangesSection 与 Base 弹窗
  resolveFileReviewStatus, // 改动原因：引入单文件三态已阅判定函数；业务背景：03 §5.2 状态机；影响范围：文件行与 Diff 头部
  resolveRepoChangesQueryState, // 改动原因：引入单仓明细查询门控状态解析；业务背景：在真实 fingerprint 就绪前阻止 initial 双拉；影响范围：repoQueries
  resolveScopedWorkspaceSummary, // 改动原因：按 host+workspace 作用域与 workspaceId 双重隔离 liveSummary；业务背景：修复切仓及跨 Host 同裸 workspaceId 首帧旧摘要泄漏导致误用旧 fingerprint 或 initial 双拉；影响范围：effectiveSummary / summaryByRepoId / summaryReady
  resolveSafeRepoCommitCapabilities, // 改动原因：引入兼容旧服务端的单仓安全能力解析；业务背景：03 §6 fail-closed；影响范围：RepoChangesSection
  toReviewedFileKey, // 改动原因：引入规范化已阅键构造器；业务背景：RULE-MRP2001-06；影响范围：已阅加载锁与状态定位
  type ChangesCacheInvalidationAction, // 改动原因：引入缓存失效动作联合类型；业务背景：类型化失效辅助函数；影响范围：MultiRepoChangesBody
  type FileReviewStatus, // 改动原因：引入已阅三态类型；业务背景：透传至 ChangedFileRow 与 Diff 头；影响范围：MultiRepoChangesPanel
} from "./changes-actions-model";
import {
  MULTI_REPO_WORKSPACES_QUERY_KEY,
  canOpenWorkspaceChangesPanel,
  countRepoChangedFiles,
  filterVisibleRepos,
  formatFileStatusBadge,
  hasRepoTopologyChanged,
  isSelectionPresentInRepos,
  pickInitialSelection,
  reconcileSelectionForFilterRepo,
  resolveMonospaceFontFamily,
  resolvePendingMemberDisplayState,
  resolveUnstagedItemScope,
  summarizeWorkspaceChanges,
  type DiffFileSelection,
} from "./diff-model";

// iOS 原生不识别 "monospace" 字体族，统一经 helper 按平台解析（影响状态徽章/哈希/路径等等宽文本）
const MONOSPACE_FONT_FAMILY = resolveMonospaceFontFamily(Platform.OS);

const EMPTY_HOSTS: readonly PluginHostSummary[] = [];
/**
 * 运行时安全读取宿主注入的 `useHosts`（`dist/client/index.js` 未直接导出，避免 tsx ESM 报错）。
 */
const useSafeHosts: () => readonly PluginHostSummary[] =
  typeof (pluginClient as { useHosts?: unknown }).useHosts === "function"
    ? (pluginClient as unknown as { useHosts: () => readonly PluginHostSummary[] }).useHosts
    : () => EMPTY_HOSTS;

const DEFAULT_MAX_DIFF_LINES = 1500;

export interface MultiRepoChangesPanelProps extends PluginWorkspacePanelProps {
  readonly onOpenCreateScreen?: () => void;
  readonly onOpenWorkspaceTab?: (workspaceId: string) => void;
}

function statusBadgeColor(status: ChangedFileStatus, theme: PluginTheme): string {
  switch (status) {
    case "added":
    case "untracked":
      return theme.colors.statusSuccess;
    case "deleted":
    case "unmerged":
      return theme.colors.statusDanger;
    case "renamed":
    case "copied":
      return theme.colors.accent;
    default:
      return theme.colors.statusWarning;
  }
}

function formatCommitTime(isoDate: string): string {
  if (!isoDate) return "";
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed)) return isoDate;
  const d = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildFallbackRepoChanges(repo: RepoBinding, summary?: RepoSummary): RepoChangesItem {
  return {
    repoId: repo.id,
    alias: repo.alias,
    branch: summary?.branch ?? repo.branch,
    baseBranch: repo.baseBranch,
    staged: [],
    unstaged: [],
    commits: [],
    fingerprint: summary?.fingerprint ?? "initial",
    error: null,
  };
}

function splitFilePath(fullPath: string): { readonly name: string; readonly dir: string } {
  const idx = fullPath.lastIndexOf("/");
  if (idx < 0) return { name: fullPath, dir: "" };
  return {
    name: fullPath.slice(idx + 1),
    dir: fullPath.slice(0, idx),
  };
}

function isSameSelection(a: DiffFileSelection | null, b: DiffFileSelection | null): boolean {
  if (!a || !b) return false;
  return (
    a.repoId === b.repoId &&
    a.scope === b.scope &&
    a.path === b.path &&
    (a.commitSha ?? null) === (b.commitSha ?? null)
  );
}

interface ChangedFileRowProps {
  readonly file: ChangedFileItem;
  readonly repoId: string;
  readonly repoAlias: string; // 改动原因：透传子仓别名用于 Discard 二次确认弹窗展示；业务背景：AC-MRP2001-03；影响范围：ChangedFileRow
  readonly scope: "staged" | "unstaged" | "untracked";
  readonly selected: boolean;
  readonly narrow: boolean; // 改动原因：区分 <680px 窄屏与宽屏布局；业务背景：窄屏双行 >=44px 热区，宽屏单行 28x28；影响范围：ChangedFileRow
  readonly reviewStatus: FileReviewStatus; // 改动原因：传入当前文件三态已阅状态；业务背景：REQ-MRP2001-06 已阅/已变更展示；影响范围：ChangedFileRow
  readonly repoBusy: boolean; // 改动原因：同仓写操作执行期间禁用写按钮防连点；业务背景：per-repo 互斥锁体验保护；影响范围：ChangedFileRow
  readonly reviewBusy: boolean; // 改动原因：已阅 RPC 请求中禁用防重复切换；业务背景：CONTRACT-MRP2001-04；影响范围：ChangedFileRow
  readonly theme: PluginTheme;
  readonly palette: AtriumPalette;
  readonly onSelect: (selection: DiffFileSelection) => void;
  readonly onToggleReviewed: (repoId: string, filePath: string, nextReviewed: boolean) => void; // 改动原因：透传已阅切换回调；业务背景：REQ-MRP2001-06；影响范围：ChangedFileRow
  readonly onStageFile: (repoId: string, filePath: string) => void; // 改动原因：透传单文件 Stage 回调；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
  readonly onUnstageFile: (repoId: string, filePath: string) => void; // 改动原因：透传单文件 Unstage 回调；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
  readonly onRequestDiscardFile: (target: DiscardTarget) => void; // 改动原因：透传单文件 Discard 二次确认触发器；业务背景：REQ-MRP2001-02；影响范围：ChangedFileRow
}

function ChangedFileRow({
  file,
  repoId,
  repoAlias, // 改动原因：解构子仓别名供确认弹窗展示；业务背景：AC-MRP2001-03；影响范围：ChangedFileRow
  scope,
  selected,
  narrow, // 改动原因：解构窄屏标志控制布局与热区；业务背景：NFR-MRP2001-03；影响范围：ChangedFileRow
  reviewStatus, // 改动原因：解构已阅三态；业务背景：03 §5.2；影响范围：ChangedFileRow
  repoBusy, // 改动原因：解构同仓写操作忙碌态；业务背景：防连点；影响范围：ChangedFileRow
  reviewBusy, // 改动原因：解构已阅切换忙碌态；业务背景：防重复请求；影响范围：ChangedFileRow
  theme,
  palette,
  onSelect,
  onToggleReviewed, // 改动原因：解构已阅回调；业务背景：REQ-MRP2001-06；影响范围：ChangedFileRow
  onStageFile, // 改动原因：解构 Stage 回调；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
  onUnstageFile, // 改动原因：解构 Unstage 回调；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
  onRequestDiscardFile, // 改动原因：解构 Discard 弹窗触发回调；业务背景：REQ-MRP2001-02；影响范围：ChangedFileRow
}: ChangedFileRowProps) {
  const badge = formatFileStatusBadge(file.status);
  const badgeColor = statusBadgeColor(file.status, theme);
  const { name, dir } = splitFilePath(file.path);
  const reviewIconName = // 改动原因：按三态解析白名单图标名；业务背景：已阅 CheckCircle2 / 已变更 AlertTriangle / 未阅 Eye；影响范围：ChangedFileRow
    reviewStatus === "reviewed" // 已阅态图标分支
      ? "CheckCircle2" // 绿勾已阅图标
      : reviewStatus === "stale" // 已变更态图标分支
        ? "AlertTriangle" // 橙色警示图标
        : "Eye"; // 未阅眼睛图标
  const reviewIconColor = // 改动原因：按三态绑定主题色令牌；业务背景：零硬编码颜色；影响范围：ChangedFileRow
    reviewStatus === "reviewed" // 已阅态着色
      ? theme.colors.statusSuccess // 成功绿
      : reviewStatus === "stale" // 已变更态着色
        ? theme.colors.statusWarning // 警告橙
        : theme.colors.foregroundMuted; // 未阅静音色
  const reviewLabel = // 改动原因：按三态生成无障碍与窄屏按钮标签；业务背景：辅助定位与移动端可读性；影响范围：ChangedFileRow
    reviewStatus === "reviewed" // 已阅态文案
      ? "已阅" // 已阅标签
      : reviewStatus === "stale" // 已变更态文案
        ? "已变更" // 待重审标签
        : "标为已阅"; // 未阅操作文案
  const nextReviewedValue = reviewStatus !== "reviewed"; // 改动原因：已阅点击取消，未阅或已变更点击均标为最新已阅；业务背景：03 §5.2 状态机；影响范围：ChangedFileRow
  const isUntracked = scope === "untracked"; // 改动原因：区分未跟踪文件与已追踪文件 Discard 图标和提示；业务背景：AC-MRP2001-03；影响范围：ChangedFileRow

  return (
    // 改动原因：外层改为 View 容器隔离行选择与行内写操作 Pressable；业务背景：严禁 RN/Web 嵌套 Pressable 导致事件吞吐异常；影响范围：ChangedFileRow
    <View
      style={[
        styles.fileRowContainer, // 外层行容器（窄屏纵向双行、宽屏横向单行）
        narrow ? styles.fileRowContainerNarrow : styles.fileRowContainerWide, // 按断点切换排列方向
        {
          backgroundColor: selected ? theme.colors.surface2 : "transparent", // 保持选中行主题底色
          borderLeftColor: selected ? theme.colors.accent : "transparent", // 保持选中行左侧强调竖条
        },
      ]}
    >
      {/* 左侧主体点击区：选中文件查看 Diff（独立 Pressable 不包裹右侧按钮） */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${badge.label} ${file.path}`}
        onPress={() =>
          onSelect({
            repoId,
            path: file.path,
            scope,
            commitSha: null,
          })
        }
        style={({ pressed }) => [
          styles.fileRowMainBtn, // 占满主内容宽度并与操作按钮分离
          {
            backgroundColor: !selected && pressed ? theme.colors.surface1 : "transparent", // 仅未选中时提供按压高亮
          },
        ]}
      >
        <View
          style={[
            styles.statusBadge,
            {
              backgroundColor: `${badgeColor}22`,
              borderColor: `${badgeColor}55`,
            },
          ]}
        >
          <Text style={[styles.statusBadgeText, { color: badgeColor }]}>{badge.code}</Text>
        </View>

        <View style={styles.filePathCol}>
          <View style={styles.fileNameLine}>
            <Text
              numberOfLines={1}
              style={[
                styles.fileNameText,
                {
                  color:
                    reviewStatus === "reviewed" // 已阅文件适度柔和文字色便于聚焦未阅项
                      ? theme.colors.foregroundMuted // 已阅静音色
                      : theme.colors.foreground, // 未阅/已变更高亮主色
                  fontWeight: selected ? "600" : "400",
                },
              ]}
            >
              {name}
            </Text>
            {reviewStatus === "stale" && !narrow ? ( // 改动原因：宽屏在文件名旁显示紧凑「已变更」徽标；业务背景：提醒已阅文件被修改待重审；影响范围：ChangedFileRow 宽屏
              <View
                style={[
                  styles.staleInlinePill, // 紧凑已变更徽标样式
                  {
                    borderColor: theme.colors.statusWarning, // 主题警告边框
                    backgroundColor: `${theme.colors.statusWarning}18`, // 主题警告浅底
                  },
                ]}
              >
                <Text style={[styles.staleInlinePillText, { color: theme.colors.statusWarning }]}>
                  已变更
                </Text>
              </View>
            ) : null}
          </View>
          {dir || file.oldPath ? (
            <Text numberOfLines={1} style={[styles.fileDirText, { color: theme.colors.foregroundMuted }]}>
              {file.oldPath ? `${file.oldPath} → ${file.path}` : dir}
            </Text>
          ) : null}
        </View>

        {file.isBinary ? (
          <Text style={[styles.binaryTag, { color: theme.colors.foregroundMuted }]}>BIN</Text>
        ) : (
          <DiffStat additions={file.additions} deletions={file.deletions} palette={palette} />
        )}
      </Pressable>

      {/* 行内操作按钮组：宽屏 28x28 紧凑单行，窄屏 <680px 双行 >=44px 触控热区 */}
      <View style={[styles.fileRowActions, narrow ? styles.fileRowActionsNarrow : null]}>
        {/* 1) 文件已阅三态切换按钮 */}
        <Pressable
          accessibilityRole="button" // 无障碍按钮角色
          accessibilityLabel={
            reviewStatus === "reviewed"
              ? `取消已阅 ${file.path}` // 已阅点击取消
              : reviewStatus === "stale"
                ? `重新标为已阅 ${file.path}（已变更）` // 已变更重标
                : `标为已阅 ${file.path}` // 未阅标已阅
          }
          disabled={repoBusy || reviewBusy} // 仓忙或已阅请求中禁用
          onPress={() => onToggleReviewed(repoId, file.path, nextReviewedValue)} // 触发 setFileReviewedRpc
          style={({ pressed }) => [
            narrow ? styles.narrowFileActionBtn : styles.wideFileActionBtn, // 窄屏 >=44px，宽屏 28x28
            {
              borderColor:
                reviewStatus === "reviewed"
                  ? `${theme.colors.statusSuccess}66` // 已阅绿边
                  : reviewStatus === "stale"
                    ? `${theme.colors.statusWarning}88` // 已变更橙边
                    : theme.colors.border, // 未阅常规边
              backgroundColor: pressed
                ? theme.colors.surface2 // 按压底色
                : reviewStatus === "reviewed"
                  ? `${theme.colors.statusSuccess}14` // 已阅浅底
                  : reviewStatus === "stale"
                    ? `${theme.colors.statusWarning}14` // 已变更浅底
                    : theme.colors.surface0, // 常规底色
              opacity: repoBusy || reviewBusy ? 0.45 : 1, // 忙碌淡化反馈
            },
          ]}
        >
          <Icon name={reviewIconName} size={narrow ? 14 : 13} color={reviewIconColor} />
          {narrow ? ( // 窄屏附带文字说明降低误触成本
            <Text style={[styles.narrowFileActionText, { color: reviewIconColor }]}>
              {reviewLabel}
            </Text>
          ) : null}
        </Pressable>

        {/* 2) 单文件 Stage / Unstage 按钮 */}
        {scope === "staged" ? ( // Staged 分组展示 Unstage（Minus）按钮
          <Pressable
            accessibilityRole="button" // 无障碍按钮角色
            accessibilityLabel={`取消暂存 ${file.path}`} // 精确无障碍标签
            disabled={repoBusy} // 仓忙禁用防并发写
            onPress={() => onUnstageFile(repoId, file.path)} // 调用 unstageFile
            style={({ pressed }) => [
              narrow ? styles.narrowFileActionBtn : styles.wideFileActionBtn, // 窄屏 >=44px，宽屏 28x28
              {
                borderColor: `${theme.colors.statusWarning}66`, // 警告橙边标识撤暂存
                backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.statusWarning}12`, // 浅橙底色
                opacity: repoBusy ? 0.45 : 1, // 忙碌淡化
              },
            ]}
          >
            <Icon name="Minus" size={narrow ? 14 : 13} color={theme.colors.statusWarning} />
            {narrow ? ( // 窄屏显示明确动词文案
              <Text style={[styles.narrowFileActionText, { color: theme.colors.statusWarning }]}>
                取消暂存
              </Text>
            ) : null}
          </Pressable>
        ) : ( // Unstaged / Untracked 分组展示 Stage（Plus）按钮
          <Pressable
            accessibilityRole="button" // 无障碍按钮角色
            accessibilityLabel={`暂存 ${file.path}`} // 精确无障碍标签
            disabled={repoBusy} // 仓忙禁用防并发写
            onPress={() => onStageFile(repoId, file.path)} // 调用 stageFile
            style={({ pressed }) => [
              narrow ? styles.narrowFileActionBtn : styles.wideFileActionBtn, // 窄屏 >=44px，宽屏 28x28
              {
                borderColor: `${theme.colors.statusSuccess}66`, // 成功绿边标识暂存
                backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.statusSuccess}12`, // 浅绿底色
                opacity: repoBusy ? 0.45 : 1, // 忙碌淡化
              },
            ]}
          >
            <Icon name="Plus" size={narrow ? 14 : 13} color={theme.colors.statusSuccess} />
            {narrow ? ( // 窄屏显示明确动词文案
              <Text style={[styles.narrowFileActionText, { color: theme.colors.statusSuccess }]}>
                暂存
              </Text>
            ) : null}
          </Pressable>
        )}

        {/* 3) 单文件 Discard 按钮（仅 Unstaged/Untracked 提供，一律经 ConfirmDiscardModal 二次确认） */}
        {scope !== "staged" ? ( // 已暂存区不直接提供破坏性工作树 Discard
          <Pressable
            accessibilityRole="button" // 无障碍按钮角色
            accessibilityLabel={isUntracked ? `删除未跟踪文件 ${file.path}` : `放弃改动 ${file.path}`} // 明确标示删除或还原
            disabled={repoBusy} // 仓忙禁用防连点
            onPress={() =>
              onRequestDiscardFile({ // 唤起二次确认弹窗（绝不静默执行）
                kind: "file", // 文件级 Discard
                repoId, // 所属子仓 ID
                repoAlias, // 所属子仓展示名
                filePath: file.path, // 目标相对路径
                isUntracked, // 标记未跟踪文件以触发高危永久删除警示
              })
            }
            style={({ pressed }) => [
              narrow ? styles.narrowFileActionBtn : styles.wideFileActionBtn, // 窄屏 >=44px，宽屏 28x28
              {
                borderColor: `${theme.colors.statusDanger}66`, // 主题危险红边
                backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.statusDanger}12`, // 主题危险浅底
                opacity: repoBusy ? 0.45 : 1, // 忙碌淡化
              },
            ]}
          >
            <Icon
              name={isUntracked ? "Trash2" : "Undo2"} // Untracked 用 Trash2、已追踪用 Undo2
              size={narrow ? 14 : 13} // 图标尺寸
              color={theme.colors.statusDanger} // 危险红色令牌
            />
            {narrow ? ( // 窄屏显示高辨识动作文字
              <Text style={[styles.narrowFileActionText, { color: theme.colors.statusDanger }]}>
                {isUntracked ? "删除" : "还原"}
              </Text>
            ) : null}
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

interface CommitRowProps {
  readonly commit: RepoCommitItem;
  readonly expanded: boolean;
  readonly theme: PluginTheme;
  readonly onToggle: () => void;
}

function CommitRow({ commit, expanded, theme, onToggle }: CommitRowProps) {
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`提交 ${commit.shortHash} ${commit.subject}`}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.commitRow,
          {
            backgroundColor: expanded
              ? theme.colors.surface2
              : pressed
                ? theme.colors.surface1
                : "transparent",
          },
        ]}
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={13}
          color={theme.colors.foregroundMuted}
        />
        <View
          style={[
            styles.hashPill,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Text style={[styles.hashPillText, { color: theme.colors.accent }]}>
            {commit.shortHash}
          </Text>
        </View>
        <Text numberOfLines={1} style={[styles.commitSubject, { color: theme.colors.foreground }]}>
          {commit.subject || "(无提交说明)"}
        </Text>
      </Pressable>

      {expanded ? (
        <View
          style={[
            styles.commitDetailCard,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Text style={[styles.commitDetailHash, { color: theme.colors.accent }]}>
            {commit.hash}
          </Text>
          <Text style={[styles.commitDetailSubject, { color: theme.colors.foreground }]}>
            {commit.subject || "(无提交说明)"}
          </Text>
          <Text style={[styles.commitDetailMeta, { color: theme.colors.foregroundMuted }]}>
            {commit.author || "Unknown"} · {formatCommitTime(commit.date)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

interface RepoSectionProps {
  readonly workspaceId: string;
  readonly workspaceKey: string;
  readonly repoMeta: RepoBinding;
  readonly repoChanges: RepoChangesItem;
  readonly repoSummary?: RepoSummary;
  readonly repoCollapsed: boolean;
  readonly collapsedGroups: Readonly<Record<string, true>>;
  readonly expandedCommits: Readonly<Record<string, true>>;
  readonly selection: DiffFileSelection | null;
  readonly showInlineDiffPreview: boolean;
  readonly narrowPreviewOpen: boolean;
  readonly narrow: boolean; // 改动原因：透传窄屏标志以驱动热区与双行布局；业务背景：REQ-MRP2001-09；影响范围：RepoChangesSection
  readonly reviewedHashes?: Readonly<Record<string, string>>; // 改动原因：传入持久化已阅映射；业务背景：计算子仓未阅/已变更计数与单文件三态；影响范围：RepoChangesSection
  readonly repoBusy: boolean; // 改动原因：传入当前子仓写操作执行态；业务背景：禁用本仓写按钮防连点；影响范围：RepoChangesSection
  readonly busyReviewKeys: Readonly<Record<string, true>>; // 改动原因：传入单文件已阅请求忙碌表；业务背景：避免同文件重复触发 setFileReviewedRpc；影响范围：RepoChangesSection
  readonly commitFeedback?: RepoCommitFeedback | null; // 改动原因：传入单仓提交/推送反馈与半成功恢复态；业务背景：AC-MRP2001-05；影响范围：RepoCommitBox
  readonly commitResetNonce: number; // 改动原因：传入单仓提交成功复位序号；业务背景：成功清空输入、失败保留手写内容；影响范围：RepoCommitBox
  readonly theme: PluginTheme;
  readonly palette: AtriumPalette;
  readonly onToggleRepo: () => void;
  readonly onToggleGroup: (groupKey: string) => void;
  readonly onToggleCommit: (commitKey: string) => void;
  readonly onSelectFile: (selection: DiffFileSelection) => void;
  readonly onOpenBaseBranchPicker: (repoMeta: RepoBinding) => void; // 改动原因：点击 baseBranch 胶囊打开分支切换弹窗；业务背景：REQ-MRP2001-05；影响范围：RepoChangesSection
  readonly onToggleReviewed: (repoId: string, filePath: string, nextReviewed: boolean) => void; // 改动原因：透传已阅切换回调；业务背景：REQ-MRP2001-06；影响范围：ChangedFileRow
  readonly onStageFile: (repoId: string, filePath: string) => void; // 改动原因：透传文件 Stage 回调；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
  readonly onUnstageFile: (repoId: string, filePath: string) => void; // 改动原因：透传文件 Unstage 回调；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
  readonly onRequestDiscardFile: (target: DiscardTarget) => void; // 改动原因：透传文件 Discard 二次确认回调；业务背景：REQ-MRP2001-02；影响范围：ChangedFileRow
  readonly onRepoCommit: (repoId: string, params: { readonly message: string; readonly amend: boolean; readonly push: boolean }) => void; // 改动原因：透传单仓 Commit/Amend/Commit&Push 回调；业务背景：REQ-MRP2001-03；影响范围：RepoCommitBox
  readonly onRepoPush: (repoId: string) => void; // 改动原因：透传单仓独立 Push 回调；业务背景：REQ-MRP2001-03；影响范围：RepoCommitBox
  readonly onDismissRepoFeedback: (repoId: string) => void; // 改动原因：关闭单仓内联反馈条回调；业务背景：提交区交互完善；影响范围：RepoCommitBox
  readonly onDispatchPrFeedbackToFixModal: (items: readonly DiffReviewComment[]) => void; // Phase 3：PR Checks/评论派单回调
  readonly renderInlineDiff?: () => React.ReactNode;
}

function RepoChangesSection({
  workspaceId,
  workspaceKey,
  repoMeta,
  repoChanges,
  repoSummary,
  repoCollapsed,
  collapsedGroups,
  expandedCommits,
  selection,
  showInlineDiffPreview,
  narrowPreviewOpen,
  narrow, // 改动原因：解构窄屏标志；业务背景：透传子组件与热区控制；影响范围：RepoChangesSection
  reviewedHashes, // 改动原因：解构已阅指纹映射；业务背景：驱动三态与进度计数；影响范围：RepoChangesSection
  repoBusy, // 改动原因：解构子仓写锁忙碌态；业务背景：禁用本仓交互按钮；影响范围：RepoChangesSection
  busyReviewKeys, // 改动原因：解构已阅请求锁；业务背景：防重复点击；影响范围：RepoChangesSection
  commitFeedback, // 改动原因：解构提交反馈态；业务背景：RepoCommitBox 内联状态提示；影响范围：RepoChangesSection
  commitResetNonce, // 改动原因：解构提交成功复位序号；业务背景：RepoCommitBox 输入清空控制；影响范围：RepoChangesSection
  theme,
  palette,
  onToggleRepo,
  onToggleGroup,
  onToggleCommit,
  onSelectFile,
  onOpenBaseBranchPicker, // 改动原因：解构切换对比基准回调；业务背景：REQ-MRP2001-05；影响范围：RepoChangesSection
  onToggleReviewed, // 改动原因：解构已阅切换回调；业务背景：REQ-MRP2001-06；影响范围：RepoChangesSection
  onStageFile, // 改动原因：解构 Stage 回调；业务背景：REQ-MRP2001-01；影响范围：RepoChangesSection
  onUnstageFile, // 改动原因：解构 Unstage 回调；业务背景：REQ-MRP2001-01；影响范围：RepoChangesSection
  onRequestDiscardFile, // 改动原因：解构 Discard 确认回调；业务背景：REQ-MRP2001-02；影响范围：RepoChangesSection
  onRepoCommit, // 改动原因：解构单仓提交回调；业务背景：REQ-MRP2001-03；影响范围：RepoCommitBox
  onRepoPush, // 改动原因：解构单仓独立 Push 回调；业务背景：REQ-MRP2001-03；影响范围：RepoCommitBox
  onDismissRepoFeedback, // 改动原因：解构关闭反馈回调；业务背景：RepoCommitBox；影响范围：RepoChangesSection
  onDispatchPrFeedbackToFixModal,
  renderInlineDiff,
}: RepoSectionProps) {
  const repoColor = worktreeColor(repoMeta.worktreePath || repoMeta.id, palette);
  const branchName = repoSummary?.branch ?? repoChanges.branch ?? repoMeta.branch;
  const baseBranch = resolveEffectiveBaseBranch(repoMeta.baseBranch, repoChanges.baseBranch); // 改动原因：优先采用权威工作区元数据 repoMeta.baseBranch，仅缺省时回退 repoChanges.baseBranch；业务背景：根治 QA-D01 迟到响应回跳与 QA-D07 跨端胶囊陈旧；影响范围：RepoChangesSection Base 胶囊渲染
  const additions =
    repoSummary?.additions ??
    [...repoChanges.staged, ...repoChanges.unstaged].reduce(
      (sum, item) => sum + (item.additions ?? 0),
      0,
    );
  const deletions =
    repoSummary?.deletions ??
    [...repoChanges.staged, ...repoChanges.unstaged].reduce(
      (sum, item) => sum + (item.deletions ?? 0),
      0,
    );
  const reviewStats = useMemo( // 改动原因：计算该仓去重后的未阅/已变更/已阅进度计数；业务背景：REQ-MRP2001-06；影响范围：RepoChangesSection 头部
    () => countRepoReviewStats(repoChanges, reviewedHashes), // 复用纯函数按路径去重统计
    [repoChanges, reviewedHashes], // 依赖变更列表与已阅映射
  ); // 结束审阅进度计算
  const commitCapabilities = useMemo( // 改动原因：安全解析单仓提交能力（旧服务端缺省 fail-closed）；业务背景：03 §6；影响范围：RepoCommitBox
    () => resolveSafeRepoCommitCapabilities(repoChanges, repoSummary), // 解析 canAmend/unpushedCount/worktreeHashes
    [repoChanges, repoSummary], // 依赖子仓变更与摘要
  ); // 结束提交能力计算

  const stagedKey = `${repoMeta.id}:staged`;
  const unstagedKey = `${repoMeta.id}:unstaged`;
  const commitsKey = `${repoMeta.id}:commits`;

  const stagedOpen = !collapsedGroups[stagedKey];
  const unstagedOpen = !collapsedGroups[unstagedKey];
  const commitsOpen = Boolean(collapsedGroups[commitsKey]); // 提交历史默认收起，保持工作区变更优先

  const totalWorkingFiles = repoChanges.staged.length + repoChanges.unstaged.length;

  return (
    <View
      style={[
        styles.repoSection,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
      ]}
    >
      {/* 一级：子仓头部（外层改 View 规避折叠与 baseBranch 胶囊嵌套 Pressable） */}
      <View
        style={[
          styles.repoHeader, // 子仓头部容器
          {
            backgroundColor: theme.colors.surface1, // 保持卡片头浅底色
            borderBottomColor: repoCollapsed ? "transparent" : theme.colors.border, // 折叠隐藏底边线
            borderBottomWidth: repoCollapsed ? 0 : 1, // 展开展示分隔线
          },
        ]}
      >
        {/* 左侧折叠触控区：包含 WorktreeBar、折叠箭头、别名与当前分支胶囊 */}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: !repoCollapsed }}
          accessibilityLabel={`子仓 ${repoMeta.alias}`}
          onPress={onToggleRepo}
          style={({ pressed }) => [
            styles.repoHeaderToggleBtn, // 独立折叠点击区（不包裹 baseBranch 按钮）
            { backgroundColor: pressed ? theme.colors.surface2 : "transparent" }, // 按压态反馈
          ]}
        >
          <WorktreeBar color={repoColor} />
          <Icon
            name={repoCollapsed ? "ChevronRight" : "ChevronDown"}
            size={14}
            color={theme.colors.foregroundMuted}
          />
          <Text numberOfLines={1} style={[styles.repoAlias, { color: theme.colors.foreground }]}>
            {repoMeta.alias}
          </Text>
          <View
            style={[
              styles.branchPill,
              {
                borderColor: withHexAlpha(repoColor, 0.55),
                backgroundColor: withHexAlpha(repoColor, palette.dark ? 0.14 : 0.08),
              },
            ]}
          >
            <Text numberOfLines={1} style={[styles.branchPillText, { color: repoColor }]}>
              {branchName}
            </Text>
          </View>
        </Pressable>

        {/* 可点击切换 Base Branch 胶囊：点击弹出 BranchPicker(mode="base") 仅改对比基准 */}
        <Pressable
          accessibilityRole="button" // 无障碍按钮角色
          accessibilityLabel={`切换 ${repoMeta.alias} 对比基准分支，当前 ${baseBranch}`} // 清晰无障碍标签供 E2E 定位
          disabled={repoBusy} // 子仓写锁期间禁用
          hitSlop={narrow ? 8 : 4} // 窄屏扩大热区满足 >=44px 触控友好
          onPress={() => onOpenBaseBranchPicker(repoMeta)} // 打开对比基准分支选择弹窗
          style={({ pressed }) => [
            styles.baseBranchPillBtn, // 对比基准可点胶囊样式
            narrow ? styles.baseBranchPillBtnNarrow : null, // 窄屏加高热区
            {
              borderColor: theme.colors.border, // 主题边框色
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0, // 主题底色
              opacity: repoBusy ? 0.5 : 1, // 忙碌淡化
            },
          ]}
        >
          <Icon name="GitBranch" size={11} color={theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={[styles.baseBranchText, { color: theme.colors.foregroundMuted }]}>
            ← {baseBranch}
          </Text>
        </Pressable>

        {/* 子仓未阅 / 已变更审阅进度微标 */}
        {reviewStats.total > 0 ? ( // 存在工作区变更文件时展示未阅与已变更进度
          <View style={styles.repoReviewBadges}>
            {reviewStats.unreviewed > 0 ? ( // 存在未阅文件时展示未阅计数
              <View
                style={[
                  styles.reviewCountPill, // 未阅计数胶囊
                  {
                    borderColor: theme.colors.border, // 常规边框
                    backgroundColor: theme.colors.surface0, // 浅底
                  },
                ]}
              >
                <Text style={[styles.reviewCountText, { color: theme.colors.foregroundMuted }]}>
                  未阅 {reviewStats.unreviewed}
                </Text>
              </View>
            ) : null}
            {reviewStats.stale > 0 ? ( // 存在已变更待重审文件时醒目展示橙色计数
              <View
                style={[
                  styles.reviewCountPill, // 已变更计数胶囊
                  {
                    borderColor: theme.colors.statusWarning, // 警告橙边
                    backgroundColor: `${theme.colors.statusWarning}18`, // 警告浅底
                  },
                ]}
              >
                <Text style={[styles.reviewCountText, { color: theme.colors.statusWarning }]}>
                  已变更 {reviewStats.stale}
                </Text>
              </View>
            ) : null}
            {reviewStats.unreviewed === 0 && reviewStats.stale === 0 ? ( // 全部文件已阅时展示绿色完成微标
              <View
                style={[
                  styles.reviewCountPill, // 全已阅完成胶囊
                  {
                    borderColor: `${theme.colors.statusSuccess}66`, // 绿边
                    backgroundColor: `${theme.colors.statusSuccess}14`, // 绿浅底
                  },
                ]}
              >
                <Text style={[styles.reviewCountText, { color: theme.colors.statusSuccess }]}>
                  已阅 {reviewStats.reviewed}/{reviewStats.total}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        <View style={styles.repoHeaderRight}>
          <DiffStat additions={additions} deletions={deletions} palette={palette} />
        </View>
      </View>

      {!repoCollapsed ? (
        <View style={styles.repoBody}>
          {repoChanges.error ? (
            <View
              style={[
                styles.repoErrorBanner,
                {
                  borderColor: theme.colors.statusDanger,
                  backgroundColor: `${theme.colors.statusDanger}14`,
                },
              ]}
            >
              <Text style={[styles.repoErrorText, { color: theme.colors.statusDanger }]}>
                采集变更失败：{repoChanges.error}
              </Text>
            </View>
          ) : null}

          {totalWorkingFiles === 0 && repoChanges.commits.length === 0 && !repoChanges.error ? (
            <Text style={[styles.cleanHint, { color: theme.colors.foregroundMuted }]}>
              工作区干净（无未提交变更或本地领先提交）
            </Text>
          ) : null}

          {/* 二级：Staged */}
          {repoChanges.staged.length > 0 ? (
            <View>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: stagedOpen }}
                onPress={() => onToggleGroup(stagedKey)}
                style={({ pressed }) => [
                  styles.groupHeader,
                  { backgroundColor: pressed ? theme.colors.surface1 : "transparent" },
                ]}
              >
                <Icon
                  name={stagedOpen ? "ChevronDown" : "ChevronRight"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={[styles.groupTitle, { color: theme.colors.statusSuccess }]}>
                  Staged ({repoChanges.staged.length})
                </Text>
              </Pressable>
              {stagedOpen
                ? repoChanges.staged.map((file) => {
                    const candidate: DiffFileSelection = {
                      repoId: repoMeta.id,
                      path: file.path,
                      scope: "staged",
                      commitSha: null,
                    };
                    const isSelected = isSameSelection(selection, candidate);
                    const fileReviewStatus = resolveFileReviewStatus({ // 改动原因：计算该 Staged 文件的三态已阅状态；业务背景：Stage/Unstage 不误清已阅；影响范围：Staged 列表行
                      repoId: repoMeta.id, // 当前子仓 ID
                      filePath: file.path, // 文件相对路径
                      reviewedHashes, // 工作区持久化已阅映射
                      worktreeHashes: commitCapabilities.worktreeHashes, // 服务端最新组合指纹
                    }); // 结束状态判定
                    const reviewKey = toReviewedFileKey(repoMeta.id, file.path); // 构造单文件已阅锁键名
                    return (
                      <View key={`staged:${file.path}`}>
                        <ChangedFileRow
                          file={file}
                          repoId={repoMeta.id}
                          repoAlias={repoMeta.alias} // 传入子仓别名
                          scope="staged"
                          selected={isSelected}
                          narrow={narrow} // 传入窄屏标志
                          reviewStatus={fileReviewStatus} // 传入已阅三态
                          repoBusy={repoBusy} // 传入子仓写锁状态
                          reviewBusy={Boolean(busyReviewKeys[reviewKey])} // 传入单文件已阅请求锁
                          theme={theme}
                          palette={palette}
                          onSelect={onSelectFile}
                          onToggleReviewed={onToggleReviewed} // 绑定已阅切换
                          onStageFile={onStageFile} // 绑定 Stage
                          onUnstageFile={onUnstageFile} // 绑定 Unstage
                          onRequestDiscardFile={onRequestDiscardFile} // 绑定 Discard 确认弹窗
                        />
                        {showInlineDiffPreview && narrowPreviewOpen && isSelected
                          ? renderInlineDiff?.()
                          : null}
                      </View>
                    );
                  })
                : null}
            </View>
          ) : null}

          {/* 二级：Unstaged (含 Untracked) */}
          {repoChanges.unstaged.length > 0 ? (
            <View>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: unstagedOpen }}
                onPress={() => onToggleGroup(unstagedKey)}
                style={({ pressed }) => [
                  styles.groupHeader,
                  { backgroundColor: pressed ? theme.colors.surface1 : "transparent" },
                ]}
              >
                <Icon
                  name={unstagedOpen ? "ChevronDown" : "ChevronRight"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={[styles.groupTitle, { color: theme.colors.statusWarning }]}>
                  Unstaged ({repoChanges.unstaged.length})
                </Text>
              </Pressable>
              {unstagedOpen
                ? repoChanges.unstaged.map((file) => {
                    const scope = resolveUnstagedItemScope(file);
                    const candidate: DiffFileSelection = {
                      repoId: repoMeta.id,
                      path: file.path,
                      scope,
                      commitSha: null,
                    };
                    const isSelected = isSameSelection(selection, candidate);
                    const fileReviewStatus = resolveFileReviewStatus({ // 改动原因：计算该 Unstaged/Untracked 文件三态已阅状态；业务背景：REQ-MRP2001-06；影响范围：Unstaged 列表行
                      repoId: repoMeta.id, // 当前子仓 ID
                      filePath: file.path, // 文件相对路径
                      reviewedHashes, // 持久化已阅映射
                      worktreeHashes: commitCapabilities.worktreeHashes, // 最新组合指纹
                    }); // 结束状态判定
                    const reviewKey = toReviewedFileKey(repoMeta.id, file.path); // 构造单文件已阅锁键名
                    return (
                      <View key={`${scope}:${file.path}`}>
                        <ChangedFileRow
                          file={file}
                          repoId={repoMeta.id}
                          repoAlias={repoMeta.alias} // 传入子仓别名
                          scope={scope}
                          selected={isSelected}
                          narrow={narrow} // 传入窄屏标志
                          reviewStatus={fileReviewStatus} // 传入已阅三态
                          repoBusy={repoBusy} // 传入子仓写锁状态
                          reviewBusy={Boolean(busyReviewKeys[reviewKey])} // 传入单文件已阅请求锁
                          theme={theme}
                          palette={palette}
                          onSelect={onSelectFile}
                          onToggleReviewed={onToggleReviewed} // 绑定已阅切换
                          onStageFile={onStageFile} // 绑定 Stage
                          onUnstageFile={onUnstageFile} // 绑定 Unstage
                          onRequestDiscardFile={onRequestDiscardFile} // 绑定 Discard 确认弹窗
                        />
                        {showInlineDiffPreview && narrowPreviewOpen && isSelected
                          ? renderInlineDiff?.()
                          : null}
                      </View>
                    );
                  })
                : null}
            </View>
          ) : null}

          {/* 二级：Commits */}
          {repoChanges.commits.length > 0 ? (
            <View>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: commitsOpen }}
                onPress={() => onToggleGroup(commitsKey)}
                style={({ pressed }) => [
                  styles.groupHeader,
                  { backgroundColor: pressed ? theme.colors.surface1 : "transparent" },
                ]}
              >
                <Icon
                  name={commitsOpen ? "ChevronDown" : "ChevronRight"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
                <Text style={[styles.groupTitle, { color: theme.colors.foregroundMuted }]}>
                  Commits ({repoChanges.commits.length})
                </Text>
              </Pressable>
              {commitsOpen
                ? repoChanges.commits.map((commit) => {
                    const commitKey = `${repoMeta.id}:${commit.hash}`;
                    return (
                      <CommitRow
                        key={commitKey}
                        commit={commit}
                        expanded={Boolean(expandedCommits[commitKey])}
                        theme={theme}
                        onToggle={() => onToggleCommit(commitKey)}
                      />
                    );
                  })
                : null}
            </View>
          ) : null}

          {/* Phase 3：按需展开/刷新单仓 PR Checks & Review 评论并直连 FixCommentsModal 派修 */}
          <PrFeedbackSection
            workspaceId={workspaceId}
            workspaceKey={workspaceKey}
            repo={repoMeta}
            narrow={narrow}
            theme={theme}
            onDispatchToFixModal={onDispatchPrFeedbackToFixModal}
          />

          {/* 底部单仓提交与推送表单区（REQ-MRP2001-03：Commit / Amend / Commit & Push / 独立 Push） */}
          <RepoCommitBox
            repoId={repoMeta.id} // 目标子仓 ID
            repoAlias={repoMeta.alias} // 子仓展示名
            capabilities={commitCapabilities} // 安全解析后的能力快照（旧服务端 fail-closed）
            busy={repoBusy} // 同仓写操作忙碌态
            narrow={narrow} // 窄屏触控热区开关
            feedback={commitFeedback} // 内联反馈与半成功恢复状态
            resetNonce={commitResetNonce} // 提交成功时递增清空输入
            theme={theme} // Paseo 宿主主题色板
            onCommit={(params) => onRepoCommit(repoMeta.id, params)} // 派发单仓 Commit / Commit & Push
            onPush={() => onRepoPush(repoMeta.id)} // 派发单仓独立 Push（含半成功仅重试 Push）
            onDismissFeedback={() => onDismissRepoFeedback(repoMeta.id)} // 关闭内联提示条
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * Phase 2：Changes 面板顶部渲染局部容错挂起成员（pendingMembers）横幅，提供 Retry 与移除占位。
 */
function PendingMembersBanner({
  hostId,
  workspaceId,
  pendingMembers,
  theme,
}: {
  readonly hostId: string;
  readonly workspaceId: string;
  readonly pendingMembers: readonly PendingRepoMember[];
  readonly theme: PluginTheme;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const retryPendingMember = useRpc(retryPendingMemberRpc);
  const dropPendingMember = useRpc(dropPendingMemberRpc);
  const [busyById, setBusyById] = useState<Record<string, true>>({});

  if (pendingMembers.length === 0) {
    return null;
  }

  const runMemberAction = async (memberId: string, action: () => Promise<void>) => {
    if (busyById[memberId]) return;
    setBusyById((prev) => ({ ...prev, [memberId]: true }));
    try {
      await action();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: [...buildSummaryQueryKey(hostId, workspaceId)] });
      setBusyById((prev) => {
        const next = { ...prev };
        delete next[memberId];
        return next;
      });
    }
  };

  return (
    <View
      style={[
        styles.pendingMembersBanner,
        {
          borderBottomColor: theme.colors.border,
          backgroundColor: `${theme.colors.statusWarning}12`,
        },
      ]}
    >
      {pendingMembers.map((member) => {
        const display = resolvePendingMemberDisplayState(member);
        const canRetry = display.canRetryOrDrop;
        const busy = Boolean(busyById[member.memberId]);
        const stateText = display.stateText;
        const accentColor = display.isDangerTone ? theme.colors.statusDanger : theme.colors.statusWarning;
        return (
          <View
            key={member.memberId}
            style={[
              styles.pendingMemberRow,
              {
                borderColor: `${accentColor}44`,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            <Icon name="AlertTriangle" size={14} color={accentColor} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text numberOfLines={1} style={[styles.pendingMemberTitle, { color: theme.colors.foreground }]}>
                {member.alias} · {stateText}
              </Text>
              {member.failure?.message ? (
                <Text numberOfLines={2} style={[styles.pendingMemberMsg, { color: theme.colors.foregroundMuted }]}>
                  {member.failure.message}
                </Text>
              ) : null}
            </View>
            {canRetry ? (
              <View style={styles.pendingMemberActions}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Retry ${member.alias}`}
                  disabled={busy}
                  onPress={() =>
                    void runMemberAction(member.memberId, async () => {
                      const res = await retryPendingMember({ workspaceId, memberId: member.memberId });
                      toast.show(`已重新挂回子仓 ${res.added.alias}`, { variant: "success" });
                    })
                  }
                  style={({ pressed }) => [
                    styles.pendingMemberBtn,
                    {
                      borderColor: theme.colors.accent,
                      backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.accent}18`,
                      opacity: busy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="RefreshCw" size={12} color={theme.colors.accent} />
                  <Text style={[styles.pendingMemberBtnText, { color: theme.colors.accent }]}>Retry</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`移除占位 ${member.alias}`}
                  disabled={busy}
                  onPress={() =>
                    void runMemberAction(member.memberId, async () => {
                      await dropPendingMember({ workspaceId, memberId: member.memberId });
                      toast.show(`已移除占位 ${member.alias}`, { variant: "success" });
                    })
                  }
                  style={({ pressed }) => [
                    styles.pendingMemberBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                      opacity: busy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="Trash2" size={12} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.pendingMemberBtnText, { color: theme.colors.foregroundMuted }]}>
                    移除占位
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

interface MultiRepoChangesBodyProps extends MultiRepoChangesPanelProps {
  readonly meta: MultiRepoMeta;
  readonly workspaceRef: WorkspaceRef | null; // 改动原因：接收外层已解析的当前工作区 WorkspaceRef 句柄；业务背景：FixCommentsModal 新建会话使用 workspaces.ref(workspaceRef ?? workspaceId)；影响范围：MultiRepoChangesBody
  readonly workspaceName?: string; // 改动原因：接收工作区展示名；业务背景：新建聚合 Lead 会话默认标题展示；影响范围：FixCommentsModal
}

function MultiRepoChangesBody({
  workspaceId,
  workspaceRef, // 精确工作区句柄引用
  workspaceName, // 工作区展示名
  host,
  meta,
  theme,
  layout,
  onOpenWorkspaceTab,
}: MultiRepoChangesBodyProps) {
  const paseo = usePaseo(); // 改动原因：获取当前宿主 Paseo 0.18.1 客户端实例；业务背景：用于 Fix comments 投递与默认模型解析；影响范围：MultiRepoChangesBody
  const palette = useMemo(() => createAtriumPalette(theme.colors), [theme.colors]);
  const uiState = useUiStore();
  const queryClient = useQueryClient();
  const toast = useToast(); // 改动原因：接入宿主 Toast 通知；业务背景：Phase 2 写操作与错误即时反馈；影响范围：MultiRepoChangesBody
  // S6: 按 host.id + workspaceId 构造作用域键隔离聚焦子仓状态与 React Query 缓存
  const workspaceKey = toHostScopedKey(host.id, workspaceId);

  // 改动原因：参照 MultiRepoSidebar.tsx L1765-1800 经 useAgents groupBy 投影本工作区实时 Agent 快照（含完整运行态/后台工作/标签/metadata/cwd）；业务背景：支撑 Fix comments 3 级默认路由与确认瞬间二次复核；影响范围：MultiRepoChangesBody
  const workspaceAgentGroups = useAgents({ // 实时订阅当前工作区全量会话快照
    hosts: [host.id], // 严格限定当前面板宿主避免跨机串台
    where: useCallback(
      (agent: { readonly hostId: string; readonly workspaceId: string }) =>
        agent.hostId === host.id && agent.workspaceId === workspaceId, // 仅保留当前多仓工作区会话
      [host.id, workspaceId],
    ),
    orderBy: ["createdAt", "asc"], // 保持确定性投影顺序
    groupBy: (a) =>
      JSON.stringify({ // 投影路由与运行态复核所需的全量字段
        id: a.id, // 会话 ID
        hostId: a.hostId, // 所属宿主 ID
        workspaceId: a.workspaceId, // 所属工作区 ID
        provider: a.provider, // Provider/Model 标识
        status: a.status, // 实时运行态（initializing/idle/running/error/closed）
        backgroundWork: a.backgroundWork, // 后台任务计数（>0 视为忙碌）
        background: a.background, // 隐藏后台 helper 标记
        title: a.title, // 会话标题
        cwd: a.cwd, // 工作目录
        parentAgent: a.parentAgent ? { id: a.parentAgent.id, key: a.parentAgent.key } : null, // 父会话引用
        parentAgentId: a.parentAgentId, // 父会话 ID
        labels: a.labels, // 标签映射（含 multi_repo_id 等）
        metadata: a.metadata, // 结构化元数据（含子仓归属元数据）
        createdAt: a.createdAt, // 创建时间
        updatedAt: a.updatedAt, // 最近更新时间
        lastActivityAt: a.lastActivityAt, // 最近活跃时间
      }),
  });

  const workspaceAgents = useMemo<FixCommentAgentSnapshot[]>(() => { // 解析投影后的实时 Agent 快照并附带 AgentRef
    const items: FixCommentAgentSnapshot[] = []; // 收集有效快照
    for (const group of workspaceAgentGroups) { // 遍历分组投影
      const ref = group.items[0]; // 读取真实 AgentRef
      if (!ref) continue; // 忽略空组
      try {
        const parsed = JSON.parse(group.key) as Omit<FixCommentAgentSnapshot, "ref">; // 反序列化投影字段
        items.push({ ...parsed, ref }); // 合并真实句柄引用
      } catch {
        // 忽略异常投影项，避免影响其余会话路由
      } // 结束异常捕获
    } // 结束循环
    return items; // 返回实时快照列表
  }, [workspaceAgentGroups]); // 随实时投影更新

  // 改动原因：用 useRef 持续维护最新实时 Agent 快照，供 FixCommentsModal 确认瞬间二次复核读取（绝不依赖过期闭包）；业务背景：TC-MRP2001-25；影响范围：FixCommentsModal
  const latestAgentsRef = useRef<readonly FixCommentAgentSnapshot[]>(workspaceAgents); // 初始化为当前快照
  latestAgentsRef.current = workspaceAgents; // 渲染期同步保持最新引用
  const getLatestAgents = useCallback((): readonly FixCommentAgentSnapshot[] => { // 暴露稳定读取器
    return latestAgentsRef.current; // 确认瞬间读取实时运行态快照
  }, []); // 引用恒定不触发子组件无效重渲染
  // 改动原因：用 useRef 持续维护最新子仓绑定列表（P1-07）；业务背景：供 FixCommentsModal 确认瞬间重算目标仓合法候选集，防止弹窗打开期间 attach/detach 致闭包陈旧；影响范围：FixCommentsModal
  const latestReposRef = useRef<readonly RepoBinding[]>(meta.repos); // 初始化为当前子仓列表
  latestReposRef.current = meta.repos; // 渲染期同步最新子仓绑定引用
  const getLatestRepos = useCallback((): readonly RepoBinding[] => { // 暴露稳定最新子仓读取器
    return latestReposRef.current; // 确认瞬间读取最新子仓绑定集合
  }, []); // 引用恒定不触发重渲染

  const getWorkspaceSummary = useRpc(getWorkspaceSummaryRpc);
  const getRepoChanges = useRpc(getRepoChangesRpc);
  const getFileDiff = useRpc(getFileDiffRpc);
  const gitAction = useRpc(gitActionRpc); // 改动原因：绑定单仓 Git 写操作 RPC；业务背景：CONTRACT-MRP2001-01；影响范围：文件/Hunk/提交/推送
  const batchCommit = useRpc(batchCommitRpc); // 改动原因：绑定跨仓批量提交 RPC；业务背景：CONTRACT-MRP2001-02；影响范围：BatchCommitModal
  const setBaseBranch = useRpc(setBaseBranchRpc); // 改动原因：绑定切换对比基准分支 RPC；业务背景：CONTRACT-MRP2001-03；影响范围：Base 分支弹窗
  const setFileReviewed = useRpc(setFileReviewedRpc); // 改动原因：绑定文件已阅切换 RPC；业务背景：CONTRACT-MRP2001-04；影响范围：已阅按钮
  const listBranches = useRpc(listBranchesRpc); // 改动原因：绑定单仓分支查询 RPC；业务背景：为 Base 分支选择器提供本地/远端分支全集；影响范围：Base 分支弹窗

  const [panelWidth, setPanelWidth] = useState(layout.compact ? 380 : 840);
  const [liveSummary, setLiveSummary] = useState<WorkspaceSummary | null>(null);
  // 与 liveSummary 成对记录其所属 host+workspace 作用域键，防止跨 Host 同裸 workspaceId 时首帧旧摘要泄漏
  const [liveSummaryScopeKey, setLiveSummaryScopeKey] = useState<string | null>(null);
  const [filterRepoId, setFilterRepoId] = useState(
    (uiState.focusedRepoByWorkspace[workspaceKey] ?? null) as string | null,
  );
  const [selection, setSelection] = useState<DiffFileSelection | null>(null);
  const [narrowPreviewOpen, setNarrowPreviewOpen] = useState(false);
  const [maxLines, setMaxLines] = useState(DEFAULT_MAX_DIFF_LINES);
  const [collapsedRepos, setCollapsedRepos] = useState<Record<string, true>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, true>>({});
  const [expandedCommits, setExpandedCommits] = useState<Record<string, true>>({});
  const [busyRepoIds, setBusyRepoIds] = useState<Record<string, true>>({}); // 改动原因：维护按仓写操作忙碌状态；业务背景：禁用本仓按钮防并发连点；影响范围：MultiRepoChangesBody
  const busyRepoIdsRef = useRef<Record<string, true>>({}); // 改动原因：同步锁 ref 防止同一渲染帧内重复发起同仓写 RPC；业务背景：前端防连点兜底；影响范围：runGitAction
  const [busyReviewKeys, setBusyReviewKeys] = useState<Record<string, true>>({}); // 改动原因：维护按文件已阅请求忙碌表；业务背景：防重复触发 setFileReviewedRpc；影响范围：已阅按钮
  const busyReviewKeysRef = useRef<Record<string, true>>({}); // 改动原因：已阅同步锁 ref；业务背景：避免同帧连点；影响范围：handleToggleFileReviewed
  const [repoFeedbackById, setRepoFeedbackById] = useState<Record<string, RepoCommitFeedback | null>>({}); // 改动原因：记录各子仓提交/推送及半成功恢复反馈；业务背景：AC-MRP2001-05；影响范围：RepoCommitBox
  const [repoResetNonceById, setRepoResetNonceById] = useState<Record<string, number>>({}); // 改动原因：提交成功递增复位序号清空输入框；业务背景：失败保留用户输入、成功清空输入；影响范围：RepoCommitBox
  const [discardTarget, setDiscardTarget] = useState<DiscardTarget | null>(null); // 改动原因：控制 ConfirmDiscardModal 当前待确认目标；业务背景：REQ-MRP2001-02；影响范围：ConfirmDiscardModal
  const [discardSubmitting, setDiscardSubmitting] = useState(false); // 改动原因：控制 Discard 提交中防重复点击；业务背景：ConfirmDiscardModal；影响范围：MultiRepoChangesBody
  const [discardError, setDiscardError] = useState<string | null>(null); // 改动原因：记录 Discard 失败脱敏原因；业务背景：ConfirmDiscardModal 内联报错；影响范围：MultiRepoChangesBody
  const [batchCommitOpen, setBatchCommitOpen] = useState(false); // 改动原因：控制跨仓批量提交弹窗显隐；业务背景：REQ-MRP2001-04；影响范围：BatchCommitModal
  const [fixCommentsOpen, setFixCommentsOpen] = useState(false); // 改动原因：控制 Fix comments 跨仓派修弹窗显隐；业务背景：REQ-MRP2001-08；影响范围：FixCommentsModal
  const [prDispatchComments, setPrDispatchComments] = useState<DiffReviewComment[] | null>(null); // Phase 3：临时承载从 PR 反馈区勾选派单的条目
  const [baseBranchRepo, setBaseBranchRepo] = useState<RepoBinding | null>(null); // 改动原因：记录正在切换对比基准的目标子仓；业务背景：REQ-MRP2001-05；影响范围：Base 分支弹窗
  const [baseBranchDraft, setBaseBranchDraft] = useState(""); // 改动原因：受控维护弹窗内拟切换的目标基准分支名；业务背景：BranchPicker(mode="base")；影响范围：Base 分支弹窗
  const [baseBranchSubmitting, setBaseBranchSubmitting] = useState(false); // 改动原因：控制切换基准提交忙碌态；业务背景：防连点；影响范围：Base 分支弹窗
  const [baseBranchError, setBaseBranchError] = useState<string | null>(null); // 改动原因：记录切换基准失败脱敏提示；业务背景：弹窗内联报错；影响范围：Base 分支弹窗
  const prevMetaFingerprintRef = useRef<string | undefined>(undefined); // 改动原因：保存 watchSummary 最近一次 metaFingerprint 基线；业务背景：03 §4.7 L715 冷启动建基线与跨端即时刷新；影响范围：watchSummarySubscription

  const focusedRepoId = uiState.focusedRepoByWorkspace[workspaceKey] ?? null;

  // 改动原因：切换工作区时重置 metaFingerprint 基线与局部瞬态状态；业务背景：避免跨工作区残留旧基线或反馈；影响范围：MultiRepoChangesBody
  useEffect(() => {
    prevMetaFingerprintRef.current = undefined; // 清空基线使新工作区首包按冷启动建基线
    setLiveSummary(null); // 清空旧工作区实时摘要
    setLiveSummaryScopeKey(null); // 同步清空摘要所属 host+workspace 作用域键
    setRepoFeedbackById({}); // 清空旧工作区提交反馈
    setDiscardTarget(null); // 关闭旧弹窗
    setBaseBranchRepo(null); // 关闭旧切 Base 弹窗
    setBatchCommitOpen(false); // 关闭旧批量提交弹窗
    setFixCommentsOpen(false); // 改动原因：切换工作区时关闭旧工作区 Fix comments 弹窗防止跨工作区误发；业务背景：Host/工作区隔离；影响范围：MultiRepoChangesBody
    setPrDispatchComments(null); // 切换工作区时清空临时 PR 反馈派单条目
  }, [workspaceKey]); // 仅在 host+workspace 切换时重置

  // 侧边栏切换聚焦子仓时，自动同步面板过滤条与展开状态
  useEffect(() => {
    setFilterRepoId(focusedRepoId);
    if (focusedRepoId) {
      setCollapsedRepos((prev) => {
        if (!prev[focusedRepoId]) return prev;
        const next = { ...prev };
        delete next[focusedRepoId];
        return next;
      });
    }
  }, [focusedRepoId]);

  // 改动原因：MRS-001 切片 5 加固——当工作区成员缩减（侧栏移除、跨端或 Agent 卸载子仓）时自动回退焦点/过滤并清理失效选区与 Phase 2 弹窗；
  // 业务背景：防止已移除子仓在 filterRepoId、focusedRepoByWorkspace、selection、discardTarget、baseBranchRepo 中残留引发报错或幽灵选区；
  // 影响范围：MultiRepoChangesBody。
  useEffect(() => {
    const remainingRepoIds = meta.repos.map((repo) => repo.id); // 提取当前仍有效的全部子仓 ID
    const reconciled = reconcileChangesPanelReposState({ // 复用纯函数判定所有维度失效状态
      remainingRepoIds, // 剩余子仓 ID 列表
      focusedRepoId, // 全局持久化聚焦子仓
      filterRepoId, // 面板局部过滤子仓
      selectionRepoId: selection?.repoId ?? null, // 当前选区所属子仓
      discardTargetRepoId: discardTarget?.repoId ?? null, // 当前 Discard 弹窗所属子仓
      baseBranchRepoId: baseBranchRepo?.id ?? null, // 当前切 Base 弹窗所属子仓
    }); // 结束对齐计算
    if (remainingRepoIds.length > 0) { // 改动原因：MRS-001 F2 P1-06 用权威非空成员清单对账清理本工作区全部已移除子仓（含非聚焦兄弟仓）的批注、折叠键与失效焦点；业务背景：补齐原先仅焦点失效才清理的缺口，且幂等无变更时不触发多余重渲染；影响范围：MultiRepoChangesBody
      reconcileWorkspaceReposUiState(workspaceKey, remainingRepoIds); // 一次性原子对账清理所有已不在权威清单中的子仓残留状态
    } else if (reconciled.focusedRepoStale && focusedRepoId) { // 兜底空清单且原聚焦失效场景，仅精准清理原聚焦子仓
      cleanupDetachedRepoUiState(workspaceKey, focusedRepoId, remainingRepoIds); // 清理原聚焦仓残留键
    } // 结束权威成员对账清理
    if (reconciled.filterRepoStale) { // 局部过滤条指向已移除子仓时立即回退首剩余仓或 null
      setFilterRepoId(reconciled.nextFilterRepoId); // 同步刷新面板过滤态
    } // 结束过滤回退
    if (reconciled.shouldClearSelection) { // 选区指向已移除子仓时立即清零并关闭窄屏预览防幽灵 Diff
      setSelection(null); // 清空失效选区
      setNarrowPreviewOpen(false); // 关闭窄屏失效预览
    } // 结束选区清理
    if (reconciled.shouldClearDiscardTarget) { // Discard 确认弹窗指向已移除子仓时自动关闭
      setDiscardTarget(null); // 清空失效目标
      setDiscardError(null); // 清空报错
    } // 结束 Discard 弹窗清理
    if (reconciled.shouldClearBaseBranchRepo) { // 切 Base 弹窗指向已移除子仓时自动关闭
      setBaseBranchRepo(null); // 清空失效目标仓
      setBaseBranchError(null); // 清空报错
    } // 结束切 Base 弹窗清理
  }, [
    baseBranchRepo?.id,
    discardTarget?.repoId,
    filterRepoId,
    focusedRepoId,
    meta.repos,
    selection?.repoId,
    workspaceKey,
  ]); // 监听成员列表与所有按仓局部态变化

  const summaryQueryKey = useMemo( // 改动原因：复用 buildSummaryQueryKey 统一摘要查询键；业务背景：与 computeCacheInvalidationKeys 精确对齐；影响范围：summaryQuery 与订阅回写
    () => [...buildSummaryQueryKey(host.id, workspaceId)], // 生成 [multiRepo, summary, hostId, workspaceId]
    [host.id, workspaceId], // 依赖 host 与工作区 ID
  ); // 结束查询键缓存

  // 初次加载工作区 Summary（用于获取各子仓初始 fingerprint）
  const summaryQuery = useQuery({
    queryKey: summaryQueryKey, // 使用统一摘要查询键
    queryFn: () => getWorkspaceSummary({ workspaceId }),
    staleTime: 30_000,
  });

  // 接入服务端基于真实 gitDir 的防抖 Subscription（严禁客户端轮询）
  const subscriptionState = useSubscription(
    watchSummarySubscription,
    { workspaceId },
    useCallback(
      (event: WorkspaceSummary) => {
        if (event.workspaceId !== workspaceId) return;
        setLiveSummary(event);
        setLiveSummaryScopeKey(workspaceKey);
        queryClient.setQueryData(summaryQueryKey, event);
        // 改动原因：按 03 §4.7 L715 用 evaluateMetaFingerprintUpdate 闭环冷启动与跨端元数据刷新；业务背景：setBaseBranch/setFileReviewed 通过 metaFingerprint 广播驱动对端刷新；影响范围：watchSummarySubscription
        const fpTransition = evaluateMetaFingerprintUpdate(
          prevMetaFingerprintRef.current, // 上一次基线（冷启动为 undefined）
          event.metaFingerprint, // 本次服务端推送的元数据指纹
        ); // 评估指纹变迁
        prevMetaFingerprintRef.current = fpTransition.nextBaseline; // 推进本地指纹基线
        // S5-cli + Phase 2: 拓扑变更或元数据指纹建基线/变动时失效共享工作区元数据前缀
        if (
          fpTransition.shouldInvalidateWorkspacesMeta || // 冷启动建基线或跨端变更立即失效元数据
          hasRepoTopologyChanged(
            meta.repos.map((r) => r.id),
            event.repos.map((r) => r.repoId),
          )
        ) {
          void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        }
      },
      [meta.repos, queryClient, summaryQueryKey, workspaceId, workspaceKey],
    ),
  );

  // 改动原因：优先取 summaryQuery.data（同步承接 setQueryData 与 invalidateQueries 重拉结果），且 liveSummary 仅在 workspaceScopeKey 与 workspaceId 同时匹配时参与派生；
  // 业务背景：03 §4.7 + 修复切仓或跨 Host 同裸 workspaceId 首帧 useEffect 未清空旧 liveSummary 导致误用旧 fingerprint 或触发 initial get_repo_changes。
  const { effectiveSummary, summaryReady } = resolveScopedWorkspaceSummary({
    workspaceId,
    workspaceScopeKey: workspaceKey,
    summaryData: summaryQuery.data,
    summaryIsSuccess: summaryQuery.isSuccess,
    liveSummary,
    liveSummaryScopeKey,
  });

  const summaryByRepoId = useMemo(() => {
    const map = new Map<string, RepoSummary>();
    if (effectiveSummary) {
      for (const repo of effectiveSummary.repos) {
        map.set(repo.repoId, repo);
      }
    }
    return map;
  }, [effectiveSummary]);

  // 改动原因：区分 summary pending 与 summary ready/liveSummary 到达后缺仓：
  // pending 时禁用 get_repo_changes 避免首屏 "initial" 双拉；summary 已就绪但缺该仓或 summary 失败时允许一次 "initial" 查询，避免把 disabled fallback 当作真实空结果。
  const repoQueries = useQueries({
    queries: meta.repos.map((repo) => {
      const { enabled, repoFingerprint } = resolveRepoChangesQueryState({
        summaryFingerprint: summaryByRepoId.get(repo.id)?.fingerprint,
        summaryReady,
        summaryFailed: summaryQuery.isError,
      });
      return {
        queryKey: buildRepoChangesDetailQueryKey( // 改动原因：将权威 repo.baseBranch 纳入单仓变更明细查询键；业务背景：QA-D01 隔离迟到旧请求、QA-D07 跨端自动重拉新 Base 明细；影响范围：get_repo_changes 缓存
          host.id, // 当前宿主 ID
          workspaceId, // 当前工作区 ID
          repo.id, // 目标子仓 ID
          repoFingerprint, // 当前子仓 Git 工作树指纹
          repo.baseBranch, // 权威元数据对比基准分支
        ),
        enabled,
        queryFn: () => getRepoChanges({ workspaceId, repoId: repo.id }),
        staleTime: Number.POSITIVE_INFINITY,
      };
    }),
  });

  const repoMetaMap = useMemo(() => {
    const map = new Map<string, RepoBinding>();
    for (const repo of meta.repos) {
      map.set(repo.id, repo);
    }
    return map;
  }, [meta.repos]);

  const repoChangesList = useMemo<RepoChangesItem[]>(() => {
    return meta.repos.map((repo, index) => {
      const queryResult = repoQueries[index];
      const item = queryResult?.data?.repos?.[0];
      if (item) return item;
      return buildFallbackRepoChanges(repo, summaryByRepoId.get(repo.id));
    });
  }, [meta.repos, repoQueries, summaryByRepoId]);

  const repoChangesById = useMemo(() => {
    const map = new Map<string, RepoChangesItem>();
    for (const item of repoChangesList) {
      map.set(item.repoId, item);
    }
    return map;
  }, [repoChangesList]);

  const workspaceSummary = useMemo(
    () => summarizeWorkspaceChanges(repoChangesList),
    [repoChangesList],
  );

  const visibleRepos = useMemo(
    () => filterVisibleRepos(repoChangesList, filterRepoId),
    [filterRepoId, repoChangesList],
  );

  const batchEligibleCount = useMemo( // 改动原因：统计含 Staged 变更的候选仓数供顶栏「批量提交」按钮显隐与计数；业务背景：AC-MRP2001-06；影响范围：宽/窄顶栏
    () => getBatchCommitEligibleRepos(repoChangesList).length, // 仅计数含 staged 文件的子仓
    [repoChangesList], // 依赖全量子仓变更
  ); // 结束可批量提交仓计数

  // 自动定位初始选中文件，并在当前聚焦/列表更新时保持选中合法（MRS-001 切片 5 加固：跳过已移除的过期焦点/过滤仓）
  useEffect(() => {
    const safePreferredRepoId = // 仅采信仍存在于当前工作区成员列表中的聚焦或过滤仓，否则回退首剩余仓
      (focusedRepoId && repoMetaMap.has(focusedRepoId) ? focusedRepoId : null) ?? // 优先有效聚焦仓
      (filterRepoId && repoMetaMap.has(filterRepoId) ? filterRepoId : null) ?? // 其次有效过滤仓
      meta.repos[0]?.id ?? // 回退首个剩余子仓
      null; // 无剩余仓为 null
    const valid =
      Boolean(selection && repoMetaMap.has(selection.repoId)) && // 改动原因：显式校验选区所属子仓仍在最新 meta.repos 中；业务背景：防移除子仓瞬态帧残留幽灵选区；影响范围：selection 校准
      isSelectionPresentInRepos(selection, repoChangesList);
    if (!valid) {
      const next = pickInitialSelection(visibleRepos, safePreferredRepoId);
      setSelection(next);
      if (!next) { // 若无任何可选文件则同步收起窄屏预览避免空壳残留
        setNarrowPreviewOpen(false);
      }
      return;
    }
    if (filterRepoId && repoMetaMap.has(filterRepoId) && selection && selection.repoId !== filterRepoId) {
      const nextInFiltered = pickInitialSelection(visibleRepos, filterRepoId);
      setSelection(nextInFiltered);
      if (!nextInFiltered) {
        setNarrowPreviewOpen(false);
      }
    }
  }, [filterRepoId, focusedRepoId, meta.repos, repoChangesList, repoMetaMap, selection, visibleRepos]);

  // 切换文件后重置 maxLines 为默认 1500 行
  const selectionKey = selection
    ? `${selection.repoId}:${selection.scope}:${selection.path}:${selection.commitSha ?? ""}`
    : "";
  useEffect(() => {
    setMaxLines(DEFAULT_MAX_DIFF_LINES);
  }, [selectionKey]);

  const selectedRepoFingerprint = selection
    ? summaryByRepoId.get(selection.repoId)?.fingerprint ??
      repoChangesById.get(selection.repoId)?.fingerprint ??
      "initial"
    : "none";

  const fileDiffQuery = useQuery({
    queryKey: [
      "multiRepo",
      "fileDiff",
      host.id,
      workspaceId,
      selection?.repoId ?? null,
      selection?.scope ?? null,
      selection?.path ?? null,
      selection?.commitSha ?? null,
      selectedRepoFingerprint,
      maxLines,
    ] as const,
    enabled: Boolean(
      selection &&
        repoMetaMap.has(selection.repoId) &&
        (!filterRepoId || !repoMetaMap.has(filterRepoId) || selection.repoId === filterRepoId),
    ),
    queryFn: () => {
      if (!selection) {
        throw new Error("未选择文件");
      }
      return getFileDiff({
        workspaceId,
        repoId: selection.repoId,
        path: selection.path,
        scope: selection.scope,
        commitSha: selection.commitSha ?? undefined,
        maxLines,
      });
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

  // 改动原因：按需查询待切 Base 子仓的本地/远端分支列表；业务背景：REQ-MRP2001-05 弹窗复用 BranchPicker；影响范围：Base 分支弹窗
  const baseBranchListQuery = useQuery({
    queryKey: ["multiRepo", "branches", host.id, baseBranchRepo?.repoRoot ?? null] as const, // 按宿主机与仓库根路径隔离缓存
    enabled: Boolean(baseBranchRepo), // 仅在打开切换基准弹窗时触发查询
    queryFn: () => {
      if (!baseBranchRepo) { // 防御空目标仓
        throw new Error("未选择目标子仓"); // 抛出受控错误
      } // 结束空检查
      return listBranches({ repoRoot: baseBranchRepo.repoRoot }); // 拉取全量本地与远端分支
    },
    staleTime: 30_000, // 30 秒内免重复 git branch 扫描
  });

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (nextWidth > 0) {
      setPanelWidth(nextWidth);
    }
  }, []);

  const invalidateForAction = useCallback( // 改动原因：按 03 §4.7 缓存失效矩阵精准失效对应查询键；业务背景：保证兄弟仓零误重抓且状态即时同步；影响范围：全部 Phase 2 写操作
    (action: ChangesCacheInvalidationAction) => {
      const keys = computeCacheInvalidationKeys(host.id, workspaceId, action); // 计算精准失效键序列
      for (const queryKey of keys) { // 逐条触发前缀失效
        void queryClient.invalidateQueries({ queryKey: [...queryKey] }); // 转为可变数组满足 TanStack 类型
      } // 结束循环
    },
    [host.id, queryClient, workspaceId], // 依赖宿主、客户端与工作区 ID
  ); // 结束精准失效辅助

  const updateMetaDetailCache = useCallback( // 改动原因：写元数据成功后即时回写 detail 缓存避免 UI 闪回；业务背景：setFileReviewed 与 setBaseBranch 即时生效；影响范围：MultiRepoChangesBody
    (updater: (prevMeta: MultiRepoMeta) => MultiRepoMeta) => {
      const detailKey = [...MULTI_REPO_WORKSPACES_QUERY_KEY, "detail", host.id, workspaceId]; // 与外层 MultiRepoChangesPanel metaQuery 键严格一致
      queryClient.setQueryData<ListMultiRepoWorkspacesOutput | undefined>(detailKey, (prev) => {
        if (!prev) return prev; // 无既有缓存时交给后续 invalidateQueries 拉取
        return { // 不可变替换目标工作区 meta 快照
          ...prev, // 保留其他字段
          workspaces: prev.workspaces.map((item) => // 仅更新当前 workspaceId 对应条目
            item.workspaceId === workspaceId ? { ...item, meta: updater(item.meta) } : item, // 应用元数据更新函数
          ), // 结束映射
        }; // 结束返回
      }); // 结束缓存回写
    },
    [host.id, queryClient, workspaceId], // 依赖缓存定位键
  ); // 结束元数据回写辅助

  const setRepoBusyFlag = useCallback((repoId: string, busy: boolean) => { // 改动原因：同步更新 ref 锁与 state 驱动按钮禁用；业务背景：防同帧与跨帧连点；影响范围：MultiRepoChangesBody
    if (busy) { // 上锁分支
      busyRepoIdsRef.current = { ...busyRepoIdsRef.current, [repoId]: true }; // 同步加锁
      setBusyRepoIds(busyRepoIdsRef.current); // 刷新 UI 禁用态
    } else { // 解锁分支
      const next = { ...busyRepoIdsRef.current }; // 浅拷贝锁表
      delete next[repoId]; // 移除该仓锁
      busyRepoIdsRef.current = next; // 同步写回 ref
      setBusyRepoIds(next); // 恢复 UI 可点击态
    } // 结束分支
  }, []); // 结束仓锁辅助

  const runGitAction = useCallback( // 改动原因：统一收口 8 类单仓 gitActionRpc 调用、锁保护、错误恢复与缓存失效；业务背景：CONTRACT-MRP2001-01；影响范围：文件/Hunk/Commit/Push
    async (input: GitActionRawInput): Promise<GitActionOutput | null> => {
      const { repoId } = input; // 提取目标子仓 ID
      if (busyRepoIdsRef.current[repoId]) return null; // 同仓已有写操作在途直接忽略防连点
      setRepoBusyFlag(repoId, true); // 上锁禁用本仓写按钮
      try {
        const output = await gitAction(input); // 发起服务端写 RPC
        if (!output.ok) { // 服务端返回受控业务失败
          if (output.code === "HUNK_STALE") { // HUNK_STALE：自动失效并刷新最新 Diff（AC-MRP2001-02）
            invalidateForAction({
              type: "gitAction", // 单仓写操作分支
              action: output.action, // 原始 Hunk 动作
              repoId, // 目标子仓 ID
              code: "HUNK_STALE", // 命中过期错误码
            }); // 精准刷新 summary + repoChanges + fileDiff
            toast.error(
              formatPhase2RpcError(
                output.error || "文件内容已变化，已自动刷新最新 Diff，请确认后重试。",
              ).message,
            ); // 弹出清晰中文提示
            return output; // 返回结果供弹窗决策关闭
          } // 结束 HUNK_STALE 分支

          if (output.action === "commit" && output.commit?.ok && output.push && !output.push.ok) { // Commit & Push 半成功：Commit 已落盘但 Push 失败（AC-MRP2001-05）
            invalidateForAction({
              type: "gitAction", // 单仓写操作分支
              action: "commit", // 触发 commit 级缓存失效（含元数据已阅回收）
              repoId, // 目标子仓 ID
              commitSucceeded: true, // 标示本地提交已成功
              prunedReviewedCount: output.prunedReviewedCount, // 传递回收计数
              code: output.push.code ?? output.code, // 附带推送失败码
            }); // 刷新提交列表、unpushedCount 与已阅
            setRepoResetNonceById((prev) => ({ ...prev, [repoId]: (prev[repoId] ?? 0) + 1 })); // 清空提交输入框并复位 Amend，绝不诱发重复提交
            const pushErrMsg = formatPhase2RpcError(
              output.push.error || output.error || "远端推送失败，请仅重试 Push",
            ).message; // 客户端二次脱敏
            setRepoFeedbackById((prev) => ({ // 写入半成功内联恢复横幅（保留短 SHA 并提供「仅重试 Push」）
              ...prev, // 保留兄弟仓反馈
              [repoId]: { // 更新当前子仓半成功状态
                kind: "partial_push_failed", // 半成功枚举
                shortSha: output.commit?.shortSha, // 显式保留已落盘短 SHA
                message: pushErrMsg, // 展示脱敏推送失败原因
              }, // 结束反馈对象
            })); // 结束状态更新
            toast.error(
              `已提交 ${output.commit.shortSha ?? ""}，但推送失败：${pushErrMsg}`,
            ); // 顶部 Toast 同步提醒
            return output; // 返回半成功结果
          } // 结束 Commit & Push 半成功分支

          const errMsg = formatPhase2RpcError(
            output.error || output.commit?.error || output.push?.error || "Git 操作执行失败",
          ).message; // 统一提取并二次脱敏错误信息
          if (output.action === "commit" || output.action === "push") { // 提交/推送失败时保留用户输入并展示内联错误条
            setRepoFeedbackById((prev) => ({
              ...prev, // 保留其他仓反馈
              [repoId]: { kind: "error", message: errMsg }, // 写入错误态（不递增 resetNonce）
            })); // 结束状态更新
          } // 结束提交区反馈分支
          toast.error(errMsg); // 展示脱敏错误提示
          return output; // 返回失败结果
        } // 结束 !output.ok 分支

        // 写操作整体成功：严格按 03 §4.7 矩阵精准失效缓存
        invalidateForAction({
          type: "gitAction", // 单仓写操作分支
          action: output.action, // 实际写动作
          repoId, // 目标子仓 ID
          commitSucceeded: output.action === "commit" ? true : undefined, // 提交成功标记
          prunedReviewedCount: output.prunedReviewedCount, // 服务端回收的已阅条目数
        }); // 触发精准失效

        if (output.action === "commit") { // 单仓 Commit / Amend / Commit & Push 全成功
          setRepoResetNonceById((prev) => ({ ...prev, [repoId]: (prev[repoId] ?? 0) + 1 })); // 清空提交框并关闭 Amend
          const shaText = output.commit?.shortSha ? ` ${output.commit.shortSha}` : ""; // 拼接短 SHA
          const successMsg = output.push?.ok // 区分纯 Commit 与 Commit & Push 成功文案
            ? `已提交${shaText} 并推送至 ${output.push.remote ? `${output.push.remote}/${output.push.branch ?? ""}` : "远端"}` // 推送成功文案
            : `已提交${shaText}`; // 纯提交成功文案
          setRepoFeedbackById((prev) => ({ // 写入成功内联反馈
            ...prev, // 保留其他仓反馈
            [repoId]: { kind: "success", shortSha: output.commit?.shortSha, message: successMsg }, // 成功状态
          })); // 结束更新
          toast.show(successMsg, { variant: "success" }); // 弹出成功通知
        } else if (output.action === "push") { // 单仓独立 Push 成功
          const targetDesc = output.push?.remote
            ? `${output.push.remote}/${output.push.branch ?? ""}` // 展示实际远端/分支
            : "远端"; // 兜底描述
          const successMsg = `已推送至 ${targetDesc}`; // 推送成功文案
          setRepoFeedbackById((prev) => ({ // 清除此前半成功/错误横幅并显示推送成功
            ...prev, // 保留其他仓反馈
            [repoId]: { kind: "success", message: successMsg }, // 写入成功反馈
          })); // 结束更新
          toast.show(successMsg, { variant: "success" }); // 弹出成功通知
        } else if (output.action === "discardFile" || output.action === "discardHunk") { // Discard 成功给出明确反馈
          toast.show(
            output.action === "discardFile" ? "已放弃文件改动" : "已放弃 Hunk 改动",
            { variant: "success" },
          ); // 成功提示
        } // Stage/Unstage 列表实时流转，不额外弹窗打扰
        return output; // 返回成功出参
      } catch (err) { // 捕获传输异常或旧服务端未注册新 RPC
        const formatted = formatPhase2RpcError(err); // 兼容旧服务端提示并做客户端脱敏
        if (input.action === "commit" || input.action === "push") { // 提交/推送异常写入内联反馈
          setRepoFeedbackById((prev) => ({
            ...prev, // 保留兄弟仓反馈
            [repoId]: { kind: "error", message: formatted.message }, // 写入错误提示
          })); // 结束更新
        } // 结束提交区反馈分支
        toast.error(formatted.message); // 弹出错误提示
        return null; // 异常返回 null
      } finally {
        setRepoBusyFlag(repoId, false); // 无论成功失败确保释放单仓锁
      } // 结束 try/finally
    },
    [gitAction, invalidateForAction, setRepoBusyFlag, toast], // 依赖 RPC、失效与锁辅助
  ); // 结束 runGitAction

  const handleStageFile = useCallback( // 改动原因：文件级 Stage 入口；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
    (repoId: string, filePath: string) => {
      void runGitAction({ action: "stageFile", workspaceId, repoId, path: filePath }); // 执行 stageFile
    },
    [runGitAction, workspaceId], // 依赖执行器与工作区 ID
  ); // 结束 handleStageFile

  const handleUnstageFile = useCallback( // 改动原因：文件级 Unstage 入口；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
    (repoId: string, filePath: string) => {
      void runGitAction({ action: "unstageFile", workspaceId, repoId, path: filePath }); // 执行 unstageFile
    },
    [runGitAction, workspaceId], // 依赖执行器与工作区 ID
  ); // 结束 handleUnstageFile

  const handleRequestDiscard = useCallback((target: DiscardTarget) => { // 改动原因：打开 Discard 安全二次确认弹窗；业务背景：REQ-MRP2001-02；影响范围：文件与 Hunk Discard
    setDiscardError(null); // 清空上一次残留错误
    setDiscardTarget(target); // 设置当前待确认目标打开弹窗
  }, []); // 结束 handleRequestDiscard

  const handleCancelDiscard = useCallback(() => { // 改动原因：关闭 Discard 确认弹窗（零副作用）；业务背景：AC-MRP2001-03；影响范围：ConfirmDiscardModal
    if (discardSubmitting) return; // 提交期间防误关闭
    setDiscardTarget(null); // 清空目标关闭弹窗
    setDiscardError(null); // 清空错误提示
  }, [discardSubmitting]); // 结束 handleCancelDiscard

  const handleConfirmDiscard = useCallback( // 改动原因：用户二次确认后执行文件或 Hunk Discard；业务背景：AC-MRP2001-03；影响范围：ConfirmDiscardModal
    async (target: DiscardTarget) => {
      if (!repoMetaMap.has(target.repoId)) { // 改动原因：确认瞬间目标子仓已被移除时安全关闭弹窗不抛错（MRS-001 切片 5）；业务背景：防并发卸载导致无效 RPC；影响范围：handleConfirmDiscard
        setDiscardTarget(null); // 关闭失效弹窗
        setDiscardError(null); // 清空报错
        toast.show("目标子仓已从工作区移除，操作已取消", { variant: "info" }); // 友好提示
        return; // 安全短路
      } // 结束移除守卫
      setDiscardSubmitting(true); // 锁定确认按钮防重复提交
      setDiscardError(null); // 清空旧错误
      try {
        const result =
          target.kind === "file" // 按目标粒度分派 file 或 hunk 动作
            ? await runGitAction({ // 执行文件级 Discard
                action: "discardFile", // 动作类型
                workspaceId, // 工作区 ID
                repoId: target.repoId, // 目标子仓 ID
                path: target.filePath, // 文件路径
                isUntracked: target.isUntracked, // 前端类型标注（服务端仍以真实状态为准）
              })
            : await runGitAction({ // 执行 Hunk 级 Discard
                action: "discardHunk", // 动作类型
                workspaceId, // 工作区 ID
                repoId: target.repoId, // 目标子仓 ID
                path: target.filePath, // 文件路径
                hunkIndex: target.hunkIndex ?? 0, // 0-based Hunk 下标
                expectedDiffHash: target.expectedDiffHash ?? "", // 原始 16 位 diffHash
              });
        if (result?.ok || result?.code === "HUNK_STALE") { // 成功或过期已刷新 Diff 时关闭确认弹窗
          setDiscardTarget(null); // 关闭弹窗
          setDiscardError(null); // 清空错误
        } else if (result && !result.ok) { // 其他失败在弹窗内保留上下文并展示脱敏原因
          setDiscardError(formatPhase2RpcError(result.error || "放弃改动失败").message); // 显示失败原因
        } else { // 网络/RPC 缺失异常
          setDiscardError("放弃改动失败，请检查上方错误提示后重试。"); // 弹窗内兜底提示
        } // 结束结果判断
      } finally {
        setDiscardSubmitting(false); // 释放提交态
      } // 结束 try/finally
    },
    [repoMetaMap, runGitAction, toast, workspaceId], // 依赖成员表、执行器、通知与工作区 ID
  ); // 结束 handleConfirmDiscard

  const handleHunkAction = useCallback( // 改动原因：承接 DiffViewer 派发的 Hunk 级 Stage/Unstage/Discard 回调；业务背景：REQ-MRP2001-01/02；影响范围：DiffViewer
    (payload: DiffHunkActionPayload) => {
      if (!selection || !repoMetaMap.has(selection.repoId)) return; // 改动原因：选区所属子仓已移除时安全短路不抛错（MRS-001 切片 5）；业务背景：避免过期 DiffViewer 回调触发失效写操作；影响范围：handleHunkAction
      if (payload.action === "discardHunk") { // Discard Hunk 必须走二次确认弹窗
        const repoAlias = repoMetaMap.get(selection.repoId)?.alias ?? selection.repoId; // 解析子仓别名
        handleRequestDiscard({ // 构造 Hunk 级确认目标
          kind: "hunk", // Hunk 粒度
          repoId: selection.repoId, // 子仓 ID
          repoAlias, // 子仓展示名
          filePath: selection.path, // 文件路径
          hunkIndex: payload.hunkIndex, // 0-based Hunk 下标
          hunkHeader: payload.hunkHeader, // Hunk 头部范围摘要
          expectedDiffHash: payload.expectedDiffHash, // 原始 diffHash
        }); // 打开确认弹窗
        return; // 等待用户确认
      } // 结束 discardHunk 分支
      void runGitAction({ // stageHunk / unstageHunk 直接提交服务端校验执行
        action: payload.action, // 动作类型
        workspaceId, // 工作区 ID
        repoId: selection.repoId, // 子仓 ID
        path: selection.path, // 文件路径
        hunkIndex: payload.hunkIndex, // Hunk 下标
        expectedDiffHash: payload.expectedDiffHash, // 原始 diffHash
      }); // 结束调用
    },
    [handleRequestDiscard, repoMetaMap, runGitAction, selection, workspaceId], // 依赖选择态与执行器
  ); // 结束 handleHunkAction

  const handleRepoCommit = useCallback( // 改动原因：承接 RepoCommitBox 单仓 Commit/Amend/Commit&Push 回调；业务背景：REQ-MRP2001-03；影响范围：RepoCommitBox
    (repoId: string, params: { readonly message: string; readonly amend: boolean; readonly push: boolean }) => {
      if (!repoMetaMap.has(repoId)) return; // 改动原因：子仓已移除时忽略残留 RepoCommitBox 提交回调（MRS-001 切片 5）；业务背景：防卸载过渡帧提交框报错；影响范围：handleRepoCommit
      void runGitAction({
        action: "commit", // 单仓提交动作
        workspaceId, // 工作区 ID
        repoId, // 目标子仓 ID
        message: params.message, // 提交说明
        amend: params.amend, // 是否 Amend
        push: params.push, // 是否提交后顺带 Push
      }); // 执行单仓提交
    },
    [repoMetaMap, runGitAction, workspaceId], // 依赖成员表、执行器与工作区 ID
  ); // 结束 handleRepoCommit

  const handleRepoPush = useCallback( // 改动原因：承接 RepoCommitBox 独立 Push 与半成功恢复「仅重试 Push」；业务背景：AC-MRP2001-05；影响范围：RepoCommitBox
    (repoId: string) => {
      if (!repoMetaMap.has(repoId)) return; // 改动原因：子仓已移除时忽略残留推送回调（MRS-001 切片 5）；业务背景：防卸载过渡帧报错；影响范围：handleRepoPush
      void runGitAction({ action: "push", workspaceId, repoId }); // 仅执行独立 Push，绝不重复 commit
    },
    [repoMetaMap, runGitAction, workspaceId], // 依赖成员表、执行器与工作区 ID
  ); // 结束 handleRepoPush

  const handleDismissRepoFeedback = useCallback((repoId: string) => { // 改动原因：关闭单仓提交反馈条；业务背景：交互清理；影响范围：RepoCommitBox
    setRepoFeedbackById((prev) => ({ ...prev, [repoId]: null })); // 清除指定子仓反馈
  }, []); // 结束 handleDismissRepoFeedback

  const handleExecuteBatchCommit = useCallback( // 改动原因：供 BatchCommitModal 执行跨仓批量提交并按成功仓精准刷新缓存；业务背景：AC-MRP2001-06 / 03 §4.7；影响范围：BatchCommitModal
    async (params: { readonly repoIds: readonly string[]; readonly message: string }): Promise<BatchCommitOutput> => {
      const output = await batchCommit({ // 调用服务端 batchCommitRpc（逐仓独立执行、不跨仓回滚）
        workspaceId, // 工作区 ID
        repoIds: [...params.repoIds], // 勾选的子仓 ID 列表
        message: params.message, // 统一提交说明
      }); // 等待逐仓明细结果
      const succeededRepoIds = output.results.filter((item) => item.ok).map((item) => item.repoId); // 提取本次实际提交成功的仓
      invalidateForAction({ type: "batchCommit", succeededRepoIds }); // 仅刷新成功仓与工作区摘要/元数据，失败仓与兄弟仓零重抓
      return output; // 交回弹窗渲染逐仓明细与重试入口
    },
    [batchCommit, invalidateForAction, workspaceId], // 依赖 RPC 与缓存失效辅助
  ); // 结束 handleExecuteBatchCommit

  const handleExecuteBatchRepoPush = useCallback( // 改动原因：供 BatchCommitModal 在 Commit & Push 模式下逐成功仓独立 Push；业务背景：REQ-MRP2001-04 绝不重提交；影响范围：BatchCommitModal
    async (repoId: string): Promise<GitActionOutput> => {
      const output = await gitAction({ action: "push", workspaceId, repoId }); // 仅对该成功仓执行独立 Push
      if (output.ok) { // 推送成功刷新该仓 unpushedCount 与 canAmend
        invalidateForAction({ type: "gitAction", action: "push", repoId }); // 仅失效 summary + 目标仓 repoChanges
      } // 结束成功刷新
      return output; // 返回推送结果给弹窗展示
    },
    [gitAction, invalidateForAction, workspaceId], // 依赖 RPC 与缓存失效辅助
  ); // 结束 handleExecuteBatchRepoPush

  const handleToggleFileReviewed = useCallback( // 改动原因：切换单文件已阅状态并即时回写 detail 缓存；业务背景：CONTRACT-MRP2001-04 / REQ-MRP2001-06；影响范围：文件行与 Diff 头部
    async (repoId: string, filePath: string, nextReviewed: boolean) => {
      const reviewKey = toReviewedFileKey(repoId, filePath); // 构造规范键用于并发锁隔离
      if (busyReviewKeysRef.current[reviewKey]) return; // 同一文件请求在途忽略连点
      busyReviewKeysRef.current = { ...busyReviewKeysRef.current, [reviewKey]: true }; // 同步上锁
      setBusyReviewKeys(busyReviewKeysRef.current); // 刷新按钮禁用态
      try {
        const output = await setFileReviewed({ // 调用服务端双写 reviewedHashes 并广播 metaFingerprint
          workspaceId, // 工作区 ID
          repoId, // 子仓 ID
          path: filePath, // 相对路径
          reviewed: nextReviewed, // true 写入当前 worktreeHash，false 删除已阅
        }); // 等待服务端返回最新 reviewedHashes
        updateMetaDetailCache((prevMeta) => ({ // 即时回写本地 detail 缓存，无需等待 refetch 往返
          ...prevMeta, // 保留其余元数据
          reviewedHashes: output.reviewedHashes, // 替换为服务端权威已阅映射
        })); // 结束即时回写
        invalidateForAction({ type: "setFileReviewed", repoId }); // 触发 MULTI_REPO_WORKSPACES_QUERY_KEY 失效同步侧边栏等消费方
      } catch (err) { // 捕获异常（含 FILE_NOT_CHANGED 或旧服务端缺 RPC）
        toast.error(formatPhase2RpcError(err).message); // 弹出脱敏中文提示
      } finally {
        const next = { ...busyReviewKeysRef.current }; // 浅拷贝锁表
        delete next[reviewKey]; // 释放当前文件锁
        busyReviewKeysRef.current = next; // 同步写回 ref
        setBusyReviewKeys(next); // 恢复按钮可点击
      } // 结束 try/finally
    },
    [invalidateForAction, setFileReviewed, toast, updateMetaDetailCache, workspaceId], // 依赖 RPC 与缓存辅助
  ); // 结束 handleToggleFileReviewed

  const handleOpenBaseBranchPicker = useCallback( // 改动原因：点击子仓 baseBranch 胶囊打开切换基准弹窗；业务背景：REQ-MRP2001-05；影响范围：Base 分支弹窗
    (repoMeta: RepoBinding) => {
      const currentBase = resolveEffectiveBaseBranch(repoMeta.baseBranch, repoChangesById.get(repoMeta.id)?.baseBranch); // 改动原因：弹窗初始基准分支同步以权威 repoMeta.baseBranch 优先；业务背景：与头部 Base 胶囊保持同源（QA-D01/QA-D07）；影响范围：Base 分支弹窗草稿初值
      setBaseBranchRepo(repoMeta); // 绑定目标子仓打开弹窗
      setBaseBranchDraft(currentBase); // 默认选中当前基准分支
      setBaseBranchError(null); // 清空上一次残留错误
    },
    [repoChangesById], // 依赖实时子仓快照
  ); // 结束 handleOpenBaseBranchPicker

  const handleCloseBaseBranchPicker = useCallback(() => { // 改动原因：关闭切换基准分支弹窗；业务背景：取消不产生任何副作用；影响范围：Base 分支弹窗
    if (baseBranchSubmitting) return; // 提交期间防误关闭
    setBaseBranchRepo(null); // 清空目标仓关闭弹窗
    setBaseBranchError(null); // 清空错误提示
  }, [baseBranchSubmitting]); // 结束 handleCloseBaseBranchPicker

  const handleConfirmBaseBranch = useCallback(async () => { // 改动原因：确认切换子仓对比基准分支并即时回写与刷新；业务背景：CONTRACT-MRP2001-03 / AC-MRP2001-07；影响范围：Base 分支弹窗
    if (!baseBranchRepo || !repoMetaMap.has(baseBranchRepo.id)) { // 改动原因：确认切 Base 瞬间目标子仓已移除时安全关闭弹窗（MRS-001 切片 5）；业务背景：防对已移除子仓调用 setBaseBranchRpc；影响范围：handleConfirmBaseBranch
      setBaseBranchRepo(null); // 关闭失效弹窗
      setBaseBranchError(null); // 清空报错
      return; // 安全短路
    } // 结束移除守卫
    const nextBase = baseBranchDraft.trim(); // 规范化分支名
    if (!nextBase) { // 拒绝空分支名
      setBaseBranchError("请选择有效的对比基准分支"); // 提示用户选择
      return; // 终止提交
    } // 结束非空检查
    setBaseBranchSubmitting(true); // 锁定提交按钮
    setBaseBranchError(null); // 清空旧错误
    try {
      const output = await setBaseBranch({ // 调用服务端仅改元数据不动工作树并广播 metaFingerprint
        workspaceId, // 工作区 ID
        repoId: baseBranchRepo.id, // 目标子仓 ID
        baseBranch: nextBase, // 目标对比基准分支
      }); // 等待最新元数据回包
      updateMetaDetailCache(() => output.meta); // 即时回写本地 detail 缓存更新 baseBranch
      invalidateForAction({ type: "setBaseBranch", repoId: baseBranchRepo.id }); // 失效元数据 + summary + 目标仓 repoChanges（重算 <base>..HEAD）
      toast.show(
        output.changed
          ? `已将 ${baseBranchRepo.alias} 对比基准切换为 ${output.baseBranch}` // 切换成功提示
          : `${baseBranchRepo.alias} 对比基准保持为 ${output.baseBranch}`, // 幂等同值提示
        { variant: "success" },
      ); // 弹出成功通知
      setBaseBranchRepo(null); // 关闭弹窗
    } catch (err) { // 捕获 BRANCH_NOT_FOUND 或旧服务端缺 RPC
      const formatted = formatPhase2RpcError(err); // 客户端兜底脱敏与旧服务端引导
      setBaseBranchError(formatted.message); // 弹窗内联展示失败原因
      toast.error(formatted.message); // Toast 同步提醒
    } finally {
      setBaseBranchSubmitting(false); // 释放提交态
    } // 结束 try/finally
  }, [baseBranchDraft, baseBranchRepo, invalidateForAction, repoMetaMap, setBaseBranch, toast, updateMetaDetailCache, workspaceId]); // 依赖弹窗状态、成员表与 RPC

  const handleRefreshAll = useCallback(() => {
    void summaryQuery.refetch();
    void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY }); // 改动原因：手动全量刷新同步拉齐元数据（baseBranch/reviewedHashes）；业务背景：Phase 2 元数据同步；影响范围：handleRefreshAll
    void queryClient.invalidateQueries({
      queryKey: ["multiRepo", "repoChanges", host.id, workspaceId],
    });
    void queryClient.invalidateQueries({
      queryKey: ["multiRepo", "fileDiff", host.id, workspaceId],
    });
  }, [host.id, queryClient, summaryQuery, workspaceId]);

  const handleSelectFilterRepo = useCallback(
    (repoId: string | null) => {
      setFilterRepoId(repoId);
      setFocusedRepo(workspaceKey, repoId);
      const nextSelection = reconcileSelectionForFilterRepo({
        currentSelection: selection,
        filterRepoId: repoId,
        repoChangesList,
        existingRepoIds: new Set(repoMetaMap.keys()),
      });
      setSelection(nextSelection);
      if (!nextSelection) {
        setNarrowPreviewOpen(false);
      }
    },
    [repoChangesList, repoMetaMap, selection, workspaceKey],
  );

  const handleSelectFile = useCallback(
    (next: DiffFileSelection) => {
      if (panelWidth < WIDE_LAYOUT_BREAKPOINT) {
        if (isSameSelection(selection, next)) {
          setNarrowPreviewOpen((prev) => !prev);
        } else {
          setSelection(next);
          setNarrowPreviewOpen(true);
        }
      } else {
        setSelection(next);
      }
    },
    [panelWidth, selection],
  );

  const isWideMode = panelWidth >= WIDE_LAYOUT_BREAKPOINT;
  const isAnyRepoFetching = repoQueries.some((q) => q.isFetching) || summaryQuery.isFetching;
  const repoStripItems = useMemo(
    () =>
      buildRepoStripItems({
        repos: meta.repos,
        repoChangesById,
        summaryByRepoId,
        reviewedHashes: meta.reviewedHashes,
        focusedRepoId: filterRepoId,
      }),
    [filterRepoId, meta.repos, meta.reviewedHashes, repoChangesById, summaryByRepoId],
  );

  const activeSelection =
    selection &&
    repoMetaMap.has(selection.repoId) &&
    (!filterRepoId || !repoMetaMap.has(filterRepoId) || selection.repoId === filterRepoId)
      ? selection
      : null; // 改动原因：渲染期实时屏蔽已移除子仓及切仓过滤后的跨仓残留选区（MRS-001 + P1 #7）；业务背景：防止切到干净仓或移除子仓瞬间保留上一仓 Diff 与操作入口；影响范围：MultiRepoChangesBody Diff 头与行级批注
  const selectedRepoMeta = activeSelection ? repoMetaMap.get(activeSelection.repoId) : undefined;
  const selectedRepoColor = selectedRepoMeta
    ? worktreeColor(selectedRepoMeta.worktreePath || selectedRepoMeta.id, palette)
    : theme.colors.accent;
  const selectedRepoChanges = activeSelection ? repoChangesById.get(activeSelection.repoId) : undefined; // 改动原因：读取当前有效选中文件所属子仓快照；业务背景：解析 Diff 头部文件已阅状态；影响范围：宽/窄 Diff 头
  const selectedCanToggleReview = Boolean(activeSelection && canToggleFileReview(activeSelection.scope)); // 改动原因：判定当前有效选中文件作用域是否允许切换已阅；业务背景：历史 Commit 与已删仓禁用；影响范围：宽/窄 Diff 头
  const selectedReviewStatus: FileReviewStatus = useMemo(() => { // 改动原因：计算当前打开 Diff 文件的三态已阅状态；业务背景：Diff 头已阅按钮实时联动；影响范围：宽/窄 Diff 头
    if (!activeSelection || !selectedCanToggleReview) return "unreviewed"; // 未选中、已删仓或历史提交回退默认态
    return resolveFileReviewStatus({ // 复用纯函数判定三态
      repoId: activeSelection.repoId, // 选中文件所属子仓 ID
      filePath: activeSelection.path, // 选中文件路径
      reviewedHashes: meta.reviewedHashes, // 持久化已阅映射
      worktreeHashes: selectedRepoChanges?.worktreeHashes, // 服务端最新组合指纹
    }); // 结束计算
  }, [activeSelection, meta.reviewedHashes, selectedCanToggleReview, selectedRepoChanges?.worktreeHashes]); // 依赖有效选中项与指纹
  const selectedReviewBusy = Boolean( // 改动原因：判定当前选中文件已阅请求忙碌态；业务背景：防重复点击；影响范围：宽/窄 Diff 头
    activeSelection && busyReviewKeys[toReviewedFileKey(activeSelection.repoId, activeSelection.path)], // 查单文件锁表
  ); // 结束忙碌态判定
  const selectedRepoBusy = Boolean(activeSelection && busyRepoIds[activeSelection.repoId]); // 改动原因：判定当前打开 Diff 所属子仓是否忙碌；业务背景：禁用 DiffViewer Hunk 写按钮防连点；影响范围：宽/窄 DiffViewer

  // 改动原因：接入当前工作区行级 Review 批注状态与 CRUD 回调，并过滤已移除子仓的残留批注（MRS-001 切片 5）；业务背景：REQ-MRP2001-07 / REQ-MRP2001-08；影响范围：顶栏按钮、DiffViewer 与 FixCommentsModal
  const workspaceReviewComments = useMemo( // 读取当前工作区仍存在成员仓的有效行级批注（排除已删子仓防幽灵计数与错投）
    () => getWorkspaceReviewComments(uiState, workspaceKey).filter((item) => repoMetaMap.has(item.repoId)),
    [repoMetaMap, uiState, workspaceKey],
  );
  const draftReviewCommentsCount = useMemo( // 仅统计当前有效成员仓的待发 draft 批注数量
    () => workspaceReviewComments.filter((item) => item.status === "draft").length,
    [workspaceReviewComments],
  );
  const sentReviewCommentsCount = workspaceReviewComments.length - draftReviewCommentsCount; // 统计当前工作区已发 sent 批注数量

  const selectedFileReviewComments = useMemo(() => { // 提取当前有效选中文件+作用域对应的行级批注列表透传给 DiffViewer
    if (!activeSelection) return []; // 未选中文件或目标子仓已移除返回空列表
    return getFileReviewComments( // 改动原因：按位置参数签名调用 getFileReviewComments 精确匹配当前文件与作用域；业务背景：对齐 ui-store.ts L639 导出签名；影响范围：MultiRepoChangesBody
      uiState, // 当前 UI Store 快照
      workspaceKey, // 工作区隔离键
      activeSelection.repoId, // 当前有效子仓 ID
      activeSelection.path, // 当前相对路径
      activeSelection.scope, // 当前 Diff 作用域
      activeSelection.commitSha ?? null, // 历史提交 SHA（若适用）
    );
  }, [activeSelection, uiState, workspaceKey]);

  const handleAddReviewComment = useCallback( // 在 DiffViewer 行内保存新批注（失败返回结构化错误，由 DiffViewer 保留原文）
    (payload: DiffAddReviewCommentPayload) => {
      if (!activeSelection || !selectedRepoMeta) { // 改动原因：目标子仓已移除或无有效选区时返回结构化错误绝不抛错（MRS-001 切片 5）；业务背景：防止向已移除子仓写入孤立批注；影响范围：handleAddReviewComment
        return {
          ok: false,
          code: "INVALID_INPUT" as const,
          error: "目标子仓已移除或当前未选中有效变更文件",
          persisted: false,
          storageDegraded: uiState.storageDegraded,
        };
      }
      const res = addReviewComment({ // 写入 ui-store 并经 web.ts writeLocalJson 落盘
        workspaceKey, // 工作区键
        repoId: activeSelection.repoId, // 子仓 ID
        repoAlias: selectedRepoMeta.alias, // 子仓别名
        filePath: activeSelection.path, // 文件路径
        scope: activeSelection.scope, // Diff 作用域
        commitSha: activeSelection.commitSha ?? undefined, // 来源提交 SHA
        side: payload.side, // 锚点侧
        lineNumber: payload.lineNumber, // 1-based 行号
        contextLines: payload.contextLines, // 前后最多 3 行代码上下文
        body: payload.body, // 批注正文
      });
      if (res.ok && res.storageDegraded) { // 存储配额受限时给出非阻塞提醒（草稿已保在内存）
        toast.show("本地存储受限，批注已暂存内存，请注意勿刷新丢失", { variant: "error" });
      }
      return res; // 回传结构化结果给 DiffViewer
    },
    [activeSelection, selectedRepoMeta, toast, uiState.storageDegraded, workspaceKey],
  );

  const handleUpdateReviewComment = useCallback( // 保存单条批注行内编辑
    (commentId: string, body: string) => {
      const res = updateReviewComment(workspaceKey, commentId, body); // 写入 ui-store
      if (res.ok && res.storageDegraded) { // 降级态提醒
        toast.show("本地存储受限，批注修改已暂存内存", { variant: "error" });
      }
      return res; // 返回结果供 DiffViewer 决定清空或保留原文
    },
    [toast, workspaceKey],
  );

  const handleDeleteReviewComment = useCallback( // 删除单条行级批注
    (commentId: string) => {
      deleteReviewComment(workspaceKey, commentId); // 从 ui-store 移除
    },
    [workspaceKey],
  );

  const handleReopenReviewComment = useCallback( // 将已发批注重开为待发草稿（sent -> draft）
    (commentId: string) => {
      reopenReviewComment(workspaceKey, commentId); // 重置为 draft
    },
    [workspaceKey],
  );

  const handleClearSentReviewComments = useCallback(() => { // 清空当前工作区全部已派修批注
    const removed = clearSentReviewComments(workspaceKey); // 仅清理 sent，保留 draft
    if (removed > 0) { // 成功清理提示条数
      toast.show(`已清理 ${removed} 条已派修批注`, { variant: "success" });
    }
  }, [toast, workspaceKey]);

  const handleMarkRepoCommentsSent = useCallback( // 单仓投递成功后立即仅将该仓对应批注标为 sent 并回写目标 Agent ID
    (_repoId: string, commentIds: readonly string[], sentToAgentId: string) => {
      markReviewCommentsSent(workspaceKey, commentIds, sentToAgentId); // 精确回写 sent 状态与 handle.id
    },
    [workspaceKey],
  );

  const handleOpenPrFeedbackFixModal = useCallback((items: readonly DiffReviewComment[]) => {
    if (items.length === 0) return;
    setPrDispatchComments([...items]);
    setFixCommentsOpen(true);
  }, []);

  const handleModalMarkCommentsSent = useCallback(
    (repoId: string, commentIds: readonly string[], sentToAgentId: string) => {
      if (prDispatchComments !== null) {
        const idSet = new Set(commentIds);
        setPrDispatchComments((prev) =>
          prev
            ? prev.map((item) =>
                item.repoId === repoId && idSet.has(item.id)
                  ? { ...item, status: "sent" as const, sentToAgentId }
                  : item,
              )
            : null,
        );
        return;
      }
      handleMarkRepoCommentsSent(repoId, commentIds, sentToAgentId);
    },
    [handleMarkRepoCommentsSent, prDispatchComments],
  );

  const handleResolveFixProviderModel = useCallback( // 新建子仓/聚合会话时复用 sidebar-model 默认模型解析逻辑
    async (repo: RepoBinding): Promise<string | null> => {
      return resolveDefaultProviderModel(paseo, repo.worktreePath, latestAgentsRef.current); // 优先复用工作区已有模型或默认 Provider
    },
    [paseo],
  );

  // 改动原因：构造严格符合 Paseo 0.18.1 签名与零 queue 约束的最小 SDK 适配器供 FixCommentsModal 使用；业务背景：TC-MRP2001-24；影响范围：FixCommentsModal
  const fixCommentsSdk = useMemo<FixCommentsDispatchSdk>(
    () => ({
      agents: {
        ref: (agent) => ({
          send: async (text, options) => {
            await paseo.agents.ref(agent).send(text, options); // 仅透传 steer/interrupt 或 undefined，绝不传 queue
          },
        }),
      },
      workspaces: {
        ref: (ws) => ({
          agents: {
            create: async (options) => {
              // 改动原因：对齐 PaseoWorkspaceAgentCreateOptions.metadata 的 JsonValue 约束（buildRepoSessionCreateOptions 仅产出字符串值）；业务背景：通过严格 tsc 检查且保持 review-comments-model 零 protocol 运行时依赖；影响范围：FixCommentsModal 适配器
              type CreateOpts = Parameters<ReturnType<typeof paseo.workspaces.ref>["agents"]["create"]>[0];
              const createPayload: CreateOpts = {
                config: options.config, // Provider/Model 配置
                prompt: options.prompt, // 脱敏后的唯一首条修复 Prompt
                ...(options.title !== undefined ? { title: options.title } : {}), // 可选会话标题
                ...(options.labels !== undefined ? { labels: options.labels } : {}), // 仅子仓 Worker 透传 labels
                ...(options.metadata !== undefined
                  ? { metadata: options.metadata as CreateOpts["metadata"] }
                  : {}), // 仅子仓 Worker 透传 JSON-safe metadata
              };
              const handle = await paseo.workspaces.ref(ws).agents.create(createPayload); // 调用 workspaces.ref(ws).agents.create
              return { id: handle.id }; // 仅回传真实 PaseoAgentHandle.id
            },
          },
        }),
      },
    }),
    [paseo],
  );

  const renderFilterPills = () => (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.filterPillsRow}
    >
      <Pressable
        accessibilityRole="button"
        onPress={() => handleSelectFilterRepo(null)}
        style={({ pressed }) => [
          styles.filterPill,
          {
            borderColor: !filterRepoId ? theme.colors.accent : theme.colors.border,
            backgroundColor: !filterRepoId
              ? `${theme.colors.accent}22`
              : pressed
                ? theme.colors.surface2
                : theme.colors.surface1,
          },
        ]}
      >
        <Text
          style={[
            styles.filterPillText,
            { color: !filterRepoId ? theme.colors.accent : theme.colors.foreground },
          ]}
        >
          All ({workspaceSummary.totalFiles})
        </Text>
      </Pressable>

      {meta.repos.map((repo) => {
        const changes = repoChangesById.get(repo.id);
        const count = changes ? countRepoChangedFiles(changes) : 0;
        const active = filterRepoId === repo.id;
        const repoColor = worktreeColor(repo.worktreePath || repo.id, palette);

        return (
          <Pressable
            key={repo.id}
            accessibilityRole="button"
            onPress={() => handleSelectFilterRepo(active ? null : repo.id)}
            style={({ pressed }) => [
              styles.filterPill,
              {
                borderColor: active ? repoColor : theme.colors.border,
                backgroundColor: active
                  ? withHexAlpha(repoColor, palette.dark ? 0.2 : 0.12)
                  : pressed
                    ? theme.colors.surface2
                    : theme.colors.surface1,
              },
            ]}
          >
            <View style={[styles.filterDot, { backgroundColor: repoColor }]} />
            <Text
              numberOfLines={1}
              style={[
                styles.filterPillText,
                { color: active ? repoColor : theme.colors.foreground },
              ]}
            >
              {repo.alias} ({count})
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );

  // 改动原因：提取宽/窄 Diff 头部共用的已阅切换按钮渲染器；业务背景：保证两处三态语义一致且窄屏满足 >=44px 热区；影响范围：renderInlineNarrowDiff 与宽屏 diffHeaderBar
  const renderDiffHeaderReviewBtn = (narrowTouch: boolean) => {
    if (!activeSelection || !selectedCanToggleReview) return null; // 仅工作区文件 Diff 显示已阅按钮
    const iconName = // 按三态解析白名单图标
      selectedReviewStatus === "reviewed"
        ? "CheckCircle2" // 已阅绿勾
        : selectedReviewStatus === "stale"
          ? "AlertTriangle" // 已变更警告
          : "Eye"; // 未阅眼睛
    const accentColor = // 按三态绑定主题令牌色
      selectedReviewStatus === "reviewed"
        ? theme.colors.statusSuccess // 绿
        : selectedReviewStatus === "stale"
          ? theme.colors.statusWarning // 橙
          : theme.colors.foreground; // 主色
    const labelText = // 按三态生成中文标签
      selectedReviewStatus === "reviewed"
        ? "已阅" // 已阅
        : selectedReviewStatus === "stale"
          ? "已变更 · 重标已阅" // 待重审
          : "标为已阅"; // 未阅
    return ( // 渲染已阅切换按钮
      <Pressable
        accessibilityRole="button" // 无障碍按钮角色
        accessibilityLabel={`${labelText} ${activeSelection.path}`} // 精确无障碍标签
        disabled={selectedRepoBusy || selectedReviewBusy} // 忙碌禁用
        onPress={() =>
          void handleToggleFileReviewed(
            activeSelection.repoId, // 子仓 ID
            activeSelection.path, // 文件路径
            selectedReviewStatus !== "reviewed", // 已阅点取消，未阅/已变更点标已阅
          )
        }
        style={({ pressed }) => [
          styles.controlBtn, // 复用控制按钮基础样式
          narrowTouch ? styles.narrowTouchBtn : null, // 窄屏满足 >=44px 最小触控热区
          {
            borderColor:
              selectedReviewStatus === "reviewed"
                ? theme.colors.statusSuccess // 已阅绿边
                : selectedReviewStatus === "stale"
                  ? theme.colors.statusWarning // 已变更橙边
                  : theme.colors.border, // 常规边
            backgroundColor: pressed
              ? theme.colors.surface2 // 按压态
              : selectedReviewStatus === "reviewed"
                ? `${theme.colors.statusSuccess}16` // 已阅浅绿底
                : selectedReviewStatus === "stale"
                  ? `${theme.colors.statusWarning}16` // 已变更浅橙底
                  : theme.colors.surface0, // 常规底
            opacity: selectedRepoBusy || selectedReviewBusy ? 0.5 : 1, // 忙碌淡化
          },
        ]}
      >
        <Icon name={iconName} size={13} color={accentColor} />
        <Text style={[styles.controlBtnText, { color: accentColor }]}>{labelText}</Text>
      </Pressable>
    ); // 结束按钮渲染
  }; // 结束 renderDiffHeaderReviewBtn

  const renderInlineNarrowDiff = () => (
    <View
      style={[
        styles.inlinePreviewBox,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
      ]}
    >
      <View
        style={[
          styles.inlinePreviewHeader,
          {
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <View style={styles.inlineToggleGroup}>
          <Pressable
            accessibilityRole="button"
            // 窄屏补足触控热区，不影响按钮紧凑视觉尺寸
            hitSlop={6}
            onPress={() => setDiffViewMode("unified")}
            style={[
              styles.smallToggleBtn,
              {
                backgroundColor:
                  uiState.diffViewMode === "unified"
                    ? `${theme.colors.accent}22`
                    : "transparent",
              },
            ]}
          >
            <Text
              style={[
                styles.smallToggleText,
                {
                  color:
                    uiState.diffViewMode === "unified"
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted,
                },
              ]}
            >
              Unified
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            // 窄屏补足触控热区，不影响按钮紧凑视觉尺寸
            hitSlop={6}
            onPress={() => setDiffViewMode("split")}
            style={[
              styles.smallToggleBtn,
              {
                backgroundColor:
                  uiState.diffViewMode === "split"
                    ? `${theme.colors.accent}22`
                    : "transparent",
              },
            ]}
          >
            <Text
              style={[
                styles.smallToggleText,
                {
                  color:
                    uiState.diffViewMode === "split"
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted,
                },
              ]}
            >
              Split
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            // 窄屏补足触控热区，不影响按钮紧凑视觉尺寸
            hitSlop={6}
            onPress={() => setDiffWrapLines(!uiState.diffWrapLines)}
            style={[
              styles.smallToggleBtn,
              {
                backgroundColor: !uiState.diffWrapLines
                  ? `${theme.colors.accent}22`
                  : "transparent",
              },
            ]}
          >
            <Text
              style={[
                styles.smallToggleText,
                {
                  color: !uiState.diffWrapLines
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted,
                },
              ]}
            >
              {uiState.diffWrapLines ? "折行" : "横滚"}
            </Text>
          </Pressable>
        </View>

        {/* 改动原因：窄屏 Diff 头右侧挂载 44px 已阅切换按钮与放大入口；业务背景：REQ-MRP2001-06 / NFR-MRP2001-03；影响范围：窄屏内联 Diff 头 */}
        <View style={styles.inlineHeaderRight}>
          {renderDiffHeaderReviewBtn(true)}
          {/* Paseo compact 端不支持 workspace panel（compactSheet: null），隐藏无效放大入口 */}
          {canOpenWorkspaceChangesPanel(layout.compact) && onOpenWorkspaceTab ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="在主工作区 Tab 中放大查看"
              hitSlop={6}
              onPress={() => onOpenWorkspaceTab(workspaceId)}
              style={({ pressed }) => [
                styles.expandTabBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                },
              ]}
            >
              <Icon name="Maximize2" size={12} color={theme.colors.accent} />
              <Text style={[styles.expandTabBtnText, { color: theme.colors.accent }]}>放大</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <View style={styles.inlineDiffViewport}>
        <DiffViewer
          diff={activeSelection ? fileDiffQuery.data : undefined}
          isLoading={Boolean(activeSelection) && fileDiffQuery.isLoading}
          isFetching={Boolean(activeSelection) && fileDiffQuery.isFetching}
          errorMessage={
            activeSelection && fileDiffQuery.error instanceof Error ? fileDiffQuery.error.message : null
          }
          viewMode={uiState.diffViewMode}
          wrapLines={uiState.diffWrapLines}
          maxLines={maxLines}
          onLoadFullDiff={setMaxLines}
          theme={theme}
          compact
          // 内联 Diff 位于外层垂直 ScrollView 内，开启 nestedInScrollView 规避 RN 嵌套虚拟列表异常
          nestedInScrollView
          hunkActionsDisabled={selectedRepoBusy} // 改动原因：接入同仓忙碌禁用态；业务背景：防止 Hunk 连点；影响范围：窄屏 DiffViewer
          onHunkAction={handleHunkAction} // 改动原因：接入 Hunk 写操作回调；业务背景：REQ-MRP2001-01/02；影响范围：窄屏 DiffViewer
          reviewComments={selectedFileReviewComments} // 改动原因：向窄屏 DiffViewer 透传当前文件行级批注；业务背景：REQ-MRP2001-07；影响范围：窄屏 DiffViewer
          onAddReviewComment={handleAddReviewComment} // 透传新增行级批注回调
          onUpdateReviewComment={handleUpdateReviewComment} // 透传编辑行级批注回调
          onDeleteReviewComment={handleDeleteReviewComment} // 透传删除行级批注回调
          onReopenReviewComment={handleReopenReviewComment} // 透传已发重开回调
        />
      </View>
    </View>
  );

  const renderRepoList = (inlinePreview: boolean) => (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.repoListContent}>
      {visibleRepos.map((repoChanges) => {
        const repoMeta = repoMetaMap.get(repoChanges.repoId);
        if (!repoMeta) return null;
        return (
          <RepoChangesSection
            key={repoMeta.id}
            workspaceId={workspaceId}
            workspaceKey={workspaceKey}
            repoMeta={repoMeta}
            repoChanges={repoChanges}
            repoSummary={summaryByRepoId.get(repoMeta.id)}
            repoCollapsed={Boolean(collapsedRepos[repoMeta.id])}
            collapsedGroups={collapsedGroups}
            expandedCommits={expandedCommits}
            selection={selection}
            showInlineDiffPreview={inlinePreview}
            narrowPreviewOpen={narrowPreviewOpen}
            narrow={!isWideMode} // 改动原因：透传窄屏模式开关；业务背景：<680px 双行 >=44px 热区；影响范围：RepoChangesSection
            reviewedHashes={meta.reviewedHashes} // 改动原因：透传持久化已阅映射；业务背景：文件三态与子仓未阅计数；影响范围：RepoChangesSection
            repoBusy={Boolean(busyRepoIds[repoMeta.id])} // 改动原因：透传单仓写锁状态；业务背景：防并发写；影响范围：RepoChangesSection
            busyReviewKeys={busyReviewKeys} // 改动原因：透传单文件已阅请求锁；业务背景：防重复触发；影响范围：ChangedFileRow
            commitFeedback={repoFeedbackById[repoMeta.id]} // 改动原因：透传单仓提交反馈态；业务背景：展示 SHA 与半成功恢复；影响范围：RepoCommitBox
            commitResetNonce={repoResetNonceById[repoMeta.id] ?? 0} // 改动原因：透传单仓成功复位序号；业务背景：成功清空输入、失败保留输入；影响范围：RepoCommitBox
            theme={theme}
            palette={palette}
            onToggleRepo={() =>
              setCollapsedRepos((prev) => {
                const next = { ...prev };
                if (next[repoMeta.id]) delete next[repoMeta.id];
                else next[repoMeta.id] = true;
                return next;
              })
            }
            onToggleGroup={(groupKey) =>
              setCollapsedGroups((prev) => {
                const next = { ...prev };
                if (next[groupKey]) delete next[groupKey];
                else next[groupKey] = true;
                return next;
              })
            }
            onToggleCommit={(commitKey) =>
              setExpandedCommits((prev) => {
                const next = { ...prev };
                if (next[commitKey]) delete next[commitKey];
                else next[commitKey] = true;
                return next;
              })
            }
            onSelectFile={handleSelectFile}
            onOpenBaseBranchPicker={handleOpenBaseBranchPicker} // 改动原因：绑定切 Base 弹窗入口；业务背景：REQ-MRP2001-05；影响范围：RepoChangesSection
            onToggleReviewed={(repoId, filePath, nextReviewed) =>
              void handleToggleFileReviewed(repoId, filePath, nextReviewed)
            } // 改动原因：绑定已阅切换回调；业务背景：REQ-MRP2001-06；影响范围：ChangedFileRow
            onStageFile={handleStageFile} // 改动原因：绑定单文件 Stage；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
            onUnstageFile={handleUnstageFile} // 改动原因：绑定单文件 Unstage；业务背景：REQ-MRP2001-01；影响范围：ChangedFileRow
            onRequestDiscardFile={handleRequestDiscard} // 改动原因：绑定单文件 Discard 二次确认；业务背景：REQ-MRP2001-02；影响范围：ChangedFileRow
            onRepoCommit={handleRepoCommit} // 改动原因：绑定单仓 Commit/Amend/Commit&Push；业务背景：REQ-MRP2001-03；影响范围：RepoCommitBox
            onRepoPush={handleRepoPush} // 改动原因：绑定单仓独立 Push；业务背景：REQ-MRP2001-03；影响范围：RepoCommitBox
            onDismissRepoFeedback={handleDismissRepoFeedback} // 改动原因：绑定关闭提交反馈条；业务背景：RepoCommitBox；影响范围：RepoChangesSection
            onDispatchPrFeedbackToFixModal={handleOpenPrFeedbackFixModal}
            renderInlineDiff={inlinePreview ? renderInlineNarrowDiff : undefined}
          />
        );
      })}
    </ScrollView>
  );

  return (
    <View
      onLayout={handleLayout}
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
    >
      {/* 改动原因：接入 uiState.storageDegraded 本地持久化降级警示横幅；业务背景：03 §4.8 / TC-MRP2001-22 配额受限时明确告知草稿仅保内存、恢复后自动消失；影响范围：宽/窄屏顶部 */}
      {uiState.storageDegraded ? (
        <View
          accessibilityRole="alert" // 无障碍告警角色
          accessibilityLabel="本地持久化存储降级警示" // 清晰定位标签
          style={[
            styles.storageDegradedBanner, // 顶栏警示横幅样式
            {
              borderBottomColor: theme.colors.statusWarning, // 警告底边
              backgroundColor: `${theme.colors.statusWarning}18`, // 柔和警告浅底
            },
          ]}
        >
          <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
          <Text style={[styles.storageDegradedText, { color: theme.colors.foreground }]}>
            本地存储空间受限，Review 批注草稿当前仅保存在内存中（刷新后可能丢失）。清理空间后下一次保存将自动恢复持久化。
          </Text>
        </View>
      ) : null}

      {/* Phase 1：顶部 36px（窄屏 44px）横向切仓胶囊导航条 */}
      <RepoQuickStrip
        items={repoStripItems}
        focusedRepoId={filterRepoId}
        narrow={!isWideMode}
        theme={theme}
        onSelectRepo={handleSelectFilterRepo}
      />

      {/* Phase 2：局部容错建仓失败/中断成员 Retry / 移除占位横幅 */}
      <PendingMembersBanner
        hostId={host.id}
        workspaceId={workspaceId}
        pendingMembers={meta.pendingMembers ?? []}
        theme={theme}
      />

      {/* 窄屏 Explorer 模式 (< 680px) */}
      {!isWideMode ? (
        <View style={styles.narrowRoot}>
          <View
            style={[
              styles.narrowTopBar,
              {
                borderBottomColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <View style={styles.narrowHeaderLine}>
              <View style={styles.summaryTitleRow}>
                <Icon name="GitCompare" size={14} color={theme.colors.accent} />
                <Text
                  numberOfLines={1}
                  style={[styles.summaryTitleText, { color: theme.colors.foreground }]}
                >
                  {meta.slug} · {workspaceSummary.totalFiles} 文件
                </Text>
                <DiffStat
                  additions={workspaceSummary.additions}
                  deletions={workspaceSummary.deletions}
                  palette={palette}
                />
              </View>
              <View style={styles.headerActions}>
                {/* 改动原因：窄屏顶栏新增「批量提交」入口按钮（>=44px 热区）；业务背景：REQ-MRP2001-04；影响范围：窄屏顶栏 */}
                <Pressable
                  accessibilityRole="button" // 无障碍按钮角色
                  accessibilityLabel={
                    batchEligibleCount > 0
                      ? `批量提交（${batchEligibleCount} 个含已暂存变更的仓库）` // 有候选仓标签
                      : "批量提交（当前无已暂存变更）" // 无候选仓标签
                  }
                  disabled={batchEligibleCount === 0} // 无含 Staged 子仓时禁用
                  onPress={() => setBatchCommitOpen(true)} // 打开 BatchCommitModal
                  style={({ pressed }) => [
                    styles.batchCommitBtn, // 批量提交胶囊样式
                    styles.narrowTouchBtn, // 窄屏满足 >=44px 最小触控热区
                    {
                      borderColor: batchEligibleCount > 0 ? theme.colors.accent : theme.colors.border, // 主题边框色
                      backgroundColor:
                        batchEligibleCount > 0
                          ? pressed
                            ? theme.colors.surface2 // 按压底色
                            : `${theme.colors.accent}18` // 强调浅底
                          : theme.colors.surface0, // 禁用底色
                      opacity: batchEligibleCount > 0 ? 1 : 0.5, // 禁用淡化
                    },
                  ]}
                >
                  <Icon
                    name="GitCommitHorizontal" // Phase 2 核验白名单图标
                    size={13} // 图标尺寸
                    color={batchEligibleCount > 0 ? theme.colors.accent : theme.colors.foregroundMuted} // 主题色
                  />
                  <Text
                    style={[
                      styles.batchCommitBtnText, // 按钮文字
                      { color: batchEligibleCount > 0 ? theme.colors.accent : theme.colors.foregroundMuted }, // 前景色
                    ]}
                  >
                    {batchEligibleCount > 0 ? `批量提交 (${batchEligibleCount})` : "批量提交"}
                  </Text>
                </Pressable>
                {/* 改动原因：窄屏顶栏新增 Fix comments (N) 入口按钮（>=44px 热区）；业务背景：REQ-MRP2001-08 / NFR-MRP2001-03；影响范围：窄屏顶栏 */}
                <Pressable
                  accessibilityRole="button" // 无障碍按钮角色
                  accessibilityLabel={
                    draftReviewCommentsCount > 0
                      ? `Fix comments（${draftReviewCommentsCount} 条待发批注）`
                      : "Fix comments（当前无待发批注）"
                  }
                  disabled={draftReviewCommentsCount === 0} // 无待发草稿时禁用
                  onPress={() => {
                    setPrDispatchComments(null);
                    setFixCommentsOpen(true);
                  }} // 打开 FixCommentsModal
                  style={({ pressed }) => [
                    styles.batchCommitBtn, // 复用主操作胶囊样式
                    styles.narrowTouchBtn, // 窄屏满足 >=44px 触控热区
                    {
                      borderColor:
                        draftReviewCommentsCount > 0 ? theme.colors.accent : theme.colors.border, // 有待发高亮
                      backgroundColor:
                        draftReviewCommentsCount > 0
                          ? pressed
                            ? theme.colors.surface2
                            : `${theme.colors.accent}18`
                          : theme.colors.surface0,
                      opacity: draftReviewCommentsCount > 0 ? 1 : 0.5,
                    },
                  ]}
                >
                  <Icon
                    name="MessageSquareText" // Phase 2 核验白名单图标
                    size={13}
                    color={
                      draftReviewCommentsCount > 0
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={[
                      styles.batchCommitBtnText,
                      {
                        color:
                          draftReviewCommentsCount > 0
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {`Fix comments (${draftReviewCommentsCount})`}
                  </Text>
                </Pressable>
                {sentReviewCommentsCount > 0 ? ( // 存在已派修批注时在窄屏提供 >=44px 清理已发按钮
                  <Pressable
                    accessibilityRole="button" // 无障碍角色
                    accessibilityLabel={`清理 ${sentReviewCommentsCount} 条已派修批注`} // 清晰标签
                    onPress={handleClearSentReviewComments} // 清理全部 sent 批注保留 draft
                    style={({ pressed }) => [
                      styles.batchCommitBtn, // 复用胶囊样式
                      styles.narrowTouchBtn, // 满足 >=44px 热区
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon name="Trash2" size={13} color={theme.colors.foregroundMuted} />
                    <Text
                      style={[styles.batchCommitBtnText, { color: theme.colors.foregroundMuted }]}
                    >
                      {`清已发 (${sentReviewCommentsCount})`}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="刷新多仓变更"
                  // 26x26 图标按钮补足 44px 级触控热区，防止移动端误触/难点击
                  hitSlop={9}
                  onPress={handleRefreshAll}
                  style={({ pressed }) => [
                    styles.iconBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                    },
                  ]}
                >
                  <Icon
                    name="RefreshCw"
                    size={13}
                    color={isAnyRepoFetching ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                </Pressable>
                {/* Paseo compact 端不支持 workspace panel（compactSheet: null），隐藏无效打开 Tab 入口 */}
                {canOpenWorkspaceChangesPanel(layout.compact) && onOpenWorkspaceTab ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="在主工作区 Tab 打开"
                    hitSlop={9}
                    onPress={() => onOpenWorkspaceTab(workspaceId)}
                    style={({ pressed }) => [
                      styles.iconBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon name="Maximize2" size={13} color={theme.colors.accent} />
                  </Pressable>
                ) : null}
              </View>
            </View>
            {renderFilterPills()}
          </View>

          {renderRepoList(true)}
        </View>
      ) : (
        /* 宽屏 Workspace Tab 模式 (>= 680px)：左栏 280px 文件树 + 右栏全高虚拟化 Diff */
        <View style={styles.wideRoot}>
          <View
            style={[
              styles.wideLeftPane,
              {
                borderRightColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            <View
              style={[
                styles.wideLeftHeader,
                {
                  borderBottomColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <View style={styles.narrowHeaderLine}>
                <View style={styles.summaryTitleRow}>
                  <Icon name="Layers" size={14} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    style={[styles.summaryTitleText, { color: theme.colors.foreground }]}
                  >
                    {workspaceSummary.totalFiles} 文件变更
                  </Text>
                </View>
                <View style={styles.headerActions}>
                  <Text
                    style={[
                      styles.liveBadgeText,
                      {
                        color:
                          subscriptionState.status === "live"
                            ? theme.colors.statusSuccess
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {subscriptionState.status === "live" ? "● LIVE" : "○ SYNC"}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="刷新多仓变更"
                    // 26x26 图标按钮补足 44px 级触控热区
                    hitSlop={9}
                    onPress={handleRefreshAll}
                    style={({ pressed }) => [
                      styles.iconBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon
                      name="RefreshCw"
                      size={13}
                      color={isAnyRepoFetching ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                  </Pressable>
                </View>
              </View>

              <View style={styles.wideStatLine}>
                <Text style={[styles.wideStatText, { color: theme.colors.foregroundMuted }]}>
                  Staged {workspaceSummary.stagedCount} · Unstaged {workspaceSummary.unstagedCount}
                  {workspaceSummary.untrackedCount > 0
                    ? ` · Untracked ${workspaceSummary.untrackedCount}`
                    : ""}
                </Text>
                <DiffStat
                  additions={workspaceSummary.additions}
                  deletions={workspaceSummary.deletions}
                  palette={palette}
                />
              </View>

              {/* 改动原因：宽屏左栏顶栏新增「批量提交」按钮；业务背景：REQ-MRP2001-04；影响范围：宽屏左栏顶栏 */}
              <Pressable
                accessibilityRole="button" // 无障碍按钮角色
                accessibilityLabel={
                  batchEligibleCount > 0
                    ? `批量提交（${batchEligibleCount} 个含已暂存变更的仓库）` // 有候选仓标签
                    : "批量提交（当前无已暂存变更）" // 无候选仓标签
                }
                disabled={batchEligibleCount === 0} // 无含 Staged 子仓时禁用
                onPress={() => setBatchCommitOpen(true)} // 打开跨仓批量提交弹窗
                style={({ pressed }) => [
                  styles.batchCommitBtnWide, // 宽屏左栏全宽按钮样式
                  {
                    borderColor: batchEligibleCount > 0 ? theme.colors.accent : theme.colors.border, // 主题边框色
                    backgroundColor:
                      batchEligibleCount > 0
                        ? pressed
                          ? theme.colors.surface2 // 按压态
                          : `${theme.colors.accent}18` // 强调浅底
                        : theme.colors.surface0, // 禁用底色
                    opacity: batchEligibleCount > 0 ? 1 : 0.5, // 禁用淡化
                  },
                ]}
              >
                <Icon
                  name="GitCommitHorizontal" // Phase 2 核验白名单图标
                  size={13} // 图标尺寸
                  color={batchEligibleCount > 0 ? theme.colors.accent : theme.colors.foregroundMuted} // 主题色
                />
                <Text
                  style={[
                    styles.batchCommitBtnText, // 按钮文字
                    { color: batchEligibleCount > 0 ? theme.colors.accent : theme.colors.foregroundMuted }, // 前景色
                  ]}
                >
                  {batchEligibleCount > 0 ? `批量提交 (${batchEligibleCount} 仓)` : "批量提交（需先暂存）"}
                </Text>
              </Pressable>

              {/* 改动原因：宽屏左栏顶栏新增 Fix comments (N) 入口与清理已发入口；业务背景：REQ-MRP2001-08；影响范围：宽屏左栏顶栏 */}
              <View style={styles.fixCommentsWideRow}>
                <Pressable
                  accessibilityRole="button" // 无障碍按钮角色
                  accessibilityLabel={
                    draftReviewCommentsCount > 0
                      ? `Fix comments（${draftReviewCommentsCount} 条待发批注）`
                      : "Fix comments（当前无待发批注）"
                  }
                  disabled={draftReviewCommentsCount === 0} // 无待发草稿时禁用
                  onPress={() => {
                    setPrDispatchComments(null);
                    setFixCommentsOpen(true);
                  }} // 打开 FixCommentsModal
                  style={({ pressed }) => [
                    styles.batchCommitBtnWide, // 复用左栏主按钮样式
                    styles.fixCommentsWideMainBtn, // 撑满剩余行宽
                    {
                      borderColor:
                        draftReviewCommentsCount > 0 ? theme.colors.accent : theme.colors.border,
                      backgroundColor:
                        draftReviewCommentsCount > 0
                          ? pressed
                            ? theme.colors.surface2
                            : `${theme.colors.accent}18`
                          : theme.colors.surface0,
                      opacity: draftReviewCommentsCount > 0 ? 1 : 0.5,
                    },
                  ]}
                >
                  <Icon
                    name="MessageSquareText" // Phase 2 核验白名单图标
                    size={13}
                    color={
                      draftReviewCommentsCount > 0
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={[
                      styles.batchCommitBtnText,
                      {
                        color:
                          draftReviewCommentsCount > 0
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {`Fix comments (${draftReviewCommentsCount})`}
                  </Text>
                </Pressable>
                {sentReviewCommentsCount > 0 ? ( // 存在已发批注时提供清理入口释放 200 条上限
                  <Pressable
                    accessibilityRole="button" // 无障碍角色
                    accessibilityLabel={`清理 ${sentReviewCommentsCount} 条已派修批注`} // 清晰标签
                    onPress={handleClearSentReviewComments} // 清空全部 sent 批注
                    style={({ pressed }) => [
                      styles.clearSentBtnWide, // 宽屏次级清理按钮样式
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon name="Trash2" size={12} color={theme.colors.foregroundMuted} />
                    <Text
                      style={[styles.batchCommitBtnText, { color: theme.colors.foregroundMuted }]}
                    >
                      {`清已发 (${sentReviewCommentsCount})`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {renderFilterPills()}
            </View>

            {renderRepoList(false)}
          </View>

          <View style={[styles.wideRightPane, { backgroundColor: theme.colors.surface0 }]}>
            {/* 右栏顶部文件元信息与视图控制条 */}
            <View
              style={[
                styles.diffHeaderBar,
                {
                  borderBottomColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              {activeSelection && selectedRepoMeta ? (
                <View style={styles.diffMetaLeft}>
                  <View
                    style={[
                      styles.repoChip,
                      {
                        borderColor: withHexAlpha(selectedRepoColor, 0.55),
                        backgroundColor: withHexAlpha(selectedRepoColor, palette.dark ? 0.16 : 0.1),
                      },
                    ]}
                  >
                    <Text style={[styles.repoChipText, { color: selectedRepoColor }]}>
                      {selectedRepoMeta.alias}
                    </Text>
                  </View>
                  <Text
                    numberOfLines={1}
                    style={[styles.selectedPathText, { color: theme.colors.foreground }]}
                  >
                    {activeSelection.path}
                  </Text>
                  <View
                    style={[
                      styles.scopeBadge,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  >
                    <Text style={[styles.scopeBadgeText, { color: theme.colors.foregroundMuted }]}>
                      {activeSelection.scope}
                    </Text>
                  </View>
                  {fileDiffQuery.data?.diffHash ? (
                    <Text
                      style={[styles.diffHashText, { color: theme.colors.foregroundMuted }]}
                    >
                      #{fileDiffQuery.data.diffHash}
                    </Text>
                  ) : null}
                </View>
              ) : (
                // 改动原因：移除 Phase 1 只读占位文案并更新为 Phase 2 交互指引；业务背景：TC-MRP2001-29 静态审计红线；影响范围：宽屏右栏空态
                <Text style={[styles.emptyMetaText, { color: theme.colors.foregroundMuted }]}>
                  选择左侧文件以审阅 Diff、暂存或添加批注
                </Text>
              )}

              <View style={styles.diffControls}>
                {/* 改动原因：宽屏 Diff 头挂载已阅切换按钮；业务背景：REQ-MRP2001-06；影响范围：宽屏 Diff 控制栏 */}
                {renderDiffHeaderReviewBtn(false)}

                <View
                  style={[
                    styles.segmentedControl,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setDiffViewMode("unified")}
                    style={[
                      styles.segmentBtn,
                      {
                        backgroundColor:
                          uiState.diffViewMode === "unified"
                            ? `${theme.colors.accent}22`
                            : "transparent",
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentBtnText,
                        {
                          color:
                            uiState.diffViewMode === "unified"
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      Unified
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setDiffViewMode("split")}
                    style={[
                      styles.segmentBtn,
                      {
                        backgroundColor:
                          uiState.diffViewMode === "split"
                            ? `${theme.colors.accent}22`
                            : "transparent",
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentBtnText,
                        {
                          color:
                            uiState.diffViewMode === "split"
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      Split
                    </Text>
                  </Pressable>
                </View>

                <Pressable
                  accessibilityRole="button"
                  onPress={() => setDiffWrapLines(!uiState.diffWrapLines)}
                  style={({ pressed }) => [
                    styles.controlBtn,
                    {
                      borderColor: !uiState.diffWrapLines
                        ? theme.colors.accent
                        : theme.colors.border,
                      backgroundColor: !uiState.diffWrapLines
                        ? `${theme.colors.accent}18`
                        : pressed
                          ? theme.colors.surface2
                          : theme.colors.surface0,
                    },
                  ]}
                >
                  <Icon
                    name={uiState.diffWrapLines ? "WrapText" : "MoveHorizontal"}
                    size={13}
                    color={
                      !uiState.diffWrapLines ? theme.colors.accent : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={[
                      styles.controlBtnText,
                      {
                        color: !uiState.diffWrapLines
                          ? theme.colors.accent
                          : theme.colors.foreground,
                      },
                    ]}
                  >
                    {uiState.diffWrapLines ? "自动折行" : "横向滚动"}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="刷新当前 Diff"
                  // 26x26 图标按钮补足 44px 级触控热区
                  hitSlop={9}
                  onPress={handleRefreshAll}
                  style={({ pressed }) => [
                    styles.iconBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                    },
                  ]}
                >
                  <Icon
                    name="RefreshCw"
                    size={13}
                    color={
                      fileDiffQuery.isFetching
                        ? theme.colors.accent
                        : theme.colors.foregroundMuted
                    }
                  />
                </Pressable>
              </View>
            </View>

            {/* 右栏全高 FlatList 虚拟化 Diff */}
            <DiffViewer
              diff={activeSelection ? fileDiffQuery.data : undefined}
              isLoading={Boolean(activeSelection) && fileDiffQuery.isLoading}
              isFetching={Boolean(activeSelection) && fileDiffQuery.isFetching}
              errorMessage={
                activeSelection && fileDiffQuery.error instanceof Error ? fileDiffQuery.error.message : null
              }
              viewMode={uiState.diffViewMode}
              wrapLines={uiState.diffWrapLines}
              maxLines={maxLines}
              onLoadFullDiff={setMaxLines}
              theme={theme}
              compact={layout.compact}
              hunkActionsDisabled={selectedRepoBusy} // 改动原因：接入同仓忙碌禁用态；业务背景：同仓写锁期间禁用 Hunk 按钮；影响范围：宽屏 DiffViewer
              onHunkAction={handleHunkAction} // 改动原因：接入 Hunk 写操作回调；业务背景：REQ-MRP2001-01/02；影响范围：宽屏 DiffViewer
              reviewComments={selectedFileReviewComments} // 改动原因：向宽屏 DiffViewer 透传当前文件行级批注；业务背景：REQ-MRP2001-07；影响范围：宽屏 DiffViewer
              onAddReviewComment={handleAddReviewComment} // 透传新增行级批注回调
              onUpdateReviewComment={handleUpdateReviewComment} // 透传编辑行级批注回调
              onDeleteReviewComment={handleDeleteReviewComment} // 透传删除行级批注回调
              onReopenReviewComment={handleReopenReviewComment} // 透传已发重开回调
            />
          </View>
        </View>
      )}

      {/* 1) 文件/Hunk Discard 安全二次确认弹窗（REQ-MRP2001-02） */}
      <ConfirmDiscardModal
        open={Boolean(discardTarget)} // 存在待确认目标时打开
        target={discardTarget} // 当前待确认的文件或 Hunk 目标
        submitting={discardSubmitting} // 提交态防重复点击
        errorMessage={discardError} // 失败脱敏提示
        theme={theme} // 宿主主题色板
        onCancel={handleCancelDiscard} // 取消关闭（零副作用）
        onConfirm={(target) => void handleConfirmDiscard(target)} // 确认后发起服务端 Discard
      />

      {/* 2) 跨仓批量提交弹窗（REQ-MRP2001-04） */}
      <BatchCommitModal
        open={batchCommitOpen} // 批量提交弹窗显隐
        onOpenChange={setBatchCommitOpen} // 关闭回调
        repos={repoChangesList} // 全量子仓最新变更（弹窗内自动筛选仅含 Staged 的仓）
        theme={theme} // 宿主主题色板
        onExecuteBatchCommit={handleExecuteBatchCommit} // 执行 batchCommitRpc 并按成功仓精准刷新缓存
        onExecuteRepoPush={handleExecuteBatchRepoPush} // Commit & Push 模式下逐成功仓独立 Push
      />

      {/* 3) 切换子仓对比基准分支弹窗（REQ-MRP2001-05，复用公共 BranchPicker mode="base"） */}
      <Modal
        open={Boolean(baseBranchRepo)} // 选择了目标子仓时打开
        onOpenChange={(nextOpen) => {
          if (!nextOpen) handleCloseBaseBranchPicker(); // 关闭弹窗
        }}
        title={baseBranchRepo ? `切换对比基准 · ${baseBranchRepo.alias}` : "切换对比基准"} // 标题明示目标子仓
        icon={<Icon name="GitBranch" size={16} color={theme.colors.accent} />} // 白名单分支图标
      >
        <Modal.Content>
          {baseBranchRepo ? ( // 仅当存在目标子仓时渲染内容
            <View style={styles.baseBranchModalStack}>
              <Text style={[styles.baseBranchModalHint, { color: theme.colors.foregroundMuted }]}>
                仅变更该子仓的对比基准分支与提交领先列表，不修改当前工作区分支或任何工作树文件。
              </Text>
              <BranchPicker
                mode="base" // 基准分支选择模式（不禁用 worktree 占用分支）
                label="目标基准分支" // 字段标题
                value={baseBranchDraft} // 当前草稿选中值
                defaultBranch={baseBranchListQuery.data?.defaultBranch ?? null} // 默认分支置顶标记
                localBranches={baseBranchListQuery.data?.localBranches ?? []} // 全量本地分支
                remoteBranches={baseBranchListQuery.data?.remoteBranches ?? []} // 全量远端分支
                occupiedByWorktrees={baseBranchListQuery.data?.occupiedByWorktrees} // 透传占用映射
                loading={baseBranchListQuery.isLoading} // 分支加载中态
                disabled={baseBranchSubmitting} // 提交期间禁用
                theme={theme} // 宿主主题色板
                onChange={(branch) => {
                  setBaseBranchDraft(branch); // 更新拟切换分支
                  setBaseBranchError(null); // 改选时清除旧错
                }}
              />
              {baseBranchListQuery.error ? ( // 读取分支列表失败提示
                <Text style={[styles.baseBranchModalError, { color: theme.colors.statusDanger }]}>
                  读取分支列表失败：{formatPhase2RpcError(baseBranchListQuery.error).message}
                </Text>
              ) : null}
              {baseBranchError ? ( // 提交切换失败提示（如 BRANCH_NOT_FOUND）
                <Text style={[styles.baseBranchModalError, { color: theme.colors.statusDanger }]}>
                  {baseBranchError}
                </Text>
              ) : null}
              <View style={styles.baseBranchModalFooter}>
                <Pressable
                  accessibilityRole="button" // 无障碍按钮角色
                  accessibilityLabel="取消切换对比基准" // 无障碍标签
                  disabled={baseBranchSubmitting} // 提交期间禁用
                  onPress={handleCloseBaseBranchPicker} // 取消关闭
                  style={({ pressed }) => [
                    styles.modalActionBtn, // 弹窗按钮统一 >=44px 热区
                    {
                      borderColor: theme.colors.border, // 主题边框
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, // 浅底
                      opacity: baseBranchSubmitting ? 0.5 : 1, // 禁用淡化
                    },
                  ]}
                >
                  <Text style={[styles.modalActionBtnText, { color: theme.colors.foreground }]}>
                    取消
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button" // 无障碍按钮角色
                  accessibilityLabel="确认切换对比基准" // 无障碍标签
                  disabled={baseBranchSubmitting || !baseBranchDraft.trim()} // 提交中或空值禁用
                  onPress={() => void handleConfirmBaseBranch()} // 触发 setBaseBranchRpc
                  style={({ pressed }) => [
                    styles.modalActionBtn, // 弹窗按钮统一 >=44px 热区
                    {
                      borderColor: theme.colors.accent, // 强调边框
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent, // 主强调底色
                      opacity: baseBranchSubmitting || !baseBranchDraft.trim() ? 0.5 : 1, // 禁用淡化
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.modalActionBtnText, // 按钮文字
                      { color: theme.colors.accentForeground }, // 强调前景色
                    ]}
                  >
                    {baseBranchSubmitting ? "切换中..." : "确认切换"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      {/* 4) Fix comments 跨仓行级批注派修确认弹窗（REQ-MRP2001-08 / TC-MRP2001-23..26） */}
      <FixCommentsModal
        open={fixCommentsOpen} // 弹窗开关态
        onOpenChange={(nextOpen) => {
          setFixCommentsOpen(nextOpen);
          if (!nextOpen) setPrDispatchComments(null);
        }} // 弹窗开关回调
        workspaceId={workspaceId} // 当前多仓工作区 ID
        workspaceRef={workspaceRef ?? workspaceId} // 优先透传真实 WorkspaceRef 句柄，回退裸 ID
        workspaceName={workspaceName} // 透传工作区名称供新建 Lead 标题使用
        repos={meta.repos} // 当前工作区全部子仓定义
        getLatestRepos={getLatestRepos} // 改动原因：透传最新仓绑定读取器（P1-07）；业务背景：确认瞬间重算合法候选集防错投兄弟仓；影响范围：FixCommentsModal
        comments={prDispatchComments ?? workspaceReviewComments} // 当前工作区全部批注或 PR 反馈派单条目
        agents={workspaceAgents} // 当前工作区实时 Agent 快照列表
        getLatestAgents={getLatestAgents} // 确认瞬间读取最新实时快照（TC-MRP2001-25 二次复核）
        sdk={fixCommentsSdk} // Paseo 0.18.1 最小 SDK 投递适配器（严格零 queue）
        resolveProviderModel={handleResolveFixProviderModel} // 新建会话默认模型解析
        onMarkRepoCommentsSent={handleModalMarkCommentsSent} // 单仓成功立即仅将该仓批注标为 sent 并记录真实 handle.id
        theme={theme} // 宿主主题色板
      />
    </View>
  );
}

/**
 * Phase 2（MRP2-001）：多仓按仓 Changes / Diff 与写操作主面板（同时服务窄屏 Explorer 与宽屏 Workspace Tab）。
 * 合并保留本地未提交：在非 Web 端平级挂载 `DeviceUiStoreSync` 完成设备级 UI 状态水合与防抖落盘。
 */ // 合并背景：整合 Phase 2 写操作/已阅主面板与本地移动端设备级 UI 同步桥；双边意图：Phase 2 面板能力与非 Web 同步桥均零损保留
export function MultiRepoChangesPanel(props: MultiRepoChangesPanelProps) { // 导出多仓变更主面板并在非 Web 端挂载设备级 UI 同步桥
  return ( // 保持与面板内容平级挂载，确保加载态早返回分支也能提前完成移动端 UI 状态水合且不影响布局
    <>
      {/* 非 Web 端挂载设备级 UI Store 持久化同步桥（模块级去重，Web 端返回 null 零副作用） */}
      <DeviceUiStoreSync />
      {/* 透传全部 Props 至 Phase 2 面板内容主体，完整保留写操作、已阅与远端主机守卫 */}
      <MultiRepoChangesPanelContent {...props} />
    </>
  ); // 结束包装返回
} // 结束 MultiRepoChangesPanel 外层同步桥包装

function MultiRepoChangesPanelContent(props: MultiRepoChangesPanelProps) { // 内部面板内容主体（承载全部 Phase 2 能力并确保同步桥跨状态稳定挂载）
  const { workspaceId, host, theme, onOpenCreateScreen } = props;
  const paseo = usePaseo();
  const configuredHosts = useSafeHosts();
  // S6: 使用 hosts: [host.id] 精确绑定面板所属 Host 的 WorkspaceRef，避免同裸 ID 串台
  const hostWorkspaceRefs = useWorkspaces({ hosts: [host.id] });
  const workspaceRef = useMemo(
    () => hostWorkspaceRefs.find((ref) => ref.id === workspaceId) ?? null,
    [hostWorkspaceRefs, workspaceId],
  );
  const workspaceDisplayName = useWorkspace(
    workspaceRef ?? workspaceId,
    (ws) => (ws.hostId === host.id ? ws.title?.trim() || ws.name || null : null),
  );
  const listMultiRepoWorkspaces = useRpc(listMultiRepoWorkspacesRpc);

  const hostDirectoryQuery = useQuery({
    queryKey: ["multiRepo", "hostDirectory"],
    queryFn: async () => {
      if (typeof paseo.hosts?.list !== "function") return null;
      return paseo.hosts.list();
    },
    staleTime: 60_000,
  });
  const currentHostId = useMemo(
    () =>
      resolveCurrentHostId({
        selfServerId: hostDirectoryQuery.data?.self?.serverId ?? null,
        hosts: hostDirectoryQuery.data?.hosts ?? configuredHosts,
      }),
    [configuredHosts, hostDirectoryQuery.data],
  );
  const isCurrentHost = Boolean(currentHostId) && host.id === currentHostId;

  const metaQuery = useQuery({
    queryKey: [...MULTI_REPO_WORKSPACES_QUERY_KEY, "detail", host.id, workspaceId],
    queryFn: () => listMultiRepoWorkspaces({ workspaceIds: [workspaceId] }),
    enabled: Boolean(workspaceId) && isCurrentHost,
    staleTime: 15_000,
  });

  const meta = useMemo(
    () => metaQuery.data?.workspaces.find((item) => item.workspaceId === workspaceId)?.meta ?? null,
    [metaQuery.data, workspaceId],
  );

  if (hostDirectoryQuery.isLoading && !currentHostId) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (!isCurrentHost) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <View
          style={[
            styles.emptyCard,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Icon name="Layers" size={22} color={theme.colors.accent} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            当前面板属于远端主机
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            多仓 Changes / Diff 面板仅对当前安装主机可用（面板 Host: {host.label || host.id}）。
          </Text>
        </View>
      </View>
    );
  }

  if (metaQuery.isLoading && !metaQuery.data) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  if (metaQuery.error) {
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <View
          style={[
            styles.emptyCard,
            {
              borderColor: theme.colors.statusDanger,
              backgroundColor: `${theme.colors.statusDanger}14`,
            },
          ]}
        >
          <Icon name="AlertCircle" size={20} color={theme.colors.statusDanger} />
          <Text style={[styles.emptyTitle, { color: theme.colors.statusDanger }]}>
            读取多仓工作区元数据失败
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            {metaQuery.error instanceof Error ? metaQuery.error.message : String(metaQuery.error)}
          </Text>
        </View>
      </View>
    );
  }

  if (!meta) {
    const wsName = workspaceDisplayName || workspaceId;
    return (
      <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
        <View
          style={[
            styles.emptyCard,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Icon name="Layers" size={22} color={theme.colors.accent} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            当前工作区并非多仓工作区
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            工作区「{wsName}」为单仓工作区。多仓 Changes / Diff 面板仅展示聚合多服务工作区的跨仓变更。
          </Text>
          {onOpenCreateScreen ? (
            <Pressable
              accessibilityRole="button"
              onPress={onOpenCreateScreen}
              style={({ pressed }) => [
                styles.createBtn,
                {
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent,
                },
              ]}
            >
              <Icon name="FolderPlus" size={14} color={theme.colors.accentForeground} />
              <Text style={[styles.createBtnText, { color: theme.colors.accentForeground }]}>
                新建多仓工作区
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }

  if (resolveWorkspacePlanningPhase(meta) !== "ready" && meta.repos.length === 0) {
    return (
      <EmptyPlanningStateCard
        workspaceId={workspaceId}
        workspaceTitle={workspaceDisplayName || meta.slug || workspaceId}
        hostId={props.host.id}
        meta={meta}
        theme={theme}
        navigation={props.navigation}
      />
    );
  }

  return (
    <MultiRepoChangesBody
      {...props}
      meta={meta}
      workspaceRef={workspaceRef} // 改动原因：向主体透传精确 WorkspaceRef；业务背景：FixCommentsModal 通过 workspaces.ref(ws).agents.create 新建会话；影响范围：MultiRepoChangesPanel
      workspaceName={workspaceDisplayName || meta.slug} // 改动原因：透传工作区展示名；业务背景：聚合 Lead 会话默认标题；影响范围：FixCommentsModal
    />
  );
}

/** 空多仓规划态引导卡片：独立组件保证 Hooks 无条件执行，为无 `agentId` 的失败/待规划态提供重试与放弃出口。 */
function EmptyPlanningStateCard({
  workspaceId,
  workspaceTitle,
  hostId,
  meta,
  theme,
  navigation,
}: {
  readonly workspaceId: string;
  readonly workspaceTitle: string;
  readonly hostId: string;
  readonly meta: MultiRepoMeta;
  readonly theme: PluginTheme;
  readonly navigation: MultiRepoChangesPanelProps["navigation"];
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const retryPlanningSession = useRpc(retryPlanningSessionRpc);
  const [retrying, setRetrying] = useState(false);
  const [abandonModalOpen, setAbandonModalOpen] = useState(false);
  const retryInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const planningPhase = resolveWorkspacePlanningPhase(meta);
  const planningAgentId = meta.planningSession?.agentId?.trim();
  const isSessionFailed = planningPhase === "failed" || meta.planningSession?.status === "failed";
  const statusText =
    planningPhase === "proposal_ready"
      ? "仓库提案待确认"
      : planningPhase === "provisioning"
        ? `正在准备仓库 (${meta.batchProgress?.completed ?? 0}/${meta.batchProgress?.total ?? 0})`
        : isSessionFailed
          ? "规划或拉仓失败，请重试启动规划会话或放弃空多仓"
          : "只读规划进行中";
  const failedDetail =
    isSessionFailed && (meta.batchProgress?.error || meta.planningSession?.error)
      ? sanitizePlanningError(meta.batchProgress?.error || meta.planningSession?.error, "")
      : "";
  const canRetryWithoutAgent = !planningAgentId && planningPhase !== "provisioning";

  const handleRetryPlanning = useCallback(() => {
    if (retryInFlightRef.current) return;
    setRetrying(true);
    void runRetryPlanningSession({
      workspaceId,
      retryRpc: retryPlanningSession,
      inFlightRef: retryInFlightRef,
      onInvalidate: () => {
        void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      },
      onSuccess: (nextAgentId) => {
        if (!mountedRef.current) return;
        toast.show("已重新启动规划会话", { variant: "success" });
        navigation?.openAgent?.({ agentId: nextAgentId, serverId: hostId });
      },
      onError: (errText) => {
        if (!mountedRef.current) return;
        toast.error(errText);
      },
    }).finally(() => {
      if (mountedRef.current) setRetrying(false);
    });
  }, [hostId, navigation, queryClient, retryPlanningSession, toast, workspaceId]);

  return (
    <View style={[styles.centerState, { backgroundColor: theme.colors.surface0 }]}>
      <View
        style={[
          styles.emptyCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <Icon
          name={isSessionFailed ? "AlertTriangle" : "Layers"}
          size={20}
          color={isSessionFailed ? theme.colors.statusDanger : theme.colors.accent}
        />
        <Text
          style={[
            styles.emptyTitle,
            { color: isSessionFailed ? theme.colors.statusDanger : theme.colors.foreground },
          ]}
        >
          {statusText}
        </Text>
        <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
          {planningAgentId
            ? "当前多仓工作区尚未挂载代码仓。请回到规划会话内确认方案并等待拉仓完成，随后可在此查看跨仓 Diff。"
            : "当前多仓工作区尚未挂载代码仓，且暂无可用的只读规划会话。你可以重试启动规划会话，或放弃该空多仓。"}
        </Text>
        {failedDetail ? (
          <Text style={[styles.emptyHint, { color: theme.colors.statusDanger }]}>
            {failedDetail}
          </Text>
        ) : null}
        {planningAgentId && navigation?.openAgent ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="回到规划会话"
            onPress={() => navigation?.openAgent({ agentId: planningAgentId, serverId: hostId })}
            style={({ pressed }) => [
              styles.createBtn,
              { backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent },
            ]}
          >
            <Icon name="Bot" size={14} color={theme.colors.accentForeground} />
            <Text style={[styles.createBtnText, { color: theme.colors.accentForeground }]}>
              回到规划会话
            </Text>
          </Pressable>
        ) : canRetryWithoutAgent ? (
          <View style={styles.emptyActionRow}>
            <Pressable
              testID="empty-planning-retry-btn"
              accessibilityRole="button"
              accessibilityLabel="重试启动规划会话"
              disabled={retrying}
              onPress={handleRetryPlanning}
              style={({ pressed }) => [
                styles.createBtn,
                {
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent,
                  opacity: retrying ? 0.55 : 1,
                },
              ]}
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.accentForeground} />
              <Text style={[styles.createBtnText, { color: theme.colors.accentForeground }]}>
                {retrying ? "正在重试..." : "重试启动规划会话"}
              </Text>
            </Pressable>
            <Pressable
              testID="empty-planning-abandon-btn"
              accessibilityRole="button"
              accessibilityLabel="放弃空多仓"
              disabled={retrying}
              onPress={() => setAbandonModalOpen(true)}
              style={({ pressed }) => [
                styles.createBtn,
                {
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                  opacity: retrying ? 0.55 : 1,
                },
              ]}
            >
              <Icon name="Trash2" size={14} color={theme.colors.statusDanger} />
              <Text style={[styles.createBtnText, { color: theme.colors.statusDanger }]}>
                放弃空多仓
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      <AbandonEmptyWorkspaceModal
        open={abandonModalOpen}
        onOpenChange={setAbandonModalOpen}
        workspaceId={workspaceId}
        workspaceTitle={workspaceTitle}
        meta={meta}
        theme={theme}
        onAbandoned={() => {
          void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  emptyCard: {
    maxWidth: 420,
    borderWidth: 1,
    borderRadius: 10,
    padding: 18,
    alignItems: "flex-start",
    gap: 10,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  emptyHint: {
    fontSize: 13,
    lineHeight: 19,
  },
  emptyActionRow: {
    marginTop: 4,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  createBtn: {
    marginTop: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  createBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  narrowRoot: {
    flex: 1,
    minHeight: 0,
  },
  narrowTopBar: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: 1,
  },
  narrowHeaderLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  summaryTitleRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  summaryTitleText: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  iconBtn: {
    width: 26,
    height: 26,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  filterPillsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 1,
  },
  filterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  filterDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  filterPillText: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  repoListContent: {
    padding: 8,
    gap: 10,
  },
  repoSection: {
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  repoHeader: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap", // 改动原因：允许窄栏下自动换行避免 base 胶囊与进度标签裁切；业务背景：多元素自适应排版；影响范围：RepoChangesSection
    gap: 6,
    paddingVertical: 6,
    paddingLeft: 10,
    paddingRight: 10,
  },
  repoHeaderToggleBtn: { // 改动原因：独立折叠触控区与 baseBranch 按钮平级隔离；业务背景：规避嵌套 Pressable；影响范围：RepoChangesSection
    flexDirection: "row", // 横向排列色条/箭头/别名/分支
    alignItems: "center", // 垂直居中
    gap: 6, // 紧凑间距
    flexShrink: 1, // 允许别名按需收缩
    minWidth: 0, // 允许子文本省略号生效
    paddingVertical: 2, // 轻内边距
    paddingRight: 4, // 与右侧胶囊留白
    borderRadius: 5, // 轻圆角按压区
  },
  repoHeaderRight: { // 改动原因：右对齐 DiffStat 容器；业务背景：适配多元素头部；影响范围：RepoChangesSection
    marginLeft: "auto", // 贴右对齐
    flexShrink: 0, // 保持统计数字完整
  },
  baseBranchPillBtn: { // 改动原因：可点击对比基准胶囊样式；业务背景：REQ-MRP2001-05；影响范围：RepoChangesSection
    flexDirection: "row", // 图标与分支名横排
    alignItems: "center", // 垂直居中
    gap: 4, // 图标文字间距
    borderWidth: 1, // 细边框区分可点击性
    borderRadius: 999, // 胶囊圆角
    paddingHorizontal: 7, // 水平内边距
    paddingVertical: 2, // 垂直内边距
    maxWidth: 130, // 限制超长分支名防撑破
  },
  baseBranchPillBtnNarrow: { // 改动原因：窄屏保证对比基准按钮触控舒适；业务背景：NFR-MRP2001-03；影响范围：窄屏 RepoChangesSection
    minHeight: 30, // 叠加 hitSlop=8 达成 >=44px 触控热区
    paddingHorizontal: 9, // 增加横向呼吸感
  },
  repoReviewBadges: { // 改动原因：子仓头部未阅/已变更进度微标容器；业务背景：REQ-MRP2001-06；影响范围：RepoChangesSection
    flexDirection: "row", // 横向排列微标
    alignItems: "center", // 垂直居中
    gap: 4, // 微标间距
  },
  reviewCountPill: { // 改动原因：审阅计数微标样式；业务背景：展示未阅/已变更数量；影响范围：RepoChangesSection
    borderWidth: 1, // 细边框
    borderRadius: 999, // 胶囊圆角
    paddingHorizontal: 6, // 水平内边距
    paddingVertical: 1, // 垂直内边距
  },
  reviewCountText: { // 改动原因：审阅计数文字样式；业务背景：等宽数字对齐；影响范围：RepoChangesSection
    fontSize: 10, // 紧凑微标字号
    fontWeight: "600", // 半粗强调
    fontVariant: ["tabular-nums"], // 等宽数字防跳动
  },
  repoAlias: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  branchPill: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    maxWidth: 120,
  },
  branchPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  baseBranchText: {
    fontSize: 11,
    maxWidth: 90,
  },
  repoBody: {
    paddingVertical: 4,
  },
  repoErrorBanner: {
    marginHorizontal: 8,
    marginVertical: 4,
    padding: 8,
    borderWidth: 1,
    borderRadius: 6,
  },
  repoErrorText: {
    fontSize: 11,
  },
  cleanHint: {
    fontSize: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  groupTitle: {
    fontSize: 11,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  fileRowContainer: { // 改动原因：ChangedFileRow 外层 View 容器样式；业务背景：防嵌套 Pressable 并支持宽窄屏切换；影响范围：ChangedFileRow
    borderLeftWidth: 2, // 保留选中态左侧强调条
    paddingHorizontal: 10, // 统一水平内边距
    paddingVertical: 5, // 统一垂直内边距
  },
  fileRowContainerWide: { // 改动原因：宽屏单行左右排列样式；业务背景：高密度文件树与 28x28 按钮；影响范围：宽屏 ChangedFileRow
    flexDirection: "row", // 左侧文件信息 + 右侧操作组
    alignItems: "center", // 垂直居中
    gap: 6, // 紧凑间距
  },
  fileRowContainerNarrow: { // 改动原因：窄屏双行纵向堆叠样式；业务背景：<680px 为主操作提供 >=44px 热区；影响范围：窄屏 ChangedFileRow
    flexDirection: "column", // 第一行文件信息 + 第二行操作栏
    gap: 6, // 双行间距
  },
  fileRowMainBtn: { // 改动原因：文件选择主触控区样式；业务背景：与写操作按钮平级隔离；影响范围：ChangedFileRow
    flex: 1, // 宽屏占满剩余空间
    minWidth: 0, // 允许路径截断
    flexDirection: "row", // 徽标 + 路径 + 统计横排
    alignItems: "center", // 垂直居中
    gap: 8, // 元素间距
    borderRadius: 5, // 按压态圆角
    paddingVertical: 2, // 轻微纵向内边距
  },
  fileNameLine: { // 改动原因：文件名与宽屏已变更内联徽标同行容器；业务背景：醒目标示 stale 文件；影响范围：ChangedFileRow
    flexDirection: "row", // 横向排列
    alignItems: "center", // 垂直居中
    gap: 5, // 间距
    minWidth: 0, // 允许文件名省略号
  },
  staleInlinePill: { // 改动原因：宽屏「已变更」紧凑徽标样式；业务背景：提醒已阅内容变动；影响范围：ChangedFileRow
    borderWidth: 1, // 主题警告边
    borderRadius: 4, // 紧凑圆角
    paddingHorizontal: 4, // 水平内边距
    paddingVertical: 1, // 垂直内边距
    flexShrink: 0, // 徽标不被压缩
  },
  staleInlinePillText: { // 改动原因：宽屏「已变更」文字样式；业务背景：清晰可读；影响范围：ChangedFileRow
    fontSize: 9, // 微型标签字号
    fontWeight: "700", // 加粗突出
  },
  fileRowActions: { // 改动原因：文件行内写操作按钮容器；业务背景：容纳已阅/Stage/Unstage/Discard；影响范围：ChangedFileRow
    flexDirection: "row", // 横向排列按钮
    alignItems: "center", // 垂直居中
    gap: 4, // 宽屏紧凑间距
    flexShrink: 0, // 按钮组不被挤压
  },
  fileRowActionsNarrow: { // 改动原因：窄屏第二行操作栏样式；业务背景：左对齐并支持换行容纳 >=44px 按钮；影响范围：窄屏 ChangedFileRow
    flexWrap: "wrap", // 极窄屏优雅换行不裁切
    gap: 6, // 窄屏触控间距防误触
  },
  wideFileActionBtn: { // 改动原因：宽屏 28x28 单行操作按钮样式；业务背景：03 §5.3 宽屏高密度操作；影响范围：宽屏 ChangedFileRow
    width: 28, // 28px 宽度
    height: 28, // 28px 高度
    borderRadius: 6, // 圆角
    borderWidth: 1, // 细边框
    alignItems: "center", // 图标水平居中
    justifyContent: "center", // 图标垂直居中
  },
  narrowFileActionBtn: { // 改动原因：窄屏 >=44px 最小触控热区按钮样式；业务背景：NFR-MRP2001-03 移动端易点红线；影响范围：窄屏 ChangedFileRow
    minWidth: NARROW_TOUCH_TARGET_SIZE, // >=44px 最小宽度
    minHeight: NARROW_TOUCH_TARGET_SIZE, // >=44px 最小高度
    borderRadius: 7, // 舒适圆角
    borderWidth: 1, // 细边框
    paddingHorizontal: 10, // 文字左右呼吸空间
    flexDirection: "row", // 图标 + 动词文字横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 内容居中
    gap: 5, // 图标与文字间距
  },
  narrowFileActionText: { // 改动原因：窄屏操作按钮文字样式；业务背景：明确动作语义防误触；影响范围：窄屏 ChangedFileRow
    fontSize: 12, // 移动端清晰字号
    fontWeight: "600", // 半粗强调
  },
  statusBadge: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  statusBadgeText: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    fontWeight: "700",
  },
  filePathCol: {
    flex: 1,
    minWidth: 0,
  },
  fileNameText: {
    fontSize: 12,
    lineHeight: 16,
  },
  fileDirText: {
    fontSize: 11,
    lineHeight: 14,
  },
  binaryTag: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    fontWeight: "600",
  },
  commitRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  hashPill: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    flexShrink: 0,
  },
  hashPillText: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    fontWeight: "600",
  },
  commitSubject: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
  },
  commitDetailCard: {
    marginHorizontal: 10,
    marginBottom: 6,
    padding: 8,
    borderWidth: 1,
    borderRadius: 6,
    gap: 3,
  },
  commitDetailHash: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
  },
  commitDetailSubject: {
    fontSize: 12,
    fontWeight: "500",
  },
  commitDetailMeta: {
    fontSize: 11,
  },
  inlinePreviewBox: {
    marginHorizontal: 8,
    marginVertical: 6,
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  inlinePreviewHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderBottomWidth: 1,
    gap: 6,
  },
  inlineToggleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  smallToggleBtn: {
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  smallToggleText: {
    fontSize: 11,
    fontWeight: "600",
  },
  expandTabBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  expandTabBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  inlineDiffViewport: {
    height: 280,
  },
  wideRoot: {
    flex: 1,
    flexDirection: "row",
    minHeight: 0,
  },
  wideLeftPane: {
    width: 280,
    flexShrink: 0,
    borderRightWidth: 1,
    minHeight: 0,
  },
  wideLeftHeader: {
    paddingHorizontal: 10,
    paddingVertical: 10,
    gap: 6,
    borderBottomWidth: 1,
  },
  liveBadgeText: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    fontWeight: "700",
  },
  wideStatLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  wideStatText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  wideRightPane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  diffHeaderBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    gap: 10,
    flexWrap: "wrap",
  },
  diffMetaLeft: {
    flex: 1,
    minWidth: 200,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  repoChip: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    flexShrink: 0,
  },
  repoChipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  selectedPathText: {
    flexShrink: 1,
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 12,
    fontWeight: "600",
  },
  scopeBadge: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
    flexShrink: 0,
  },
  scopeBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  diffHashText: {
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 10,
    flexShrink: 0,
  },
  emptyMetaText: {
    fontSize: 12,
  },
  diffControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 0,
  },
  segmentedControl: {
    flexDirection: "row",
    borderWidth: 1,
    borderRadius: 6,
    overflow: "hidden",
  },
  segmentBtn: {
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  segmentBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  controlBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  controlBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  narrowTouchBtn: { // 改动原因：窄屏公共 44px 最小触控热区修饰样式；业务背景：NFR-MRP2001-03；影响范围：窄屏顶栏批量提交与 Diff 头已阅按钮
    minWidth: NARROW_TOUCH_TARGET_SIZE, // >=44px 宽度
    minHeight: NARROW_TOUCH_TARGET_SIZE, // >=44px 高度
    paddingHorizontal: 10, // 舒适内边距
  },
  inlineHeaderRight: { // 改动原因：窄屏内联 Diff 头右侧操作组（已阅 + 放大）；业务背景：合理排布按钮与换行；影响范围：renderInlineNarrowDiff
    flexDirection: "row", // 横向排列
    alignItems: "center", // 垂直居中
    gap: 6, // 按钮间距
    flexWrap: "wrap", // 极窄屏自动换行不溢出
  },
  batchCommitBtn: { // 改动原因：窄屏顶栏「批量提交」按钮样式；业务背景：REQ-MRP2001-04；影响范围：窄屏顶栏
    flexDirection: "row", // 图标 + 文字横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 居中对齐
    gap: 5, // 图标文字间距
    borderWidth: 1, // 主题边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 水平内边距
    paddingVertical: 4, // 垂直内边距
  },
  batchCommitBtnWide: { // 改动原因：宽屏左栏顶栏「批量提交」按钮样式；业务背景：REQ-MRP2001-04 醒目入口；影响范围：宽屏左栏顶栏
    flexDirection: "row", // 图标 + 文字横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 居中对齐
    gap: 6, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 10, // 水平内边距
    paddingVertical: 6, // 垂直内边距
  },
  batchCommitBtnText: { // 改动原因：批量提交按钮文字样式；业务背景：清晰呈现可选仓计数；影响范围：宽/窄顶栏
    fontSize: 11, // 紧凑字号
    fontWeight: "600", // 半粗强调
  },
  baseBranchModalStack: { // 改动原因：切对比基准弹窗内容纵向排布容器；业务背景：REQ-MRP2001-05；影响范围：Base 分支弹窗
    gap: 12, // 区块间距
  },
  baseBranchModalHint: { // 改动原因：切对比基准无工作树副作用说明文字；业务背景：消除用户误以为 git checkout 的疑虑；影响范围：Base 分支弹窗
    fontSize: 12, // 说明字号
    lineHeight: 18, // 舒适行高
  },
  baseBranchModalError: { // 改动原因：切对比基准弹窗内联错误提示文字；业务背景：展示 BRANCH_NOT_FOUND 等受控错误；影响范围：Base 分支弹窗
    fontSize: 12, // 错误字号
    lineHeight: 17, // 舒适行高
  },
  baseBranchModalFooter: { // 改动原因：切对比基准弹窗底部操作栏；业务背景：取消与确认切换按钮；影响范围：Base 分支弹窗
    flexDirection: "row", // 横向排列
    justifyContent: "flex-end", // 右对齐
    alignItems: "center", // 垂直居中
    gap: 8, // 按钮间距
    marginTop: 4, // 顶部留白
  },
  modalActionBtn: { // 改动原因：切对比基准弹窗底部按钮统一 >=44px 热区样式；业务背景：跨端触控友好；影响范围：Base 分支弹窗
    minWidth: 88, // 稳定按钮宽度
    minHeight: NARROW_TOUCH_TARGET_SIZE, // >=44px 最小触控高度
    borderWidth: 1, // 边框
    borderRadius: 7, // 圆角
    paddingHorizontal: 14, // 水平内边距
    alignItems: "center", // 居中
    justifyContent: "center", // 居中
  },
  modalActionBtnText: { // 改动原因：切对比基准弹窗按钮文字样式；业务背景：高辨识度；影响范围：Base 分支弹窗
    fontSize: 13, // 按钮字号
    fontWeight: "600", // 半粗
  },
  storageDegradedBanner: { // 改动原因：本地持久化降级警示横幅容器样式；业务背景：03 §4.8 / TC-MRP2001-22；影响范围：宽/窄屏顶部
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    gap: 8, // 间距
    paddingHorizontal: 12, // 左右内边距
    paddingVertical: 8, // 上下内边距
    borderBottomWidth: 1, // 底部分隔线
  }, // 结束 storageDegradedBanner
  storageDegradedText: { // 改动原因：持久化降级警示文字样式；业务背景：清晰可读不截断；影响范围：降级横幅
    flex: 1, // 撑满剩余宽度
    fontSize: 12, // 字号
    lineHeight: 17, // 舒适行高
  }, // 结束 storageDegradedText
  fixCommentsWideRow: { // 改动原因：宽屏左栏 Fix comments 与清理已发横向容器；业务背景：REQ-MRP2001-08；影响范围：宽屏左栏顶栏
    flexDirection: "row", // 横排
    alignItems: "center", // 居中
    gap: 6, // 按钮间距
  }, // 结束 fixCommentsWideRow
  fixCommentsWideMainBtn: { // 改动原因：宽屏左栏 Fix comments 主按钮撑满剩余空间；业务背景：与批量提交按钮对齐；影响范围：宽屏左栏顶栏
    flex: 1, // 撑满剩余宽度
  }, // 结束 fixCommentsWideMainBtn
  clearSentBtnWide: { // 改动原因：宽屏左栏清理已发次级按钮样式；业务背景：释放单工作区 200 条额度；影响范围：宽屏左栏顶栏
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 居中
    justifyContent: "center", // 居中
    gap: 4, // 间距
    borderWidth: 1, // 主题边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 6, // 上下内边距
    flexShrink: 0, // 不被压扁
  }, // 结束 clearSentBtnWide
  pendingMembersBanner: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
    gap: 6,
  },
  pendingMemberRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  pendingMemberTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  pendingMemberMsg: {
    fontSize: 11,
    lineHeight: 15,
  },
  pendingMemberActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  pendingMemberBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  pendingMemberBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
});
