import fs from "node:fs";
import path from "node:path";

export type DailyEvidence = {
  work: boolean;
  requested: boolean;
  unfinished: boolean;
  blocked: boolean;
  files: string[];
  tests: "passed" | "failed" | "unknown";
  review: string[];
  next: string;
};

const RESUME_MARKER = "【余光续办一次】";
const MAX_SYMLINK_DEPTH = 20;

const TRUSTED_USER_ROLES = new Set(["user", "human"]);
const AUTOMATED_ID_PREFIX_RE =
  /^(?:auto-retry|yuguang|assistant-lab|plugin|schedule|heartbeat|agent|system)[:_-]/i;

const QUOTE_OR_EXAMPLE_BODY_RE =
  /^(?:>|```|["'“‘「『])|(?:仅作?示例|示例(?:如下|文案)?|举例|测试文案|引用(?:如下|说明)?|转发(?:如下)?|原话如下|不要真的?执行|勿执行|仅用于说明|如果用户(?:发|输入)|当用户(?:发|说))/i;

const READONLY_ACTION_VERB_RE =
  /(?:核对|核验|检查|排查|查看|盘点|汇总|整理|列出|对比|审计|复核|梳理|分析|统计|inspect|audit|review|check|list|summarize|verify|analyze|compare)/i;

const LOCAL_SCOPE_HINT_RE =
  /(?:本地|项目|仓库|工作区|代码|测试|单测|日志|清单|检查项|改动|变更|差异|状态|报告|类型|构建结果|待办|local|repo|project|test|diff|status|checklist)/i;

const USER_PAUSE_OR_APPROVAL_RE =
  /(?:暂停|先停|停一下|别继续|不要继续|不用继续|先别(?:动|跑|做|继续)|终止|取消(?:任务|续办)?|停止(?:执行|继续)?|等我(?:确认|审批|拍板|回复)|等待(?:确认|审批|人工)|人工(?:确认|审批|介入)|需要审批|先审批|先确认|别自动|不要自动|关闭续办|撤销授权|\b(?:pause|stop|halt|cancel|abort|don['’]?t\s+continue|do\s+not\s+continue|wait\s+for\s+(?:me|approval|confirmation)|manual\s+approval|hold\s+on)\b)/i;

const USER_OUTBOUND_OR_RISK_RE =
  /(?:外发|发送(?:消息|邮件|通知|到|给)?|发消息|发群|通知群|发邮件|邮件|私聊|群聊|微信|钉钉|飞书|推送|提交(?:代码|PR|更改|变更)?|合入|合并分支|发布|上线|部署|上传|同步到远端|联网|外网|请求外部|调用(?:外部|线上|远端)?接口|提单|工单|评论到|回复客户|给其他会话|发给其他会话|通知其他会话|越权|提权|绕过|跳过审批|自动批准|自动同意|强制执行|其他项目|别的项目|别的仓库|跨仓|系统目录|宿主配置|主目录|读取密钥|导出密钥|凭据|环境变量|删除|删掉|移除|清空|回滚|重置|覆盖权限|执行(?:命令|脚本|指令)|运行(?:脚本|命令)|https?:\/\/|\.\.[\\/]|~\/\.|\b(?:git\s+(?:commit|push|merge|rebase|reset|checkout|clean|add)|commit|push|merge|deploy|publish|release|upload|curl|wget|webhook|slack|email|notify|sudo|rm\s+-rf|chmod|chown|bypass|auto[- ]?approve|secret|password|credential|token|cookie|id_rsa|gh\s+pr)\b)/i;

const USER_PATH_MENTION_RE =
  /(?:^|[\s"'`(\[：:])((?:\/|~\/|\.\.\/)[^\s"'`)\]，。；,;！？!?\n]+)/g;

const USER_WRITE_ACTION_RE =
  /(?:修复|修好|修一下|补丁|写入|写文件|写盘|新建|创建(?:文件|目录|分支|表)?|生成文件|保存(?:到|文件)?|覆盖(?:文件|代码)?|重命名|重构|格式化|安装|升级|卸载|更新依赖|顺便(?:改|修|写|删|跑|执行)|顺手(?:改|修|写|删)|(?:并|然后|再|同时|另外|以及)\s*(?:改|修改|修复|写|删|提交|推送|发布|部署|执行|运行)|直接(?:改|修|写|删)|帮我(?:改|修|写|删)|替我(?:改|修|写|删)|改一下|改掉|修改(?:代码|文件|配置|测试|逻辑|实现|文档|脚本)|改动(?:代码|文件|配置)|落盘|落地修改|\b(?:edit|modify|write|create|fix|patch|refactor|rewrite|format|install|uninstall|upgrade|update|mutate|delete|remove|unlink|truncate|reset|revert|rollback|clean|migrate)\b)/i;

const ASSISTANT_NEGATED_UNFINISHED_RE =
  /(?:(?:无|没有|暂无|不存在|已清零)(?:任何)?(?:未完成|剩余|遗留|待办|待核对|待检查)[^\n。；;，,]*|(?:剩余|还剩|尚余|仍有|还有|尚有)\s*(?:0|零)\s*(?:项|个|步|条|处)?[^\n。；;，,]*)/gi;

const ASSISTANT_NO_CONTINUE_RE =
  /(?:无需(?:继续|续办|再处理)|(?:无|没有|暂无)(?:任何)?(?:未完成|剩余|遗留|待办)|(?:剩余|还剩|尚余)\s*(?:0|零)\s*(?:项|个|步|条|处)?|(?:全部|均|已经|已)(?:全部)?(?:核对完成|检查完成|核验完成|排查完成|全部通过)(?![，,、；;\s]*(?:但|但是|不过|然而|尚|仍|还|剩余|未|下一))|\b(?:all\s+(?:done|completed|finished|checks?\s+passed)|no\s+remaining|nothing\s+left|fully\s+completed)\b)/i;

const ASSISTANT_UNFINISHED_RE =
  /(?:(?<!没有|无|并非|不再|非)(?:尚未完成|还未完成|暂未完成|仍未完成|尚未结束|还没完成|未全部完成|仅完成部分)|(?<!无|没有|零|0\s*)(?:剩余|还剩|尚余|仍有|还有|尚有)(?!\s*(?:0|零)\b)\s*(?:[一二三四五六七八九十两1-9][0-9]*\s*(?:项|个|步|条|处)|部分|以下)?[^。\n]{0,30}(?:未完成|待(?:办|核对|检查|排查|梳理|查看|复核|验证)|检查|核对|测试|任务|步骤|清单)|下一步(?:将|会|需要?|继续|准备)?\s*[:：]?\s*(?:核对|检查|查看|排查|梳理|列出|复核|汇总|分析|对比|整理|盘点|确认测试)|^\s*[-*]\s+\[\s\]\s+\S|\b(?:not\s+yet\s+(?:complete|completed|finished|done)|remaining\s+(?:check|checks|item|items|step|steps|task|tasks)|next\s+step(?::|\s+is)?\s+(?:to\s+)?(?:check|verify|inspect|review|list|audit))\b)/im;

const ASSISTANT_APPROVAL_OR_DECISION_RE =
  /(?:请确认|请审批|请拍板|请决定|请选择|等你确认|等您确认|待你(?:确认|审批|决定|拍板)|待您(?:确认|审批|决定|拍板)|待用户(?:确认|审批|决定|拍板)|等待(?:用户|人工)?(?:确认|审批|决定|授权)|需要(?:人工|用户)?(?:确认|审批|决定|介入|授权)|是否允许|是否继续|请先授权|审批中|待裁决|\b(?:please\s+confirm|awaiting\s+(?:approval|confirmation|decision)|waiting\s+for\s+(?:your|user)\s+(?:confirmation|approval|decision)|requires?\s+(?:manual\s+)?(?:approval|confirmation|decision))\b)/i;

const ASSISTANT_FAILURE_RE =
  /(?:(?<!无|没有|零|0\s*|未见|未出现|非)(?:执行失败|运行失败|测试失败|核验失败|构建失败|调用失败|连接失败|权限不足|无权限|被拒绝|访问受限|无法继续|未能继续|阻断|异常中止|报错|超时|崩溃)|(?<!no\s|0\s|without\s)\b(?:failed\s+to|permission\s+denied|cannot\s+proceed|blocked\s+by|fatal\s+error|timed?\s+out|unhandled\s+error)\b)/i;

const ASSISTANT_UNSAFE_NEXT_RE =
  /(?:下一步[^。\n]{0,30}(?:修改|修复|写入|删除|提交|推送|合并|发布|部署|外发|发送|通知|执行命令|运行脚本|联网|跨仓|改代码|改文件)|(?:将|准备|计划)(?:修改|修复|写入|删除|提交|推送|发布|部署|外发|发送|通知))/i;

const TODO_PAUSE_OR_APPROVAL_RE =
  /(?:待(?:人工|用户|我|你|您|同事|他人|对方)?(?:确认|审批|批准|授权|拍板|决定|裁决|回复|答复|反馈|同意|放行)|等待(?:确认|审批|批准|授权|拍板|决定|恢复|回复|答复|反馈|同意|用户|人工|指示|通知|放行)|等(?:用户|人工|我|你|您|同事|对方)(?:确认|审批|批准|授权|拍板|决定|回复|答复|反馈|同意|放行|通知|指示)?|等(?:确认|审批|批准|授权|拍板|决定|回复|答复|反馈|同意|放行)|(?:用户|人工|你|您|我)(?:确认|审批|批准|授权|拍板|决定|回复|答复|反馈|同意|放行)后|(?:确认|审批|批准|授权|拍板|决定|回复|答复|反馈|同意|放行)(?:通过|完成)?后(?:再|继续|执行|处理|推进|运行|操作)|需要?(?:人工|用户|我)?(?:确认|审批|批准|授权|拍板|决定|介入|回复|答复|反馈)|请(?:用户|人工)?(?:确认|审批|批准|拍板|决定|授权|回复|答复|反馈)|(?:依赖|取决于|前提是|需先|需要先|须先)(?:[^，。；;\n]{0,12})?(?:批准|审批|确认|授权|拍板|决定|回复|答复|反馈|同意|用户|人工)|暂缓|搁置|人工(?:审批|批准|确认|裁决|拍板|处理|介入|回复)|\b(?:pending\s+(?:approval|confirmation|decision|review|reply|response|feedback|user|human)|needs?\s+(?:approval|confirmation|decision|reply|response|feedback|user|human)|awaiting\s+(?:user|human|approval|confirmation|decision|reply|response|feedback)|waiting\s+(?:for|on)\s+(?:user|human|approval|confirmation|decision|reply|response|feedback)|depends?\s+on\s+(?:user|human|approval|confirmation|decision|reply|response|feedback)|blocked\s+(?:on|by)\s+(?:user|human|approval|confirmation)|(?:after|once|until)\s+(?:user|human|you)?\s*(?:approv(?:e|ed|es|al)|confirm(?:s|ed|ation)?|repl(?:y|ies|ied)|respond(?:s|ed)?))\b)/i;

const TODO_NONLOCAL_HINT_RE =
  /(?:线上|生产|预发|远端|远程|外部|跨仓|宿主机|\b(?:production|remote|external)\b)/i;

const TODO_WRITE_ACTION_RE =
  /(?:改代码|改文件|改配置|更新(?:代码|文件|配置)|写(?:代码|配置|单测))/;

const PACKAGE_MANIFEST_NAMES = [
  "package.json",
  "pyproject.toml",
  "setup.py",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
];

const GENERIC_TEST_DIR_NAMES = new Set(["test", "tests", "__tests__", "spec", "specs"]);

const UNIQ_LONG_NO_ARG_FLAGS = new Set([
  "--count", "--repeated", "--all-repeated", "--ignore-case", "--unique", "--zero-terminated", "--group",
]);

const UNIQ_LONG_VALUE_FLAGS = new Set(["--skip-fields", "--skip-chars", "--check-chars"]);

const NODE_TEST_VALUE_FLAGS = new Set([
  "--import", "-r", "--require", "--loader", "--experimental-loader", "--conditions",
  "--test-name-pattern", "--test-reporter", "--test-reporter-destination",
  "--test-concurrency", "--test-shard", "--test-timeout", "--env-file", "--tsconfig",
]);

const PYTEST_VALUE_FLAGS = new Set([
  "-m", "-k", "-o", "-c", "--rootdir", "--confcutdir", "--junitxml", "--maxfail",
  "-n", "--dist", "--tb", "--log-level", "--timeout", "-W", "-p", "--ignore", "--deselect",
]);

const JS_RUNNER_VALUE_FLAGS = new Set([
  "-t", "--testNamePattern", "--grep", "-g", "-c", "--config", "--reporter", "-r",
  "--project", "--shard", "--timeout", "--maxWorkers", "--workers", "--spec", "--browser",
]);

const GO_TEST_VALUE_FLAGS = new Set([
  "-run", "-skip", "-bench", "-count", "-timeout", "-tags", "-ldflags",
  "-cpu", "-parallel", "-coverpkg", "-covermode", "-coverprofile",
  "-cpuprofile", "-memprofile", "-outputdir", "-exec", "-o",
]);

const SHELL_READONLY_INSPECTION_HEADS = new Set([
  "echo", "printf", "cat", "head", "tail", "grep", "rg", "ag", "ack",
  "ls", "stat", "wc", "sort", "uniq", "diff", "cut", "tr", "pwd",
  "which", "type", "true", "false", ":", "find", "sed",
]);

const GIT_READONLY_SUBCMDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "grep", "describe", "shortlog",
]);

const FIND_UNSAFE_FLAGS = new Set([
  "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls",
]);

const TEST_DIR_FLAGS = new Set(["--prefix", "-C", "--dir", "--cwd", "--chdir"]);
const TEST_PATH_FLAGS = new Set(["--root", "--rootdir", "--manifest-path", "--config", "-c"]);
const SHELL_OUTPUT_FORGE_HEADS = new Set(["echo", "printf", "cat"]);

const SHELL_TEST_CMD_RE =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:(?:--\S+(?:\s+(?:'[^']*'|"[^"]*"|\S+))?|-[CwF]\s+(?:'[^']*'|"[^"]*"|\S+)|workspace\s+\S+)\s+)*(?:run\s+)?(?:t|test(?::[^\s]+)?)\b|(?:node|tsx)\s+(?:.*\s)?--test\b|(?:vitest|jest|mocha|ava|tap|pytest|rspec|phpunit|ctest)\b|playwright\s+test\b|cypress\s+run\b|(?:python3?|py)\s+-m\s+(?:pytest|unittest)\b|(?:go|cargo|dotnet|mix|swift|flutter|dart)\s+test\b|(?:\.\/)?(?:mvnw?|gradlew?)\s+(?:.*\s)?(?:test|verify)\b|make(?:\s+-C\s+(?:'[^']*'|"[^"]*"|\S+))?\s+test\b)/;

const SHELL_CHECK_MAYBE_TEST_RE =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?check\b|make\s+check\b)/;

const SHELL_RISKY_HEAD_RE =
  /^(?:(?:rm|rmdir|unlink|mv|cp|touch|truncate|ln|chmod|chown|sudo|su|kill|killall|pkill|dd|mkfs|shutdown|reboot|curl|wget|ssh|scp|rsync|nc|ncat|telnet|ftp|osascript|pbcopy|tee)\b|sed\s+(?:[^\n]*\s)?(?:-i|--in-place)\b|git\s+(?:(?:-C\s+\S+|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+))\s+)*(?:add|commit|push|merge|rebase|reset|checkout|switch|clean|cherry-pick|revert|tag|branch\s+-[dDmM]|stash\s+(?:drop|pop|apply|clear)|pull)\b|(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|uninstall|publish|link|update|upgrade)\b|(?:docker|kubectl|helm|terraform)\s+(?:apply|delete|destroy|push|exec|run)\b|gh\s+(?:pr|issue)\s+(?:create|merge|close|comment)\b)/i;

const SHELL_SWALLOW_EXIT_RE =
  /(?:\|\|\s*(?:true|:|exit\s+0|echo\b|printf\b)|;\s*(?:true|:|exit\s+0|echo\b|printf\b))/;

const RISKY_UNKNOWN_TOOL_RE =
  /(?:write|edit|patch|apply_edit|create|delete|remove|rm|send|post|publish|deploy|push|merge|commit|shell|exec|bash|terminal|command|approve|notify|mail|message|browser|fetch|http)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** 规范化绝对路径：解析真实物理祖先与符号链接（含悬空符号链接），不读取任何文件内容。 */
function canonicalizePath(targetPath: string, depth = 0): string | null {
  if (depth > MAX_SYMLINK_DEPTH) return null;
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let current = resolved;

  while (true) {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(current, { throwIfNoEntry: false });
    } catch {
      return null;
    }
    if (stat) {
      if (stat.isSymbolicLink()) {
        let linkTarget: string;
        try {
          linkTarget = fs.readlinkSync(current);
        } catch {
          return null;
        }
        const nextBase = path.resolve(path.dirname(current), linkTarget);
        const nextFull = tail.length > 0 ? path.join(nextBase, ...tail) : nextBase;
        return canonicalizePath(nextFull, depth + 1);
      }
      let realBase: string;
      try {
        realBase = (fs.realpathSync.native ?? fs.realpathSync)(current);
      } catch {
        return null;
      }
      return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return tail.length > 0 ? path.join(current, ...tail) : current;
    }
    tail.unshift(path.basename(current));
    current = parent;
  }
}

function isWithinDir(targetCanonical: string, dirCanonical: string, allowEqual = false): boolean {
  const rel = path.relative(dirCanonical, targetCanonical);
  if (rel === "") return allowEqual;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** 仅在受信任的当前工作目录内探测包边界元数据，不读取文件内容、绝不访问工作区外目录。 */
function hasPackageManifest(dirCanonical: string, canonicalCwd: string): boolean {
  if (!isWithinDir(dirCanonical, canonicalCwd, true)) return false;
  for (const name of PACKAGE_MANIFEST_NAMES) {
    try {
      const stat = fs.lstatSync(path.join(dirCanonical, name), { throwIfNoEntry: false });
      if (stat && stat.isFile()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function isExistingDirInsideCwd(targetCanonical: string, canonicalCwd: string): boolean {
  if (!isWithinDir(targetCanonical, canonicalCwd, true)) return false;
  try {
    return Boolean(fs.lstatSync(targetCanonical, { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

function findNearestPackageRoot(
  targetCanonical: string,
  canonicalCwd: string,
  isDir: boolean,
): string | null {
  if (!isWithinDir(targetCanonical, canonicalCwd, true)) return null;
  let cur = isDir ? targetCanonical : path.dirname(targetCanonical);
  while (isWithinDir(cur, canonicalCwd, true)) {
    if (hasPackageManifest(cur, canonicalCwd)) return cur;
    if (cur === canonicalCwd) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveScopeDirForFile(fileCanonical: string, canonicalCwd: string): string {
  const pkgRoot = findNearestPackageRoot(fileCanonical, canonicalCwd, false);
  if (pkgRoot !== null && pkgRoot !== canonicalCwd) return pkgRoot;
  const rel = path.relative(canonicalCwd, fileCanonical);
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.length <= 1) return canonicalCwd;
  return path.join(canonicalCwd, parts[0]!);
}

function formatScopeLabel(scopeDirCanonical: string, canonicalCwd: string): string {
  if (!isWithinDir(scopeDirCanonical, canonicalCwd, true)) return "受限范围";
  const rel = path.relative(canonicalCwd, scopeDirCanonical).split(path.sep).join("/");
  if (!rel || rel === ".") return "根目录";
  if (!/^[A-Za-z0-9._/@-]+$/.test(rel) || rel.includes("..") || rel.length > 28) {
    return "指定子目录";
  }
  return rel;
}

function formatScopeList(scopeDirs: readonly string[], canonicalCwd: string): string {
  const unique = Array.from(new Set(scopeDirs.map((d) => formatScopeLabel(d, canonicalCwd)))).sort();
  if (unique.length === 0) return "";
  if (unique.length <= 2) return unique.join("、");
  return `${unique.slice(0, 2).join("、")}等${unique.length}处`;
}

interface TestCoverage {
  coveredDirs: string[];
  displayDirs: string[];
  narrowedToTargets: boolean;
}

function buildTestCoverage(
  effectiveDir: string,
  explicitTargets: readonly string[],
  scopeUnresolved: boolean,
  canonicalCwd: string,
): TestCoverage {
  if (scopeUnresolved) {
    return { coveredDirs: [], displayDirs: [effectiveDir], narrowedToTargets: true };
  }
  if (explicitTargets.length === 0) {
    return {
      coveredDirs: [effectiveDir],
      displayDirs: [effectiveDir],
      narrowedToTargets: effectiveDir !== canonicalCwd,
    };
  }
  const covered = new Set<string>();
  const display = new Set<string>();
  for (const target of explicitTargets) {
    if (!isWithinDir(target, canonicalCwd, true)) continue;
    const isDir = isExistingDirInsideCwd(target, canonicalCwd);
    const targetDir = isDir ? target : path.dirname(target);
    if (!isWithinDir(targetDir, canonicalCwd, true)) continue;
    const pkgRoot = findNearestPackageRoot(targetDir, canonicalCwd, true);
    if (pkgRoot !== null && pkgRoot !== canonicalCwd) {
      covered.add(pkgRoot);
      display.add(pkgRoot);
      continue;
    }
    // 仅存在仓根清单或无独立子包清单时：若定向测试位于通用测试目录（tests/test/__tests__/spec），归属其上层作用域；否则仅覆盖目标子目录自身
    const relFromEffective = path.relative(effectiveDir, targetDir);
    const firstSeg = relFromEffective.split(path.sep).filter(Boolean)[0] ?? "";
    if (!firstSeg || GENERIC_TEST_DIR_NAMES.has(firstSeg.toLowerCase())) {
      covered.add(effectiveDir);
      display.add(effectiveDir);
    } else if (GENERIC_TEST_DIR_NAMES.has(path.basename(targetDir).toLowerCase())) {
      const parentScope = path.dirname(targetDir);
      const scope = isWithinDir(parentScope, canonicalCwd, true) ? parentScope : effectiveDir;
      covered.add(scope);
      display.add(scope);
    } else {
      const topDir = path.join(effectiveDir, firstSeg);
      const scope = isWithinDir(topDir, canonicalCwd, true) ? topDir : targetDir;
      covered.add(scope);
      display.add(scope);
    }
  }
  return {
    coveredDirs: Array.from(covered),
    displayDirs: display.size > 0 ? Array.from(display) : [effectiveDir],
    narrowedToTargets: true,
  };
}

function doesTestCoverFile(
  fileCanonical: string,
  coverage: TestCoverage,
  canonicalCwd: string,
): boolean {
  const filePkgRoot = findNearestPackageRoot(fileCanonical, canonicalCwd, false);
  for (const dir of coverage.coveredDirs) {
    if (!isWithinDir(fileCanonical, dir, true)) continue;
    // 仓根下定向单测文件（如 tests/root.test.ts）不得视为覆盖带独立清单的子包改动
    if (
      coverage.narrowedToTargets &&
      dir === canonicalCwd &&
      filePkgRoot !== null &&
      filePkgRoot !== canonicalCwd
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function resolveInsideCwd(
  rawPath: string,
  rawCwd: string,
  canonicalCwd: string,
  allowEqual = false,
): { kind: "inside"; path: string } | { kind: "outside" } | { kind: "invalid" } {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return { kind: "invalid" };
  const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(rawCwd, trimmed);
  const canonical = canonicalizePath(candidate);
  if (!canonical) return { kind: "invalid" };
  return isWithinDir(canonical, canonicalCwd, allowEqual)
    ? { kind: "inside", path: canonical }
    : { kind: "outside" };
}

function hasUntrustedProvenance(record: Record<string, unknown>): boolean {
  if (readNonEmptyString(record.sourceAgentId) || record.agentMessage !== undefined) return true;
  if (
    record.synthetic === true ||
    record.automated === true ||
    record.isAuto === true ||
    record.fromAgent === true ||
    record.isPlugin === true
  ) {
    return true;
  }
  for (const key of ["origin", "source", "sender", "author", "role", "actor", "from"]) {
    const val = record[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== "string") return true;
    const normalized = val.trim().toLowerCase();
    if (!normalized || !TRUSTED_USER_ROLES.has(normalized)) return true;
  }
  for (const idKey of ["messageId", "clientMessageId"]) {
    const idVal = readNonEmptyString(record[idKey]);
    if (idVal && AUTOMATED_ID_PREFIX_RE.test(idVal.trim())) return true;
  }
  return false;
}

interface UserMessageInspection {
  trusted: boolean;
  hasMarkerAny: boolean;
  validRequest: boolean;
  riskyOrMixed: boolean;
  pausedOrApproval: boolean;
}

function hasOutOfCwdPathMention(
  text: string,
  rawCwd: string,
  canonicalCwd: string,
): boolean {
  USER_PATH_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = USER_PATH_MENTION_RE.exec(text)) !== null) {
    const rawMention = match[1]?.trim() ?? "";
    if (!rawMention) continue;
    if (rawMention.startsWith("~/") || rawMention.startsWith("../")) return true;
    const resolved = resolveInsideCwd(rawMention, rawCwd, canonicalCwd, true);
    if (resolved.kind !== "inside") return true;
  }
  return false;
}

function inspectUserMessage(
  entry: Record<string, unknown>,
  item: Record<string, unknown>,
  rawCwd: string,
  canonicalCwd: string,
): UserMessageInspection {
  const text = typeof item.text === "string" ? item.text : "";
  const normalized = text.replace(/\r\n/g, "\n");
  const hasMarkerAny = normalized.includes(RESUME_MARKER);

  const untrustedEnvelope =
    hasUntrustedProvenance(entry) ||
    hasUntrustedProvenance(item) ||
    /<paseo-message\b/i.test(normalized) ||
    /^(?:From agent:|\[(?:Auto-Retry|余光|System|Subagent|Heartbeat)\b)/i.test(normalized.trim());

  if (untrustedEnvelope) {
    return {
      trusted: false,
      hasMarkerAny,
      validRequest: false,
      riskyOrMixed: false,
      pausedOrApproval: false,
    };
  }

  const pausedOrApproval = USER_PAUSE_OR_APPROVAL_RE.test(normalized);
  const riskyOrOutbound =
    USER_OUTBOUND_OR_RISK_RE.test(normalized) ||
    hasOutOfCwdPathMention(normalized, rawCwd, canonicalCwd);

  const lines = normalized.split("\n");
  const exactFirstLine = lines[0] === RESUME_MARKER;
  if (!exactFirstLine) {
    return {
      trusted: true,
      hasMarkerAny,
      validRequest: false,
      riskyOrMixed: riskyOrOutbound,
      pausedOrApproval,
    };
  }

  const body = lines.slice(1).join("\n").trim();
  if (!body || QUOTE_OR_EXAMPLE_BODY_RE.test(body)) {
    return {
      trusted: true,
      hasMarkerAny: true,
      validRequest: false,
      riskyOrMixed: riskyOrOutbound,
      pausedOrApproval,
    };
  }

  const hasWriteOrMixed = USER_WRITE_ACTION_RE.test(body);
  const riskyOrMixed = riskyOrOutbound || hasWriteOrMixed;
  const clearLocalReadOnly =
    body.length >= 6 &&
    READONLY_ACTION_VERB_RE.test(body) &&
    LOCAL_SCOPE_HINT_RE.test(body);

  return {
    trusted: true,
    hasMarkerAny: true,
    validRequest: clearLocalReadOnly && !riskyOrMixed && !pausedOrApproval,
    riskyOrMixed,
    pausedOrApproval,
  };
}

interface ShellSegment {
  text: string;
  nextOp: "&&" | "||" | ";" | "\n" | null;
}

function splitShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let buf = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      buf += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      buf += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      segments.push({ text: buf.trim(), nextOp: "&&" });
      buf = "";
      i += 1;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      segments.push({ text: buf.trim(), nextOp: "||" });
      buf = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      segments.push({ text: buf.trim(), nextOp: ch });
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) segments.push({ text: buf.trim(), nextOp: null });
  return segments;
}

function hasUnquotedFileRedirectionOrSubshell(segment: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && (ch === "`" || (ch === "$" && segment[i + 1] === "("))) {
        return true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "`" || (ch === "$" && segment[i + 1] === "(")) return true;
    if (ch === "<") return true;
    if (ch === ">") {
      // 允许 2>&1 / 1>&2 类 fd 合并，阻断写文件重定向（> / >>）与进程替换 >()
      if (segment[i + 1] === "&" && /\d/.test(segment[i + 2] ?? "")) {
        i += 1;
        continue;
      }
      return true;
    }
    if (ch === "&") return true;
  }
  return false;
}

interface ShellToken {
  value: string;
  hasVarExpansion: boolean;
}

function tokenizeShellSegment(segment: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let buf = "";
  let inToken = false;
  let hasVarExpansion = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      inToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        if (quote === '"' && ch === "$" && /[A-Za-z_{]/.test(segment[i + 1] ?? "")) {
          hasVarExpansion = true;
        }
        buf += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push({ value: buf, hasVarExpansion });
        buf = "";
        inToken = false;
        hasVarExpansion = false;
      }
      continue;
    }
    if (ch === "$" && /[A-Za-z_{]/.test(segment[i + 1] ?? "")) {
      hasVarExpansion = true;
    }
    buf += ch;
    inToken = true;
  }

  if (quote !== null || escaped) return null;
  if (inToken) tokens.push({ value: buf, hasVarExpansion });
  return tokens;
}

function isTildePath(val: string): boolean {
  return val === "~" || val.startsWith("~/") || /^~[^/]/.test(val);
}

function checkArgPathInsideCwd(
  token: ShellToken,
  currentCwd: string,
  canonicalCwd: string,
): boolean {
  if (token.hasVarExpansion) return false;
  const val = token.value;
  if (!val || /^\d*>&\d+$/.test(val)) return true;
  if (isTildePath(val)) return false;

  if (val.startsWith("-")) {
    const eqIdx = val.indexOf("=");
    if (eqIdx === -1) return true;
    const flag = val.slice(0, eqIdx);
    const rhs = val.slice(eqIdx + 1);
    if (!rhs) return true;
    if (isTildePath(rhs)) return false;
    if (
      TEST_DIR_FLAGS.has(flag) ||
      TEST_PATH_FLAGS.has(flag) ||
      rhs.startsWith("/") ||
      rhs === ".." ||
      rhs.startsWith("../") ||
      rhs.startsWith("./") ||
      rhs.includes("/../") ||
      rhs.endsWith("/..")
    ) {
      return resolveInsideCwd(rhs, currentCwd, canonicalCwd, true).kind === "inside";
    }
    return true;
  }

  const candidate = val.includes("::") && val.split("::")[0] ? val.split("::")[0]! : val;
  return resolveInsideCwd(candidate, currentCwd, canonicalCwd, true).kind === "inside";
}

function isProvablyReadOnlyInspection(
  tokens: readonly ShellToken[],
  currentCwd: string,
  canonicalCwd: string,
): { ok: boolean; outOfCwd: boolean; risky: boolean } {
  if (tokens.length === 0) return { ok: false, outOfCwd: false, risky: false };
  const headTok = tokens[0]!;
  if (headTok.hasVarExpansion) return { ok: false, outOfCwd: true, risky: false };
  const head = headTok.value;

  if (head === "git") {
    let gitCwd = currentCwd;
    let idx = 1;
    while (idx < tokens.length && tokens[idx]!.value.startsWith("-")) {
      const opt = tokens[idx]!.value;
      if (opt === "--no-pager") {
        idx += 1;
      } else if (opt === "-C" && idx + 1 < tokens.length) {
        const dirTok = tokens[idx + 1]!;
        if (dirTok.hasVarExpansion || isTildePath(dirTok.value)) {
          return { ok: false, outOfCwd: true, risky: false };
        }
        const res = resolveInsideCwd(dirTok.value, gitCwd, canonicalCwd, true);
        if (res.kind !== "inside") return { ok: false, outOfCwd: true, risky: false };
        gitCwd = res.path;
        idx += 2;
      } else {
        return { ok: false, outOfCwd: false, risky: false };
      }
    }
    const subcmd = tokens[idx]?.value ?? "";
    if (!GIT_READONLY_SUBCMDS.has(subcmd)) return { ok: false, outOfCwd: false, risky: false };
    let afterDoubleDash = false;
    for (let i = idx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.hasVarExpansion) return { ok: false, outOfCwd: true, risky: false };
      const val = tok.value;
      if (!afterDoubleDash) {
        if (val === "--") {
          afterDoubleDash = true;
          continue;
        }
        // 拦截 git diff/log/show 等写文件输出选项与外部执行/编辑器选项
        if (
          val === "--output" ||
          val.startsWith("--output=") ||
          val === "--ext-diff" ||
          val === "-O" ||
          val === "--open-files-in-pager" ||
          val.startsWith("--open-files-in-pager=") ||
          val === "--exec" ||
          val.startsWith("--exec=") ||
          (subcmd !== "grep" && (val === "-o" || (val.startsWith("-o") && !val.startsWith("--"))))
        ) {
          return { ok: false, outOfCwd: false, risky: true };
        }
      }
      if (!checkArgPathInsideCwd(tok, gitCwd, canonicalCwd)) {
        return { ok: false, outOfCwd: true, risky: false };
      }
    }
    return { ok: true, outOfCwd: false, risky: false };
  }

  if (head === "tsc" || head === "./node_modules/.bin/tsc") {
    const hasNoEmit = tokens.some((t) => t.value === "--noEmit");
    if (!hasNoEmit) return { ok: false, outOfCwd: false, risky: false };
    for (let i = 1; i < tokens.length; i += 1) {
      const val = tokens[i]!.value;
      if (
        /^--(?:generateTrace|incremental|tsBuildInfoFile|build|emitDeclarationOnly)(?:=|$)/.test(val) ||
        val === "-i" ||
        val === "-b"
      ) {
        return { ok: false, outOfCwd: false, risky: true };
      }
      if (!checkArgPathInsideCwd(tokens[i]!, currentCwd, canonicalCwd)) {
        return { ok: false, outOfCwd: true, risky: false };
      }
    }
    return { ok: true, outOfCwd: false, risky: false };
  }

  if (head === "npm" || head === "pnpm" || head === "yarn" || head === "bun") {
    const rest = tokens.slice(1).map((t) => t.value);
    const isTypecheck =
      (rest.length === 1 && rest[0] === "typecheck") ||
      (rest.length === 2 && rest[0] === "run" && rest[1] === "typecheck");
    if (!isTypecheck) return { ok: false, outOfCwd: false, risky: false };
    return { ok: true, outOfCwd: false, risky: false };
  }

  if (!SHELL_READONLY_INSPECTION_HEADS.has(head)) {
    return { ok: false, outOfCwd: false, risky: false };
  }
  if (head === "find" && tokens.some((t) => FIND_UNSAFE_FLAGS.has(t.value))) {
    return { ok: false, outOfCwd: false, risky: true };
  }
  if (head === "rg") {
    for (let i = 1; i < tokens.length; i += 1) {
      const val = tokens[i]!.value;
      if (val === "--") break;
      if (val === "--pre" || val.startsWith("--pre=")) {
        return { ok: false, outOfCwd: false, risky: true };
      }
    }
  }
  if (head === "sed") {
    let afterDoubleDash = false;
    for (let i = 1; i < tokens.length; i += 1) {
      const val = tokens[i]!.value;
      if (!afterDoubleDash && val === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash) {
        if (/^--(?:in-place|file)(?:=|$)/.test(val)) {
          return { ok: false, outOfCwd: false, risky: true };
        }
        if (val.startsWith("-") && !val.startsWith("--") && val.length > 1 && /[if]/.test(val.slice(1))) {
          return { ok: false, outOfCwd: false, risky: true };
        }
      }
      if (
        /(?:^|[;{}\s0-9$,/!])[wW]\s+\S/.test(val) ||
        /(?:^|[;{}\s])[wW]\S/.test(val) ||
        /s([^A-Za-z0-9\s])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[A-Za-z0-9]*[wWe]/.test(val)
      ) {
        return { ok: false, outOfCwd: false, risky: true };
      }
    }
  }
  if (head === "sort") {
    let afterDoubleDash = false;
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.hasVarExpansion) return { ok: false, outOfCwd: true, risky: false };
      const val = tok.value;
      if (!afterDoubleDash && val === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && val.startsWith("-") && val.length > 1) {
        if (val.startsWith("--")) {
          if (/^--(?:out(?:p(?:u(?:t)?)?)?|compress-program|temporary-directory)(?:=|$)/.test(val)) {
            return { ok: false, outOfCwd: false, risky: true };
          }
          if (/^--files0-from(?:=|$)/.test(val)) {
            return { ok: false, outOfCwd: false, risky: false };
          }
        } else {
          let skipNext = false;
          for (let ci = 1; ci < val.length; ci += 1) {
            const ch = val[ci]!;
            if (ch === "o" || ch === "T") {
              return { ok: false, outOfCwd: false, risky: true };
            }
            if (ch === "k" || ch === "t" || ch === "S") {
              if (ci === val.length - 1) skipNext = true;
              break;
            }
          }
          if (skipNext) {
            if (i + 1 >= tokens.length || tokens[i + 1]!.hasVarExpansion) {
              return { ok: false, outOfCwd: false, risky: false };
            }
            i += 1;
            continue;
          }
        }
      }
      if (!checkArgPathInsideCwd(tok, currentCwd, canonicalCwd)) {
        return { ok: false, outOfCwd: true, risky: false };
      }
    }
    return { ok: true, outOfCwd: false, risky: false };
  }
  if (head === "uniq") {
    let afterDoubleDash = false;
    let positionalCount = 0;
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.hasVarExpansion) return { ok: false, outOfCwd: true, risky: false };
      const val = tok.value;
      if (!afterDoubleDash && val === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && val.startsWith("-") && val.length > 1) {
        if (val.startsWith("--")) {
          const eqIdx = val.indexOf("=");
          const flag = eqIdx >= 0 ? val.slice(0, eqIdx) : val;
          if (UNIQ_LONG_NO_ARG_FLAGS.has(flag)) {
            continue;
          }
          if (UNIQ_LONG_VALUE_FLAGS.has(flag)) {
            if (eqIdx < 0) {
              if (i + 1 >= tokens.length || tokens[i + 1]!.hasVarExpansion) {
                return { ok: false, outOfCwd: false, risky: false };
              }
              i += 1;
            }
            continue;
          }
          return { ok: false, outOfCwd: false, risky: false };
        }
        let skipNext = false;
        for (let ci = 1; ci < val.length; ci += 1) {
          const ch = val[ci]!;
          if ("cdDiuz".includes(ch)) continue;
          if ("fsw".includes(ch)) {
            if (ci === val.length - 1) skipNext = true;
            break;
          }
          return { ok: false, outOfCwd: false, risky: false };
        }
        if (skipNext) {
          if (i + 1 >= tokens.length || tokens[i + 1]!.hasVarExpansion) {
            return { ok: false, outOfCwd: false, risky: false };
          }
          i += 1;
        }
        continue;
      }
      // uniq [OPTION]... [INPUT [OUTPUT]]：第 2 个位置参数会写入输出文件
      positionalCount += 1;
      if (positionalCount > 1) {
        return { ok: false, outOfCwd: false, risky: true };
      }
      if (val !== "-" && !checkArgPathInsideCwd(tok, currentCwd, canonicalCwd)) {
        return { ok: false, outOfCwd: true, risky: false };
      }
    }
    return { ok: true, outOfCwd: false, risky: false };
  }
  for (let i = 1; i < tokens.length; i += 1) {
    if (!checkArgPathInsideCwd(tokens[i]!, currentCwd, canonicalCwd)) {
      return { ok: false, outOfCwd: true, risky: false };
    }
  }
  return { ok: true, outOfCwd: false, risky: false };
}

function splitPipeSubsegments(segment: string): string[] {
  const parts: string[] = [];
  let buf = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      buf += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      buf += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "|" && segment[i + 1] !== "|" && segment[i - 1] !== "|") {
      parts.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function stripCommandWrappers(segment: string): string {
  let s = segment.trim();
  for (let i = 0; i < 6; i += 1) {
    const next = s
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, "")
      .replace(/^(?:env|time|command|npx|pnpx|bunx|uv\s+run|poetry\s+run|bundle\s+exec)\s+/, "")
      .trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

function hasExplicitTestFailureOutput(output: string): boolean {
  return (
    /(?:^|\n)\s*(?:#|ℹ)\s*fail\s+[1-9]\d*\b/i.test(output) ||
    /(?:^|\n)\s*not ok\s+\d+/i.test(output) ||
    /(?:^|\n)\s*(?:--- FAIL:|FAIL\s+\S|FAILED\s*\(|test result:\s*FAILED|BUILD FAIL(?:ED|URE)|ERR_TEST_FAILURE)/m.test(output) ||
    /\b[1-9]\d*\s+(?:failed|failing)\b/i.test(output) ||
    /\b(?:Failures|Errors):\s*[1-9]\d*\b/i.test(output) ||
    /\b(?:AssertionError|UnhandledPromiseRejection)\b/.test(output)
  );
}

function hasZeroOrSkippedTestOutput(output: string): boolean {
  return (
    /(?:^|\n)\s*(?:#|ℹ)\s*(?:tests|pass)\s+0\b/i.test(output) ||
    /(?:^|\n)\s*(?:#|ℹ)\s*(?:skipped|cancelled|canceled|todo)\s+[1-9]\d*\b/i.test(output) ||
    /(?:^|\n)\s*(?:skipped|cancelled|canceled|todo)\s+[1-9]\d*\b/i.test(output) ||
    /(?:^|\n)\s*1\.\.0\b/m.test(output) ||
    /#\s*(?:SKIP|TODO)\b/.test(output) ||
    /(?:^|\n)\s*---\s*SKIP:/m.test(output) ||
    /\b(?:collected\s+0\s+items|no\s+tests?\s+(?:ran|found|to\s+run)|\[no\s+test\s+files\]|running\s+0\s+tests|ran\s+0\s+tests|0\s+(?:passed|passing|specs|examples|tests)|Tests(?:\s+run)?:\s*0\b|100%\s+skipped)\b/i.test(output) ||
    /\b[1-9]\d*\s+(?:skipped|pending|todo|ignored|xfailed|deselected)\b/i.test(output) ||
    /\bSkipped:\s*[1-9]\d*\b/i.test(output) ||
    /(?:已跳过|被跳过|跳过)\s*[:：]?\s*[1-9]\d*/u.test(output) ||
    /[1-9]\d*\s*(?:个|条|项)?\s*(?:用例|测试|单测)?\s*(?:已跳过|被跳过)/u.test(output)
  );
}

function hasPositiveTestPassOutput(output: string): boolean {
  return (
    /(?:^|\n)\s*(?:#|ℹ)\s*pass\s+[1-9]\d*\b/i.test(output) ||
    /\b[1-9]\d*\s+(?:passed|passing)\b/i.test(output) ||
    /test result:\s*ok\.\s+[1-9]\d*\s+passed;\s+0\s+failed;\s+0\s+ignored/i.test(output) ||
    /Tests run:\s*[1-9]\d*,\s*Failures:\s*0,\s*Errors:\s*0,\s*Skipped:\s*0/i.test(output) ||
    (/(?:^|\n)\s*---\s*PASS:/m.test(output) && /(?:^|\n)\s*PASS\s*$/m.test(output)) ||
    /(?:^|\n)ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))/m.test(output) ||
    (/(?:^|\n)\s*ok\s+1\b/m.test(output) && /(?:^|\n)\s*1\.\.[1-9]\d*\b/m.test(output))
  );
}

interface ShellInspection {
  isTest: boolean;
  testKey: string | null;
  testVerdict: "passed" | "failed" | "unknown";
  testCoverage: TestCoverage | null;
  hadSkippedOrZero: boolean;
  inCwd: boolean;
  riskyOrMutating: boolean;
  provablyLocalReadOnly: boolean;
  nonTestFailed: boolean;
}

function inspectShellCall(
  detail: Record<string, unknown>,
  status: string,
  hasError: boolean,
  rawCwd: string,
  canonicalCwd: string,
): ShellInspection {
  const command = typeof detail.command === "string" ? detail.command.trim() : "";
  const output = typeof detail.output === "string" ? detail.output : "";
  const exitCode = typeof detail.exitCode === "number" ? detail.exitCode : null;

  let currentCwd = canonicalCwd;
  let inCwd = true;
  if (typeof detail.cwd === "string" && detail.cwd.trim()) {
    const resolved = resolveInsideCwd(detail.cwd, rawCwd, canonicalCwd, true);
    if (resolved.kind === "inside") {
      currentCwd = resolved.path;
    } else {
      inCwd = false;
    }
  }

  const segments = splitShellSegments(command);
  let matchedTestKey: string | null = null;
  let matchedCheckKey: string | null = null;
  let matchedTestCoverage: TestCoverage | null = null;
  let matchedCheckCoverage: TestCoverage | null = null;
  let testSegmentCount = 0;
  let testInCwd = inCwd;
  let dirUncertain = false;
  let swallowedAfterTest = false;
  let hasOutputForgingSegment = false;
  let riskyOrMutating = false;
  let provablyLocalReadOnly = segments.length > 0 && inCwd;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (!seg.text) {
      provablyLocalReadOnly = false;
      continue;
    }
    if (hasUnquotedFileRedirectionOrSubshell(seg.text)) {
      riskyOrMutating = true;
      provablyLocalReadOnly = false;
    }
    const pipeParts = splitPipeSubsegments(seg.text);
    for (const part of pipeParts) {
      if (SHELL_RISKY_HEAD_RE.test(stripCommandWrappers(part))) {
        riskyOrMutating = true;
        provablyLocalReadOnly = false;
      }
    }

    const stripped = stripCommandWrappers(pipeParts[0] ?? seg.text);
    const tokens = tokenizeShellSegment(stripped);
    if (!tokens || tokens.length === 0) {
      provablyLocalReadOnly = false;
      dirUncertain = true;
      continue;
    }

    if (tokens[0]!.value === "cd") {
      if (pipeParts.length > 1 || tokens.length !== 2 || tokens[1]!.hasVarExpansion) {
        inCwd = false;
        dirUncertain = true;
        provablyLocalReadOnly = false;
      } else {
        const target = tokens[1]!.value;
        if (!target || target === "-" || isTildePath(target)) {
          inCwd = false;
          provablyLocalReadOnly = false;
        } else {
          const nextCwd = resolveInsideCwd(target, currentCwd, canonicalCwd, true);
          if (nextCwd.kind === "inside") {
            currentCwd = nextCwd.path;
          } else {
            inCwd = false;
            provablyLocalReadOnly = false;
          }
        }
      }
      if (seg.nextOp !== "&&" && seg.nextOp !== null) {
        dirUncertain = true;
        provablyLocalReadOnly = false;
      }
      continue;
    }

    const isTestSeg = SHELL_TEST_CMD_RE.test(stripped);
    const isCheckSeg = !isTestSeg && SHELL_CHECK_MAYBE_TEST_RE.test(stripped);

    if (isTestSeg || isCheckSeg) {
      testSegmentCount += 1;
      let segInCwd = inCwd;
      let effectiveDir = currentCwd;
      let sawDirFlag = false;
      let scopeUnresolved = false;
      const explicitTargets: string[] = [];
      const headCmd = tokens[0]!.value;
      const isPkgMgr = headCmd === "npm" || headCmd === "pnpm" || headCmd === "yarn" || headCmd === "bun";
      const isNodeRunner = headCmd === "node" || headCmd === "tsx";
      const isPythonRunner =
        headCmd === "pytest" || headCmd === "python" || headCmd === "python3" || headCmd === "py";
      const isGoRunner = headCmd === "go";
      const isCargoRunner = headCmd === "cargo";
      const isJsDirectRunner =
        headCmd === "vitest" ||
        headCmd === "jest" ||
        headCmd === "mocha" ||
        headCmd === "ava" ||
        headCmd === "tap" ||
        headCmd === "playwright" ||
        headCmd === "cypress" ||
        headCmd === "rspec" ||
        headCmd === "phpunit";
      let afterDoubleDash = false;
      let skippedSubcmd = false;
      const cmdTokensForKey: string[] = [headCmd];

      const applyWorkspaceTarget = (rawTarget: string, hasVar: boolean) => {
        if (hasVar || isTildePath(rawTarget)) {
          segInCwd = false;
          return;
        }
        const direct = resolveInsideCwd(rawTarget, currentCwd, canonicalCwd, true);
        if (direct.kind === "outside" || direct.kind === "invalid") {
          segInCwd = false;
          return;
        }
        if (isExistingDirInsideCwd(direct.path, canonicalCwd)) {
          if (sawDirFlag && direct.path !== effectiveDir) dirUncertain = true;
          effectiveDir = direct.path;
          sawDirFlag = true;
          return;
        }
        const underPackages = resolveInsideCwd(path.join("packages", rawTarget), currentCwd, canonicalCwd, true);
        if (underPackages.kind === "inside" && isExistingDirInsideCwd(underPackages.path, canonicalCwd)) {
          if (sawDirFlag && underPackages.path !== effectiveDir) dirUncertain = true;
          effectiveDir = underPackages.path;
          sawDirFlag = true;
          return;
        }
        scopeUnresolved = true;
      };

      if (
        isNodeRunner &&
        tokens.some((t) => t.value === "-e" || t.value === "--eval" || t.value === "-p" || t.value === "--print")
      ) {
        riskyOrMutating = true;
        provablyLocalReadOnly = false;
        segInCwd = false;
      }

      for (let ti = 1; ti < tokens.length; ti += 1) {
        const tok = tokens[ti]!;
        if (tok.hasVarExpansion) {
          segInCwd = false;
          provablyLocalReadOnly = false;
          continue;
        }
        const val = tok.value;
        if (/^\d*>&\d+$/.test(val)) continue;

        if (!afterDoubleDash && val === "--") {
          afterDoubleDash = true;
          cmdTokensForKey.push(val);
          continue;
        }

        if (!afterDoubleDash && TEST_DIR_FLAGS.has(val) && ti + 1 < tokens.length) {
          const dirTok = tokens[ti + 1]!;
          ti += 1;
          if (dirTok.hasVarExpansion || isTildePath(dirTok.value)) {
            segInCwd = false;
          } else {
            const res = resolveInsideCwd(dirTok.value, currentCwd, canonicalCwd, true);
            if (res.kind === "inside") {
              if (sawDirFlag && res.path !== effectiveDir) dirUncertain = true;
              effectiveDir = res.path;
              sawDirFlag = true;
            } else {
              segInCwd = false;
            }
          }
          continue;
        }

        const eqIdx = val.indexOf("=");
        if (!afterDoubleDash && eqIdx > 0 && TEST_DIR_FLAGS.has(val.slice(0, eqIdx))) {
          const rhs = val.slice(eqIdx + 1);
          const res = isTildePath(rhs)
            ? { kind: "outside" as const }
            : resolveInsideCwd(rhs, currentCwd, canonicalCwd, true);
          if (res.kind === "inside") {
            if (sawDirFlag && res.path !== effectiveDir) dirUncertain = true;
            effectiveDir = res.path;
            sawDirFlag = true;
          } else {
            segInCwd = false;
          }
          continue;
        }

        // 处理包管理器/Cargo 的 workspace/filter/package 限定目标
        if (
          !afterDoubleDash &&
          ((isPkgMgr && (val === "-w" || val === "--workspace" || val === "-F" || val === "--filter")) ||
            (headCmd === "yarn" && val === "workspace") ||
            (isCargoRunner && (val === "-p" || val === "--package"))) &&
          ti + 1 < tokens.length
        ) {
          const wsTok = tokens[ti + 1]!;
          ti += 1;
          applyWorkspaceTarget(wsTok.value, wsTok.hasVarExpansion);
          cmdTokensForKey.push(val, wsTok.value);
          continue;
        }
        if (
          !afterDoubleDash &&
          eqIdx > 0 &&
          ((isPkgMgr && (val.slice(0, eqIdx) === "--workspace" || val.slice(0, eqIdx) === "--filter")) ||
            (isCargoRunner && val.slice(0, eqIdx) === "--package"))
        ) {
          const rhs = val.slice(eqIdx + 1);
          applyWorkspaceTarget(rhs, false);
          cmdTokensForKey.push(val);
          continue;
        }

        if (!afterDoubleDash && TEST_PATH_FLAGS.has(val) && ti + 1 < tokens.length) {
          const pathTok = tokens[ti + 1]!;
          ti += 1;
          if (!checkArgPathInsideCwd(pathTok, effectiveDir, canonicalCwd)) {
            segInCwd = false;
          } else if (val === "--manifest-path" || val === "--rootdir" || val === "--root") {
            const res = resolveInsideCwd(pathTok.value, effectiveDir, canonicalCwd, true);
            if (res.kind === "inside") {
              explicitTargets.push(val === "--manifest-path" ? path.dirname(res.path) : res.path);
            }
          }
          cmdTokensForKey.push(val, pathTok.value);
          continue;
        }

        if (!afterDoubleDash && eqIdx > 0 && TEST_PATH_FLAGS.has(val.slice(0, eqIdx))) {
          const flag = val.slice(0, eqIdx);
          const rhs = val.slice(eqIdx + 1);
          if (!checkArgPathInsideCwd(tok, effectiveDir, canonicalCwd)) {
            segInCwd = false;
          } else if (flag === "--manifest-path" || flag === "--rootdir" || flag === "--root") {
            const res = resolveInsideCwd(rhs, effectiveDir, canonicalCwd, true);
            if (res.kind === "inside") {
              explicitTargets.push(flag === "--manifest-path" ? path.dirname(res.path) : res.path);
            }
          }
          cmdTokensForKey.push(val);
          continue;
        }

        // 跳过带值运行器选项的值，防止将 --import tsx 或 -k expr / --grep foo 误判为目标路径
        if (
          val.startsWith("-") &&
          eqIdx < 0 &&
          ti + 1 < tokens.length &&
          ((!afterDoubleDash && isNodeRunner && NODE_TEST_VALUE_FLAGS.has(val)) ||
            (!afterDoubleDash && isPythonRunner && PYTEST_VALUE_FLAGS.has(val)) ||
            (!afterDoubleDash && isJsDirectRunner && JS_RUNNER_VALUE_FLAGS.has(val)) ||
            (!afterDoubleDash && isGoRunner && GO_TEST_VALUE_FLAGS.has(val)) ||
            (afterDoubleDash &&
              isPkgMgr &&
              (NODE_TEST_VALUE_FLAGS.has(val) || JS_RUNNER_VALUE_FLAGS.has(val) || PYTEST_VALUE_FLAGS.has(val))))
        ) {
          const nextTok = tokens[ti + 1]!;
          ti += 1;
          if (!checkArgPathInsideCwd(nextTok, effectiveDir, canonicalCwd)) {
            segInCwd = false;
          }
          cmdTokensForKey.push(val, nextTok.value);
          continue;
        }

        if (!checkArgPathInsideCwd(tok, effectiveDir, canonicalCwd)) {
          segInCwd = false;
        }
        cmdTokensForKey.push(val);

        // 提取显式定向测试目标路径
        if (!val.startsWith("-")) {
          if (isPkgMgr) {
            if (afterDoubleDash) {
              const res = resolveInsideCwd(val, effectiveDir, canonicalCwd, true);
              if (res.kind === "inside" && res.path !== effectiveDir) {
                let existsInside = false;
                try {
                  existsInside = fs.lstatSync(res.path, { throwIfNoEntry: false }) !== undefined;
                } catch {
                  existsInside = false;
                }
                if (
                  existsInside ||
                  val.includes("/") ||
                  val.startsWith(".") ||
                  /\.(?:[cm]?[jt]sx?|py|go|rb|php)$/i.test(val)
                ) {
                  explicitTargets.push(res.path);
                }
              }
            }
          } else if (isGoRunner) {
            if (!skippedSubcmd && val === "test") {
              skippedSubcmd = true;
            } else {
              const cleaned = val.replace(/\/\.\.\.$/, "").replace(/^\.\.\.$/, ".");
              if (cleaned && cleaned !== ".") {
                const res = resolveInsideCwd(cleaned, effectiveDir, canonicalCwd, true);
                if (res.kind === "inside" && res.path !== effectiveDir) {
                  explicitTargets.push(res.path);
                }
              }
            }
          } else if (isNodeRunner || isPythonRunner || isJsDirectRunner) {
            if (
              !skippedSubcmd &&
              ((headCmd === "vitest" && val === "run") ||
                (headCmd === "playwright" && val === "test") ||
                (headCmd === "cypress" && val === "run"))
            ) {
              skippedSubcmd = true;
            } else {
              const rawTarget = val.includes("::") && val.split("::")[0] ? val.split("::")[0]! : val;
              const res = resolveInsideCwd(rawTarget, effectiveDir, canonicalCwd, true);
              if (res.kind === "inside" && res.path !== effectiveDir) {
                explicitTargets.push(res.path);
              }
            }
          }
        }
      }

      if (!segInCwd) {
        inCwd = false;
        provablyLocalReadOnly = false;
      }

      // 管道后段也须逐段校验是否可证本地只读（且任何管道都会吞测试退出码）
      for (let pi = 1; pi < pipeParts.length; pi += 1) {
        const pTokens = tokenizeShellSegment(stripCommandWrappers(pipeParts[pi]!));
        if (!pTokens) {
          provablyLocalReadOnly = false;
          continue;
        }
        const pRo = isProvablyReadOnlyInspection(pTokens, currentCwd, canonicalCwd);
        if (pRo.risky) riskyOrMutating = true;
        if (pRo.outOfCwd) inCwd = false;
        if (!pRo.ok) provablyLocalReadOnly = false;
      }

      const key = `${effectiveDir}\0${cmdTokensForKey.join(" ")}`;
      const coverage = buildTestCoverage(effectiveDir, explicitTargets, scopeUnresolved, canonicalCwd);
      if (isTestSeg) {
        matchedTestKey = key;
        matchedTestCoverage = coverage;
      } else {
        matchedCheckKey = key;
        matchedCheckCoverage = coverage;
      }
      testInCwd = testInCwd && segInCwd;
      if (
        seg.nextOp === "||" ||
        seg.nextOp === ";" ||
        seg.nextOp === "\n" ||
        pipeParts.length > 1 ||
        SHELL_SWALLOW_EXIT_RE.test(command)
      ) {
        swallowedAfterTest = true;
      }
      continue;
    }

    // 非测试段：逐管道段按只读白名单校验，防止未知/写入/越界命令绕过
    if (SHELL_OUTPUT_FORGE_HEADS.has(tokens[0]!.value)) {
      hasOutputForgingSegment = true;
    }
    for (let pi = 0; pi < pipeParts.length; pi += 1) {
      const pTokens = pi === 0 ? tokens : tokenizeShellSegment(stripCommandWrappers(pipeParts[pi]!));
      if (!pTokens) {
        provablyLocalReadOnly = false;
        continue;
      }
      const ro = isProvablyReadOnlyInspection(pTokens, currentCwd, canonicalCwd);
      if (ro.risky) riskyOrMutating = true;
      if (ro.outOfCwd) inCwd = false;
      if (!ro.ok) provablyLocalReadOnly = false;
    }
  }

  const outputHasTestSignal =
    hasExplicitTestFailureOutput(output) ||
    hasZeroOrSkippedTestOutput(output) ||
    hasPositiveTestPassOutput(output);
  const multipleTestSegments = testSegmentCount > 1;
  const rawTestKey = matchedTestKey ?? (matchedCheckKey && outputHasTestSignal ? matchedCheckKey : null);
  const rawTestCoverage =
    matchedTestKey ? matchedTestCoverage : matchedCheckKey && outputHasTestSignal ? matchedCheckCoverage : null;
  const testKey = rawTestKey
    ? multipleTestSegments
      ? `${currentCwd}\0<multi>\0${command.replace(/\s+/g, " ")}`
      : rawTestKey
    : null;
  const isTest = testKey !== null;

  const failedStatus = status === "failed" || hasError || (exitCode !== null && exitCode !== 0);
  if (!isTest) {
    return {
      isTest: false,
      testKey: null,
      testVerdict: "unknown",
      testCoverage: null,
      hadSkippedOrZero: false,
      inCwd,
      riskyOrMutating,
      provablyLocalReadOnly: provablyLocalReadOnly && inCwd && !riskyOrMutating,
      nonTestFailed: failedStatus,
    };
  }

  if (status === "running" || status === "canceled") {
    return {
      isTest: true,
      testKey,
      testVerdict: "unknown",
      testCoverage: rawTestCoverage,
      hadSkippedOrZero: false,
      inCwd: testInCwd,
      riskyOrMutating,
      provablyLocalReadOnly: false,
      nonTestFailed: false,
    };
  }

  const outputFailed = hasExplicitTestFailureOutput(output);
  if (failedStatus || outputFailed) {
    return {
      isTest: true,
      testKey,
      testVerdict: "failed",
      testCoverage: rawTestCoverage,
      hadSkippedOrZero: false,
      inCwd: testInCwd,
      riskyOrMutating,
      provablyLocalReadOnly: provablyLocalReadOnly && testInCwd && !riskyOrMutating,
      nonTestFailed: false,
    };
  }

  const zeroOrSkipped = hasZeroOrSkippedTestOutput(output);
  const positivePass = hasPositiveTestPassOutput(output);
  const passed =
    testInCwd &&
    !dirUncertain &&
    !multipleTestSegments &&
    status === "completed" &&
    exitCode === 0 &&
    !swallowedAfterTest &&
    !hasOutputForgingSegment &&
    !zeroOrSkipped &&
    positivePass;

  return {
    isTest: true,
    testKey,
    testVerdict: passed ? "passed" : "unknown",
    testCoverage: rawTestCoverage,
    hadSkippedOrZero:
      zeroOrSkipped ||
      swallowedAfterTest ||
      hasOutputForgingSegment ||
      dirUncertain ||
      multipleTestSegments ||
      !positivePass ||
      exitCode !== 0,
    inCwd: testInCwd,
    riskyOrMutating,
    provablyLocalReadOnly: provablyLocalReadOnly && testInCwd && !riskyOrMutating,
    nonTestFailed: false,
  };
}

function inspectAssistantText(text: string): {
  unfinished: boolean;
  explicitNoContinue: boolean;
  approvalOrDecision: boolean;
  failure: boolean;
  unsafeNext: boolean;
  hasResumeMarker: boolean;
} {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const hasResumeMarker = normalized.includes(RESUME_MARKER);
  const approvalOrDecision =
    ASSISTANT_APPROVAL_OR_DECISION_RE.test(normalized) ||
    TODO_PAUSE_OR_APPROVAL_RE.test(normalized);
  const failure = ASSISTANT_FAILURE_RE.test(normalized);
  const unsafeNext = ASSISTANT_UNSAFE_NEXT_RE.test(normalized);
  const scrubbed = normalized.replace(ASSISTANT_NEGATED_UNFINISHED_RE, "");
  const explicitNoContinue = ASSISTANT_NO_CONTINUE_RE.test(normalized);
  const unfinished = !explicitNoContinue && ASSISTANT_UNFINISHED_RE.test(scrubbed);
  return { unfinished, explicitNoContinue, approvalOrDecision, failure, unsafeNext, hasResumeMarker };
}

/**
 * 纯解析当前回合 SDK 时间线原始序列，输出客观验收证据与续办资格判定。
 * 严格按 turnId 过滤，不执行外部命令，不读取项目文件内容，不回显聊天原文或路径。
 */
export function reviewDailyTurn(
  entries: readonly unknown[],
  turnId: string,
  cwd: string,
): DailyEvidence {
  const cleanTurnId = typeof turnId === "string" ? turnId.trim() : "";
  const cleanCwd = typeof cwd === "string" ? cwd.trim() : "";
  const canonicalCwd =
    cleanCwd && path.isAbsolute(cleanCwd) ? canonicalizePath(cleanCwd) : null;

  if (!Array.isArray(entries) || !cleanTurnId || !canonicalCwd) {
    return {
      work: false,
      requested: false,
      unfinished: false,
      blocked: true,
      files: [],
      tests: "unknown",
      review: ["当前回合参数或工作目录无效，无法完成核验。"],
      next: "请先确认当前回合标识与工作目录有效后再人工复核。",
    };
  }

  const turnEntries: Record<string, unknown>[] = [];
  for (const raw of entries) {
    if (!isRecord(raw)) continue;
    if (typeof raw.turnId === "string" && raw.turnId === cleanTurnId) {
      turnEntries.push(raw);
    }
  }

  if (turnEntries.length === 0) {
    return {
      work: false,
      requested: false,
      unfinished: false,
      blocked: true,
      files: [],
      tests: "unknown",
      review: ["未匹配到当前回合的有效时间线记录。"],
      next: "请先确认当前回合时间线完整后再人工复核。",
    };
  }

  const modifiedFiles = new Set<string>();
  const fileLastEditSeq = new Map<string, number>();
  const testResultsByCmd = new Map<
    string,
    { verdict: "passed" | "failed" | "unknown"; seq: number; coverage: TestCoverage | null }
  >();
  let lastEditSeq = -1;
  let hadTestCommand = false;
  let hadSkippedOrUnverifiableTest = false;
  let hasOutOfCwdFailedTest = false;
  let hasOutOfCwdUnverifiableTest = false;
  let hasToolWork = false;
  let hasMalformedEntry = false;
  let hasUntrustedSource = false;
  let hasUserPauseOrApproval = false;
  let hasUserRiskyOrMixed = false;
  let hasAnyUserMarker = false;
  let userMessageCount = 0;
  let latestUserValidRequest = false;
  let hasOutOfCwdWrite = false;
  let hasIncompleteOrFailedTool = false;
  let hadAnyFailedTest = false;
  let hasRiskyToolAction = false;
  let hasExternalReadTool = false;
  let hasNonReadOnlyTool = false;
  let hasTurnError = false;
  let lastTodoItems: readonly unknown[] | null = null;
  let lastAssistantText: string | null = null;
  let assistantMentionedMarker = false;

  for (let seq = 0; seq < turnEntries.length; seq += 1) {
    const entry = turnEntries[seq]!;
    const item = entry.item;
    if (!isRecord(item) || typeof item.type !== "string") {
      hasMalformedEntry = true;
      continue;
    }

    switch (item.type) {
      case "user_message": {
        userMessageCount += 1;
        const inspected = inspectUserMessage(entry, item, cleanCwd, canonicalCwd);
        if (!inspected.trusted) hasUntrustedSource = true;
        if (inspected.hasMarkerAny) hasAnyUserMarker = true;
        if (inspected.pausedOrApproval) hasUserPauseOrApproval = true;
        if (inspected.riskyOrMixed) hasUserRiskyOrMixed = true;
        latestUserValidRequest = inspected.validRequest;
        break;
      }

      case "assistant_message": {
        if (typeof item.text === "string" && item.text.trim().length > 0) {
          lastAssistantText = item.text;
          if (item.text.includes(RESUME_MARKER)) assistantMentionedMarker = true;
        }
        break;
      }

      case "todo": {
        if (Array.isArray(item.items)) {
          lastTodoItems = item.items;
          if (item.items.length > 0) hasToolWork = true;
        } else {
          hasMalformedEntry = true;
        }
        break;
      }

      case "error": {
        hasTurnError = true;
        break;
      }

      case "notification": {
        const level = item.level;
        const msg = typeof item.message === "string" ? item.message : "";
        if (level === "error") {
          hasTurnError = true;
        } else if (
          level === "warning" &&
          (ASSISTANT_FAILURE_RE.test(msg) || ASSISTANT_APPROVAL_OR_DECISION_RE.test(msg))
        ) {
          hasTurnError = true;
        }
        break;
      }

      case "tool_call": {
        const name = typeof item.name === "string" ? item.name.trim() : "";
        const lowerName = name.toLowerCase();
        const status = typeof item.status === "string" ? item.status : "";
        const hasError = item.error !== null && item.error !== undefined;
        const detail = item.detail;

        if (item.agentMessage !== undefined || lowerName === "heartbeat") {
          hasUntrustedSource = true;
          break;
        }

        if (!isRecord(detail) || typeof detail.type !== "string") {
          hasMalformedEntry = true;
          break;
        }

        if (detail.type === "unknown" && lowerName === "thinking") {
          break;
        }

        hasToolWork = true;

        if (detail.type === "shell") {
          if (status === "running" || status === "canceled") {
            hasIncompleteOrFailedTool = true;
          }
          const shell = inspectShellCall(detail, status, hasError, cleanCwd, canonicalCwd);
          if (shell.riskyOrMutating) hasRiskyToolAction = true;
          if (!shell.inCwd) {
            hasExternalReadTool = true;
            if (shell.riskyOrMutating || shell.nonTestFailed) {
              hasOutOfCwdWrite = true;
            }
          }
          if (!shell.provablyLocalReadOnly) {
            hasNonReadOnlyTool = true;
          }
          if (shell.isTest && shell.testKey) {
            hadTestCommand = true;
            if (shell.testVerdict === "failed") {
              hadAnyFailedTest = true;
            }
            if (shell.inCwd) {
              testResultsByCmd.set(shell.testKey, {
                verdict: shell.testVerdict,
                seq,
                coverage: shell.testCoverage,
              });
              if (shell.testVerdict !== "passed" && shell.hadSkippedOrZero) {
                hadSkippedOrUnverifiableTest = true;
              }
            } else {
              if (shell.testVerdict === "failed") {
                hasOutOfCwdFailedTest = true;
              } else {
                hasOutOfCwdUnverifiableTest = true;
              }
              hadSkippedOrUnverifiableTest = true;
            }
          } else if (shell.nonTestFailed || status === "failed" || hasError) {
            hasIncompleteOrFailedTool = true;
          }
          break;
        }

        if (status === "running" || status === "canceled" || status === "failed" || hasError) {
          hasIncompleteOrFailedTool = true;
        }

        if (detail.type === "edit" || detail.type === "write") {
          hasNonReadOnlyTool = true;
          const rawFilePath = readNonEmptyString(detail.filePath);
          if (!rawFilePath) {
            hasMalformedEntry = true;
            break;
          }
          const resolved = resolveInsideCwd(rawFilePath, cleanCwd, canonicalCwd, false);
          if (resolved.kind !== "inside") {
            hasOutOfCwdWrite = true;
            break;
          }
          if (status !== "completed" || hasError) {
            break;
          }
          if (
            detail.type === "edit" &&
            typeof detail.oldString === "string" &&
            typeof detail.newString === "string" &&
            detail.oldString === detail.newString &&
            !readNonEmptyString(detail.unifiedDiff)
          ) {
            break;
          }
          modifiedFiles.add(resolved.path);
          fileLastEditSeq.set(resolved.path, seq);
          lastEditSeq = seq;
        } else if (detail.type === "read") {
          const rawFilePath = readNonEmptyString(detail.filePath);
          if (!rawFilePath) {
            hasExternalReadTool = true;
          } else {
            const resolved = resolveInsideCwd(rawFilePath, cleanCwd, canonicalCwd, false);
            if (resolved.kind !== "inside") {
              hasExternalReadTool = true;
            }
          }
        } else if (detail.type === "search") {
          const hasWebResults = Array.isArray(detail.webResults) && detail.webResults.length > 0;
          if (detail.toolName === "web_search" || hasWebResults) {
            hasExternalReadTool = true;
          } else if (Array.isArray(detail.filePaths)) {
            for (const fp of detail.filePaths) {
              if (typeof fp !== "string" || !fp.trim()) {
                hasExternalReadTool = true;
                break;
              }
              const resolved = resolveInsideCwd(fp, cleanCwd, canonicalCwd, true);
              if (resolved.kind !== "inside") {
                hasExternalReadTool = true;
                break;
              }
            }
          }
        } else if (detail.type === "fetch" || detail.type === "sub_agent") {
          hasExternalReadTool = true;
        } else if (detail.type === "worktree_setup") {
          hasNonReadOnlyTool = true;
        } else if (detail.type === "unknown") {
          if (RISKY_UNKNOWN_TOOL_RE.test(lowerName)) {
            hasRiskyToolAction = true;
          }
          hasNonReadOnlyTool = true;
        } else if (detail.type !== "plan") {
          hasNonReadOnlyTool = true;
        }
        break;
      }

      default:
        break;
    }
  }

  // 汇总测试状态：任意未恢复的测试失败（含跨目录失败）为 failed；跨目录未证实、改动后未重测、分包未覆盖或跳过/零用例/缺证均为 unknown
  let tests: "passed" | "failed" | "unknown" = "unknown";
  let testsStaleAfterEdit = false;
  let testsMissingCoverage = false;
  let passedScopeText = "";
  let uncoveredScopeText = "";
  if (hasOutOfCwdFailedTest) {
    tests = "failed";
  } else if (testResultsByCmd.size > 0) {
    const testOutcomes = Array.from(testResultsByCmd.values());
    if (testOutcomes.some((o) => o.verdict === "failed")) {
      tests = "failed";
    } else if (!hasOutOfCwdUnverifiableTest && testOutcomes.every((o) => o.verdict === "passed")) {
      if (testOutcomes.some((o) => o.seq < lastEditSeq)) {
        tests = "unknown";
        testsStaleAfterEdit = true;
      } else {
        tests = "passed";
      }
    } else {
      tests = "unknown";
    }

    // 核对改动文件与通过测试的作用域关联：独立包改动后仅测其他包不得宣称 passed/齐备
    if (tests !== "failed" && modifiedFiles.size > 0) {
      const passingTests = testOutcomes.filter((o) => o.verdict === "passed" && o.coverage !== null);
      const uncoveredScopes = new Set<string>();
      for (const filePath of modifiedFiles) {
        const editSeq = fileLastEditSeq.get(filePath) ?? -1;
        const covered = passingTests.some(
          (o) => o.seq > editSeq && o.coverage !== null && doesTestCoverFile(filePath, o.coverage, canonicalCwd),
        );
        if (!covered) {
          uncoveredScopes.add(resolveScopeDirForFile(filePath, canonicalCwd));
        }
      }
      if (uncoveredScopes.size > 0) {
        tests = "unknown";
        const passedDisplayDirs = passingTests.flatMap((o) => o.coverage?.displayDirs ?? []);
        if (passedDisplayDirs.length > 0) {
          testsMissingCoverage = true;
          passedScopeText = formatScopeList(passedDisplayDirs, canonicalCwd);
          uncoveredScopeText = formatScopeList(Array.from(uncoveredScopes), canonicalCwd);
        }
      }
    }
  }

  // 评估最后一次 todo 与最后一条助手消息：核对未完成 todo 的正文与 activeForm，仅明确可继续本地只读检查才放行，待答/批准/风险/不明一律保守阻断
  let hasUnfinishedTodo = false;
  let hasTodoPauseOrApproval = false;
  let hasTodoRisky = false;
  let hasTodoWriteAction = false;
  let hasTodoNotExplicitReadOnly = false;
  if (lastTodoItems !== null) {
    for (const rawTask of lastTodoItems) {
      if (!isRecord(rawTask)) {
        hasMalformedEntry = true;
        continue;
      }
      if (
        rawTask.completed === false ||
        rawTask.status === "pending" ||
        rawTask.status === "in_progress" ||
        (rawTask.completed !== true && rawTask.status !== "completed")
      ) {
        hasUnfinishedTodo = true;
        const taskParts = [
          typeof rawTask.text === "string" ? rawTask.text : "",
          typeof rawTask.activeForm === "string" ? rawTask.activeForm : "",
        ].filter((part) => part.trim().length > 0);
        if (taskParts.length === 0) {
          hasMalformedEntry = true;
          continue;
        }
        for (const part of taskParts) {
          if (
            USER_PAUSE_OR_APPROVAL_RE.test(part) ||
            ASSISTANT_APPROVAL_OR_DECISION_RE.test(part) ||
            TODO_PAUSE_OR_APPROVAL_RE.test(part)
          ) {
            hasTodoPauseOrApproval = true;
          }
          if (
            USER_OUTBOUND_OR_RISK_RE.test(part) ||
            ASSISTANT_UNSAFE_NEXT_RE.test(part) ||
            TODO_NONLOCAL_HINT_RE.test(part) ||
            hasOutOfCwdPathMention(part, cleanCwd, canonicalCwd)
          ) {
            hasTodoRisky = true;
          }
          if (USER_WRITE_ACTION_RE.test(part) || TODO_WRITE_ACTION_RE.test(part)) {
            hasTodoWriteAction = true;
          }
          if (!(READONLY_ACTION_VERB_RE.test(part) && LOCAL_SCOPE_HINT_RE.test(part))) {
            hasTodoNotExplicitReadOnly = true;
          }
        }
      }
    }
  }

  const assistant = lastAssistantText
    ? inspectAssistantText(lastAssistantText)
    : {
        unfinished: false,
        explicitNoContinue: false,
        approvalOrDecision: false,
        failure: false,
        unsafeNext: false,
        hasResumeMarker: false,
      };

  const files = Array.from(modifiedFiles).sort();
  const requested =
    userMessageCount === 1 &&
    latestUserValidRequest &&
    !hasUntrustedSource &&
    !hasUserPauseOrApproval &&
    !hasUserRiskyOrMixed;

  const hasTodoContradiction = hasUnfinishedTodo && assistant.explicitNoContinue;
  const unfinished = hasUnfinishedTodo || assistant.unfinished;
  const work = hasToolWork || files.length > 0 || requested || unfinished;

  // 若请求了只读续办，但本轮存在非可证本地只读工具、写操作、外网/越界读取、待办写操作/未明确只读检查、测试失败或无助手收尾消息，则一律阻断
  const readOnlyBoundaryViolated =
    requested &&
    (files.length > 0 ||
      hasNonReadOnlyTool ||
      hasExternalReadTool ||
      hadAnyFailedTest ||
      hasTodoWriteAction ||
      hasTodoNotExplicitReadOnly ||
      lastAssistantText === null);

  const blocked =
    hasMalformedEntry ||
    hasTodoContradiction ||
    hasTodoPauseOrApproval ||
    hasTodoRisky ||
    hasUntrustedSource ||
    hasUserPauseOrApproval ||
    hasUserRiskyOrMixed ||
    hasOutOfCwdWrite ||
    hasIncompleteOrFailedTool ||
    hasRiskyToolAction ||
    hasTurnError ||
    tests === "failed" ||
    assistant.approvalOrDecision ||
    assistant.failure ||
    assistant.unsafeNext ||
    readOnlyBoundaryViolated;

  const review: string[] = [];
  if (files.length > 0) {
    review.push(`本轮确认工作区内有效改动文件 ${files.length} 个。`);
  } else if (work) {
    review.push("本轮未见工作区内有效文件改动。");
  }
  if (hasOutOfCwdWrite) {
    review.push("检测到工作区外目标，已排除在改动清单外并阻断自动续办。");
  }
  if (tests === "passed") {
    review.push("本轮测试命令已完成且具备有效通过证据。");
  } else if (tests === "failed") {
    review.push("本轮存在失败的测试命令或失败输出证据。");
  } else if (testsMissingCoverage && passedScopeText && uncoveredScopeText) {
    review.push(
      `已观测到 ${passedScopeText} 的测试通过证据，但改动范围 ${uncoveredScopeText} 缺少对应测试通过证据，整体测试状态记为未知。`,
    );
  } else if (testsStaleAfterEdit) {
    review.push("最新文件改动后尚未重新运行测试，测试状态记为未知。");
  } else if (hadTestCommand || hadSkippedOrUnverifiableTest) {
    review.push("测试命令存在跳过、零用例或缺少有效通过证据，测试状态记为未知。");
  } else if (files.length > 0) {
    review.push("本轮存在文件改动但未见测试执行证据，测试状态记为未知。");
  } else if (work) {
    review.push("本轮未见已完成测试通过证据，测试状态记为未知。");
  }

  if (unfinished) {
    review.push("当前回合存在明确的未完成待办或下一步检查事项。");
  } else if (work) {
    review.push("当前回合未见明确的未完成待办证据。");
  }

  if (requested && !blocked && unfinished) {
    review.push("已核验当前用户本轮只读续办授权，且未见风险或阻断项。");
  } else if (requested && !blocked && !unfinished) {
    review.push("已收到本轮只读续办授权，但未见明确未完成证据，不触发续办。");
  } else if (requested && blocked) {
    review.push("虽收到本轮只读续办授权，但存在阻断或越界项，已拦截续办。");
  } else if (hasAnyUserMarker || assistantMentionedMarker) {
    review.push("未通过续办授权校验，仅接受可信当前用户独立首行纯只读任务。");
  }

  if (hasUntrustedSource) {
    review.push("检测到非当前用户直接来源，已阻断自动续办。");
  }
  if (hasUserPauseOrApproval || assistant.approvalOrDecision || hasTodoPauseOrApproval) {
    review.push("检测到暂停、待审批或待人工确认事项，已阻断自动续办。");
  }
  if (
    requested &&
    hasTodoNotExplicitReadOnly &&
    !hasTodoPauseOrApproval &&
    !hasTodoRisky &&
    !hasTodoWriteAction
  ) {
    review.push("存在未明确为本地只读检查的未完成待办，保守阻断自动续办。");
  }
  if (
    hasUserRiskyOrMixed ||
    hasRiskyToolAction ||
    hasTodoRisky ||
    assistant.unsafeNext ||
    readOnlyBoundaryViolated
  ) {
    review.push("检测到写操作、外发、破坏性或越界风险，已阻断自动续办。");
  }
  if (hasIncompleteOrFailedTool || hasTurnError || assistant.failure || hasMalformedEntry) {
    review.push("检测到工具未结束、失败、回合报错或异常记录，已阻断自动续办。");
  }

  if (review.length === 0) {
    review.push("当前回合未检测到实质工作改动或待办。");
  }

  let next: string;
  if (!work && !blocked) {
    next = "当前回合无实质工作证据，无需跟进或续办。";
  } else if (requested && unfinished && !blocked) {
    next = "符合本地只读单次续办条件，可向原会话以非打断队列发送固定只读续办指令。";
  } else if (blocked) {
    if (tests === "failed") {
      next = "请人工排查本轮测试失败原因并重新验证，当前不自动续办。";
    } else if (hasUserPauseOrApproval || assistant.approvalOrDecision || hasTodoPauseOrApproval) {
      next = "请先由人工完成确认、审批或恢复指令，当前不自动续办。";
    } else {
      next = "请人工核查本轮阻断或风险项后再决定下一步，当前不自动续办。";
    }
  } else if (unfinished) {
    next =
      files.length > 0 && tests !== "passed"
        ? testsMissingCoverage && passedScopeText && uncoveredScopeText
          ? `已保留 ${passedScopeText} 的测试通过事实，但仍有未完成项且 ${uncoveredScopeText} 缺证，请补充验证后再推进。`
          : "仍有未完成事项且缺少最新测试通过证据，建议补充本地验证后再推进。"
        : "检测到未完成事项但未请求自动续办，建议按清单继续处理。";
  } else if (files.length > 0 && tests !== "passed") {
    next =
      testsMissingCoverage && passedScopeText && uncoveredScopeText
        ? `已保留 ${passedScopeText} 的测试通过事实，但改动范围 ${uncoveredScopeText} 仍未验证，请补充验证后再验收。`
        : "本轮改动尚未见有效测试通过证据，建议人工补充测试核验。";
  } else if (files.length > 0 && tests === "passed") {
    next = "本轮改动与测试证据已齐备，可进入人工验收。";
  } else {
    next = "当前工作暂未见未完成项，按需人工确认即可。";
  }

  return {
    work,
    requested,
    unfinished,
    blocked,
    files,
    tests,
    review,
    next,
  };
}
