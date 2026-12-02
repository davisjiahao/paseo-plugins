import type { PreviewDiffHunk, PreviewDiffLine } from "../../shared/types"; // 引入结构化 Diff Hunk 与双栏行号契约类型

// 改动原因：实现纯 TypeScript 零第三方依赖的有界 LCS Unified Diff 引擎，替换原按行下标对齐的伪 Diff（03 §5.1 / DEC-003）；业务背景：保证插入/删除不偏移、3 行上下文合并及 4000x4000 矩阵边界受控退化（TC-PCCUX-pcc-004）；影响范围：server/core/diff.ts、adapters/types.ts

export const DEFAULT_DIFF_CONTEXT_LINES = 3; // 默认上下文行数
export const MAX_DIFF_MATRIX_CELLS = 16_000_000; // 有界 LCS DP 矩阵单元上限（4000 x 4000）
const OVERFLOW_SAMPLE_MAX_LINES = 200; // 超界摘要模式下最多保留的变更行样本上限

export interface UnifiedDiffOptions { // Unified Diff 计算可选参数
  contextLines?: number; // 相邻上下文保留行数（默认 3）
  maxMatrixCells?: number; // LCS DP 矩阵最大单元数（默认 16_000_000）
}

export interface UnifiedDiffResult { // 有界 LCS Unified Diff 计算结果
  diffMode: "unified" | "empty" | "safe_summary"; // 差异输出模式
  hasChanges: boolean; // 是否存在实质文本变更
  truncated: boolean; // 是否因超出矩阵上限触发降级摘要
  addedLines: number; // 统计新增行数
  removedLines: number; // 统计删除行数
  redactedDiff: string; // 标准单字符前缀（'+'/'-'/' '）Unified Diff 或空态/受控摘要文本
  hunks?: PreviewDiffHunk[]; // 结构化 Hunk 列表（empty 为 []，safe_summary 省略）
}

type EditOp =
  | { type: "equal"; oldLine: number; newLine: number; text: string }
  | { type: "remove"; oldLine: number; text: string }
  | { type: "add"; newLine: number; text: string };

function splitLines(text: string): string[] { // 按换行拆分文本，空字符串返回空数组避免误算 1 个空行
  if (text.length === 0) return []; // 空文本对应 0 行
  return text.split(/\r?\n/); // 兼容 LF 与 CRLF 换行
}

function internLines(lines: readonly string[], dict: Map<string, number>): Int32Array { // 将文本行映射为整数 ID，加速 LCS 内层循环比对
  const ids = new Int32Array(lines.length); // 分配定长整型数组
  for (let i = 0; i < lines.length; i += 1) { // 遍历每行文本
    const line = lines[i]!; // 当前行文本
    let id = dict.get(line); // 查询已有字符串 ID
    if (id === undefined) { // 首次出现的行分配新整数 ID
      id = dict.size + 1; // 从 1 开始递增分配
      dict.set(line, id); // 写入字典
    }
    ids[i] = id; // 记录该行对应的整数 ID
  }
  return ids; // 返回整型行 ID 数组
}

function formatHunkHeader(oldStart: number, oldCount: number, newStart: number, newCount: number): string { // 格式化标准 @@ hunk 头部
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`; // 严格输出双侧起止计数
}

function buildOverflowSummary(params: {
  beforeCount: number; // 旧文件总行数
  afterCount: number; // 新文件总行数
  prefixCount: number; // 公共前缀行数
  beforeMid: readonly string[]; // 旧文件变更窗口行
  afterMid: readonly string[]; // 新文件变更窗口行
}): UnifiedDiffResult { // 超出 4000x4000 矩阵规模时生成 O(1) 有界安全摘要（不构造假全量 hunk）
  const removedLines = params.beforeMid.length; // 变化区间旧行数
  const addedLines = params.afterMid.length; // 变化区间新行数
  const startLine = params.prefixCount + 1; // 首个变化行号（1-based）
  const halfCap = Math.floor(OVERFLOW_SAMPLE_MAX_LINES / 2); // 前后样本各占一半配额
  const removedSample = params.beforeMid.slice(0, halfCap).map((line) => `-${line}`); // 截取部分旧行样本
  const addedSample = params.afterMid.slice(0, OVERFLOW_SAMPLE_MAX_LINES - removedSample.length).map((line) => `+${line}`); // 截取部分新行样本
  const summaryLines = [
    `[差异矩阵超界，已降级为受控摘要] 变更区间起始第 ${startLine} 行（旧=${params.beforeCount} 行 / 变动 ${removedLines} 行，新=${params.afterCount} 行 / 变动 ${addedLines} 行）`,
    ...removedSample,
    ...addedSample,
  ];
  return {
    diffMode: "safe_summary", // 显式标记为受控安全摘要
    hasChanges: true, // 确实存在内容差异
    truncated: true, // 标记矩阵超界截断
    addedLines, // 上报变动区间新增规模
    removedLines, // 上报变动区间删除规模
    redactedDiff: summaryLines.join("\n"), // 返回有界受控摘要
    hunks: undefined, // 超界时不伪造全量逐行 hunk
  };
}

function computeBoundedLcsOps(
  beforeMid: readonly string[],
  afterMid: readonly string[],
  prefixCount: number,
): EditOp[] { // 在前后缀裁剪后的有界窗口内执行 LCS DP 回溯（保证插入/删除不偏移）
  const m = beforeMid.length; // 旧窗口行数
  const n = afterMid.length; // 新窗口行数
  if (m === 0) { // 纯新增快捷路径
    return afterMid.map((text, idx) => ({ type: "add", newLine: prefixCount + idx + 1, text }));
  }
  if (n === 0) { // 纯删除快捷路径
    return beforeMid.map((text, idx) => ({ type: "remove", oldLine: prefixCount + idx + 1, text }));
  }

  const dict = new Map<string, number>(); // 共享行字符串字典
  const aIds = internLines(beforeMid, dict); // 映射旧窗口行 ID
  const bIds = internLines(afterMid, dict); // 映射新窗口行 ID
  const cols = n + 1; // DP 表列宽
  const dp = new Uint32Array((m + 1) * cols); // 扁平化一维 DP 数组避免二维数组分配开销

  for (let i = m - 1; i >= 0; i -= 1) { // 自底向上填充 LCS 长度表
    const aId = aIds[i]!; // 旧行 ID
    const rowOffset = i * cols; // 当前行偏移
    const nextRowOffset = (i + 1) * cols; // 下一行偏移
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aId === bIds[j]) {
        dp[rowOffset + j] = 1 + dp[nextRowOffset + j + 1]!; // 行相等时累计对角线匹配长度
      } else {
        const down = dp[nextRowOffset + j]!; // 跳过旧行
        const right = dp[rowOffset + j + 1]!; // 跳过新行
        dp[rowOffset + j] = down >= right ? down : right; // 取较长子序列
      }
    }
  }

  const ops: EditOp[] = []; // 回溯收集窗口内编辑操作序列
  let i = 0; // 旧窗口游标
  let j = 0; // 新窗口游标
  while (i < m && j < n) {
    if (aIds[i] === bIds[j]) { // 匹配公共行
      ops.push({ type: "equal", oldLine: prefixCount + i + 1, newLine: prefixCount + j + 1, text: beforeMid[i]! });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) { // 优先输出删除行保持标准 Unified Diff 顺序
      ops.push({ type: "remove", oldLine: prefixCount + i + 1, text: beforeMid[i]! });
      i += 1;
    } else { // 输出新增行
      ops.push({ type: "add", newLine: prefixCount + j + 1, text: afterMid[j]! });
      j += 1;
    }
  }
  while (i < m) { // 排出剩余删除行
    ops.push({ type: "remove", oldLine: prefixCount + i + 1, text: beforeMid[i]! });
    i += 1;
  }
  while (j < n) { // 排出剩余新增行
    ops.push({ type: "add", newLine: prefixCount + j + 1, text: afterMid[j]! });
    j += 1;
  }
  return ops; // 返回编辑操作列表
}

interface PendingHunk { // 正在聚合中的 Hunk 临时状态
  lines: PreviewDiffLine[]; // Hunk 内已收集的有序行
  oldStartAnchor: number; // 当 oldCount=0 时的旧文件位置锚点
  newStartAnchor: number; // 当 newCount=0 时的新文件位置锚点
  trailingEquals: EditOp[]; // 暂存末尾连续未提交的上下文行（待判断是否超过 2*contextLines）
}

function finalizeHunk(hunk: PendingHunk, trailingContextCount: number): PreviewDiffHunk { // 收口单个 Hunk 并计算标准起止行号与计数
  const lines = [...hunk.lines]; // 复制当前行集合
  const keepCount = Math.min(trailingContextCount, hunk.trailingEquals.length); // 仅保留不超过 contextLines 的尾部上下文
  for (let i = 0; i < keepCount; i += 1) {
    const eq = hunk.trailingEquals[i]!;
    if (eq.type === "equal") {
      lines.push({ type: "context", oldLine: eq.oldLine, newLine: eq.newLine, text: eq.text });
    }
  }

  let oldStart = hunk.oldStartAnchor; // 初始化旧文件起始行
  let oldCount = 0; // 统计旧文件覆盖行数
  let newStart = hunk.newStartAnchor; // 初始化新文件起始行
  let newCount = 0; // 统计新文件覆盖行数
  let foundOld = false; // 是否遇到首个旧侧行
  let foundNew = false; // 是否遇到首个新侧行

  for (const line of lines) { // 统计双侧起始行号与覆盖行数
    if (line.oldLine !== null) {
      if (!foundOld) {
        oldStart = line.oldLine;
        foundOld = true;
      }
      oldCount += 1;
    }
    if (line.newLine !== null) {
      if (!foundNew) {
        newStart = line.newLine;
        foundNew = true;
      }
      newCount += 1;
    }
  }

  return {
    header: formatHunkHeader(oldStart, oldCount, newStart, newCount), // 生成标准 @@ 头
    oldStart, // 旧侧起始行
    oldCount, // 旧侧覆盖行数
    newStart, // 新侧起始行
    newCount, // 新侧覆盖行数
    lines, // 双栏行号明细
  };
}

/**
 * 纯 TypeScript 有界 LCS Unified Diff 引擎（03 §5.1）。
 */
export function buildUnifiedDiff(
  beforeText: string,
  afterText: string,
  options: UnifiedDiffOptions = {},
): UnifiedDiffResult { // 计算前后脱敏文本的标准化 Unified Diff 或空态/超界受控摘要
  const contextLines = Math.max(0, options.contextLines ?? DEFAULT_DIFF_CONTEXT_LINES); // 规范化上下文行数
  const maxMatrixCells = Math.max(1, options.maxMatrixCells ?? MAX_DIFF_MATRIX_CELLS); // 规范化矩阵上限

  const beforeLines = splitLines(beforeText); // 拆分旧文本行
  const afterLines = splitLines(afterText); // 拆分新文本行
  if (beforeText === afterText || (beforeLines.length === 0 && afterLines.length === 0)) { // 空态与无变化快速守卫
    return {
      diffMode: "empty", // 空态模式
      hasChanges: false, // 无实质变更
      truncated: false, // 未截断
      addedLines: 0, // 新增 0 行
      removedLines: 0, // 删除 0 行
      redactedDiff: "(无文本变化)", // 固定无变化提示
      hunks: [], // 空 Hunk 数组
    };
  }

  let prefixCount = 0; // 剥离公共前缀行
  while (
    prefixCount < beforeLines.length &&
    prefixCount < afterLines.length &&
    beforeLines[prefixCount] === afterLines[prefixCount]
  ) {
    prefixCount += 1;
  }

  let suffixCount = 0; // 剥离公共后缀行（不与前缀重叠）
  while (
    suffixCount < beforeLines.length - prefixCount &&
    suffixCount < afterLines.length - prefixCount &&
    beforeLines[beforeLines.length - 1 - suffixCount] === afterLines[afterLines.length - 1 - suffixCount]
  ) {
    suffixCount += 1;
  }

  const beforeMid = beforeLines.slice(prefixCount, beforeLines.length - suffixCount); // 提取旧变化区间
  const afterMid = afterLines.slice(prefixCount, afterLines.length - suffixCount); // 提取新变化区间
  const m = beforeMid.length; // 旧变化区间行数
  const n = afterMid.length; // 新变化区间行数

  if (m === 0 && n === 0) { // 行尾换行规范化后若无行差异亦视作无变化
    return {
      diffMode: "empty",
      hasChanges: false,
      truncated: false,
      addedLines: 0,
      removedLines: 0,
      redactedDiff: "(无文本变化)",
      hunks: [],
    };
  }

  if (m * n > maxMatrixCells) { // 超出 4000x4000 上限时严格退化为有界摘要
    return buildOverflowSummary({
      beforeCount: beforeLines.length,
      afterCount: afterLines.length,
      prefixCount,
      beforeMid,
      afterMid,
    });
  }

  const midOps = computeBoundedLcsOps(beforeMid, afterMid, prefixCount); // 在有界变化区间执行 LCS 回溯

  const hunks: PreviewDiffHunk[] = []; // 聚合标准 Hunk 列表
  let addedLines = 0; // 累计新增行数
  let removedLines = 0; // 累计删除行数
  let currentHunk: PendingHunk | null = null; // 当前打开的 Hunk

  const pushLeadContextFromPrefix = (
    endOldIdx1Based: number,
    endNewIdx1Based: number,
    count: number,
  ): PreviewDiffLine[] => { // 从公共前缀末尾提取最多 contextLines 行作为首 Hunk 前导上下文
    const out: PreviewDiffLine[] = []; // 收集前导上下文行
    const startOffset = Math.max(1, endOldIdx1Based - count); // 起始 1-based 行号
    for (let oldLn = startOffset; oldLn < endOldIdx1Based; oldLn += 1) {
      const delta = endOldIdx1Based - oldLn;
      const newLn = endNewIdx1Based - delta;
      out.push({
        type: "context",
        oldLine: oldLn,
        newLine: newLn,
        text: beforeLines[oldLn - 1]!,
      });
    }
    return out; // 返回前导上下文列表
  };

  let curOldCursor = prefixCount + 1; // 跟踪当前未消费旧行号（1-based）
  let curNewCursor = prefixCount + 1; // 跟踪当前未消费新行号（1-based）

  for (const op of midOps) { // 遍历窗口编辑操作并按 2*contextLines 间距合并 Hunk
    if (op.type === "equal") {
      if (currentHunk) { // 若当前 Hunk 正在打开，先暂存公共行待后续判断是否合并
        currentHunk.trailingEquals.push(op);
        if (currentHunk.trailingEquals.length > contextLines * 2) { // 公共间隔超出 2*contextLines 时关闭当前 Hunk
          hunks.push(finalizeHunk(currentHunk, contextLines));
          currentHunk = null;
        }
      }
      curOldCursor = op.oldLine + 1;
      curNewCursor = op.newLine + 1;
      continue;
    }

    if (!currentHunk) { // 打开新 Hunk 并补齐前导上下文
      const leadLines = pushLeadContextFromPrefix(curOldCursor, curNewCursor, contextLines);
      currentHunk = {
        lines: leadLines,
        oldStartAnchor: curOldCursor > 1 ? curOldCursor - 1 : 0, // 纯空文件插入锚定到 0
        newStartAnchor: curNewCursor > 1 ? curNewCursor - 1 : 0, // 纯空文件删除锚定到 0
        trailingEquals: [],
      };
    } else if (currentHunk.trailingEquals.length > 0) { // 将不超过阈值的中间公共行刷入当前 Hunk 实现合并
      for (const eq of currentHunk.trailingEquals) {
        if (eq.type === "equal") {
          currentHunk.lines.push({ type: "context", oldLine: eq.oldLine, newLine: eq.newLine, text: eq.text });
        }
      }
      currentHunk.trailingEquals = [];
    }

    if (op.type === "remove") { // 记录删除行
      removedLines += 1;
      currentHunk.lines.push({ type: "remove", oldLine: op.oldLine, newLine: null, text: op.text });
      curOldCursor = op.oldLine + 1;
    } else { // 记录新增行
      addedLines += 1;
      currentHunk.lines.push({ type: "add", oldLine: null, newLine: op.newLine, text: op.text });
      curNewCursor = op.newLine + 1;
    }
  }

  if (currentHunk) { // 从公共后缀开头提取最多 contextLines 行作为尾 Hunk 后置上下文
    const suffixStartOld = beforeLines.length - suffixCount; // 后缀起始 0-based 索引
    const suffixStartNew = afterLines.length - suffixCount; // 新文件后缀起始 0-based 索引
    const needed = Math.max(0, contextLines - currentHunk.trailingEquals.length); // 补齐所需尾部上下文行数
    const take = Math.min(suffixCount, needed); // 不超出实际后缀长度
    for (let s = 0; s < take; s += 1) {
      currentHunk.trailingEquals.push({
        type: "equal",
        oldLine: suffixStartOld + s + 1,
        newLine: suffixStartNew + s + 1,
        text: beforeLines[suffixStartOld + s]!,
      });
    }
    hunks.push(finalizeHunk(currentHunk, contextLines)); // 收口最后一个 Hunk
  }

  const diffChunks: string[] = []; // 渲染标准单字符前缀 Unified Diff 文本
  for (const hunk of hunks) {
    diffChunks.push(hunk.header); // 输出 @@ 头
    for (const line of hunk.lines) {
      const prefix = line.type === "add" ? "+" : line.type === "remove" ? "-" : " "; // 严格单字符前缀
      diffChunks.push(`${prefix}${line.text}`); // 拼接正文不附加多余空格
    }
  }

  return {
    diffMode: "unified", // 标准 Unified Diff 模式
    hasChanges: true, // 存在变更
    truncated: false, // 未超出矩阵上限
    addedLines, // 新增行总数
    removedLines, // 删除行总数
    redactedDiff: diffChunks.join("\n"), // 标准 Unified Diff 文本
    hunks, // 结构化双栏行号 Hunk 列表
  };
}
