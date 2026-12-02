/**
 * 改动原因：抽离方案 A 树枝内联未活跃折叠条为独立纯 UI 组件（DEC-SSF001-05）。
 * 业务背景：承载 4 处侧边栏未活跃折叠入口，同时保持 `MultiRepoSidebar.tsx` 严格 8 处折叠箭头 AST 守卫零破坏。
 * 影响范围：`InactiveFoldRow.tsx`、`MultiRepoSidebar.tsx` 与 `tests/sidebar-fold-row.test.ts`。
 */

import { useState } from "react"; // 引入本地悬停状态以提供轻底反馈
import { Pressable, Text } from "react-native"; // 引入跨端可按压容器与文本原语
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主白名单图标组件
import {
  ROW,
  TITLE_LINE,
  TreeConnectors,
  slotX,
  type AtriumPalette,
} from "./atrium-primitives"; // 复用 Atrium 树线、行高与坐标几何常量

/** 树分支末端接入参数（仅挂载在 TreeConnectors 树分支末尾时传入）。 */
export interface InactiveFoldRowTreeConnector { // 改动原因：声明 TreeConnectors 端点配置接口；业务背景：对齐 SingleWorkspaceRow 多根分支树线；影响范围：InactiveFoldRow.tsx
  readonly depth: number; // 当前折叠条所在树层级深度（决定 slotX 左缩进）
  readonly continues: readonly boolean[]; // 上级各列竖线延续布尔数组
} // 结束树连接线配置类型

/** 未活跃折叠条组件入参契约（CONTRACT-SSF001-05）。 */
export interface InactiveFoldRowProps { // 改动原因：声明方案 A 折叠条标准 Props；业务背景：统一 4 处作用域渲染契约；影响范围：InactiveFoldRow.tsx、MultiRepoSidebar.tsx
  readonly groupKey: string; // 唯一作用域键（如 project:xxx / workspace:xxx / multi-unassigned:xxx / multi-repo:xxx:yyy）
  readonly variant: "session" | "workspace"; // 折叠粒度文案开关（会话 vs 工作区）
  readonly count: number; // 非豁免可折叠未活跃项总数
  readonly expanded: boolean; // 当前折叠条是否处于展开态（手动展开或搜索临时展开）
  readonly disabled: boolean; // 搜索态禁用标志（hasSearchQuery === true 时为 true）
  readonly treeConnector?: InactiveFoldRowTreeConnector; // 可选树线端点（仅单仓多根工作区末尾传入）
  readonly indentLeft?: number; // 无 TreeConnectors 时与同级行首对齐的左内边距
  readonly palette: AtriumPalette; // 当前明暗主题色板
  readonly onToggle: (groupKey: string) => void; // 点击切换局部内存展开态回调
} // 结束 InactiveFoldRowProps

/** `resolveInactiveFoldRowModel` 返回的纯计算视图模型，供组件渲染与 Node 单测直接断言。 */
export interface InactiveFoldRowModel { // 改动原因：定义折叠条纯视图模型接口；业务背景：分离纯计算逻辑供 Node 单元测试（TC-SSF001-09）；影响范围：InactiveFoldRow.tsx、sidebar-fold-row.test.ts
  readonly label: string; // 折叠条展示文案（未活跃会话 · N 或 未活跃工作区 · N）
  readonly iconName: "ChevronDown" | "ChevronRight"; // 展开/折叠态对应的白名单箭头图标名
  readonly testID: string; // 稳定端到端定位标识（inactive-fold-${groupKey}）
  readonly accessibilityRole: "button"; // 无障碍按钮角色
  readonly accessibilityLabel: string; // 含动作与计数的无障碍读屏文案
  readonly accessibilityState: { readonly expanded: boolean; readonly disabled: boolean }; // 无障碍展开与禁用态
  readonly opacity: number; // 禁用态 0.45，常规态 1
  readonly paddingLeft: number; // 依据 treeConnector 或 indentLeft 计算出的左内边距
  readonly treeConnector: { readonly continues: readonly boolean[]; readonly last: true } | null; // 真实 TreeConnectors 端点参数（无树线时为 null）
} // 结束 InactiveFoldRowModel

/** 计算未活跃折叠条的文案、无障碍属性、图标名、透明度与 TreeConnectors 端点（纯函数，无 UI 副作用）。 */
export function resolveInactiveFoldRowModel({ // 改动原因：导出纯辅助函数供 Node 单测直接校验文案与端点几何；业务背景：TC-SSF001-09 拆分 Node 单测与真实 DOM 职责；影响范围：InactiveFoldRow.tsx、tests/sidebar-fold-row.test.ts
  groupKey, // 折叠作用域键
  variant, // 文案粒度（session | workspace）
  count, // 非豁免可折叠项数量
  expanded, // 当前是否展开
  disabled, // 是否处于搜索禁用态
  treeConnector, // 可选树线配置
  indentLeft, // 无树线时的左缩进
}: Omit<InactiveFoldRowProps, "palette" | "onToggle">): InactiveFoldRowModel { // 返回冻结视图模型
  const label = variant === "workspace" ? `未活跃工作区 · ${count}` : `未活跃会话 · ${count}`; // 按作用域粒度拼装标准计数文案
  const iconName = expanded ? "ChevronDown" : "ChevronRight"; // 展开朝下、折叠朝右
  return { // 返回完整纯视图模型
    label, // 展示文案
    iconName, // 箭头图标名
    testID: `inactive-fold-${groupKey}`, // 稳定 E2E / 单测定位键
    accessibilityRole: "button", // 按钮语义
    accessibilityLabel: `${expanded ? "收起" : "展开"}${label}`, // 含动作与计数的完整读屏提示
    accessibilityState: { expanded, disabled }, // 同步展开与禁用态给无障碍树
    opacity: disabled ? 0.45 : 1, // 搜索禁用态统一 0.45 置灰
    paddingLeft: treeConnector ? slotX(treeConnector.depth) : (indentLeft ?? 10), // 树线模式对齐 slotX(depth)，平级模式沿用同级行首缩进
    treeConnector: treeConnector ? { continues: treeConnector.continues, last: true } : null, // 树分支末端始终以 last=true 封口
  }; // 结束视图模型返回
} // 结束 resolveInactiveFoldRowModel

/**
 * 方案 A 树枝内联未活跃折叠条：
 * - 无重外边框，统一 36px 触控热区、12px 次要灰字与 `tabular-nums` 等宽计数；
 * - 独立存放 `ChevronRight`/`ChevronDown` 图标，不破坏 `MultiRepoSidebar.tsx` 8 箭头守卫；
 * - 点击严格 `e.stopPropagation()` 并在 `disabled` 时首行早退，绝不误触父行导航。
 */
export function InactiveFoldRow({ // 改动原因：实现方案 A 树枝内联轻折叠条组件；业务背景：REQ-04..08 与 CONTRACT-SSF001-05；影响范围：MultiRepoSidebar 四处挂载点
  groupKey, // 唯一作用域键
  variant, // 会话或工作区文案粒度
  count, // 非豁免可折叠计数
  expanded, // 当前是否展开
  disabled, // 搜索态是否禁用
  treeConnector, // 可选树线配置
  indentLeft, // 可选左缩进
  palette, // 当前主题色板
  onToggle, // 切换展开态回调
}: InactiveFoldRowProps) { // 渲染内联轻折叠条
  const [hovered, setHovered] = useState(false); // 记录悬停态以展示浅底高亮
  const model = resolveInactiveFoldRowModel({ // 调用纯函数生成全部展示与无障碍派生值
    groupKey, // 传入作用域键
    variant, // 传入粒度类型
    count, // 传入可折叠计数
    expanded, // 传入展开态
    disabled, // 传入禁用态
    treeConnector, // 传入树线配置
    indentLeft, // 传入左缩进
  }); // 结束纯视图模型计算

  return ( // 渲染无重边框轻折叠行
    <Pressable
      testID={model.testID} // 绑定稳定定位 ID
      accessibilityRole={model.accessibilityRole} // 声明 button 无障碍角色
      accessibilityLabel={model.accessibilityLabel} // 绑定读屏标签
      accessibilityState={model.accessibilityState} // 同步展开与禁用态
      disabled={disabled} // 搜索态禁用点击与键盘激活
      onPress={(e) => { // 点击切换局部折叠态并严防冒泡触发父行导航
        e.stopPropagation(); if (disabled) return; onToggle(groupKey); // 先阻断冒泡，禁用态早退，再切换本组展开态
      }} // 结束点击处理器
      onPointerEnter={() => setHovered(true)} // 鼠标移入显示浅底
      onPointerLeave={() => setHovered(false)} // 鼠标移出恢复透明
      style={({ pressed }) => ({ // 按主题计算轻内联容器样式（无重外边框）
        position: model.treeConnector ? "relative" : undefined, // 树线模式启用相对定位供绝对定位 TreeConnectors 锚定
        minHeight: ROW.minHeight, // 统一 36px 高度（双达桌面 >=32px 与窄屏 >=36px，且对齐 CONNECT.elbowY=18）
        paddingVertical: ROW.paddingVertical, // 8px 纵向内边距确保竖向对齐弯头
        paddingLeft: model.paddingLeft, // 对齐同级节点或 slotX(depth)
        paddingRight: 8, // 右侧留白对齐行尾
        marginBottom: ROW.gap, // 2px 行间距与兄弟节点无缝衔接树线
        borderRadius: 6, // 轻量悬停圆角
        flexDirection: "row", // 水平排列折叠箭头与文案
        alignItems: "center", // 垂直居中对齐
        gap: 6, // 箭头与文案标准 6px 间距
        opacity: model.opacity, // 搜索禁用态统一 0.45 透明反馈
        backgroundColor:
          !disabled && pressed
            ? palette.pressed // 激活按压底色
            : !disabled && hovered
              ? palette.hover // 悬停浅底色
              : "transparent", // 常态透明无边框
      })} // 结束动态样式
    >
      {model.treeConnector ? ( // 仅树分支末端挂载真实 TreeConnectors 接续上方竖线并向右画弯头
        <TreeConnectors continues={model.treeConnector.continues} last={true} color={palette.guide} /> // last=true 确保竖线止步于当前行弯头
      ) : null}
      <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={palette.muted} /> {/* 白名单折叠箭头隔离在独立组件内 */}
      <Text
        numberOfLines={1} // 单行截断防止窄侧栏换行撑高
        style={{
          fontSize: 12, // 次要辅助字号
          lineHeight: TITLE_LINE, // 20px 行高与图标垂直中线对齐
          color: palette.muted, // 柔和次要色不抢活跃条目视觉权重
          opacity: 0.85, // 轻微降噪凸显活跃条目
          fontVariant: ["tabular-nums"], // 计数数字等宽对齐
        }}
      >
        {model.label} {/* 展示「未活跃会话 · N」或「未活跃工作区 · N」 */}
      </Text>
    </Pressable>
  ); // 结束 Pressable 渲染
} // 结束 InactiveFoldRow 组件
