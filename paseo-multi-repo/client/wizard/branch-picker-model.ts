import { resolveCheckoutBranchOccupiedPath } from "./repo-utils"; // P1-2：复用统一 checkout 远端短名归一化与占用路径判定，消除选择器与提交校验口径分叉

/**
 * BranchPicker 工作模式：`base` 用于选择新建分支的基准起点；`checkout` 用于检出已有分支并禁选已占用分支。
 * 业务背景：解决旧版基准分支仅展示前 4 个 chip、且缺少单仓检出已有分支选择器的问题（REQ-MRW001-03 / AC-MRW001-05）。
 * 影响范围：`BranchPicker.tsx`、`tests/add-project-modal.test.ts` 及后续 T3 `CreateWorkspaceScreen.tsx`。
 */
export type BranchPickerMode = "base" | "checkout"; // 定义分支选择器双工作模式联合类型

/**
 * 经搜索过滤与占用态标记后的单条分支选项数据结构。
 */
export interface BranchOptionItem { // 导出标准化分支选项结构
  readonly name: string; // 完整分支名（本地如 main，远端如 origin/feat/foo）
  readonly source: "local" | "remote"; // 分支来源分类，用于 UI 展示远端徽标
  readonly isDefault: boolean; // 是否为仓库默认分支
  readonly occupiedPath: string | null; // 若已被现有 worktree 占用则记录占用路径，否则为 null
  readonly disabled: boolean; // 是否禁止点击选中（仅 checkout 模式下被占用分支为 true）
} // 结束 BranchOptionItem 接口定义

export interface FilterBranchOptionsParams { // 定义分支搜索过滤纯函数入参结构
  readonly mode: BranchPickerMode; // 当前选择器工作模式（决定是否禁选被占用分支及排序策略）
  readonly query: string; // 用户输入的搜索关键词（大小写不敏感子串匹配）
  readonly defaultBranch?: string | null; // 仓库默认分支名（可选）
  readonly localBranches: readonly string[]; // 全部本地分支列表
  readonly remoteBranches: readonly string[]; // 全部远端分支列表
  readonly occupiedByWorktrees?: Readonly<Record<string, string>>; // 分支名 -> 占用 worktree 路径映射
} // 结束入参接口定义

/**
 * MRW-001：合并去重本地与远端全部分支，按关键词实时过滤并标记默认态、远端标签与 worktree 占用禁用态（TC-MRW001-17）。
 * 关键规则：突破旧版 4 项上限返回全部匹配项；本地优先去重；`mode === "checkout"` 时已被占用的分支强制 `disabled: true`。
 */
export function filterBranchOptions(params: FilterBranchOptionsParams): BranchOptionItem[] { // 导出分支搜索过滤纯函数
  const queryLower = params.query.trim().toLowerCase(); // 规范化关键词以支持大小写不敏感匹配
  const defaultName = params.defaultBranch?.trim() || null; // 规整默认分支名
  const occupiedMap = params.occupiedByWorktrees ?? {}; // 缺省为空占用表
  const seen = new Set<string>(); // 追踪已收录分支名避免本地/远端完全同名重复渲染
  const localItems: BranchOptionItem[] = []; // 收集本地分支选项
  const remoteItems: BranchOptionItem[] = []; // 收集远端分支选项

  const isInvalidRemoteAlias = (name: string): boolean => !name.includes("/") || name.endsWith("/HEAD"); // 防御性过滤裸 remote 名（如 origin）或 HEAD 符号引用

  const buildItem = (rawName: string, source: "local" | "remote"): BranchOptionItem | null => { // 构造单条去重且通过关键词过滤的分支选项
    const name = rawName.trim(); // 裁剪首尾空白
    if (!name || seen.has(name)) return null; // 忽略空串或已收录同名分支
    if (source === "remote" && isInvalidRemoteAlias(name)) return null; // 忽略无效远端符号别名，避免误选后触发宿主 Unknown branch
    seen.add(name); // 登记去重键
    if (queryLower && !name.toLowerCase().includes(queryLower)) { // 存在关键词时执行大小写不敏感子串过滤
      return null; // 未命中关键词则跳过
    } // 结束关键词过滤
    const occupiedPath = // P1-2：checkout 模式统一按归一化本地短名查占用，base 模式严格保留原展示名语义
      params.mode === "checkout"
        ? resolveCheckoutBranchOccupiedPath(name, { // checkout 模式同时检查展示名与剥离远端前缀后的本地短名占用
            localBranches: params.localBranches, // 传入本地分支保护带斜杠本地分支不被误剥离
            remoteBranches: params.remoteBranches, // 传入远端列表以准确剥离 <remote>/
            occupiedByWorktrees: occupiedMap, // 传入占用映射
          })
        : (Object.hasOwn(occupiedMap, name) ? occupiedMap[name] : null) ?? null; // base 模式保持按展示名查占用且不禁用选择
    return { // 返回标准化选项对象
      name, // 分支名
      source, // 标记 local 或 remote
      isDefault: defaultName !== null && name === defaultName, // 标记是否为默认分支
      occupiedPath, // 占用路径（无占用为 null）
      disabled: params.mode === "checkout" && occupiedPath !== null, // 仅 checkout 模式阻断选中被占用分支
    }; // 结束选项对象
  }; // 结束构造辅助

  for (const branch of params.localBranches) { // 先遍历全部本地分支，保证本地分支优先收录
    const item = buildItem(branch, "local"); // 构造本地选项
    if (item) localItems.push(item); // 收录有效项
  } // 结束本地分支遍历

  for (const branch of params.remoteBranches) { // 再遍历全部远端分支，补齐仅远端分支（如 origin/feat/remote-only）
    const item = buildItem(branch, "remote"); // 构造远端选项
    if (item) remoteItems.push(item); // 收录有效项
  } // 结束远端分支遍历

  if (params.mode === "base" && defaultName) { // base 模式下将默认分支置顶，便于快速回选基准分支
    const defaultIndex = localItems.findIndex((item) => item.isDefault); // 查找默认分支索引
    if (defaultIndex > 0) { // 若不在首位则稳定前移至首位
      const [defaultItem] = localItems.splice(defaultIndex, 1); // 取出默认分支项
      if (defaultItem) localItems.unshift(defaultItem); // 置顶插入
    } // 结束置顶调整
  } // 结束 base 模式置顶逻辑

  return [...localItems, ...remoteItems]; // 返回全部匹配分支（本地在前、远端在后，不截断数量）
} // 结束分支过滤纯函数

export interface PickDefaultCheckoutBranchParams { // 定义单仓检出模式默认预选分支入参结构
  readonly defaultBranch?: string | null; // 仓库默认分支名（优先跳过默认分支，预选特性分支）
  readonly localBranches: readonly string[]; // 本地分支列表
  readonly remoteBranches: readonly string[]; // 远端分支列表
  readonly occupiedByWorktrees?: Readonly<Record<string, string>>; // 分支占用映射
} // 结束预选入参接口

/**
 * MRW-001：为单仓「检出已有分支」模式计算默认预选分支（TC-MRW001-17）：
 * 1) 优先首个未被占用的非默认本地分支；
 * 2) 无则回退首个未被占用的本地分支（含默认分支）；
 * 3) 无则回退首个未被占用的远端分支；
 * 4) 全被占用或列表为空时返回空串。
 */
export function pickDefaultCheckoutBranch(params: PickDefaultCheckoutBranchParams): string { // 导出默认检出分支预选纯函数
  const defaultName = params.defaultBranch?.trim() || null; // 规整默认分支名
  const occupiedMap = params.occupiedByWorktrees ?? {}; // 缺省为空占用表
  const isAvailable = (branch: string): boolean => { // P1-2：使用与提交校验一致的占用判定，避免默认预选已被本地同名分支占用的远端候选
    const trimmed = branch.trim(); // 裁剪空白
    return (
      Boolean(trimmed) && // 分支名非空
      resolveCheckoutBranchOccupiedPath(trimmed, { // 同步检查展示名与归一化本地短名占用
        localBranches: params.localBranches, // 传入本地分支清单
        remoteBranches: params.remoteBranches, // 传入远端分支清单
        occupiedByWorktrees: occupiedMap, // 传入占用映射
      }) === null // 未被任何 worktree 占用才视为可用
    ); // 结束可用性返回
  }; // 结束可用性判定

  for (const branch of params.localBranches) { // 第一优先级：首个未被占用的非默认本地分支
    const trimmed = branch.trim(); // 裁剪分支名
    if (isAvailable(trimmed) && trimmed !== defaultName) { // 命中非默认且未占用本地分支
      return trimmed; // 立即返回预选结果
    } // 结束判定
  } // 结束第一优先级遍历

  for (const branch of params.localBranches) { // 第二优先级：回退首个未被占用的本地分支（如默认分支本身空闲）
    const trimmed = branch.trim(); // 裁剪分支名
    if (isAvailable(trimmed)) { // 命中任意未占用本地分支
      return trimmed; // 返回回退结果
    } // 结束判定
  } // 结束第二优先级遍历

  for (const branch of params.remoteBranches) { // 第三优先级：本地全占时回退首个未被占用的远端分支
    const trimmed = branch.trim(); // 裁剪远端分支名
    if (!trimmed.includes("/") || trimmed.endsWith("/HEAD")) continue; // 跳过裸 remote 名（如 origin）或 HEAD 符号引用，防止默认预选非法远端名
    if (isAvailable(trimmed)) { // 命中未占用远端分支
      return trimmed; // 返回远端回退结果
    } // 结束判定
  } // 结束第三优先级遍历

  return ""; // 全部被占用或无分支时返回空串交由 UI 提示用户处理
} // 结束默认检出分支预选函数
