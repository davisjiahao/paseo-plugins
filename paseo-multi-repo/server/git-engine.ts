import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  ChangedFileItem,
  ChangedFileStatus,
  FileDiff,
  FileDiffScope,
  MultiRepoMeta, // 改动原因：引入多仓元数据类型；业务背景：供 computeMetaFingerprint 计算元数据指纹；影响范围：server/git-engine.ts
  RepoBinding,
  RepoChanges,
  RepoChangesItem,
  RepoCommitItem,
  RepoSummary,
  WorkspaceSummary,
} from "../shared/schema";
import { parseUnifiedDiff } from "./diff-parser";
import { type AmendProbeResult, computeRepoWorktreeHashes, probeCanAmend, probeUpstreamRef } from "./git-actions"; // 改动原因：引入三态 upstream 探针、Amend 探针与批量组合指纹；业务背景：P1-06 区分正常缺项与探测故障且避免重复 fork；影响范围：server/git-engine.ts
import { type RunGitBoundedResult, isPathInside, mapWithConcurrency, runGit, runGitBounded } from "./git-exec"; // 改动原因：引入 RunGitBoundedResult 类型标注 getFileDiff 的 bounded 变量；业务背景：兼容 Node 22 Buffer<ArrayBufferLike> 泛型类型推断；影响范围：server/git-engine.ts
import {
  type ProvisionerPaseoApi,
  decoratePendingMembersForRead,
  readWorkspaceMultiRepoMeta,
} from "./provisioner";

/** 空仓库无 HEAD commit 时的 Git 内置空树 SHA，用于兼容空仓 diff/校验 */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Untracked 文件预览/行数统计大小上限（512KB），超限保护防卡死 */
export const MAX_UNTRACKED_DIFF_BYTES = 512 * 1024;

/** 检测二进制文件 NUL 字节的探测窗口（8KB） */
const BINARY_PROBE_BYTES = 8192;

interface NumstatEntry {
  additions: number | null;
  deletions: number | null;
  isBinary: boolean;
  oldPath: string | null;
}

/**
 * 改动原因：导出叶子路径安全校验结果结构。
 * 业务背景：区分常规文件、叶子符号链接、已删除缺失文件与其他条目，支持安全删链与流式哈希。
 * 影响范围：server/git-engine.ts、server/git-actions.ts、server/provisioner.ts。
 */
export interface SafeLeafResolution { // 导出工作树叶子路径安全解析结果类型
  absPath: string; // 词法解析后的工作树内绝对路径
  kind: "file" | "symlink" | "missing" | "other"; // 经 lstat 判定的真实条目类型
} // 结束 SafeLeafResolution 定义

/**
 * 校验客户端传入的相对路径严格落在 worktree 目录内部，拦截 `../` 或绝对路径穿越。
 */
export async function resolveSafeFileInWorktree(worktreePath: string, relPath: string): Promise<string> { // 改动原因：导出 resolveSafeFileInWorktree；业务背景：供外部模块复用读文件边界校验；影响范围：server/git-engine.ts 及调用方
  if (!relPath || relPath.includes("\0") || path.isAbsolute(relPath)) {
    throw new Error(`非法文件路径: ${relPath}`);
  }
  const base = path.resolve(worktreePath);
  const resolved = path.resolve(base, relPath);
  if (!isPathInside(base, resolved)) {
    throw new Error(`路径越界，禁止访问 worktree 之外的文件: ${relPath}`);
  }
  // 若目标文件已存在，再校验 realpath 防止符号链接逃逸出 worktree
  try {
    const [realBase, realTarget] = await Promise.all([fs.realpath(base), fs.realpath(resolved)]);
    if (!isPathInside(realBase, realTarget)) {
      throw new Error(`符号链接越界，禁止访问 worktree 之外的文件: ${relPath}`);
    }
  } catch (err) {
    // 仅放行文件不存在（如已删除文件看 diff）；越界错误直接上抛
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  return resolved;
}

/**
 * 改动原因：新增并导出 `resolveSafeLeafInWorktree`（对齐 03-tech-spec §4.2 / P1-01）。
 * 业务背景：校验父目录（或最近存在祖先）真实路径严格在 worktree 内，拒绝目录并放行叶子 symlink 本身而不调 realpath，防止外指叶子 symlink 误拒或被跟随越界读写。
 * 影响范围：server/git-actions.ts 与 server/provisioner.ts (`setFileReviewed`)。
 */
export async function resolveSafeLeafInWorktree( // 导出叶子路径安全校验函数
  worktreePath: string, // 子仓 worktree 根目录
  relPath: string, // 仓库内相对路径
  opts?: { allowGitlinkDirectory?: boolean }, // 改动原因：允许调用方仅在已核验 Git mode 160000 的受管 gitlink 场景显式放行目录；业务背景：P1-08 支撑子模块已阅指纹计算，普通目录默认仍拒绝；影响范围：computeWorktreeHashWithHeadOid / setFileReviewed
): Promise<SafeLeafResolution> { // 返回规范路径与条目类型
  if ( // 第一道门禁：拦截空串、NUL 字节与任意平台绝对路径
    !relPath || // 拒绝空路径
    relPath.includes("\0") || // 拒绝 NUL 注入
    path.isAbsolute(relPath) || // 拒绝 POSIX/平台绝对路径
    relPath.startsWith("\\") || // 拒绝 Windows 反斜杠根路径
    /^[a-zA-Z]:[\\/]/.test(relPath) // 拒绝 Windows 盘符绝对路径
  ) { // 命中非法词法路径
    throw new Error(`非法文件路径: ${relPath}`); // 抛出路径非法错误
  } // 结束词法格式检查

  const base = path.resolve(worktreePath); // 规范化 worktree 根目录绝对路径
  const resolved = path.resolve(base, relPath); // 词法解析目标绝对路径
  if (!isPathInside(base, resolved)) { // 拦截 `..` 穿越或指向 worktree 根目录本身
    throw new Error(`路径越界，禁止访问 worktree 之外的文件: ${relPath}`); // 抛出词法越界错误
  } // 结束词法边界检查

  const realBase = await fs.realpath(base); // 解析 worktree 根真实物理路径（消除 /var -> /private/var 等软链偏差）

  // 第二道门禁：仅沿父目录向上查找最近存在祖先并校验其 realpath 严格落在 realBase 内（含 realBase 本身）
  let ancestor = path.dirname(resolved); // 从直接父目录开始向上回溯
  while (true) { // 逐级寻找最近存在的祖先目录
    let ancestorStat: Awaited<ReturnType<typeof fs.lstat>> | null = null; // 暂存祖先目录 lstat
    try { // 使用 lstat 检查祖先目录是否存在（可捕获悬空符号链接目录）
      ancestorStat = await fs.lstat(ancestor); // 不跟随链接探测祖先节点
    } catch (err) { // ENOENT 表示该祖先目录不存在，继续向上回溯
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") { // 非 ENOENT 权限或 IO 异常直接上抛
        throw err; // 传播异常
      } // 结束非 ENOENT 检查
    } // 结束 lstat 探测

    if (ancestorStat) { // 找到最近存在祖先（可能是目录或符号链接）
      let realAncestor: string; // 保存解析后的祖先物理路径
      try { // 解析祖先目录真实路径以识别软链穿越
        realAncestor = await fs.realpath(ancestor); // 展开祖先链中所有符号链接
      } catch { // 悬空符号链接祖先直接按越界非法拒绝
        throw new Error(`符号链接越界，禁止访问 worktree 之外的文件: ${relPath}`); // 拒绝悬空软链祖先
      } // 结束祖先 realpath 解析
      if (realAncestor !== realBase && !isPathInside(realBase, realAncestor)) { // 校验祖先物理路径未逃逸出 realBase
        throw new Error(`符号链接越界，禁止访问 worktree 之外的文件: ${relPath}`); // 拦截越界祖先符号链接
      } // 结束祖先边界断言
      break; // 最近存在祖先校验通过，退出回溯循环
    } // 结束祖先存在分支

    if (ancestor === base) { // 已退回到 worktree 根目录本身
      break; // 根目录已由 realBase 保证安全
    } // 结束根目录终止判断
    const parent = path.dirname(ancestor); // 计算上一级父目录
    if (parent === ancestor) { // 防止抵达文件系统根死循环
      break; // 退出循环
    } // 结束文件系统根保护
    ancestor = parent; // 继续向上一级检查
  } // 结束祖先目录真实路径校验

  // 第三道门禁：使用 lstat 检查目标节点本身（拒绝目录；放行叶子 symlink 不调 realpath；常规文件再验 realpath）
  let leafStat: Awaited<ReturnType<typeof fs.lstat>>; // 保存目标叶子节点 lstat
  try { // 读取目标节点自身元信息
    leafStat = await fs.lstat(resolved); // 严禁跟随叶子符号链接
  } catch (err) { // 目标不存在视为已删除文件
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") { // 仅放行 ENOENT
      return { absPath: resolved, kind: "missing" }; // 返回缺失类型供已删文件 Stage/Hash 使用
    } // 结束 ENOENT 判定
    throw err; // 其余文件系统异常原样上抛
  } // 结束目标 lstat 检查

  if (leafStat.isDirectory()) { // 默认明确拒绝目录路径，仅对调用方已确认的受管 gitlink (mode 160000) 在验完物理边界后放行
    if (opts?.allowGitlinkDirectory) { // P1-08：仅受管子模块已阅计算显式开启
      let realTarget: string; // 保存子模块目录真实物理路径
      try { // 展开真实路径防范软链越界
        realTarget = await fs.realpath(resolved); // 解析目录真实路径
      } catch { // 无法解析视为越界非法
        throw new Error(`符号链接越界，禁止访问 worktree 之外的文件: ${relPath}`); // 抛出越界错误
      } // 结束 realpath 解析
      if (!isPathInside(realBase, realTarget)) { // 核验子模块真实目录严格落在 realBase 内
        throw new Error(`符号链接越界，禁止访问 worktree 之外的文件: ${relPath}`); // 拦截目录越界
      } // 结束边界校验
      return { absPath: resolved, kind: "other" }; // 放行受管 gitlink 交由上层按 160000 子模块 HEAD 计算指纹
    } // 结束受管 gitlink 分支
    throw new Error(`路径指向目录而非单文件: ${relPath}`); // 普通目录与文件级写操作继续严格拒绝
  } // 结束目录拦截
  if (leafStat.isSymbolicLink()) { // 放行工作树内叶子符号链接本身（绝不调 realpath 或读取外部目标）
    return { absPath: resolved, kind: "symlink" }; // 返回 symlink 类型
  } // 结束叶子符号链接放行
  if (leafStat.isFile()) { // 常规文件额外复核 realpath 确在 realBase 内
    const realTarget = await fs.realpath(resolved); // 解析常规文件真实物理路径
    if (!isPathInside(realBase, realTarget)) { // 防御并发替换或硬/软链越界
      throw new Error(`符号链接越界，禁止访问 worktree 之外的文件: ${relPath}`); // 抛出越界错误
    } // 结束常规文件边界校验
    return { absPath: resolved, kind: "file" }; // 返回常规文件类型
  } // 结束常规文件处理
  return { absPath: resolved, kind: "other" }; // 其余特殊条目归类为 other
} // 结束 resolveSafeLeafInWorktree

/**
 * 校验 commit SHA / ref 参数，防止以 `-` 开头触发 Git 参数注入。
 */
function assertSafeCommitSha(commitSha: string | undefined): string {
  const trimmed = commitSha?.trim() ?? "";
  if (!trimmed || trimmed.startsWith("-") || !/^[0-9a-fA-F]{4,64}$/.test(trimmed)) {
    throw new Error(`非法的 commitSha: ${commitSha ?? ""}`);
  }
  return trimmed;
}

/**
 * 解析 `git diff --numstat -z -M` 输出：
 * - 普通记录：`<add>\t<del>\t<path>\0`
 * - 重命名/复制记录（`-z -M` 下）：`<add>\t<del>\t\0<oldPath>\0<newPath>\0`
 */
export function parseNumstatZ(output: string): Map<string, NumstatEntry> {
  const map = new Map<string, NumstatEntry>();
  if (!output) return map;

  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;

    const firstTab = token.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;

    const addStr = token.slice(0, firstTab);
    const delStr = token.slice(firstTab + 1, secondTab);
    const pathPart = token.slice(secondTab + 1);

    const isBinary = addStr === "-" || delStr === "-";
    const additions = isBinary ? null : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? null : Number.parseInt(delStr, 10) || 0;

    if (pathPart === "") {
      // `-z -M` 下重命名/复制条目紧随两个 NUL 分隔路径：oldPath 与 newPath
      const oldPath = tokens[i + 1] ?? null;
      const newPath = tokens[i + 2] ?? "";
      i += 2;
      if (newPath) {
        map.set(newPath, { additions, deletions, isBinary, oldPath });
      }
    } else {
      map.set(pathPart, { additions, deletions, isBinary, oldPath: null });
    }
  }

  return map;
}

function mapPorcelainCodeToStatus(code: string): ChangedFileStatus {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "U":
      return "unmerged";
    default:
      return "modified";
  }
}

interface RawStatusSplit {
  staged: Array<{ path: string; oldPath: string | null; status: ChangedFileStatus }>;
  unstaged: Array<{ path: string; oldPath: string | null; status: ChangedFileStatus }>;
  untracked: string[];
}

/**
 * 解析 `git status --porcelain=v1 -z -uall` 输出，精确拆分 Staged / Unstaged / Untracked。
 * 当同一文件同时存在暂存区改动与工作区改动（如 `MM file.ts`）时，两边都会收录该文件。
 */
export function parsePorcelainStatusDetailedZ(output: string): RawStatusSplit {
  const staged: RawStatusSplit["staged"] = [];
  const unstaged: RawStatusSplit["unstaged"] = [];
  const untracked: string[] = [];
  if (!output) {
    return { staged, unstaged, untracked };
  }

  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;

    const x = entry[0]!;
    const y = entry[1]!;
    const filePath = entry.slice(3);
    let oldPath: string | null = null;

    if (x === "R" || x === "C" || y === "R" || y === "C") {
      oldPath = tokens[i + 1] ?? null;
      i++;
    }

    if (x === "?" && y === "?") {
      untracked.push(filePath);
      continue;
    }

    if (x === "!" && y === "!") {
      continue;
    }

    if (x !== " ") {
      staged.push({
        path: filePath,
        oldPath,
        status: mapPorcelainCodeToStatus(x),
      });
    }

    if (y !== " ") {
      unstaged.push({
        path: filePath,
        oldPath: x === " " ? oldPath : null,
        status: mapPorcelainCodeToStatus(y),
      });
    }
  }

  return { staged, unstaged, untracked };
}

/**
 * 探测未跟踪文件体积（<= 512KB）与二进制特征，安全统计新增行数（不卡死大型产物）。
 */
async function inspectUntrackedFile(worktreePath: string, relPath: string): Promise<ChangedFileItem> {
  try {
    const absPath = await resolveSafeFileInWorktree(worktreePath, relPath);
    const stat = await fs.stat(absPath);
    if (stat.size > MAX_UNTRACKED_DIFF_BYTES) {
      // 超出 512KB 上限直接跳过 diff/行数扫描并标记 binary/不可预览，避免阻塞事件循环
      return {
        path: relPath,
        oldPath: null,
        status: "untracked",
        additions: null,
        deletions: null,
        isBinary: true,
      };
    }

    if (stat.size === 0) {
      return {
        path: relPath,
        oldPath: null,
        status: "untracked",
        additions: 0,
        deletions: 0,
        isBinary: false,
      };
    }

    const buf = await fs.readFile(absPath);
    const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
    if (buf.subarray(0, probeLen).includes(0)) {
      return {
        path: relPath,
        oldPath: null,
        status: "untracked",
        additions: null,
        deletions: null,
        isBinary: true,
      };
    }

    let lineCount = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) lineCount++;
    }
    if (buf[buf.length - 1] !== 0x0a) {
      lineCount++;
    }

    return {
      path: relPath,
      oldPath: null,
      status: "untracked",
      additions: lineCount,
      deletions: 0,
      isBinary: false,
    };
  } catch {
    return {
      path: relPath,
      oldPath: null,
      status: "untracked",
      additions: null,
      deletions: null,
      isBinary: false,
    };
  }
}

/**
 * 判断仓库是否已存在至少一次提交（空仓库返回 false，供回退 `EMPTY_TREE`）。
 */
async function hasHeadCommit(worktreePath: string): Promise<boolean> {
  try {
    await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 改动原因：收紧并导出基准分支严格解析函数（P1-05 / QA-02）。
 * 业务背景：删除裸 `baseBranch` 回退，仅允许匹配本地/远端真实分支（refs/heads -> refs/remotes -> refs/remotes/origin），杜绝纯 tag 与裸 SHA 被误当作基准分支，并确保同名 branch 优先于 tag。
 * 影响范围：server/git-engine.ts (`collectBranchCommits` / `countRepoUnpushed`) 与 server/provisioner.ts (`setBaseBranch`)。
 */
export async function resolveOptionalBaseRef(worktreePath: string, baseBranch: string): Promise<string | null> { // 导出严格基准分支解析函数
  const trimmed = baseBranch.trim(); // 清理首尾空白
  if (!trimmed || trimmed.startsWith("-")) { // 拦截空名或以连字符开头的参数注入
    return null; // 非法分支名直接返回 null
  } // 结束前置参数防注入检查
  const candidates = [ // 仅保留 3 项严格分支 ref 候选，严禁回退裸名（避免误命中 tag 或裸 SHA）
    `refs/heads/${trimmed}`, // 1. 优先匹配本地真实分支（同名 branch 优先于 tag）
    `refs/remotes/${trimmed}`, // 2. 匹配显式带远端前缀的远端跟踪分支（如 origin/review-base）
    `refs/remotes/origin/${trimmed}`, // 3. 回退匹配 origin 同名远端跟踪分支
  ]; // 结束严格候选列表
  for (const ref of candidates) { // 顺序探测首个可解析为 commit 的真实分支 ref
    try { // 校验该分支 ref 存在且指向有效提交
      await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]); // 严格验证提交对象
      return ref; // 命中后立即返回完整分支 ref
    } catch { // 未命中则继续尝试下一个分支候选
      // 继续尝试下一个候选 ref
    } // 结束单候选探测
  } // 结束候选遍历
  return null; // 均未命中真实分支时返回 null
} // 结束 resolveOptionalBaseRef

/**
 * 改动原因：新增并导出多仓元数据 16 位指纹计算函数（CONTRACT-MRP2001-05 / P1-04）。
 * 业务背景：仅覆盖各子仓 `id:baseBranch` 与 `reviewedHashes` 排序摘要，确保仅修改基准分支或已阅态时驱动 `WorkspaceSummary.metaFingerprint` 变更广播。
 * 影响范围：server/git-engine.ts (`getWorkspaceSummary`)、server/git-watcher.ts 与 TC-MRP2001-16。
 */
export function computeMetaFingerprint( // 导出工作区元数据指纹计算函数
  meta: Pick<MultiRepoMeta, "repos" | "reviewedHashes"> &
    Partial<Pick<MultiRepoMeta, "pendingMembers" | "detachedMembers">>, // 覆盖子仓、已阅哈希、挂起成员与已拆出成员摘要
): string { // 返回 16 位小写 hex 摘要
  const basePart = meta.repos // 提取各子仓 ID 与对比基准分支
    .map((r) => `${r.id}:${r.baseBranch}`) // 拼装确定性键值对
    .sort() // 按字典序稳定排序
    .join("\n"); // 按换行拼接基准段
  const reviewedPart = Object.entries(meta.reviewedHashes ?? {}) // 提取全部已阅哈希条目
    .sort(([a], [b]) => a.localeCompare(b)) // 按键稳定排序
    .map(([k, v]) => `${k}=${v}`) // 拼装 k=v 条目
    .join("\n"); // 按换行拼接已阅段
  const pendingPart = (meta.pendingMembers ?? []) // 提取挂起成员 ID/状态/重试次数，防止 Drop/Retry 摘要签名被去重吞掉
    .map((m) => `${m.memberId}:${m.state}:${m.attempts}`)
    .sort()
    .join("\n");
  const detachedPart = (meta.detachedMembers ?? []) // 提取已拆出成员身份与时间戳，防止拆出/挂回记录变化漏推
    .map((d) => `${d.repoRoot}:${d.alias}:${d.detachedAt}`)
    .sort()
    .join("\n");
  return crypto // 计算带版本域分隔的 SHA-256 前 16 位
    .createHash("sha256") // 创建 SHA-256 哈希器
    .update(`meta:v1\x00${basePart}\x00${reviewedPart}\x00${pendingPart}\x00${detachedPart}`, "utf8") // 使用 NUL 分隔防拼接碰撞
    .digest("hex") // 输出小写 hex
    .slice(0, 16); // 截取前 16 位紧凑指纹
} // 结束 computeMetaFingerprint

/**
 * 解析最近 50 条相对于 `baseBranch` 的本地提交记录，空仓或基线不存在时安全降级为空列表。
 */
async function collectBranchCommits(
  worktreePath: string,
  baseBranch: string,
  precomputed?: { hasHead: boolean; baseRef: string | null }, // 改动原因：支持复用快照阶段已算好的 hasHead 与 baseRef；业务背景：消除 collectRepoSnapshot 内重复启动 git rev-parse 子进程以压低 watcher 推送延迟；影响范围：collectBranchCommits / collectRepoSnapshot
): Promise<RepoCommitItem[]> {
  const hasHead = precomputed ? precomputed.hasHead : await hasHeadCommit(worktreePath); // 复用预判结果避免重复探测 HEAD
  if (!hasHead) return [];

  const baseRef = precomputed ? precomputed.baseRef : await resolveOptionalBaseRef(worktreePath, baseBranch); // 复用已解析基准分支 ref
  const rangeArgs = baseRef ? [`${baseRef}..HEAD`] : ["-n", "50", "HEAD"];
  const args = [
    "log",
    "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI",
    "-n",
    "50",
    ...rangeArgs,
  ];

  try {
    const out = await runGit(worktreePath, args);
    const items: RepoCommitItem[] = [];
    for (const line of out.split(/\r?\n/)) {
      if (!line) continue;
      const [hash = "", shortHash = "", subject = "", author = "", date = ""] = line.split("\x1f");
      if (hash) {
        items.push({ hash, shortHash, subject, author, date });
      }
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * 统计未合入/未推送提交数（用于 Summary 徽标），空仓或无基线时安全回退 0。
 */
async function countRepoUnpushed(
  worktreePath: string,
  baseBranch: string,
  precomputed?: { // 改动原因：支持复用预探测的 hasHead / baseRef / upstreamRef 及已知 commits 长度；业务背景：无 upstream 时跳过必然失败的 @{u}..HEAD 子进程并在提交数 <50 时零子进程得出未推数，消除并发抖动；影响范围：countRepoUnpushed / collectRepoSnapshot
    hasHead: boolean; // 是否存在 HEAD 提交
    baseRef: string | null; // 已解析的基准分支完整 ref
    upstreamRef?: string; // 可选已探测的上游分支引用（空串表示无 upstream）
    commitsUnderLimitCount?: number; // 可选：当 baseRef 存在且 git log -n 50 返回数 <50 时精确等于 baseRef..HEAD 的提交数
  }, // 结束 precomputed 类型
): Promise<number> {
  const hasHead = precomputed ? precomputed.hasHead : await hasHeadCommit(worktreePath); // 复用预判结果避免重复探测 HEAD
  if (!hasHead) return 0;
  const skipUpstreamProbe = precomputed !== undefined && precomputed.upstreamRef === ""; // 已知无 upstream 时直接跳过必然报错的 @{u}..HEAD 子进程
  if (!skipUpstreamProbe) { // 仅当存在或未知 upstream 时尝试 @{u}..HEAD
    try { // 计算相对 upstream 的未推提交数
      const out = await runGit(worktreePath, ["rev-list", "--count", "@{u}..HEAD"]); // 统计 @{u}..HEAD
      return Number.parseInt(out.trim(), 10) || 0; // 返回解析后的计数
    } catch { // 未配置或不可达时回退到 baseRef 口径
      // 走下方 baseRef 回退分支
    } // 结束 upstream 统计
  } // 结束 upstream 分支
  const baseRef = precomputed ? precomputed.baseRef : await resolveOptionalBaseRef(worktreePath, baseBranch); // 复用已解析基准分支 ref
  if (!baseRef) return 0; // 无可用基准分支回退 0
  if (typeof precomputed?.commitsUnderLimitCount === "number") { // 已知 baseRef..HEAD 提交数未触达 50 上限时直接复用结果，零额外 git fork
    return precomputed.commitsUnderLimitCount; // 精确返回未推提交数
  } // 结束快速复用分支
  try { // 满 50 条或未传预计算值时回退精确 rev-list --count
    const out = await runGit(worktreePath, ["rev-list", "--count", `${baseRef}..HEAD`]); // 统计相对 baseRef 的完整提交数
    return Number.parseInt(out.trim(), 10) || 0; // 返回未推计数
  } catch { // 异常保守回退 0
    return 0; // 异常降级返回 0
  } // 结束 baseRef 计数
}

/**
 * 改动原因：新增纯文件系统零子进程 .git 目录解析快速路径；业务背景：消除 collectRepoSnapshot 每次刷新多起一次 git rev-parse --git-dir 子进程的开销；影响范围：collectRepoSnapshot。
 */
async function resolveGitDirFast(worktreePath: string): Promise<string | null> { // 纯 fs 快速解析 .git 目录或 worktree gitdir 指针
  const dotGit = path.join(worktreePath, ".git"); // 拼接工作树根下 .git 路径
  try { // 优先通过本地 stat/readFile 零子进程解析
    const st = await fs.stat(dotGit); // 读取 .git 文件系统元数据
    if (st.isDirectory()) return path.resolve(dotGit); // 普通仓库直接返回 .git 绝对路径
    if (st.isFile()) { // git worktree 模式下 .git 为指向真实 gitdir 的文本文件
      const content = await fs.readFile(dotGit, "utf8"); // 读取 gitdir 指针行
      const m = content.match(/^gitdir:\s*(.+)$/m); // 提取 gitdir 目标路径
      if (m?.[1]) { // 匹配到有效指针时按工作树根目录解析
        const target = m[1].trim(); // 清理首尾空白
        return path.isAbsolute(target) ? path.resolve(target) : path.resolve(worktreePath, target); // 返回规范化绝对路径
      } // 结束指针匹配
    } // 结束文件分支
  } catch { // 非标准布局（例如子目录）时回退 git rev-parse --git-dir
    // 走下方 git 回退
  } // 结束快速路径
  return runGit(worktreePath, ["rev-parse", "--git-dir"]) // 兜底调用原生 git 解析真实 gitDir
    .then((raw) => { // 规范化返回路径
      const trimmed = raw.trim(); // 去除换行
      return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(worktreePath, trimmed); // 转为绝对路径
    }) // 结束路径规范化
    .catch(() => null); // 异常降级返回 null
} // 结束 resolveGitDirFast

async function resolveCurrentBranch(worktreePath: string, fallbackBranch: string): Promise<string> {
  try {
    const headName = (await runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (headName && headName !== "HEAD") return headName;
    if (headName === "HEAD") {
      const sha = (await runGit(worktreePath, ["rev-parse", "--short", "HEAD"])).trim();
      return sha ? `detached@${sha}` : fallbackBranch;
    }
  } catch {
    // 空仓库无 HEAD 时尝试 symbolic-ref 读取尚未落提交的分支名
    try {
      const sym = (await runGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
      if (sym) return sym;
    } catch {
      // 忽略异常回退绑定分支名
    }
  }
  return fallbackBranch;
}

/**
 * 计算单仓实时状态指纹：融合当前分支、HEAD sha、暂存/未暂存/未跟踪文件与行数统计、提交列表。
 */
function buildRepoFingerprint(payload: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex").slice(0, 16);
}

export interface CollectedRepoSnapshot {
  changes: RepoChangesItem;
  summary: RepoSummary;
}

/**
 * 改动原因：限制 files-backend 快速路径下 `packed-refs` 与 `config` 的最大直读字节数（CR-P2-01 / CR-P1-11）；
 * 业务背景：超大 `packed-refs`（如大量打包 tag）若整文件读入字符串会放大快照订阅热路径的分配与 I/O，超过阈值直接回退原生 Git 探针。
 * 影响范围：server/git-engine.ts（readFastFilesBackendHints / isConfirmedFilesBackend）。
 */
const PACKED_REFS_FAST_MAX_BYTES = 256 * 1024; // packed-refs 纯 fs 扫描上限 256 KiB，超限回退原生 git
const GIT_CONFIG_FAST_MAX_BYTES = 256 * 1024; // config 纯 fs 检测上限 256 KiB，超限回退原生 git
const HEX_SHA_REGEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i; // 合法 SHA-1 / SHA-256 十六进制提交哈希正则

function isSafeLooseBranchName(branchName: string): boolean { // 校验 HEAD 解析出的分支名是否为常规有效分支（拦截 .invalid 占位与畸形引用，CR-P1-11）
  if (!branchName || branchName === ".invalid") return false; // 空串与 reftable 占位名 .invalid 严禁走快速路径
  if (branchName.startsWith("/") || branchName.endsWith("/") || branchName.startsWith(".") || branchName.endsWith(".")) { // 拦截首尾非法分隔符与隐藏占位段
    return false; // 交由原生 git symbolic-ref 判定
  } // 结束首尾检查
  if (branchName.includes("..") || branchName.includes("//") || branchName.includes("@{") || branchName.includes("/.") || branchName.endsWith(".lock")) { // 拦截 Git 非法引用片段
    return false; // 交由原生 git 判定
  } // 结束片段检查
  if (/[\x00-\x20\x7f~^:?*\[\\]/.test(branchName)) { // 拦截控制字符、空白与 Git 保留字符
    return false; // 交由原生 git 判定
  } // 结束字符集检查
  return true; // 确认为常规安全本地分支名
} // 结束 isSafeLooseBranchName

async function resolveCommonGitDirFast(gitDir: string | null): Promise<string | null> { // 改动原因：仅在 commondir 明确返回 ENOENT 时视作普通仓（CR-P1-11）；业务背景：防止 EACCES/EIO/EISDIR 等读取异常被静默吞掉误判为普通仓；影响范围：collectRepoSnapshot
  if (!gitDir) return null; // 无 gitDir 返回 null 回退原生 git
  try { // 读取 worktree 下的 commondir 指针
    const raw = (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).trim(); // 提取相对或绝对公共目录
    if (raw) { // 命中有效 commondir 指针时解析绝对路径
      return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(gitDir, raw); // 返回主仓 .git 目录
    } // 结束非空判断
    return null; // 空 commondir 文件属异常布局，保守回退原生 git
  } catch (err) { // 区分普通仓无 commondir（ENOENT）与真实文件系统异常
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") { // 仅确认文件不存在时视作主仓自身即 commonDir
      return gitDir; // 返回主仓 gitDir
    } // 结束 ENOENT 判定
    return null; // 权限/I/O 等非 ENOENT 异常保守返回 null 强制回退原生 git
  } // 结束读取
} // 结束 resolveCommonGitDirFast

async function isConfirmedFilesBackend(commonDir: string | null): Promise<boolean> { // 改动原因：先严格确认仓库为常规 files ref 后端再启用任何纯 fs 快速路径（CR-P1-11）；业务背景：拦截 reftable 及未知 refStorage 后端，防止将占位 HEAD `ref: refs/heads/.invalid` 误判为具名分支导致 detached HEAD 放行 Amend；影响范围：collectRepoSnapshot
  if (!commonDir) return false; // 缺失 commonDir 一律回退原生 git
  const reftableCheck = await fs.access(path.join(commonDir, "reftable")) // 探测 reftable 目录是否存在
    .then(() => "exists" as const) // 存在 reftable 目录说明非 files 后端
    .catch((err: NodeJS.ErrnoException) => (err?.code === "ENOENT" ? ("absent" as const) : ("error" as const))); // 非 ENOENT 异常保守视为不可确认
  if (reftableCheck !== "absent") return false; // reftable 或探测异常均回退原生 git

  const configPath = path.join(commonDir, "config"); // 拼接仓库主配置文件路径
  try { // 校验仓库格式版本与 extensions.refStorage 声明
    const cfgStat = await fs.stat(configPath); // 读取配置元数据检查体积
    if (!cfgStat.isFile() || cfgStat.size > GIT_CONFIG_FAST_MAX_BYTES) return false; // 非常规文件或超大配置保守回退原生 git
    const rawConfig = await fs.readFile(configPath, "utf8"); // 读取仓库本地配置文本
    let currentSection = ""; // 跟踪当前 INI 配置节名（小写归一化）
    for (const rawLine of rawConfig.split(/\r?\n/)) { // 逐行解析 [core] 与 [extensions] 关键字段
      const trimmed = rawLine.trim(); // 清理首尾空白
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue; // 跳过空行与注释
      const sectionMatch = trimmed.match(/^\[([^\s\]]+)(?:\s+"[^"]*")?\]$/); // 匹配 INI 节头
      if (sectionMatch?.[1]) { // 切换当前节名
        currentSection = sectionMatch[1].toLowerCase(); // 归一化为小写
        continue; // 继续读取下一行
      } // 结束节头匹配
      const kvMatch = trimmed.match(/^([A-Za-z0-9-]+)\s*=\s*(.+?)(?:\s*[#;].*)?$/); // 解析键值对并剥离行尾注释
      if (!kvMatch) continue; // 非键值行跳过
      const key = kvMatch[1]!.toLowerCase(); // 键名归一化
      const value = kvMatch[2]!.trim().replace(/^["']|["']$/g, "").toLowerCase(); // 值清理引号并归一化
      if (currentSection === "core" && key === "repositoryformatversion") { // 仅接受已知 format 0/1
        if (value !== "0" && value !== "1") return false; // 未知高版本仓库格式保守回退原生 git
      } else if (currentSection === "extensions" && key === "refstorage") { // 检查显式声明的 ref 存储后端
        if (value !== "files") return false; // reftable 或其他未知后端一律回退原生 git
      } // 结束键值判定
    } // 结束配置逐行解析
    return true; // 已确认无 reftable 且格式版本与 refStorage 均兼容 files 后端
  } catch { // 读取配置失败时绝不猜测，保守回退原生 git
    return false; // 触发原生 git 探针
  } // 结束 config 检测
} // 结束 isConfirmedFilesBackend

/**
 * 改动原因：将纯文件系统读取 `<gitDir>/HEAD` 限定在已确认的 files-backend，并拦截 `.invalid` 等占位/异常 HEAD（CR-P1-11）；业务背景：防止 reftable 仓下 `ref: refs/heads/.invalid` 被误判为具名分支导致 detached HEAD 放行 Amend；影响范围：collectRepoSnapshot。
 */
async function readSymbolicBranchFast( // 仅在已确认 files-backend 且 HEAD 合法时直读，否则回退原生 git symbolic-ref
  worktreePath: string, // 工作树路径
  gitDir: string | null, // 真实 gitDir
  confirmedFilesBackend: boolean, // 是否已确认常规 files 后端
): Promise<string> { // 返回当前具名分支短名，detached 返回空串
  if (gitDir && confirmedFilesBackend) { // 仅在已确认 files 后端下启用纯 fs HEAD 快速路径
    try { // 纯 fs 读取 HEAD（0 子进程）
      const raw = (await fs.readFile(path.join(gitDir, "HEAD"), "utf8")).trim(); // 读取 HEAD 内容
      if (raw.startsWith("ref:")) { // 符号引用指向分支
        const target = raw.slice(4).trim(); // 提取引用全名
        if (target.startsWith("refs/heads/")) { // 仅接受明确合法的 refs/heads/<branch>
          const branchName = target.slice("refs/heads/".length); // 提取本地分支短名
          if (isSafeLooseBranchName(branchName)) { // 拦截 .invalid 占位与畸形分支名
            return branchName; // 确认具名本地分支直接返回
          } // 结束分支名安全校验
        } // 非 refs/heads/ 或非法占位引用继续回退原生 git
      } else if (HEX_SHA_REGEX.test(raw)) { // 仅当内容是合法裸 SHA 时确认 detached HEAD
        return ""; // detached HEAD 返回空串
      } // 其余异常或未知 HEAD 内容继续回退原生 git
    } catch { // 读失败时回退原生 git
      // 走下方原生 git symbolic-ref 回退
    } // 结束快速路径
  } // 结束 files-backend 守卫
  return runGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]) // 兜底执行原生 git symbolic-ref
    .then((s) => s.trim()) // 清理尾换行
    .catch(() => ""); // detached 或异常返回空串
} // 结束 readSymbolicBranchFast

async function readFastFilesBackendHints( // 纯 fs 探测已确认 files-backend 下的松散 HEAD SHA 与有界 packed-refs 零远端判定（CR-P1-11 / CR-P2-01）
  commonDir: string | null, // 主仓 .git 目录
  symbolicBranch: string, // 当前具名分支名
  confirmedFilesBackend: boolean, // 是否已确认 files 后端
): Promise<{ headSha: string | null; definitelyNoRemoteRefs: boolean }> { // 返回可零子进程复用的确定性提示
  if (!commonDir || !confirmedFilesBackend) return { headSha: null, definitelyNoRemoteRefs: false }; // 未确认 files 后端一律回退原生 git

  let headSha: string | null = null; // 默认未知 HEAD SHA
  if (symbolicBranch.length > 0 && isSafeLooseBranchName(symbolicBranch)) { // 仅合法具名分支尝试读取松散 refs/heads/<branch>
    try { // 纯 fs 读松散分支指针
      const rawSha = (await fs.readFile(path.join(commonDir, "refs", "heads", symbolicBranch), "utf8")).trim(); // 读取提交哈希
      if (HEX_SHA_REGEX.test(rawSha)) { // 仅接受完整 SHA-1 / SHA-256 十六进制提交哈希
        headSha = rawSha; // 确认当前 HEAD 提交 SHA
      } // 结束格式校验
    } catch { // 未落松散文件（unborn 或 packed-refs）时回退 git rev-parse
      // 走原生 git 兜底
    } // 结束松散分支读取
  } // 结束 HEAD 探测

  let definitelyNoRemoteRefs = false; // 保守默认可能存在远端引用
  try { // 检查 refs/remotes 目录与有界体积 packed-refs 是否全无 refs/remotes/ 条目
    const remoteEntries = await fs.readdir(path.join(commonDir, "refs", "remotes")).catch((err: NodeJS.ErrnoException) => (err?.code === "ENOENT" ? [] : null)); // ENOENT 视为空，其余异常保守回退
    if (remoteEntries !== null && remoteEntries.length === 0) { // 无松散远端目录时再检查有界 packed-refs
      const packedPath = path.join(commonDir, "packed-refs"); // 拼接 packed-refs 绝对路径
      const packedStat = await fs.stat(packedPath) // 改动原因：读取 packed-refs 前先 stat 校验体积阈值（CR-P2-01）；业务背景：防止大 packed-refs 仓每次快照把整文件读入内存放大 I/O 与分配；影响范围：readFastFilesBackendHints
        .then((st) => ({ kind: "file" as const, size: st.size, isFile: st.isFile() })) // 记录文件体积与类型
        .catch((err: NodeJS.ErrnoException) => (err?.code === "ENOENT" ? { kind: "missing" as const } : { kind: "error" as const })); // 区分缺失与异常
      if (packedStat.kind === "missing") { // 不存在 packed-refs 且无松散远端目录即确定零远端引用
        definitelyNoRemoteRefs = true; // 数学确定 git branch -r --contains HEAD 必为空
      } else if (packedStat.kind === "file" && packedStat.isFile && packedStat.size <= PACKED_REFS_FAST_MAX_BYTES) { // 仅当 packed-refs 不超过 256 KiB 阈值时执行纯 fs 扫描
        const packed = await fs.readFile(packedPath, "utf8"); // 读取有界体积 packed-refs 内容
        if (!packed.includes(" refs/remotes/")) { // 确认 packed-refs 中同样无任何远端跟踪分支
          definitelyNoRemoteRefs = true; // 数学确定 git branch -r --contains HEAD 必为空
        } // 结束 packed-refs 内容检查
      } // 超出阈值或读取异常时保持 false 自动回退原生 git 探针
    } // 结束松散远端目录检查
  } catch { // 任意异常保守回退原生 git
    definitelyNoRemoteRefs = false; // 保守不跳过
  } // 结束远端探测

  return { headSha, definitelyNoRemoteRefs }; // 返回确定性提示
} // 结束 readFastFilesBackendHints

/**
 * 采集单个子仓库 worktree 的只读 Git 变更全貌（Staged / Unstaged / Untracked / Commits / Summary）。
 * S4: 在 fingerprint 计算中纳入 `git diff --cached --raw -z` blob SHA、工作区变更/未跟踪文件 `fs.stat`
 * (`size + mtimeMs + ctimeMs`) 以及 `<gitDir>/HEAD` 与 `<gitDir>/index` 的 `mtimeMs`，确保同行数等长编辑立即失效缓存。
 */
export async function collectRepoSnapshot(
  repo: RepoBinding,
  opts?: { summaryOnly?: boolean }, // 改动原因：新增可选 summaryOnly 标记；业务背景：getWorkspaceSummary 无需 lastCommitMessage 与 worktreeHashes，可减少冗余 git 子进程保障高并发下推送 <300ms；影响范围：collectRepoSnapshot / getWorkspaceSummary
): Promise<CollectedRepoSnapshot> {
  try {
    // 取消归档后的历史多仓工作区其子仓 worktree 可能已随归档清理；
    // 提前校验目录是否存在，跳过无意义的 git 子进程并返回结构一致的友好降级提示。
    let worktreeExists = true;
    try {
      const st = await fs.stat(repo.worktreePath);
      worktreeExists = st.isDirectory();
    } catch (statErr) {
      const code = (statErr as { code?: string }).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        worktreeExists = false;
      } else {
        throw statErr;
      }
    }
    if (!worktreeExists) {
      const message = "子仓 worktree 目录已不在磁盘（可能已随归档清理），可重新挂载或新建分支继续开发";
      const fingerprint = buildRepoFingerprint({ error: message });
      return {
        changes: {
          repoId: repo.id,
          alias: repo.alias,
          branch: repo.branch,
          baseBranch: repo.baseBranch,
          staged: [],
          unstaged: [],
          commits: [],
          fingerprint,
          error: message,
          canAmend: false,
          amendDisabledReason: "子仓 worktree 目录不存在，已保守禁用 Amend",
          hasHead: false,
          detachedHead: false,
          worktreeHashes: {},
          ...(repo.role ? { role: repo.role } : {}),
        },
        summary: {
          repoId: repo.id,
          alias: repo.alias,
          branch: repo.branch,
          baseBranch: repo.baseBranch,
          worktreePath: repo.worktreePath,
          stagedCount: 0,
          unstagedCount: 0,
          untrackedCount: 0,
          changedFiles: 0,
          additions: 0,
          deletions: 0,
          unpushedCount: 0,
          fingerprint,
          ...(repo.role ? { role: repo.role } : {}),
        },
      };
    }

    // 改动原因：先确认仓库为常规 files 后端再按需启用 HEAD/松散 SHA/有界 packed-refs 快速路径（CR-P1-11 / CR-P2-01）；业务背景：防止 reftable 仓 `.invalid` 占位 HEAD 污染具名分支与 Amend 资格判定，同时在大 packed-refs 仓回退原生探针；影响范围：collectRepoSnapshot
    const gitDir = await resolveGitDirFast(repo.worktreePath); // 纯 fs 零子进程解析真实 gitDir
    const commonDir = await resolveCommonGitDirFast(gitDir); // 纯 fs 解析 worktree 公共 gitDir（非 ENOENT 异常回退 null）
    const confirmedFilesBackend = await isConfirmedFilesBackend(commonDir); // 严格核验是否为常规 files 后端（拦截 reftable 与未知扩展）
    const symbolicBranch = await readSymbolicBranchFast(repo.worktreePath, gitDir, confirmedFilesBackend); // 仅在已确认 files 后端且 HEAD 合法时零子进程解析具名分支，否则回退原生 git symbolic-ref
    const fastHints = await readFastFilesBackendHints(commonDir, symbolicBranch, confirmedFilesBackend); // 读取确定性松散 HEAD 与有界 packed-refs 零远端引用提示
    const trimmedBaseBranch = repo.baseBranch.trim(); // 清理基准分支首尾空白
    const canReuseHeadAsBaseRef = symbolicBranch.length > 0 && symbolicBranch === trimmedBaseBranch && !trimmedBaseBranch.startsWith("-"); // 当前具名分支与 baseBranch 同名且合法时，存在 HEAD 即等价 refs/heads/<baseBranch>

    const [statusOut, headSha, upstreamProbe, remoteContainsHeadProbe, resolvedBaseRef] = await Promise.all([ // 阶段 1：单轮并发采集剩余必要状态
      runGit(repo.worktreePath, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall"]), // 改动原因：只读快照启用 --no-optional-locks；业务背景：防止并发 watcher 刷新期间 git status 重写 .git/index stat 缓存导致 indexMtimeMs 虚变引起重复推送或与写操作争抢 index.lock；影响范围：collectRepoSnapshot / MultiRepoWatcherRegistry
      fastHints.headSha !== null // 松散 HEAD 已确定时零子进程复用，否则调用 git rev-parse
        ? Promise.resolve(fastHints.headSha) // 直接复用松散 refs/heads/<branch> 提交 SHA
        : runGit(repo.worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => EMPTY_TREE), // 回退原生 git 探测 HEAD
      probeUpstreamRef(repo.worktreePath), // 三态 upstream 探针区分 configured/none/error（P1-06）
      fastHints.definitelyNoRemoteRefs // 确定零远端引用时跳过冗余 branch -r 子进程，否则并发探测
        ? Promise.resolve({ ok: true as const, output: "" }) // 零远端跟踪分支时必然无包含 HEAD 的远端分支
        : runGit(repo.worktreePath, ["branch", "-r", "--contains", "HEAD"]) // 并发预探测远端包含状态供 probeCanAmend 复用
            .then((output) => ({ ok: true as const, output })) // 记录成功输出
            .catch(() => ({ ok: false as const })), // 失败标记交由 probeCanAmend 按 fail-closed 处理
      canReuseHeadAsBaseRef // 仅当当前分支与 baseBranch 不同时才起 resolveOptionalBaseRef 子进程
        ? Promise.resolve<string | null>(null) // 同分支稍后结合 hasHead 零子进程推导
        : resolveOptionalBaseRef(repo.worktreePath, repo.baseBranch), // 解析跨分支基准 ref
    ]); // 结束阶段 1

    const hasHead = headSha !== EMPTY_TREE; // 复用阶段 1 结果判定是否存在 HEAD 提交
    const baseRef = canReuseHeadAsBaseRef // 若当前具名分支即 baseBranch 且存在 HEAD，refs/heads/<baseBranch> 恒等于 HEAD
      ? (hasHead ? `refs/heads/${trimmedBaseBranch}` : null) // 零子进程推导基准分支 ref
      : resolvedBaseRef; // 否则采用阶段 1 解析结果
    const baseRefEqualsHead = canReuseHeadAsBaseRef && hasHead; // 标记 baseRef 与 HEAD 同提交，baseRef..HEAD 必为空集
    const isNamedBranch = symbolicBranch.length > 0; // symbolic-ref 非空即位于具名分支
    const branch = isNamedBranch // 具名分支直接零子进程使用 symbolicBranch
      ? symbolicBranch // 直接采用具名分支名
      : hasHead // detached HEAD 且存在提交时用短 SHA 拼装 detached@<sha>
        ? `detached@${headSha.trim().slice(0, 7)}` // 复用已采集 headSha 避免再起 git rev-parse --short
        : repo.branch; // 兜底回退绑定分支名
    const statusSplit = parsePorcelainStatusDetailedZ(statusOut); // 提前拆分状态以按需跳过空区域的 diff 子进程
    const precomputed = { hasHead, baseRef }; // 复用预解析的 HEAD 与基准分支结果

    const commitsPromise = baseRefEqualsHead // 改动原因：baseRef 与 HEAD 指向同一提交时 baseRef..HEAD 恒为空；业务背景：跳过冗余 git log 子进程，使干净同分支仓阶段 2 零 git fork；影响范围：collectRepoSnapshot
      ? Promise.resolve<RepoCommitItem[]>([]) // 零子进程返回空提交列表
      : collectBranchCommits(repo.worktreePath, repo.baseBranch, precomputed); // 跨分支时拉取提交列表
    const [stagedNumstatOut, stagedRawOut, unstagedNumstatOut, commits, amendProbe, unpushedCount] = await Promise.all([ // 阶段 2：全量并发执行按需 diff、commits、probeCanAmend 与 unpushed 统计
      statusSplit.staged.length > 0 // 仅当存在暂存变更时才起 staged numstat 子进程
        ? runGit(repo.worktreePath, ["diff", "--cached", "--numstat", "-z", "-M"]).catch(() => "")
        : Promise.resolve(""), // 无暂存时零子进程开销
      statusSplit.staged.length > 0 // 仅当存在暂存变更时才起 staged raw 子进程
        ? runGit(repo.worktreePath, ["diff", "--cached", "--raw", "-z", "-M"]).catch(() => "")
        : Promise.resolve(""), // 无暂存时零子进程开销
      statusSplit.unstaged.length > 0 // 仅当存在已追踪未暂存变更时才起 unstaged numstat 子进程
        ? runGit(repo.worktreePath, ["diff", "--numstat", "-z", "-M"]).catch(() => "")
        : Promise.resolve(""), // 无未暂存时零子进程开销
      commitsPromise, // 复用 hasHead 与 baseRef 拉取提交列表
      probeCanAmend(repo.worktreePath, { // 与阶段 2 并发探测 Amend 资格并复用阶段 1 四项探测结果
        skipCommitMessage: opts?.summaryOnly, // 摘要模式跳过提交说明子进程
        precomputed: { hasHead, isNamedBranch, upstreamProbe, remoteContainsHeadProbe }, // 改动原因：透传阶段 1 并发预探测的 remoteContainsHeadProbe（0 额外 fork）；业务背景：保证无 upstream 时阶段 2 零串行延迟且保持 fail-closed；影响范围：collectRepoSnapshot
      }).catch((): AmendProbeResult => ({ // 异常局部 fail-closed
        hasHead: false, // 保守标记无 HEAD
        detachedHead: false, // 保守标记非 detached
        canAmend: false, // 异常一律禁用 Amend
        amendDisabledReason: "无法确认远端状态，已保守禁用 Amend", // 中文保守提示
      })), // 结束 amendProbe 并发采集
      upstreamProbe.status === "configured" // 仅明确存在 upstream 时并发统计 @{u}..HEAD；无 upstream 或探测异常走 commits 回退
        ? countRepoUnpushed(repo.worktreePath, repo.baseBranch, { hasHead, baseRef, upstreamRef: upstreamProbe.ref }) // 并发计算 upstream 未推数
        : commitsPromise.then((list) => // 无 upstream 或异常时等待 commits 并在不足 50 条时零子进程复用数量
            countRepoUnpushed(repo.worktreePath, repo.baseBranch, { // 传入复用上下文
              hasHead, // 复用 hasHead
              baseRef, // 复用 baseRef
              upstreamRef: "", // 跳过必然失败的 @{u}..HEAD
              commitsUnderLimitCount: baseRef && list.length < 50 ? list.length : undefined, // 未触及 50 上限时零子进程复用计数
            }), // 结束 countRepoUnpushed
          ), // 结束无 upstream 复用路径
    ]); // 结束阶段 2

    const stagedStats = parseNumstatZ(stagedNumstatOut);
    const unstagedStats = parseNumstatZ(unstagedNumstatOut);

    const staged: ChangedFileItem[] = statusSplit.staged.map((item) => {
      const stat = stagedStats.get(item.path);
      return {
        path: item.path,
        oldPath: item.oldPath ?? stat?.oldPath ?? null,
        status: item.status,
        additions: stat ? stat.additions : null,
        deletions: stat ? stat.deletions : null,
        isBinary: stat?.isBinary ?? false,
      };
    });

    const trackedUnstaged: ChangedFileItem[] = statusSplit.unstaged.map((item) => {
      const stat = unstagedStats.get(item.path);
      return {
        path: item.path,
        oldPath: item.oldPath ?? stat?.oldPath ?? null,
        status: item.status,
        additions: stat ? stat.additions : null,
        deletions: stat ? stat.deletions : null,
        isBinary: stat?.isBinary ?? false,
      };
    });

    const untrackedItems = await mapWithConcurrency(statusSplit.untracked, 4, (relPath) =>
      inspectUntrackedFile(repo.worktreePath, relPath),
    );

    const unstaged = [...trackedUnstaged, ...untrackedItems];

    const worktreePathsToStat = Array.from(
      new Set([...statusSplit.unstaged.map((u) => u.path), ...statusSplit.untracked]),
    ).sort();

    const [worktreeFileStats, gitMetaMtimes] = await Promise.all([
      mapWithConcurrency(worktreePathsToStat, 8, async (relPath) => {
        try {
          const abs = await resolveSafeFileInWorktree(repo.worktreePath, relPath);
          const st = await fs.stat(abs);
          return { path: relPath, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
        } catch {
          return { path: relPath, size: -1, mtimeMs: -1, ctimeMs: -1 };
        }
      }),
      gitDir
        ? Promise.all([
            fs.stat(path.join(gitDir, "index")).then((s) => s.mtimeMs, () => null),
            fs.stat(path.join(gitDir, "HEAD")).then((s) => s.mtimeMs, () => null),
          ])
        : Promise.resolve([null, null] as [number | null, number | null]),
    ]);

    const uniquePaths = new Set<string>();
    let additions = 0;
    let deletions = 0;
    for (const item of staged) {
      uniquePaths.add(item.path);
      additions += item.additions ?? 0;
      deletions += item.deletions ?? 0;
    }
    for (const item of unstaged) {
      uniquePaths.add(item.path);
      additions += item.additions ?? 0;
      deletions += item.deletions ?? 0;
    }

    // 改动原因：批量计算当前工作区变更文件的 16 位流式组合 worktreeHashes（summaryOnly 摘要路径跳过以避免无用文件 IO）；业务背景：供 getRepoChanges 透出前端判定已阅态；影响范围：collectRepoSnapshot
    const worktreeHashes = opts?.summaryOnly // 摘要路径无需 worktreeHashes，直接跳过磁盘流式哈希
      ? {} // 摘要路径返回空对象
      : await computeRepoWorktreeHashes( // 并发上限 8 流式哈希计算
          repo.worktreePath, // 当前子仓 worktree 路径
          Array.from(uniquePaths), // 覆盖 staged ∪ unstaged ∪ untracked 全部去重路径
        ).catch(() => ({})); // 异常时安全降级为空对象

    const fingerprint = buildRepoFingerprint({
      headSha: headSha.trim(),
      branch,
      staged,
      unstaged,
      stagedRawOut,
      worktreeFileStats,
      indexMtimeMs: gitMetaMtimes[0],
      headMtimeMs: gitMetaMtimes[1],
      unpushedCount,
      commits: commits.map((c) => c.hash),
      canAmend: amendProbe.canAmend, // 改动原因：将 canAmend 纳入单仓指纹；业务背景：远端同步使 canAmend 翻转时即时触发推送与前端刷新；影响范围：collectRepoSnapshot / git-watcher
    });

    return {
      changes: {
        repoId: repo.id,
        alias: repo.alias,
        branch,
        baseBranch: repo.baseBranch,
        staged,
        unstaged,
        commits,
        fingerprint,
        error: null,
        canAmend: amendProbe.canAmend, // 透出当前 HEAD 是否允许 Amend
        ...(amendProbe.amendDisabledReason !== undefined ? { amendDisabledReason: amendProbe.amendDisabledReason } : {}), // 仅禁用时附带中文原因
        hasHead: amendProbe.hasHead, // 透出是否存在 HEAD 提交
        detachedHead: amendProbe.detachedHead, // 透出是否处于 detached HEAD
        ...(amendProbe.canAmend && amendProbe.lastCommitMessage !== undefined ? { lastCommitMessage: amendProbe.lastCommitMessage } : {}), // 仅允许 Amend 时透出最近提交说明供预填
        worktreeHashes, // 透出与 setFileReviewed 同源的 16 位组合指纹映射
        ...(repo.role ? { role: repo.role } : {}),
      },
      summary: {
        repoId: repo.id,
        alias: repo.alias,
        branch,
        baseBranch: repo.baseBranch,
        worktreePath: repo.worktreePath,
        stagedCount: staged.length,
        unstagedCount: trackedUnstaged.length,
        untrackedCount: untrackedItems.length,
        changedFiles: uniquePaths.size,
        additions,
        deletions,
        unpushedCount,
        fingerprint,
        ...(repo.role ? { role: repo.role } : {}),
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const fingerprint = buildRepoFingerprint({ error: message });
    return {
      changes: {
        repoId: repo.id,
        alias: repo.alias,
        branch: repo.branch,
        baseBranch: repo.baseBranch,
        staged: [],
        unstaged: [],
        commits: [],
        fingerprint,
        error: message,
        canAmend: false, // 改动原因：异常降级分支保守禁用 Amend；业务背景：严格遵循 fail-closed 安全边界；影响范围：collectRepoSnapshot
        amendDisabledReason: "无法读取仓库状态，已保守禁用 Amend", // 提供明确的中文禁用说明
        hasHead: false, // 异常态保守标记无 HEAD
        detachedHead: false, // 异常态保守标记非 detached
        worktreeHashes: {}, // 异常态返回空指纹映射
        ...(repo.role ? { role: repo.role } : {}),
      },
      summary: {
        repoId: repo.id,
        alias: repo.alias,
        branch: repo.branch,
        baseBranch: repo.baseBranch,
        worktreePath: repo.worktreePath,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        changedFiles: 0,
        additions: 0,
        deletions: 0,
        unpushedCount: 0,
        fingerprint,
        ...(repo.role ? { role: repo.role } : {}),
      },
    };
  }
}

/**
 * 采集整个多仓工作区的实时摘要信息（并发上限 4，单仓异常局部降级）。
 */
export async function getWorkspaceSummary(
  paseo: ProvisionerPaseoApi,
  workspaceId: string,
): Promise<WorkspaceSummary> {
  const { meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId);
  const snapshots = await mapWithConcurrency(meta.repos, 4, (repo) =>
    collectRepoSnapshot(repo, { summaryOnly: true }), // 改动原因：摘要入口启用 summaryOnly 轻采集；业务背景：跳过仅 changes 需要的提交说明与流式哈希，显著降低 watcher 刷新延迟；影响范围：getWorkspaceSummary
  );
  const repos = snapshots.map((item) => item.summary);

  let totalChangedFiles = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const r of repos) {
    totalChangedFiles += r.changedFiles;
    totalAdditions += r.additions;
    totalDeletions += r.deletions;
  }

  const pendingMembers = decoratePendingMembersForRead(workspaceId, meta.pendingMembers);
  return {
    workspaceId,
    slug: meta.slug,
    rootDir: meta.rootDir,
    repos,
    totalChangedFiles,
    totalAdditions,
    totalDeletions,
    updatedAt: new Date().toISOString(),
    metaFingerprint: computeMetaFingerprint(meta), // 改动原因：挂接 16 位元数据指纹（P1-04）；业务背景：驱动 baseBranch 与 reviewedHashes 变更跨端广播；影响范围：getWorkspaceSummary / git-watcher
    ...(pendingMembers && pendingMembers.length > 0 ? { pendingMembers } : {}),
  };
}

/**
 * 拉取指定多仓工作区（或单子仓 `repoId`）的三态变更明细与最近提交。
 */
export async function getRepoChanges(
  paseo: ProvisionerPaseoApi,
  workspaceId: string,
  repoId?: string,
): Promise<RepoChanges> {
  const { meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId);
  const targets = repoId ? meta.repos.filter((repo) => repo.id === repoId) : meta.repos;
  if (repoId && targets.length === 0) {
    throw new Error(`未在工作区 (${workspaceId}) 中找到子仓 ${repoId}`);
  }
  const snapshots = await mapWithConcurrency(targets, 4, (repo) => collectRepoSnapshot(repo));
  return {
    workspaceId,
    repos: snapshots.map((item) => item.changes),
  };
}

export interface GetFileDiffInput {
  workspaceId: string;
  repoId: string;
  path: string;
  scope: FileDiffScope;
  commitSha?: string;
  maxLines?: number;
}

/**
 * 读取指定子仓单文件的结构化 Unified + Split Diff（支持 staged/unstaged/untracked/commit 四种 scope）。
 */
export async function getFileDiff(
  paseo: ProvisionerPaseoApi,
  input: GetFileDiffInput,
): Promise<FileDiff> {
  const { meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId);
  const repo = meta.repos.find((item) => item.id === input.repoId);
  if (!repo) {
    throw new Error(`未在工作区 (${input.workspaceId}) 中找到子仓 ${input.repoId}`);
  }

  const maxLines = input.maxLines ?? 1500;
  const absPath = await resolveSafeFileInWorktree(repo.worktreePath, input.path);

  try {
    let bounded: RunGitBoundedResult = { // 显式标注 RunGitBoundedResult 以兼容 Buffer<ArrayBufferLike>
      stdout: "",
      stdoutBuffer: Buffer.alloc(0), // 改动原因：初始化原始 stdout Buffer 字段对齐 RunGitBoundedResult；业务背景：供原始字节同源 diffHash 计算；影响范围：getFileDiff
      stdoutBytes: 0,
      truncatedByBytes: false,
      hasNullByte: false,
    };
    let commitSha: string | null = null;

    if (input.scope === "staged") {
      bounded = await runGitBounded(
        repo.worktreePath,
        ["--literal-pathspecs", "-c", "diff.noprefix=false", "diff", "--no-ext-diff", "--cached", "-M", "--", input.path], // 改动原因：强制字面路径、标准前缀与禁用外部 diff；业务背景：保证与 git-actions Hunk 原始 Diff 100% 同源并防通配符展开；影响范围：getFileDiff(staged)
        { maxBytes: MAX_UNTRACKED_DIFF_BYTES },
      );
    } else if (input.scope === "unstaged") {
      bounded = await runGitBounded(
        repo.worktreePath,
        ["--literal-pathspecs", "-c", "diff.noprefix=false", "diff", "--no-ext-diff", "-M", "--", input.path], // 改动原因：强制字面路径、标准前缀与禁用外部 diff；业务背景：保证与 git-actions Hunk 原始 Diff 100% 同源并防通配符展开；影响范围：getFileDiff(unstaged)
        { maxBytes: MAX_UNTRACKED_DIFF_BYTES },
      );
    } else if (input.scope === "untracked") {
      const stat = await fs.stat(absPath);
      if (stat.size > MAX_UNTRACKED_DIFF_BYTES) {
        const hash = crypto
          .createHash("sha256")
          .update(`large:${input.path}:${stat.size}:${stat.mtimeMs}`, "utf8")
          .digest("hex")
          .slice(0, 16);
        return {
          repoId: repo.id,
          path: input.path,
          scope: input.scope,
          commitSha: null,
          isBinary: false,
          truncated: true,
          totalLines: 0,
          diffHash: hash,
          hunks: [],
          error: `文件体积 (${Math.ceil(stat.size / 1024)}KB) 超过 512KB 上限，已跳过 Diff 渲染`,
        };
      }

      if (stat.size > 0) {
        const fh = await fs.open(absPath, "r");
        try {
          const probe = Buffer.alloc(Math.min(stat.size, BINARY_PROBE_BYTES));
          const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
          if (probe.subarray(0, bytesRead).includes(0)) {
            const hash = crypto
              .createHash("sha256")
              .update(`bin:${input.path}:${stat.size}:${stat.mtimeMs}`, "utf8")
              .digest("hex")
              .slice(0, 16);
            return {
              repoId: repo.id,
              path: input.path,
              scope: input.scope,
              commitSha: null,
              isBinary: true,
              truncated: false,
              totalLines: 0,
              diffHash: hash,
              hunks: [],
              error: null,
            };
          }
        } finally {
          await fh.close();
        }
      }

      bounded = await runGitBounded(
        repo.worktreePath,
        ["--literal-pathspecs", "-c", "diff.noprefix=false", "diff", "--no-ext-diff", "--no-index", "--", "/dev/null", input.path], // 改动原因：强制字面路径、标准前缀与禁用外部 diff；业务背景：隔离宿主机 diff.noprefix/diff.external 配置；影响范围：getFileDiff(untracked)
        { maxBytes: MAX_UNTRACKED_DIFF_BYTES, allowExit: [1] },
      );
    } else {
      commitSha = assertSafeCommitSha(input.commitSha);
      bounded = await runGitBounded(
        repo.worktreePath,
        ["--literal-pathspecs", "-c", "diff.noprefix=false", "show", "--no-ext-diff", "--format=", "-M", commitSha, "--", input.path], // 改动原因：强制字面路径、标准前缀与禁用外部 diff；业务背景：隔离宿主机 diff.noprefix/diff.external 配置并防通配符展开；影响范围：getFileDiff(commit)
        { maxBytes: MAX_UNTRACKED_DIFF_BYTES },
      );
    }

    const parsed = parseUnifiedDiff(bounded.stdout, maxLines, {
      truncatedByBytes: bounded.truncatedByBytes,
      hasNullByte: bounded.hasNullByte,
    });
    // 改动原因：未发生字节截断时直接对原始 stdoutBuffer 计算 16 位 SHA-256 diffHash；业务背景：与 git-actions Hunk 新鲜度校验 100% 同源，保真 CRLF 与无尾换行字节；影响范围：getFileDiff / stageHunk / unstageHunk / discardHunk
    const diffHash = !bounded.truncatedByBytes // 完整输出时基于原始字节求哈希，字节截断时回退解析器摘要
      ? crypto.createHash("sha256").update(bounded.stdoutBuffer).digest("hex").slice(0, 16) // 原始字节 16 位 hex 摘要
      : parsed.diffHash; // 截断场景沿用解析器摘要
    return {
      repoId: repo.id,
      path: input.path,
      scope: input.scope,
      commitSha,
      isBinary: parsed.isBinary,
      truncated: parsed.truncated,
      totalLines: parsed.totalLines,
      diffHash, // 返回与 git-actions 100% 同源的 diffHash
      hunks: parsed.hunks,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      repoId: repo.id,
      path: input.path,
      scope: input.scope,
      commitSha: input.commitSha ?? null,
      isBinary: false,
      truncated: false,
      totalLines: 0,
      diffHash: "",
      hunks: [],
      error: message,
    };
  }
}
