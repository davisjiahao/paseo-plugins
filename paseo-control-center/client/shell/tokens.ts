import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题色板类型，严禁写死静态 hex 颜色
import type { PluginHostProps } from "@getpaseo/plugin/client"; // 引入宿主布局断点属性类型
import type { TabId, TargetInspection } from "../../shared/types"; // 引入 Tab ID 与受管目标状态类型

// 改动原因：落地 T03 全局共享设计 Token、视口断点、深链归一化与全中文状态映射字典；业务背景：对齐方案 A 视觉体系并统一各 Tab 与弹窗的圆角/间距/字号/语义色（03 §6.1）；影响范围：client/shell/、client/tabs/

export const PCC_RADIUS = { // 全站统一圆角阶梯（方案 A 规范）
  card: 12, // 外层卡片与弹窗区块圆角
  item: 10, // 列表项、账号卡与文件手风琴圆角
  control: 8, // 按钮、输入框与切换胶囊圆角
  badge: 999, // 状态徽标与计数胶囊全圆角
} as const;

export const PCC_SPACING = { // 全站统一间距阶梯
  xs: 4, // 紧凑元素内距
  sm: 8, // 按钮与徽章间距
  md: 12, // 卡片内边距与行距
  lg: 16, // 页面主分区外距
  xl: 20, // 弹窗或宽屏大区间距
} as const;

export const PCC_FONT_SIZE = { // 全站统一字号阶梯
  title: 18, // 壳层主标题字号
  section: 14, // 区块小标题字号
  cardTitle: 13, // 卡片与 Tab 标签字号
  body: 12, // 正文与按钮字号
  caption: 11, // 次要说明与徽标字号
  micro: 10, // 行号与极小元数据字号
} as const;

export const PCC_FONT_WEIGHT = { // 全站统一字重阶梯
  bold: "700", // 标题与核心强调字重
  semibold: "600", // 按钮、徽标与分组标签字重
  medium: "500", // 副标题与提示文案字重
  regular: "400", // 普通正文与代码行字重
} as const;

export const PCC_COMPACT_BREAKPOINT = 640; // 窄视口断点阈值（小于 640px 切换紧凑模式）

export const PCC_MODAL_BACKDROP_COLOR = "rgba(0, 0, 0, 0.55)"; // 统一弹窗遮罩语义色 Token，供原生 dialog 等弹窗复用（零组件内散落硬编码）

export type SemanticTone = "success" | "warning" | "danger" | "muted" | "accent"; // 全站语义色调枚举（仅映射 theme.colors.*）

export interface StatusBadgeMeta { // 中文状态徽标统一元数据
  readonly label: string; // 全中文展示标签
  readonly tone: SemanticTone; // 对应主题语义色调
}

export type AccountHealthState = "active" | "cooldown" | "auth_expired" | "disabled"; // 上游账号四态枚举
export type McpRuntimeStatus = "ready" | "connecting" | "degraded" | "offline" | "disabled"; // MCP 上游五态枚举
export type SkillLinkState = "linked" | "unlinked" | "broken" | "conflict" | "drift"; // Skill 软链状态枚举

export const ACCOUNT_STATE_LABELS: Readonly<Record<AccountHealthState, string>> = { // 账号四态全中文映射表
  active: "正常", // 账号可用且凭据有效
  cooldown: "冷却中", // 触发限流或临时退避冷却
  auth_expired: "凭据过期", // 认证失效需重新登录或更换密钥
  disabled: "已禁用", // 用户手动停用
};

export const MCP_STATUS_LABELS: Readonly<Record<McpRuntimeStatus, string>> = { // MCP 五态全中文映射表
  ready: "健康", // 握手成功且工具列表可用
  connecting: "连接中", // 正在建立连接或探测
  degraded: "降级", // 部分能力受限或偶发重试
  offline: "离线", // 连接中断或进程异常退出
  disabled: "已禁用", // 用户停用或导入默认禁用
};

export const TARGET_STATUS_LABELS: Readonly<Record<TargetInspection["status"], string>> = { // CLI 工具接管六态全中文映射表
  TakenOver: "已接管", // 全部适用维度已指向当前 PCC 端口
  "Magpie-Managed": "Magpie 托管", // 仍存在指向 Magpie 3425 或 magpie/* 的残留
  Unmanaged: "未接管", // 原生或第三方配置尚未纳入 PCC
  Drifted: "配置漂移", // 曾被接管但配置或端口偏离当前生效值
  ParseError: "解析错误", // 目标配置文件语法损坏，禁止直接写盘
  Missing: "未检测到", // 本机尚未发现该目标配置文件
};

export const SKILL_STATE_LABELS: Readonly<Record<SkillLinkState, string>> = { // Skill 状态全中文映射表
  linked: "已链接", // 软链正常指向权威源
  unlinked: "未链接", // 目标 CLI 未启用该 Skill
  broken: "断链", // 软链目标丢失或失效
  conflict: "冲突", // 目标路径被非托管文件或目录占用
  drift: "已漂移", // 软链指向非当前权威源目录
};

const VALID_TAB_IDS: ReadonlySet<TabId> = new Set<TabId>(["providers", "takeover", "mcp", "skills", "hooks"]); // 合法 5-Tab 集合

export function isCompactViewport( // 统一响应式紧凑视口判断（同时响应宿主 layout.compact 与窗口宽度）
  layout: PluginHostProps["layout"] | undefined,
  windowWidth: number,
): boolean {
  return Boolean(layout?.compact) || windowWidth < PCC_COMPACT_BREAKPOINT; // 任一条件满足即视为紧凑视图
}

export function normalizeTabId(raw: unknown): TabId { // 统一深链 Tab ID 归一化工具（兼容旧 4-Tab 与新增 takeover）
  if (typeof raw !== "string") return "providers"; // 非字符串安全回退首屏模型与路由 Tab
  const normalized = raw.trim().toLowerCase() as TabId; // 规范化首尾空白与大小写
  return VALID_TAB_IDS.has(normalized) ? normalized : "providers"; // 仅放行 5 个合法 Tab，未知值一律回退默认 Tab
}

interface WebDomGlobalsLike { // 跨端无 DOM lib 编译下安全读取 Web 宿主全局对象
  readonly document?: unknown;
  readonly location?: { readonly search?: unknown };
  readonly addEventListener?: (type: string, listener: () => void) => void;
  readonly removeEventListener?: (type: string, listener: () => void) => void;
}

export function getWebDomGlobals(layout?: PluginHostProps["layout"]): WebDomGlobalsLike | null { // 仅在 Web DOM 环境返回全局对象，防止原生端/Node 误读
  if (layout?.platform !== undefined && layout.platform !== "web") {
    return null;
  }
  const g = globalThis as unknown as WebDomGlobalsLike;
  return g.document !== undefined ? g : null;
}

export function resolveControlCenterTab( // 解析宿主路由参数或 Web 浏览器 ?tab= 深链，仅在 Web DOM 环境读取 location.search
  tabParam: unknown,
  layout?: PluginHostProps["layout"],
  searchOverride?: string,
): TabId {
  if (tabParam !== undefined) {
    return normalizeTabId(tabParam); // 宿主显式透传 params.tab 时优先使用
  }
  const webGlobals = searchOverride === undefined ? getWebDomGlobals(layout) : null;
  const rawSearch =
    searchOverride !== undefined
      ? searchOverride
      : typeof webGlobals?.location?.search === "string"
        ? webGlobals.location.search
        : null;
  if (rawSearch === null) {
    return "providers"; // 非 Web 环境或测试无 DOM 时安全回退默认 Tab
  }
  const queryTab = new URLSearchParams(rawSearch).get("tab");
  return queryTab !== null ? normalizeTabId(queryTab) : "providers";
}

export function resolveThemeToneColor(theme: PluginTheme, tone: SemanticTone): string { // 将语义色调严格映射为宿主 theme.colors.*（零硬编码 hex）
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess; // 正常/健康/已接管语义色
    case "warning":
      return theme.colors.statusWarning; // 冷却/连接中/降级/Magpie 托管语义色
    case "danger":
      return theme.colors.statusDanger; // 过期/离线/漂移/解析错误语义色
    case "accent":
      return theme.colors.accent; // 强调或主操作语义色
    default:
      return theme.colors.foregroundMuted; // 禁用/未接管/未检测中性色
  }
}

export function getAccountStateMeta( // 获取账号状态中文文案与语义色调
  state: AccountHealthState,
  cooldownSeconds?: number,
  needsCredentials?: boolean,
): StatusBadgeMeta {
  if (needsCredentials) {
    return { label: "待补凭据", tone: "warning" }; // 导入缺密钥账号优先提示补全凭据
  }
  switch (state) {
    case "active":
      return { label: ACCOUNT_STATE_LABELS.active, tone: "success" }; // 正常态
    case "cooldown": {
      const sec = typeof cooldownSeconds === "number" && cooldownSeconds > 0 ? ` ${Math.ceil(cooldownSeconds)}s` : ""; // 附带剩余冷却秒数
      return { label: `${ACCOUNT_STATE_LABELS.cooldown}${sec}`, tone: "warning" }; // 冷却中
    }
    case "auth_expired":
      return { label: ACCOUNT_STATE_LABELS.auth_expired, tone: "danger" }; // 凭据过期
    default:
      return { label: ACCOUNT_STATE_LABELS.disabled, tone: "muted" }; // 已禁用
  }
}

export function getMcpStatusMeta(status: McpRuntimeStatus): StatusBadgeMeta { // 获取 MCP 状态中文文案与语义色调
  switch (status) {
    case "ready":
      return { label: MCP_STATUS_LABELS.ready, tone: "success" }; // 健康
    case "connecting":
      return { label: MCP_STATUS_LABELS.connecting, tone: "warning" }; // 连接中
    case "degraded":
      return { label: MCP_STATUS_LABELS.degraded, tone: "warning" }; // 降级
    case "offline":
      return { label: MCP_STATUS_LABELS.offline, tone: "danger" }; // 离线
    default:
      return { label: MCP_STATUS_LABELS.disabled, tone: "muted" }; // 已禁用
  }
}

export function getTargetStatusMeta(status: TargetInspection["status"]): StatusBadgeMeta { // 获取 CLI 接管状态中文文案与语义色调
  switch (status) {
    case "TakenOver":
      return { label: TARGET_STATUS_LABELS.TakenOver, tone: "success" }; // 已接管
    case "Magpie-Managed":
      return { label: TARGET_STATUS_LABELS["Magpie-Managed"], tone: "warning" }; // Magpie 托管
    case "Drifted":
      return { label: TARGET_STATUS_LABELS.Drifted, tone: "danger" }; // 配置漂移
    case "ParseError":
      return { label: TARGET_STATUS_LABELS.ParseError, tone: "danger" }; // 解析错误
    case "Missing":
      return { label: TARGET_STATUS_LABELS.Missing, tone: "muted" }; // 未检测到
    default:
      return { label: TARGET_STATUS_LABELS.Unmanaged, tone: "muted" }; // 未接管
  }
}

export function getSkillStateMeta(state: SkillLinkState): StatusBadgeMeta { // 获取 Skill 状态中文文案与语义色调
  switch (state) {
    case "linked":
      return { label: SKILL_STATE_LABELS.linked, tone: "success" }; // 已链接
    case "broken":
    case "conflict":
      return { label: SKILL_STATE_LABELS[state], tone: "danger" }; // 断链或冲突
    case "drift":
      return { label: SKILL_STATE_LABELS.drift, tone: "warning" }; // 软链漂移
    default:
      return { label: SKILL_STATE_LABELS.unlinked, tone: "muted" }; // 未链接
  }
}
