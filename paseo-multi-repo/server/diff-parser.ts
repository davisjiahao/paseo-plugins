import crypto from "node:crypto";
import type { DiffHunk, DiffLineNode, SplitPair, SplitPairCell } from "../shared/schema";

export interface ParsedUnifiedDiff {
  isBinary: boolean;
  truncated: boolean;
  totalLines: number;
  diffHash: string;
  hunks: DiffHunk[];
}

const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * 将同 hunk 内累积的一段连续删除行与紧随其后的连续新增行线性配对（zip），
 * 短侧以 `null` 补齐占位，用于 Split 双栏 Diff 渲染。
 */
function flushSplitBlock(
  pendingDel: DiffLineNode[],
  pendingAdd: DiffLineNode[],
  target: SplitPair[],
): void {
  const count = Math.max(pendingDel.length, pendingAdd.length);
  for (let i = 0; i < count; i++) {
    const delNode = pendingDel[i];
    const addNode = pendingAdd[i];

    const oldCell: SplitPairCell | null =
      delNode && delNode.oldLineNumber !== null
        ? {
            lineNumber: delNode.oldLineNumber,
            kind: "remove",
            content: delNode.content,
          }
        : null;

    const newCell: SplitPairCell | null =
      addNode && addNode.newLineNumber !== null
        ? {
            lineNumber: addNode.newLineNumber,
            kind: "add",
            content: addNode.content,
          }
        : null;

    target.push({ old: oldCell, new: newCell });
  }
  pendingDel.length = 0;
  pendingAdd.length = 0;
}

/**
 * 检测原始 diff 头部是否标明为二进制文件（避免把代码内容里的文本误判为 binary）。
 */
function isBinaryPatchLines(lines: readonly string[]): boolean {
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (
        (line.startsWith("Binary files ") && line.endsWith(" differ")) ||
        line === "GIT binary patch"
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface ParseUnifiedDiffOptions {
  /** S7: 由 `runGitBounded` 按字节上限截断时置 true，强制在返回结果上保留截断标记 */
  truncatedByBytes?: boolean;
  /** S7: 流式读取过程中检测到 NUL 字节时直接判定为二进制 */
  hasNullByte?: boolean;
}

/**
 * O(N) 线性 Unified / Split Diff 状态机：
 * - 计算 16 位 sha256 `diffHash` 供已阅/缓存精确失效；
 * - 识别二进制补丁并直接短路；
 * - 支持按 `maxLines`（默认 1500 行）或字节流截断安全截断并保留 `totalLines` 供前端提示展开；
 * - 准确计算每个 Hunk 的 `oldLineNumber` / `newLineNumber` 并生成 Split 配对行。
 */
export function parseUnifiedDiff(
  raw: string,
  maxLines = 1500,
  opts?: ParseUnifiedDiffOptions,
): ParsedUnifiedDiff {
  const truncatedByBytes = Boolean(opts?.truncatedByBytes);
  const diffHash = crypto
    .createHash("sha256")
    .update(truncatedByBytes ? `${raw}\0truncatedByBytes` : raw, "utf8")
    .digest("hex")
    .slice(0, 16);

  if (opts?.hasNullByte) {
    return {
      isBinary: true,
      truncated: false,
      totalLines: 0,
      diffHash,
      hunks: [],
    };
  }

  if (!raw) {
    return {
      isBinary: false,
      truncated: truncatedByBytes,
      totalLines: 0,
      diffHash,
      hunks: [],
    };
  }

  // 归一化 CRLF 并剔除末尾最后一个换行符带来的空尾元素
  const allLines = raw.replace(/\r\n/g, "\n").split("\n");
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }

  if (isBinaryPatchLines(allLines)) {
    return {
      isBinary: true,
      truncated: false,
      totalLines: 0,
      diffHash,
      hunks: [],
    };
  }

  const totalLines = allLines.length;
  const safeLimit = Math.max(1, maxLines);
  const truncatedByLines = totalLines > safeLimit;
  const truncated = truncatedByLines || truncatedByBytes;
  const linesToParse = truncatedByLines ? allLines.slice(0, safeLimit) : allLines;

  const hunks: DiffHunk[] = [];
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  const pendingDel: DiffLineNode[] = [];
  const pendingAdd: DiffLineNode[] = [];

  const finalizeCurrentHunk = (): void => {
    if (!currentHunk) return;
    flushSplitBlock(pendingDel, pendingAdd, currentHunk.split);
    hunks.push(currentHunk);
    currentHunk = null;
  };

  for (const line of linesToParse) {
    // 遇到新文件头部时收口上一个 hunk，避免把下一个文件的 meta 行误认为 hunk 内容
    if (line.startsWith("diff --git ")) {
      finalizeCurrentHunk();
      continue;
    }

    const hunkMatch = HUNK_HEADER_REGEX.exec(line);
    if (hunkMatch) {
      finalizeCurrentHunk();
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3]!, 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;

      oldLine = oldStart;
      newLine = newStart;
      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
        split: [],
      };
      continue;
    }

    // 处于 hunk 之外的 index / --- / +++ 等元信息行跳过
    if (!currentHunk) {
      continue;
    }

    // "\ No newline at end of file" 不递增行号且不打断当前删除/新增块的 zip 配对
    if (line === "\\ No newline at end of file") {
      continue;
    }

    if (line.startsWith("-")) {
      // 若此前已有紧邻的 add 块，说明上一个改写块结束，先冲刷后再开始新 del 块
      if (pendingAdd.length > 0) {
        flushSplitBlock(pendingDel, pendingAdd, currentHunk.split);
      }
      const node: DiffLineNode = {
        kind: "remove",
        oldLineNumber: Math.max(1, oldLine),
        newLineNumber: null,
        content: line.slice(1),
      };
      currentHunk.lines.push(node);
      pendingDel.push(node);
      oldLine++;
      continue;
    }

    if (line.startsWith("+")) {
      const node: DiffLineNode = {
        kind: "add",
        oldLineNumber: null,
        newLineNumber: Math.max(1, newLine),
        content: line.slice(1),
      };
      currentHunk.lines.push(node);
      pendingAdd.push(node);
      newLine++;
      continue;
    }

    // 上下文行（常规以空格开头；若部分 git 输出压缩为空行也按 context 处理）
    flushSplitBlock(pendingDel, pendingAdd, currentHunk.split);
    const content = line.startsWith(" ") ? line.slice(1) : line;
    const oldNum = Math.max(1, oldLine);
    const newNum = Math.max(1, newLine);
    currentHunk.lines.push({
      kind: "context",
      oldLineNumber: oldNum,
      newLineNumber: newNum,
      content,
    });
    currentHunk.split.push({
      old: { lineNumber: oldNum, kind: "context", content },
      new: { lineNumber: newNum, kind: "context", content },
    });
    oldLine++;
    newLine++;
  }

  finalizeCurrentHunk();

  return {
    isBinary: false,
    truncated,
    totalLines,
    diffHash,
    hunks,
  };
}
