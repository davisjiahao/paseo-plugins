import { isSafePathSegment, type CreateRepoSpec } from "../../shared/schema";

/**
 * 提取本地路径末级目录名（兼容 `/` 与 `\`）。
 */
export function basenameOfPath(targetPath: string): string {
  const normalized = targetPath.trim().replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const idx = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * 将自由文本（标题或仓库目录名）规整为合法路径安全片段（`SafeSlugSchema` / `SafeAliasSchema`）。
 */
export function toSafeSegment(raw: string, fallback = "multi-ws"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[._-]+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);

  if (isSafePathSegment(cleaned)) {
    return cleaned;
  }
  return fallback;
}

/**
 * 根据工作区标题生成默认目录 slug（纯中文等无 ASCII 字符场景安全回退 `"multi-ws"`）。
 */
export function slugifyTitle(title: string): string {
  return toSafeSegment(title, "multi-ws");
}

/**
 * 改动原因：定义与服务端 `provisioner.ts` 对齐的聚合根目录保留文件名小写集合（TC-MRS001-15）。
 * 业务背景：在大小写不敏感文件系统下防止 1-repo 容器或多仓自动生成的子仓别名覆盖 `.multi-repo.json` 或受管 `AGENTS.md`（方案 C 不占 `claude.md`）。
 * 影响范围：`suggestUniqueAlias` 与向导 1-repo/多仓默认别名推导。
 */
export const RESERVED_ROOT_FILENAMES: ReadonlySet<string> = new Set([ // 导出聚合根保留文件名集合供单测与别名推导复用
  ".multi-repo.json", // 保留多仓元数据镜像文件名（小写归一化）
  "agents.md", // 保留受管根引导文件名（小写归一化，大小写不敏感拦截 AGENTS.md）
]); // 结束保留文件名集合

/**
 * 为待加入的仓库生成唯一子仓别名（大小写不敏感去重并避让聚合根保留文件名，冲突时自动追加 `-2`、`-3`）。
 */
export function suggestUniqueAlias(rawName: string, usedAliases: readonly string[]): string {
  const usedLower = new Set<string>(RESERVED_ROOT_FILENAMES); // 改动原因：预置保留文件名至避让集；业务背景：确保建议别名绝不命中 .multi-repo.json 或 AGENTS.md；影响范围：suggestUniqueAlias
  for (const alias of usedAliases) { // 改动原因：合并已有子仓别名（大小写不敏感）；业务背景：保持既有去重语义；影响范围：suggestUniqueAlias
    const normalized = alias.trim().toLowerCase(); // 规范化已占别名
    if (normalized) { // 忽略空别名
      usedLower.add(normalized); // 写入避让集合
    } // 结束空别名判断
  } // 结束已有别名合并

  const base = toSafeSegment(rawName, "repo");
  if (!usedLower.has(base.toLowerCase())) {
    return base;
  }

  for (let index = 2; index < 1000; index++) {
    const suffix = `-${index}`;
    const trimmedBase = base.slice(0, Math.max(1, 64 - suffix.length)).replace(/-+$/, "") || "repo";
    const candidate = `${trimmedBase}${suffix}`;
    if (isSafePathSegment(candidate) && !usedLower.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${base.slice(0, 56)}-${Date.now().toString(36).slice(-6)}`;
}

/**
 * 拼接聚合工作区预览路径（仅用于 UI 展示）。
 */
export function formatWorkspacePreviewPath(baseDir: string, slug: string): string {
  const cleanBase = baseDir.trim().replace(/[\\/]+$/, "") || "~/.paseo/multi-workspaces";
  const cleanSlug = slug.trim() || "[slug]";
  return `${cleanBase}/${cleanSlug}`;
}

export type WorkspaceCreateMode = "single" | "multi";

/** MRW-001：根据勾选仓库数与模板绑定状态自动推导的工作区形态（CONTRACT-MRW001-04）。 */
export type WorkspaceDerivedKind = "empty" | "single" | "multi"; // 空态 / 单仓极简流 / 多仓聚合流

const AUTO_SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"; // 严格 4 位小写字母数字字符集，确保始终符合 SafeSlugSchema
const AUTO_SLUG_SUFFIX_REGEX = /^[a-z0-9]{4}$/; // 严格校验 4 位合法随机后缀格式（P1-02）
const DEFAULT_UNIQUE_SLUG_MAX_ATTEMPTS = 10; // CONTRACT-MRW001-04：默认有限次避冲突尝试上限 10 次

/**
 * MRW-001：根据当前已选仓库数量与是否套用仓库组模板，自动推导单/多仓形态，消除手动切换按钮（AC-MRW001-01）。
 * 规则：0 仓 -> empty；手选 1 仓且未套用模板 -> single；>=2 仓或套用任意模板（含 1 仓模板）-> multi。
 */
export function deriveWorkspaceKind(repoCount: number, selectedSetId?: string): WorkspaceDerivedKind { // 导出形态推导纯函数
  if (repoCount <= 0) { // 未选择任何仓库时处于空态，禁用提交
    return "empty"; // 返回空态
  } // 结束空态判断
  if (repoCount === 1 && !selectedSetId?.trim()) { // 仅手工勾选 1 仓且未关联 Repository Set 模板时走单仓极简流
    return "single"; // 返回单仓态
  } // 结束单仓态判断
  return "multi"; // 其余（>=2 仓或关联了模板）统一走多仓聚合流并保留 setId 关联
} // 结束形态推导函数

/**
 * 生成 4 位小写字母数字随机后缀，供 `generateAutoSlug` 与 `resolveUniqueAutoSlug` 使用。
 */
function generateRandomAutoSlugSuffix(): string { // 定义 4 位随机后缀生成器
  let suffix = ""; // 初始化 4 位后缀缓冲
  for (let i = 0; i < 4; i++) { // 固定生成 4 位小写字母数字
    const index = Math.floor(Math.random() * AUTO_SLUG_ALPHABET.length); // 从合法字符集等概率采样
    suffix += AUTO_SLUG_ALPHABET[index] ?? "a"; // 追加单个字符
  } // 结束循环
  return suffix; // 返回 4 位后缀
} // 结束随机后缀生成

/**
 * MRW-001：生成严格符合 `ws-MMDD-<4位小写字母数字>` 格式的无冲突默认 slug（DEC-MRW001-05）。
 */
export function generateAutoSlug(now: Date = new Date(), randomSuffix?: string): string { // 导出自动 slug 生成函数（支持注入时间与后缀便于单测）
  const month = String(now.getMonth() + 1).padStart(2, "0"); // 两位本地月份 MM
  const day = String(now.getDate()).padStart(2, "0"); // 两位本地日期 DD
  const candidateSuffix = randomSuffix?.trim().toLowerCase() ?? ""; // 规范化可选自定义后缀
  const suffix = AUTO_SLUG_SUFFIX_REGEX.test(candidateSuffix) ? candidateSuffix : generateRandomAutoSlugSuffix(); // 非 4 位合法字符时自动重新生成以保证格式不变量
  return `ws-${month}${day}-${suffix}`; // 拼装严格 12 位无冲突默认标识
} // 结束自动 slug 生成函数

export type ResolveUniqueAutoSlugResult = // 定义有限次去重自动 slug 解析结果联合类型
  | { readonly ok: true; readonly slug: string } // 成功生成无冲突合法 4 位后缀 slug
  | { readonly ok: false; readonly error: string }; // 有限次尝试耗尽，返回明确中文指引（绝不追加超长时间戳）

/**
 * MRW-001：在有限次（默认 10 次）内生成同时避开 `takenBranches` 与 `takenSlugs` 的唯一 `ws-MMDD-<4位>` 标识（P1-02）。
 */
export function resolveUniqueAutoSlug( // 导出自动避冲突 slug 解析函数
  takenBranches: ReadonlySet<string>, // 已被本地/worktree 占用的分支集合
  options?: { // 可选配置项（前缀、时钟、后缀序列、最大重试次数、已有目录 slug 集合）
    readonly prefix?: string; // 默认分支前缀，默认 "feat/"
    readonly now?: Date; // 可选固定时间，默认当前时间
    readonly nextSuffix?: () => string; // 可选后缀生成器，便于单测注入可控冲突序列
    readonly maxAttempts?: number; // 最大尝试次数，默认 10
    readonly takenSlugs?: ReadonlySet<string>; // 已知存在或刚失败的聚合目录 slug 集合
  }, // 结束可选参数类型
): ResolveUniqueAutoSlugResult { // 返回成功 slug 或耗尽错误
  const prefix = options?.prefix ?? "feat/"; // 默认使用 feat/ 分支前缀
  const now = options?.now ?? new Date(); // 默认使用当前本地日期
  const maxAttempts = Math.max(1, Math.floor(options?.maxAttempts ?? DEFAULT_UNIQUE_SLUG_MAX_ATTEMPTS)); // 保证至少尝试 1 次且为正整数
  const takenBranchesLower = new Set(Array.from(takenBranches, (b) => b.trim().toLowerCase()).filter(Boolean)); // 归一化已占分支集合做大小写不敏感比对
  const takenSlugsLower = new Set(Array.from(options?.takenSlugs ?? [], (s) => s.trim().toLowerCase()).filter(Boolean)); // 归一化已占 slug 集合做大小写不敏感比对

  for (let attempt = 0; attempt < maxAttempts; attempt++) { // 在严格有限次内尝试生成唯一 4 位后缀候选
    const rawSuffix = options?.nextSuffix ? options.nextSuffix() : generateRandomAutoSlugSuffix(); // 获取本次 4 位后缀
    const normalizedSuffix = rawSuffix.trim().toLowerCase(); // 统一转为小写
    if (!AUTO_SLUG_SUFFIX_REGEX.test(normalizedSuffix)) { // 跳过不满足 4 位 [a-z0-9] 的非法候选，绝不放宽格式
      continue; // 进入下一轮尝试
    } // 结束格式守卫
    const candidate = generateAutoSlug(now, normalizedSuffix); // 构造 ws-MMDD-<4位> 候选
    const candidateLower = candidate.toLowerCase(); // 小写 slug 用于去重比对
    const candidateBranchLower = resolveDefaultBranchName(candidate, prefix).toLowerCase(); // 小写分支名用于占用比对
    if (!takenSlugsLower.has(candidateLower) && !takenBranchesLower.has(candidateBranchLower)) { // 同时避开已有目录与已占分支
      return { ok: true, slug: candidate }; // 返回首个合法无冲突 slug
    } // 结束冲突检查
  } // 结束重试循环

  return { // 全部有限次均撞名时 fail-closed 返回明确错误并保留用户全部已填状态
    ok: false, // 标记自动命名耗尽
    error: "自动生成无冲突分支名失败，请展开高级设置手动指定分支或目录名", // CONTRACT-MRW001-04 指定中文引导文案
  }; // 结束耗尽返回
} // 结束唯一自动 slug 解析函数

/**
 * MRW-001：优先基于 ASCII 标题规整目录 slug；标题为空或纯中文等非 ASCII 时回退无冲突 `autoSlug`（DEC-MRW001-05）。
 */
export function resolveWorkspaceSlug(title: string, autoSlug: string): string { // 导出标题优先、非 ASCII 回退 autoSlug 函数
  const cleaned = title // 按与 toSafeSegment 一致的 ASCII 清洗规则提取安全片段（不含固定 multi-ws 兜底）
    .trim() // 去除首尾空白
    .toLowerCase() // 统一小写
    .replace(/[^a-z0-9._-]+/g, "-") // 将中文/空格等非安全字符规整为连字符
    .replace(/\.{2,}/g, "-") // 消除连续点号防路径穿越
    .replace(/^[._-]+/, "") // 去除非法前导符号
    .replace(/-+$/, "") // 去除尾部连字符
    .slice(0, 64); // 限制最大长度 64 满足 SafeSlugSchema

  if (cleaned && isSafePathSegment(cleaned)) { // 仅当标题产生有效安全 ASCII 段时采用标题 slug
    return cleaned; // 返回规整后的标题 slug
  } // 结束有效 ASCII 判断
  return autoSlug; // 空白或纯中文标题回退唯一 autoSlug，避免反复撞固定 "multi-ws"
} // 结束工作区 slug 解析函数

/**
 * MRW-001：按统一前缀拼装默认分支名（默认 `"feat/"`，空前缀直接返回 slug）。
 */
export function resolveDefaultBranchName(slug: string, prefix = "feat/"): string { // 导出默认分支名拼装函数
  const cleanSlug = slug.trim(); // 去除 slug 首尾空白
  const cleanPrefix = prefix.trim(); // 去除前缀首尾空白
  return cleanPrefix ? `${cleanPrefix}${cleanSlug}` : cleanSlug; // 非空前缀拼接，空前缀直接返回 slug
} // 结束默认分支名函数

export interface ResolveDefaultWorkspaceTitleParams { // 定义默认工作区标题生成入参结构（CONTRACT-MRW001-04）
  readonly kind: WorkspaceDerivedKind; // 当前推导出的工作区形态
  readonly repoNames: readonly string[]; // 已选仓库展示名列表
  readonly isolationMode?: "branch-off" | "local" | "checkout-branch"; // 单仓隔离模式（用于区分检出分支标题格式）
  readonly checkoutBranch?: string; // 单仓 checkout-branch 选中的目标分支
  readonly selectedSetName?: string; // 多仓套用 Repository Set 时的模板名称
} // 结束入参接口定义

/**
 * MRW-001：根据工作区形态与仓库/分支选择自动生成面向人类的默认工作区标题，实现零填写一键创建。
 */
export function resolveDefaultWorkspaceTitle(params: ResolveDefaultWorkspaceTitleParams): string { // 导出默认标题生成函数
  const names = params.repoNames.map((n) => n.trim()).filter(Boolean); // 清洗仓库名称列表
  if (params.kind === "empty" || names.length === 0) { // 未选仓库时无默认标题
    return ""; // 返回空串
  } // 结束空态判断

  if (params.kind === "single") { // 单仓形态：检出模式展示「仓库名 · 分支」，其余模式展示仓库名
    const repoName = names[0]!; // 取唯一仓库名
    const branch = params.checkoutBranch?.trim(); // 读取检出分支名
    if (params.isolationMode === "checkout-branch" && branch) { // 单仓检出已有分支且已选分支
      return `${repoName} · ${branch}`; // 返回「仓库名 · 分支」
    } // 结束检出分支标题判断
    return repoName; // branch-off / local 返回仓库名
  } // 结束单仓形态分支

  const setName = params.selectedSetName?.trim(); // 多仓形态优先复用所选 Repository Set 模板名
  if (setName) { // 命中模板名直接返回
    return setName; // 返回模板名
  } // 结束模板名分支
  if (names.length === 1) { // 单仓模板但未提供模板名时兜底返回仓库名
    return names[0]!; // 返回首仓名
  } // 结束单仓兜底
  if (names.length === 2) { // 2 仓展示「仓1 + 仓2」
    return `${names[0]} + ${names[1]}`; // 返回双仓组合标题
  } // 结束双仓判断
  return `${names[0]} 等 ${names.length} 仓`; // >=3 仓展示「仓1 等 N 仓」保持标题紧凑可读
} // 结束默认标题生成函数

const ROLLBACK_INCOMPLETE_PREFIX_RE = /^\s*(?:(?:Error|Request failed):\s*)*\[ROLLBACK_INCOMPLETE\](?:\s|$)/; // 扩展允许 0 至多层 Error:/Request failed: RPC 包装前缀识别回滚不完整契约码，兼容 Paseo 0.18.1 RPC 错误透传且严禁自动重试（影响 MRW-001 自动命名重试判定）
const RETRYABLE_CONFLICT_PREFIX_RE = /^\s*(?:(?:Error|Request failed):\s*)*\[(?:SLUG|BRANCH)_CONFLICT\](?:\s|$)/; // 扩展允许 0 至多层 Error:/Request failed: RPC 包装前缀识别服务端目录/分支冲突契约码，修复 Paseo 0.18.1 RPC 前缀致 TC-15 无法自动换后缀重试且防止路径内嵌字面量误判（影响 MRW-001 自动命名重试）

/**
 * MRW-001：判断服务端返回错误是否属于零副作用目录撞名或分支占用，供多仓自动命名提交流执行最多 3 次自动换后缀重试（CONTRACT-MRW001-04）。
 */
export function isRetryableAutoSlugError(err: unknown): boolean { // 导出自动 slug/分支冲突可重试判定函数
  const message = err instanceof Error ? err.message : String(err ?? ""); // 提取错误消息文本
  if (!message) return false; // 空错误不可重试
  if (ROLLBACK_INCOMPLETE_PREFIX_RE.test(message) || message.includes("[ROLLBACK_INCOMPLETE]")) return false; // P1-5：回滚清理未完全成功时（前缀或正文含标记）严禁自动换名重试，防止遗留孤儿 worktree/分支后假报成功
  return RETRYABLE_CONFLICT_PREFIX_RE.test(message); // CR R3 + RPC 兼容：严格仅在消息前缀位置识别 [SLUG_CONFLICT] / [BRANCH_CONFLICT]（允许 0 至多层 Error:/Request failed: 包装前缀），既修复 Paseo 0.18.1 实测撞名自动重试又避免路径内嵌字面量误判
} // 结束冲突错误判定函数

/** 与 05-tickets.md 命名的兼容别名导出，指向同一冲突可重试判定实现。 */
export const isRetryableSlugOrBranchConflictError = isRetryableAutoSlugError; // 保持跨工单导入名一致

export interface BuildSingleRepoBranchOffInput { // 定义单仓 branch-off 模式标准化入参（向后兼容旧调用方）
  readonly title: string; // 工作区标题
  readonly slug?: string; // 可选工作区目录 slug，为空时交由宿主生成
  readonly repoRoot: string; // 单仓根目录路径
  readonly projectId: string; // 单仓所属 Paseo Project ID
  readonly baseBranch: string; // 新建分支基准起点（同时写入 refName 与 baseBranch）
  readonly branch: string; // 待创建的新分支名
  readonly isolationMode?: "branch-off"; // 省略或显式传 "branch-off" 均走新建分支模式
} // 结束 branch-off 入参定义

export interface BuildSingleRepoCheckoutInput { // 定义单仓 checkout-branch 模式标准化入参（DEC-MRW001-04）
  readonly title: string; // 工作区标题
  readonly slug?: string; // 可选工作区目录 slug，省略时该字段缺席
  readonly repoRoot: string; // 单仓根目录路径
  readonly projectId: string; // 单仓所属 Paseo Project ID
  readonly branch: string; // 待检出的已有本地或远端分支名（写入 refName）
  readonly baseBranch?: string; // 可选忽略字段，检出模式不透传 baseBranch
  readonly isolationMode: "checkout-branch"; // 显式指定检出已有分支模式
} // 结束 checkout-branch 入参定义

/**
 * MRW-001：将单仓「检出已有分支」选中的分支名规整为 Paseo 宿主 `action: "checkout"` 可识别的 `refName`：
 * - 原因：Paseo 宿主 `ensureLocalBranch` / `uniqueRemoteTrackingBranch` 按纯分支名查询 `refs/heads/<name>` 与 `refs/remotes/<remote>/<name>`，
 *   若原样传入 `origin/feat/remote-only` 会被宿主拼成 `refs/remotes/origin/origin/feat/remote-only` 并抛 `Unknown branch`；
 * - 规则：仅当所选分支不在 `localBranches` 中且明确属于 `remoteBranches` 时剥离首个 `<remote>/` 前缀，避免误截断 `feat/local-only` 等带斜杠本地分支。
 */
export function resolveCheckoutBranchRefName( // 导出检出分支 refName 归一化纯函数
  branch: string, // 用户选中的本地或远端分支名
  branchData?: { // 可选分支列表上下文，用于精确区分本地带斜杠分支与远端跟踪分支
    readonly localBranches?: readonly string[]; // 本地分支清单
    readonly remoteBranches?: readonly string[]; // 远端跟踪分支清单（形如 origin/feat/foo）
  }, // 结束可选参数定义
): string { // 返回传给 Paseo 宿主 source.refName 的标准分支名
  const trimmed = branch.trim(); // 裁剪首尾空白
  if (!trimmed) return ""; // 空串直接返回
  const locals = new Set((branchData?.localBranches ?? []).map((b) => b.trim()).filter(Boolean)); // 构建本地分支查找集
  if (locals.has(trimmed)) { // 命中本地分支时原样保留（如 feat/local-only 绝不剥离 feat/）
    return trimmed; // 返回原本地分支名
  } // 结束本地分支保护
  const remotes = new Set((branchData?.remoteBranches ?? []).map((b) => b.trim()).filter(Boolean)); // 构建远端分支查找集
  if (remotes.has(trimmed)) { // 仅确认来自远端跟踪列表时剥离首个 <remote>/ 前缀
    const slashIdx = trimmed.indexOf("/"); // 查找首个远端名分隔符
    if (slashIdx > 0 && slashIdx < trimmed.length - 1) { // 确保剥离后仍是非空合法分支名
      return trimmed.slice(slashIdx + 1); // 返回不含 <remote>/ 的纯分支名供宿主 tracking 检出
    } // 结束有效切片判断
  } // 结束远端前缀剥离
  return trimmed; // 无远端上下文或未命中远端列表时原样返回保持向后兼容
} // 结束检出分支 refName 归一化函数

/**
 * P1-2：统一判定单仓「检出已有分支」候选分支是否已被现有 worktree 占用（含远端跟踪分支对应本地短名占用）。
 * 业务背景：BranchPicker 列表、默认预选、当前选择有效性与提交校验必须共用同一套占用路径判定，防止把已被本地 main 占用的 origin/main 标为可选或默认预选。
 * 影响范围：`branch-picker-model.ts`、`create-workspace-model.ts` 与 `CreateWorkspaceScreen.tsx`（仅作用于 checkout 模式，不影响 base 基准模式）。
 */
export function resolveCheckoutBranchOccupiedPath( // 导出检出分支占用路径统一判定纯函数
  branch: string, // 候选本地或远端分支展示名
  branchData?: { // 分支与 worktree 占用上下文
    readonly localBranches?: readonly string[]; // 本地分支清单（用于精确区分本地带斜杠分支）
    readonly remoteBranches?: readonly string[]; // 远端跟踪分支清单（用于剥离首个 <remote>/ 前缀）
    readonly occupiedByWorktrees?: Readonly<Record<string, string>>; // 分支名 -> 占用 worktree 路径映射
  }, // 结束上下文参数
): string | null { // 命中占用返回对应 worktree 路径，否则返回 null
  const trimmed = branch.trim(); // 裁剪首尾空白
  const occupiedMap = branchData?.occupiedByWorktrees; // 读取占用映射
  if (!trimmed || !occupiedMap) return null; // 空分支或无占用表直接返回未占用
  if (Object.hasOwn(occupiedMap, trimmed) && occupiedMap[trimmed]) { // 先按展示名精确检查占用
    return occupiedMap[trimmed]!; // 返回直接命中的占用路径
  } // 结束展示名占用检查
  const resolvedRef = resolveCheckoutBranchRefName(trimmed, branchData); // 同步归一化远端分支为宿主实际检出的本地短名
  if (resolvedRef && Object.hasOwn(occupiedMap, resolvedRef) && occupiedMap[resolvedRef]) { // 再按归一化后的本地短名检查占用
    return occupiedMap[resolvedRef]!; // 返回同名本地分支的占用路径
  } // 结束本地短名占用检查
  return null; // 均未命中则确认空闲可选
} // 结束检出分支占用路径判定函数

/**
 * 构造「单仓库」模式调用 Paseo 原生 `workspaces.create` / `projectRef.createWorkspace` 的标准化入参（DEC-MRW001-04）：
 * - 默认 `branch-off`：补齐宿主实际读取的 `refName: baseBranch`，并保留 `baseBranch` 与 `branchName`；
 * - `checkout-branch`：映射 `action: "checkout"` 与 `refName: branch`，不含 `branchName` / `baseBranch`。
 */
export function buildSingleRepoWorkspaceCreateInput( // 导出支持双模式的单仓工作区创建入参构造函数
  params: BuildSingleRepoBranchOffInput | BuildSingleRepoCheckoutInput, // 接收 branch-off 或 checkout-branch 参数
) { // 返回严格满足 PaseoWorkspaceCreateOptions 契约的对象
  const trimmedSlug = params.slug?.trim() ?? ""; // 规范化可选 worktreeSlug，空串或省略时不输出该键
  if (params.isolationMode === "checkout-branch") { // 检出已有分支模式：仅传 checkout 与 refName，避免宿主误建新分支
    return { // 返回检出模式入参对象
      title: params.title.trim(), // 裁剪标题首尾空白
      source: { // 构造 worktree checkout 源
        kind: "worktree" as const, // 固定 worktree 类型
        cwd: params.repoRoot, // 仓库根路径
        projectId: params.projectId, // 归属项目 ID
        action: "checkout" as const, // 映射为宿主标准检出枚举
        refName: params.branch.trim(), // 将选中的本地或远端分支写入 refName
        ...(trimmedSlug ? { worktreeSlug: trimmedSlug } : {}), // 有非空 slug 时透传 worktreeSlug
      }, // 结束 checkout 源
    }; // 结束 checkout 返回
  } // 结束检出模式分支

  const trimmedBaseBranch = params.baseBranch.trim(); // 规范化基准分支用于同时赋值 refName 与 baseBranch
  return { // 默认 branch-off 模式：修复宿主读 refName 的契约差异同时保留 baseBranch 向后兼容
    title: params.title.trim(), // 裁剪标题首尾空白
    source: { // 构造 worktree branch-off 源
      kind: "worktree" as const, // 固定 worktree 类型
      cwd: params.repoRoot, // 仓库根路径
      projectId: params.projectId, // 归属项目 ID
      action: "branch-off" as const, // 固定新建分支动作
      refName: trimmedBaseBranch, // 补传宿主实际消费的 refName（TC-MRW001-03）
      baseBranch: trimmedBaseBranch, // 保留 baseBranch 字段兼容既有断言与协议
      branchName: params.branch.trim(), // 新建目标分支名
      ...(trimmedSlug ? { worktreeSlug: trimmedSlug } : {}), // 有非空 slug 时透传 worktreeSlug
    }, // 结束 branch-off 源
  }; // 结束 branch-off 返回
} // 结束单仓入参构造函数

/**
 * 构造「多仓库」模式调用 `createWorkspaceRpc` 的标准化入参。
 */
export function buildMultiRepoWorkspaceCreateInput({
  title,
  slug,
  selectedSetId,
  repos,
  partialTolerance,
}: {
  readonly title: string;
  readonly slug: string;
  readonly selectedSetId?: string;
  readonly repos: readonly CreateRepoSpec[];
  readonly partialTolerance?: boolean;
}) {
  return {
    title: title.trim(),
    slug: slug.trim(),
    ...(selectedSetId ? { setId: selectedSetId } : {}),
    repos: [...repos],
    ...(partialTolerance === true ? { partialTolerance: true } : {}),
  };
}
