/**
 * MRW-001 真实浏览器 E2E 模块化验收套件（TC-MRW001-13..21, 23 与 U4 隔离硬门槛）。
 * 原因：按 04-test-plan.md 将 MRW-001 新增夹具、U4 进程环境/真实 ~/.paseo 零污染取证及全部 E2E 用例模块化，避免主脚本过度膨胀。
 * 业务背景：覆盖新建工作区向导极简化改造、三处复用现场新增本地项目、全量可搜索分支选择器、单仓三模式持久记忆、折叠冲突外露与隔离清理。
 * 影响范围：仅被 tests/e2e/paseo-multi-repo.e2e.mjs 在隔离/MRW-001 模式下导入执行，不触碰任何业务源码与宿主真实 ~/.paseo。
 */

import assert from "node:assert/strict"; // 引入严格断言库，确保每条用例条件可判定且精准报错
import crypto from "node:crypto"; // 引入哈希模块，用于对真实 ~/.paseo 持久化文件计算只读 SHA-256 摘要
import fs from "node:fs"; // 引入文件系统模块，用于夹具构造、只读取证与磁盘 Git 校验
import os from "node:os"; // 引入系统模块，用于解析真实用户主目录以实现 U4 只读对照与 ~/ 相对路径构造
import path from "node:path"; // 引入路径模块，用于规范化路径与相对路径换算
import { DaemonClient } from "@getpaseo/client/internal/daemon-client"; // 引入真实 Paseo DaemonClient，用于通过插件 RPC 核验清单与执行 detach_repo

/** MRW-001 真实浏览器 E2E 必测用例编号列表（与 04-test-plan.md §3 对齐）。 */
export const MRW001_CASE_IDS = [ // 导出全部 MRW-001 E2E 用例 ID 供主脚本初始化报告槽位
  "TC-MRW001-13", // 四入口可达性、搜索、手选形态推导与单/双仓模板及 URL 参数兼容
  "TC-MRW001-14", // 单仓新 Worktree 两步创建、默认折叠高级区、零 alias 与单一目标分支框
  "TC-MRW001-15", // 中文标题自动命名、仅聚合目录撞名自动重试与折叠冲突外露一键避冲突
  "TC-MRW001-16", // 单仓直接打开本地目录复用、零新增 worktree 与跨刷新模式持久记忆
  "TC-MRW001-17", // 单/多仓可搜索基准分支真实起点与检出本地/远端/禁用占用分支
  "TC-MRW001-18", // 向导现场新增本地项目（浏览、过滤、子目录切根）后立即创建工作区
  "TC-MRW001-19", // 非法路径（非 Git/缺失/文件）阻断与 ~/ 已注册项目幂等复用
  "TC-MRW001-20", // 追加仓库弹窗与仓库组设置复用 AddProjectModal 现场新增及去重
  "TC-MRW001-21", // 既有多仓生命周期（同名双仓别名互异、保存模板、追加后移除、干净归档与未推送拦截）
  "TC-MRW001-23", // U4 daemon 隔离硬门槛、唯一落点、真实 ~/.paseo 零污染与清理复核
]; // 结束用例编号列表导出

/** U4 真实 ~/.paseo 只读监控的核心配置与项目/工作区持久化文件相对路径清单（严禁读取或落盘敏感原文）。 */
const REAL_HOME_TRACKED_FILES = [ // 定义需要只读计算 SHA-256 摘要的关键持久化文件清单
  "config.json", // Paseo Daemon 主配置（只记哈希/大小，绝不输出密码或凭据原文）
  path.join("projects", "projects.json"), // Paseo 0.18.1 项目注册持久化清单
  path.join("projects", "workspaces.json"), // Paseo 0.18.1 工作区持久化清单
  path.join("projects", "workspace-labels.json"), // Paseo 0.18.1 工作区标签持久化文件
  "projects.json", // 兼容旧版或扁平结构项目清单路径
  "workspaces.json", // 兼容旧版或扁平结构工作区清单路径
  path.join("plugin-settings", "paseo-multi-repo", "settings.json"), // paseo-multi-repo 插件主机级模板与目录配置
]; // 结束受监控文件清单

/** 严格匹配自动生成目录名格式的正则（CONTRACT-MRW001-04：ws-MMDD-<4位小写字母数字>）。 */
const AUTO_SLUG_REGEX = /^ws-\d{4}-[a-z0-9]{4}$/; // 用于校验自动 slug 绝不退化为时间戳或非法字符
/** 严格匹配默认自动分支名格式的正则（feat/ws-MMDD-<4位小写字母数字>）。 */
const AUTO_BRANCH_REGEX = /^feat\/ws-\d{4}-[a-z0-9]{4}$/; // 用于校验自动目标分支命名契约

/**
 * 容错计算文件 SHA-256 摘要（只读且仅返回元数据，绝不泄露文件内容）。
 * 原因：U4 需对比运行前后真实 ~/.paseo 配置与项目持久化文件是否被测试意外写入。
 * 业务背景：04-test-plan.md §2.1 禁止输出真实 config.json 密码或凭据，仅允许保存哈希与元信息。
 * 影响范围：captureRealHomeSnapshot 与 verifyRealHomeUnpolluted。
 */
function digestFileReadOnly(filePath) { // 定义单文件只读摘要函数
  if (!fs.existsSync(filePath)) { // 文件不存在时记录缺失态
    return { exists: false, size: null, mtimeMs: null, sha256: null }; // 返回不存在元数据
  } // 结束不存在分支
  const stat = fs.statSync(filePath); // 读取文件大小与修改时间
  if (!stat.isFile()) { // 非普通文件（如意外目录）不尝试读流
    return { exists: true, isFile: false, size: stat.size, mtimeMs: stat.mtimeMs, sha256: null }; // 返回非文件标记
  } // 结束类型判断
  const buf = fs.readFileSync(filePath); // 只读加载字节内容用于哈希
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex"); // 计算不可逆 SHA-256 摘要
  return { exists: true, isFile: true, size: stat.size, mtimeMs: stat.mtimeMs, sha256 }; // 返回脱敏摘要
} // 结束单文件摘要函数

/**
 * TC-MRW001-18/23：纯本地只读解析 Paseo `workspaces.json` 或 `projects.json` 的脱敏实体索引（仅保留 ID、projectId 与条目哈希，绝不落盘原文）。
 * 原因：并发活跃宿主会话会持续刷新既有工作区的活跃时间戳，需基于条目级 ID 与摘要识别是否为良性宿主刷新，绝不放水任何测试污染。
 * 影响范围：`captureRealHomeSnapshot` 与 `verifyRealHomeUnpolluted`。
 */
function readJsonEntityIndexReadOnly(filePath, kind) { // 定义只读实体索引采集函数
  if (!fs.existsSync(filePath)) { // 文件不存在时返回空索引
    return { exists: false, parsedOk: true, ids: [], entryDigests: {}, rawEntriesById: {} }; // 返回空结构
  } // 结束不存在分支
  try { // 解析 JSON 兼容数组、包裹对象与映射对象三种持久化形态
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")); // 只读解析文件
    const rawList = Array.isArray(parsed)
      ? parsed // 直接数组形态
      : kind === "workspaces" && Array.isArray(parsed?.workspaces)
        ? parsed.workspaces // { workspaces: [...] } 包裹形态
        : kind === "projects" && Array.isArray(parsed?.projects)
          ? parsed.projects // { projects: [...] } 包裹形态
          : parsed && typeof parsed === "object"
            ? Object.entries(parsed) // 按 ID 索引的对象映射形态
                .map(([key, val]) => (val && typeof val === "object" ? { __mapKey: key, ...val } : null))
                .filter(Boolean)
            : null; // 非法顶层形态标记解析失败
    if (!Array.isArray(rawList)) { // 无法识别结构时保守标记 parsedOk=false
      return { exists: true, parsedOk: false, ids: [], entryDigests: {}, rawEntriesById: {} }; // 保守失败
    } // 结束结构守卫
    const entryDigests = {}; // 仅存放脱敏条目哈希与归属 projectId（可安全写入报告）
    const rawEntriesById = {}; // 仅在内存供当次校验扫描测试标识，绝不写入快照或报告
    for (const item of rawList) { // 遍历全部条目提取 ID 与条目摘要
      if (!item || typeof item !== "object") continue; // 忽略无效条目
      const id = String(
        kind === "workspaces"
          ? item.workspaceId || item.id || item.__mapKey || "" // 提取工作区 ID
          : item.projectId || item.id || item.__mapKey || "", // 提取项目 ID
      ).trim(); // 规范化实体 ID
      if (!id) continue; // 无 ID 条目跳过
      const serialized = JSON.stringify(item); // 仅在内存序列化计算哈希
      entryDigests[id] = { // 记录脱敏摘要用于跨时刻比对
        projectId: typeof item.projectId === "string" ? item.projectId : null, // 仅记录工作区归属 projectId
        sha256: crypto.createHash("sha256").update(serialized).digest("hex"), // 单条目不可逆哈希
      }; // 结束摘要记录
      rawEntriesById[id] = serialized; // 仅供内存级 token 匹配，绝不暴露出函数外落盘
    } // 结束条目遍历
    return { // 返回完整解析结果
      exists: true, // 文件存在
      parsedOk: true, // 解析成功
      ids: Object.keys(entryDigests).sort(), // 排序实体 ID 清单
      entryDigests, // 脱敏条目摘要表
      rawEntriesById, // 仅内存使用
    }; // 结束返回
  } catch { // JSON 解析异常（如并发半写）保守记为 parsedOk=false
    return { exists: true, parsedOk: false, ids: [], entryDigests: {}, rawEntriesById: {} }; // 保守回退
  } // 结束异常捕获
} // 结束只读实体索引采集函数

/**
 * 容错解析路径的物理 realpath（路径不存在时退回 path.resolve）。
 * 原因：macOS 下 /tmp 与 /private/tmp 为软链关系，比对进程 PASEO_HOME 与项目根路径必须统一 realpath。
 * 业务背景：避免 /tmp vs /private/tmp 导致的路径比对误报。
 * 影响范围：U4 环境路径比对、夹具登记与项目列表校验。
 */
function resolveRealPathSafe(targetPath) { // 定义容错 realpath 工具
  const abs = path.resolve(String(targetPath || "")); // 先做词法规范化
  try { // 优先尝试系统级 realpath 解析软链
    return fs.existsSync(abs) ? fs.realpathSync(abs) : abs; // 存在时返回物理路径
  } catch { // 权限或竞态异常时回退词法绝对路径
    return abs; // 返回兜底绝对路径
  } // 结束容错捕获
} // 结束 realpath 工具

/**
 * U4 步骤 1：在隔离测试启动前对真实 `~/.paseo` 采集纯本地只读摘要快照（绝不连真实 daemon、绝不改写任何文件）。
 * 原因：建立对照基线，用于在首次注册后与清理后证明真实 `~/.paseo` 零测试污染。
 * 业务背景：04-test-plan.md §2.1 第 1 条明确要求记录存在状态、配置/项目/工作区持久化文件摘要及 multi-workspaces 清单。
 * 影响范围：主脚本启动前、TC-MRW001-18 后及 finally 清理后的 U4 对照证据。
 */
export function captureRealHomeSnapshot(realHomeDir = path.join(os.homedir(), ".paseo")) { // 导出真实 ~/.paseo 只读快照函数
  const resolvedHome = path.resolve(realHomeDir); // 规范化真实 home 路径
  const exists = fs.existsSync(resolvedHome); // 记录真实 ~/.paseo 运行前是否存在
  const snapshot = { // 初始化结构化只读快照对象
    capturedAt: new Date().toISOString(), // 采集时间戳
    realHomePath: resolvedHome, // 逻辑路径
    realHomeRealPath: exists ? resolveRealPathSafe(resolvedHome) : null, // 物理 realpath（不存在时为 null）
    exists, // 目录存在标志（运行前不存在则运行后须仍不存在）
    trackedFiles: {}, // 受监控持久化文件 SHA-256 摘要映射
    multiWorkspacesExists: false, // multi-workspaces 目录存在标志
    multiWorkspacesEntries: [], // multi-workspaces 子条目排序清单
    workspaceIds: [], // TC-MRW001-18/23：基线既有宿主工作区 ID 集合（脱敏，仅用于区分宿主并发刷新）
    workspaceEntryDigests: {}, // TC-MRW001-18/23：各宿主工作区条目的不可逆哈希与归属 projectId
    workspacesParsedOk: true, // workspaces.json 是否只读解析成功
    projectIds: [], // TC-MRW001-18/23：基线既有宿主项目 ID 集合
    projectsParsedOk: true, // projects.json 是否只读解析成功
    error: null, // 若只读采集发生异常则记录错误信息
  }; // 结束快照初始化

  if (!exists) { // 真实 ~/.paseo 本身不存在时直接返回，绝不自动 mkdir 创建
    return snapshot; // 返回空基线快照
  } // 结束不存在短路

  try { // 逐项执行纯本地只读采集
    for (const rel of REAL_HOME_TRACKED_FILES) { // 遍历核心配置与持久化清单
      snapshot.trackedFiles[rel] = digestFileReadOnly(path.join(resolvedHome, rel)); // 记录每个文件的只读摘要
    } // 结束文件摘要遍历
    const wsIndex = readJsonEntityIndexReadOnly(path.join(resolvedHome, "projects", "workspaces.json"), "workspaces"); // 只读解析宿主既有 workspaces.json 实体索引
    snapshot.workspaceIds = wsIndex.ids; // 保存既有工作区 ID 列表
    snapshot.workspaceEntryDigests = wsIndex.entryDigests; // 保存各工作区脱敏摘要（不含原文）
    snapshot.workspacesParsedOk = wsIndex.parsedOk; // 记录解析状态
    const projIndex = readJsonEntityIndexReadOnly(path.join(resolvedHome, "projects", "projects.json"), "projects"); // 只读解析宿主既有 projects.json 实体索引
    snapshot.projectIds = projIndex.ids; // 保存既有项目 ID 列表
    snapshot.projectsParsedOk = projIndex.parsedOk; // 记录解析状态
    const multiWsDir = path.join(resolvedHome, "multi-workspaces"); // 构造真实 multi-workspaces 目录路径
    if (fs.existsSync(multiWsDir) && fs.statSync(multiWsDir).isDirectory()) { // 存在且为目录时读取子项名
      snapshot.multiWorkspacesExists = true; // 标记目录存在
      snapshot.multiWorkspacesEntries = fs.readdirSync(multiWsDir).sort(); // 排序记录目录清单便于精确 diff
    } // 结束 multi-workspaces 采集
  } catch (err) { // 采集受阻时记录错误供报告标示阻塞
    snapshot.error = String(err?.message || err).slice(0, 400); // 截断记录异常信息
  } // 结束异常捕获
  return snapshot; // 返回完成快照
} // 结束真实 ~/.paseo 快照函数

/**
 * 从 macOS `ps eww -p <pid> -o command=` 输出字符串中精确提取指定环境变量值（不返回其他敏感环境变量）。
 * 原因：U4 要求读取插件进程运行时的 PASEO_HOME 环境变量，且报告绝不能暴露凭据。
 * 业务背景：macOS 下 `ps eww` 将环境变量以 ` KEY=VALUE` 形式附加在命令行尾部。
 * 影响范围：assertPluginIsolatedHomeOrAbort 进程环境取证。
 */
function extractEnvVarFromPsEww(psEwwOutput, varName) { // 定义单个环境变量解析辅助函数
  const text = String(psEwwOutput || ""); // 规范化命令输出字符串
  const markerRegex = new RegExp(`(?:^|\\s)${varName}=`, "g"); // 匹配变量名边界避免误命中后缀同名变量
  let lastMatch = null; // 优先取环境区（通常位于输出后段）的最后一次精确匹配
  let m; // 正则游标
  while ((m = markerRegex.exec(text)) !== null) { // 扫描所有候选位置
    lastMatch = m; // 记录最靠后的匹配项
  } // 结束扫描
  if (!lastMatch) return null; // 未找到目标环境变量返回 null
  const valueStart = lastMatch.index + lastMatch[0].length; // 计算变量值起始偏移
  const rest = text.slice(valueStart); // 截取变量值起始后的剩余字符串
  // 在 macOS ps eww 输出中，下一项环境变量以空格+合法大写环境变量名+等号（或行尾换行）作为分界
  const nextVarMatch = rest.match(/\s+[A-Za-z_][A-Za-z0-9_]*=/); // 查找紧邻的下一环境变量起点
  const rawVal = nextVarMatch ? rest.slice(0, nextVarMatch.index) : rest; // 截出纯变量值
  return rawVal.replace(/[\r\n]+$/, "").trim(); // 去除尾部换行空白并返回
} // 结束环境变量解析辅助

/**
 * U4 步骤 2（首次触发任何注册前的硬门槛）：定位监听临时端口的 daemon PID 与其启动的 `paseo-multi-repo` 插件进程 PID，
 * 校验插件进程环境变量 `PASEO_HOME` 的 `realpath` 与 `TMP_PASEO_HOME` 严格相等；失败或不等立即抛错中止并走 `finally` 清理。
 * 原因：防止隔离 daemon 未正确向插件进程透传 PASEO_HOME，导致点击注册项目时错写用户真实 `~/.paseo`。
 * 业务背景：04-test-plan.md §2.1 第 2 条与 CR P1-01 明确规定本门禁为注册前硬拦截。
 * 影响范围：隔离模式启动后、任何 `paseo project create` 或 UI 注册前执行；不通过则中止全流程。
 */
export function assertPluginIsolatedHomeOrAbort({ // 导出 U4 注册前硬门槛校验函数
  tmpPaseoHome, // 本次隔离临时 TMP_PASEO_HOME 目录路径
  daemonPort, // 本次隔离临时 daemon 监听端口
  pluginRootDir, // 当前被测插件仓库目录（辅助筛选与溯源）
  execSafe, // 主脚本提供的安全无 shell 命令执行器
}) { // 函数主体开始
  const expectedHomeRealPath = resolveRealPathSafe(tmpPaseoHome); // 解析期望隔离目录物理路径
  const portNum = Number(daemonPort); // 转为数字端口供 lsof 精确查询
  const evidence = { // 构造脱敏取证结构（仅保留 PID、路径与布尔相等结论，绝不保留 env 全文）
    ok: false, // 初始未通过
    status: "BLOCKED", // 区分取证失败（BLOCKED）与路径错配（FAIL）
    daemonPort: portNum, // 监听端口
    daemonPid: null, // 临时 daemon 进程 PID
    daemonPidSource: null, // PID 获取来源（lsof / pidfile）
    pluginPids: [], // 定位到的插件进程 PID 列表
    pluginHomeRealPaths: [], // 各插件进程实际 PASEO_HOME realpath 列表
    expectedHomeRealPath, // 期望 TMP_PASEO_HOME realpath
    strictlyEqual: false, // 严格相等结论
    verifiedAt: new Date().toISOString(), // 取证时间戳
    reason: null, // 失败或阻塞原因
  }; // 结束取证结构初始化

  // 1) 通过 lsof 定位正在监听 127.0.0.1:<port> 的 daemon PID（并兼容读 daemon.pid / daemon.json 交叉印证）
  let daemonPid = null; // 存放监听临时端口的 daemon PID
  try { // 调用 lsof 精确查监听套接字 PID
    const lsofOut = execSafe("lsof", ["-nP", `-iTCP:${portNum}`, "-sTCP:LISTEN", "-Fp"]); // 仅输出 p<PID> 行避免格式漂移
    const pidMatch = lsofOut.match(/^p(\d+)$/m); // 解析首个监听进程 PID
    if (pidMatch) { // 命中监听进程
      daemonPid = Number(pidMatch[1]); // 转为整型 PID
      evidence.daemonPidSource = "lsof"; // 记录来源为 lsof
    } // 结束命中判断
  } catch { // lsof 不可用或暂未返回时继续尝试 pid 文件兜底
    // 容错：后续通过 TMP_PASEO_HOME/daemon.pid 与 daemon.json 兜底
  } // 结束 lsof 查询

  if (!daemonPid) { // 若 lsof 未取到则读取隔离目录内 daemon.pid / daemon.json
    for (const fileName of ["daemon.pid", "daemon.json"]) { // 遍历 Paseo 可能的 PID 记录文件
      const fp = path.join(tmpPaseoHome, fileName); // 拼接隔离目录内文件路径
      if (!fs.existsSync(fp)) continue; // 文件不存在则跳过
      try { // 解析 PID 数值
        const raw = fs.readFileSync(fp, "utf8").trim(); // 读取文件内容
        const parsedPid = fileName === "daemon.pid" ? Number(raw) : Number(JSON.parse(raw)?.pid); // 提取 PID
        if (Number.isInteger(parsedPid) && parsedPid > 0) { // 校验正整数 PID
          daemonPid = parsedPid; // 记录兜底 PID
          evidence.daemonPidSource = fileName; // 记录来源文件名
          break; // 成功定位即退出循环
        } // 结束正整数校验
      } catch { // 忽略解析异常继续尝试下一候选
        // ignore parse error
      } // 结束文件解析
    } // 结束 pid 文件遍历
  } // 结束兜底查找

  evidence.daemonPid = daemonPid; // 写入取证对象
  if (!daemonPid) { // 无法定位临时 daemon PID -> 标记 BLOCKED 并硬中止（严禁继续注册）
    evidence.status = "BLOCKED"; // 归类环境/取证阻塞
    evidence.reason = `U4 硬门槛失败：无法定位监听 127.0.0.1:${portNum} 的临时 daemon PID，已中止所有项目注册`; // 明确阻塞说明
    throw Object.assign(new Error(evidence.reason), { u4Status: "BLOCKED", u4Evidence: evidence }); // 抛出带 U4 标记异常触发 finally
  } // 结束 daemon PID 门禁

  // 2) 通过 `ps -eo pid=,ppid=,command=` 构建父子进程树，从 daemonPid 查找其启动的插件子进程（plugin-process.js / paseo-multi-repo）
  let psTable = ""; // 保存系统进程表输出
  try { // 读取进程父子关系与命令行
    psTable = execSafe("ps", ["-eo", "pid=,ppid=,command="]); // 仅列出 pid/ppid/command，避免多余列干扰
  } catch (err) { // ps 失败记 BLOCKED 并硬中止
    evidence.status = "BLOCKED"; // 归类取证阻塞
    evidence.reason = `U4 硬门槛失败：执行 ps 查询插件子进程失败（${String(err?.message || err).slice(0, 160)}）`; // 记录错误
    throw Object.assign(new Error(evidence.reason), { u4Status: "BLOCKED", u4Evidence: evidence }); // 硬中止
  } // 结束 ps 捕获

  const childrenByPpid = new Map(); // 父 PID -> 子进程节点数组映射
  const procByPid = new Map(); // PID -> 进程元信息映射
  for (const line of psTable.split(/\r?\n/)) { // 逐行解析 ps 输出
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/); // 解析 pid、ppid 与完整命令行
    if (!m) continue; // 跳过空行或畸形行
    const proc = { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }; // 构造进程节点
    procByPid.set(proc.pid, proc); // 写入 PID 索引
    if (!childrenByPpid.has(proc.ppid)) childrenByPpid.set(proc.ppid, []); // 初始化子列表
    childrenByPpid.get(proc.ppid).push(proc); // 追加子节点
  } // 结束进程表解析

  const descendants = []; // 保存 daemonPid 的全部后代进程
  const queue = [daemonPid]; // BFS 队列从 daemonPid 开始
  const visited = new Set([daemonPid]); // 防环访问集合
  while (queue.length > 0) { // 广度优先遍历全部后代进程
    const cur = queue.shift(); // 弹出当前父 PID
    for (const child of childrenByPpid.get(cur) || []) { // 遍历全部直接子进程
      if (visited.has(child.pid)) continue; // 已访问则跳过
      visited.add(child.pid); // 标记已访问
      descendants.push(child); // 收集后代进程
      queue.push(child.pid); // 入队继续向下搜索
    } // 结束子进程循环
  } // 结束 BFS 遍历

  // 隔离 daemon 配置仅启用了 paseo-multi-repo 单插件，因此其后代中的 plugin-process.js 即被测插件进程
  const realPluginRoot = pluginRootDir ? resolveRealPathSafe(pluginRootDir) : ""; // 解析插件物理目录供匹配
  const pluginCandidates = descendants.filter( // 筛选属于插件运行时的后代进程
    (p) =>
      p.command.includes("plugin-process") || // Paseo 0.18.1 标准插件子进程入口脚本
      p.command.includes("paseo-multi-repo") || // 兼容命令行直含插件 ID 的版本
      (realPluginRoot && p.command.includes(realPluginRoot)), // 兼容命令行直含插件目录路径的版本
  ); // 结束插件候选筛选

  if (pluginCandidates.length === 0) { // 未找到插件子进程 -> 取证失败立即中止
    evidence.status = "BLOCKED"; // 标记取证阻塞
    evidence.reason = `U4 硬门槛失败：在临时 daemon (pid=${daemonPid}) 的 ${descendants.length} 个后代进程中未定位到 paseo-multi-repo 插件进程，已中止注册`; // 记录详细原因
    throw Object.assign(new Error(evidence.reason), { u4Status: "BLOCKED", u4Evidence: evidence }); // 抛错走 finally
  } // 结束插件进程存在性门禁

  // 3) 逐个读取插件子进程运行环境中的 PASEO_HOME，以 realpath 与 TMP_PASEO_HOME 严格比对
  for (const proc of pluginCandidates) { // 遍历全部候选插件进程（避免任一漏网）
    let ewwOut = ""; // 存放单进程环境变量输出
    try { // 在 macOS 下通过 ps eww 读取目标进程环境变量（绝不打印或落盘原文）
      ewwOut = execSafe("ps", ["eww", "-p", String(proc.pid), "-o", "command="]); // 仅针对该插件 PID 采样
    } catch (err) { // 读取权限或进程瞬退记 BLOCKED 并硬中止
      evidence.status = "BLOCKED"; // 标记取证阻塞
      evidence.reason = `U4 硬门槛失败：读取插件进程 pid=${proc.pid} 环境变量失败（${String(err?.message || err).slice(0, 160)}）`; // 记录阻塞说明
      throw Object.assign(new Error(evidence.reason), { u4Status: "BLOCKED", u4Evidence: evidence }); // 硬中止
    } // 结束 ps eww 捕获

    const rawHome = extractEnvVarFromPsEww(ewwOut, "PASEO_HOME"); // 仅提取 PASEO_HOME 单项变量
    evidence.pluginPids.push(proc.pid); // 记录已检插件 PID
    if (!rawHome) { // 插件进程缺少 PASEO_HOME -> 违背 U4 与 P1-01，判 FAIL 硬中止
      evidence.status = "FAIL"; // 明确判失败
      evidence.pluginHomeRealPaths.push(null); // 记空值
      evidence.reason = `U4 硬门槛失败：插件进程 pid=${proc.pid} 缺失 PASEO_HOME 环境变量，严禁继续注册`; // 明确失败原因
      throw Object.assign(new Error(evidence.reason), { u4Status: "FAIL", u4Evidence: evidence }); // 硬中止
    } // 结束缺失 PASEO_HOME 拦截

    const actualRealHome = resolveRealPathSafe(rawHome); // 解析插件实际 PASEO_HOME 物理路径
    evidence.pluginHomeRealPaths.push(actualRealHome); // 仅记录 realpath
    if (actualRealHome !== expectedHomeRealPath) { // 物理路径不严格相等 -> 高危错写风险，判 FAIL 立即中止
      evidence.status = "FAIL"; // 明确判失败
      evidence.strictlyEqual = false; // 标记不等
      evidence.reason = `U4 硬门槛失败：插件进程 pid=${proc.pid} PASEO_HOME=${actualRealHome} !== 期望 TMP_PASEO_HOME=${expectedHomeRealPath}，已中止注册`; // 记录精确差异
      throw Object.assign(new Error(evidence.reason), { u4Status: "FAIL", u4Evidence: evidence }); // 硬中止
    } // 结束路径比对拦截
  } // 结束全部插件进程核查

  evidence.ok = true; // 全部插件进程 PASEO_HOME 严格命中临时隔离目录
  evidence.status = "PASS"; // 标记硬门槛通过
  evidence.strictlyEqual = true; // 标记严格相等
  return evidence; // 返回脱敏取证记录（仅 PID、路径与相等结论）
} // 结束 U4 硬门槛函数

/**
 * U4 步骤 3a：通过显式 `paseo --home <TMP_PASEO_HOME> project ls --json` 验证目标项目唯一落点在隔离临时实例。
 * 原因：确认浏览器注册的项目确实写入临时 daemon，且同一仓根路径仅注册一次无重复条目。
 * 业务背景：04-test-plan.md §2.1 第 3 条与 TC-MRW001-18/23 验收要求。
 * 影响范围：TC-MRW001-18 与 TC-MRW001-23 唯一落点断言。
 */
export function verifyProjectOnlyInTmpHome({ // 导出临时实例项目落点核对函数
  tmpPaseoHome, // 临时隔离 home 目录
  expectedProjectId, // 期望项目 ID（可选，存在时强校验一致）
  expectedRootRealPath, // 期望 Git 仓根物理路径
  execSafe, // 安全命令执行器
  realTmpDir, // 固定安全工作目录
}) { // 函数主体开始
  const raw = execSafe("paseo", ["--home", tmpPaseoHome, "project", "ls", "--json"], { cwd: realTmpDir }); // 显式指定 --home 查询临时实例项目列表
  const projects = JSON.parse(raw); // 解析项目清单 JSON
  assert.ok(Array.isArray(projects), "paseo project ls --json 必须返回数组"); // 断言结构合法
  const normalizedTarget = resolveRealPathSafe(expectedRootRealPath); // 规范化期望物理路径
  const matched = projects.filter((p) => { // 筛选根路径匹配的项目记录
    const candidatePath = p?.path || p?.rootPath || p?.directory || ""; // 兼容不同字段命名
    return candidatePath && resolveRealPathSafe(candidatePath) === normalizedTarget; // 按 realpath 严格比对
  }); // 结束筛选
  assert.equal(matched.length, 1, `临时实例中仓根 ${normalizedTarget} 应恰好注册 1 次，实际 ${matched.length} 次`); // 校验唯一性
  const project = matched[0]; // 取出唯一命中项目
  const actualId = project.projectId || project.id; // 读取项目 ID
  assert.ok(actualId, "临时实例注册项目必须包含非空 projectId"); // 校验 ID 非空
  if (expectedProjectId) { // 调用方已拿到期望 ID 时校验完全一致
    assert.equal(actualId, expectedProjectId, `临时实例 projectId 不一致：${actualId} !== ${expectedProjectId}`); // 强一致校验
  } // 结束 ID 一致校验
  return { // 返回结构化核验证据
    projectId: actualId, // 唯一项目 ID
    rootRealPath: normalizedTarget, // 唯一物理根路径
    matchCount: matched.length, // 命中计数（必为 1）
    totalProjectsInTmpHome: projects.length, // 临时实例当前项目总数
  }; // 结束返回
} // 结束临时实例唯一落点核对函数

/**
 * U4 步骤 3b：在注册后或清理后复核真实 `~/.paseo` 零测试污染（纯本地只读对照）。
 * 原因：证明浏览器端注册与多仓操作绝未向用户真实 `~/.paseo` 写入任何配置、项目、工作区或目录。
 * 业务背景：04-test-plan.md §2.1 第 3–4 条：错写判 FAIL，宿主并发写入导致无法归因判 BLOCKED，未变且零泄露判 PASS。
 * 影响范围：TC-MRW001-23 注册后复核（postRegister）与清理后复核（postCleanup）。
 */
export function verifyRealHomeUnpolluted({ // 导出真实 ~/.paseo 零污染复核函数
  beforeSnapshot, // 启动前采集的只读基线快照
  realHomeDir = path.join(os.homedir(), ".paseo"), // 真实 ~/.paseo 目录
  uniqueTokens = [], // 本次运行唯一标识集合（RUN_ID、Project ID、临时目录路径等）
  phaseLabel = "postCleanup", // 复核阶段标识（postRegister / postCleanup）
}) { // 函数主体开始
  const afterSnapshot = captureRealHomeSnapshot(realHomeDir); // 重新采集只读快照
  const normalizedTokens = uniqueTokens.filter((t) => typeof t === "string" && t.trim().length >= 4); // 过滤掉空串或过短误报 token
  const result = { // 构造复核结论对象
    phaseLabel, // 当前复核阶段
    status: "PASS", // 初始通过，按发现项降级为 BLOCKED 或 FAIL
    unchanged: true, // 快照摘要是否完全未变
    changedFiles: [], // 发生摘要变化的文件相对路径列表
    multiWorkspacesDiff: { added: [], removed: [] }, // multi-workspaces 条目增删差异
    leakedTokens: [], // 是否在真实持久化文件/目录名中检测到本次唯一测试标识
    beforeExists: beforeSnapshot.exists, // 运行前是否存在
    afterExists: afterSnapshot.exists, // 复核时是否存在
    benignHostWorkspaceRefresh: false, // TC-MRW001-18/23：是否确认仅为并发宿主工作区良性刷新（供 QA 审计留痕）
    hostWorkspaceChangeSummary: null, // TC-MRW001-18/23：仅 projects/workspaces.json 变更时的条目级脱敏变更摘要
    reason: null, // 异常或阻塞原因
  }; // 结束初始化

  if (beforeSnapshot.error || afterSnapshot.error) { // 任一阶段只读采集报错均记 BLOCKED
    result.status = "BLOCKED"; // 证据缺失按 §2.1 记阻塞
    result.unchanged = false; // 无法断言未变
    result.reason = `真实 ~/.paseo 只读取证异常：before=${beforeSnapshot.error || "ok"}, after=${afterSnapshot.error || "ok"}`; // 说明原因
    return result; // 返回阻塞结论
  } // 结束采集异常判断

  if (!beforeSnapshot.exists) { // 运行前真实 ~/.paseo 不存在时，运行后必须仍不存在
    if (afterSnapshot.exists) { // 意外新建了真实 ~/.paseo 明确判 FAIL
      result.status = "FAIL"; // 判定错写失败
      result.unchanged = false; // 状态已变
      result.reason = "运行前真实 ~/.paseo 不存在，但复核时已被创建"; // 记录失败原因
    } // 结束新建检查
    return result; // 返回结论
  } // 结束运行前不存在分支

  // 1) 比对全部受监控持久化文件的存在态与 SHA-256 摘要
  for (const rel of REAL_HOME_TRACKED_FILES) { // 遍历受监控文件
    const beforeFile = beforeSnapshot.trackedFiles[rel]; // 取前快照
    const afterFile = afterSnapshot.trackedFiles[rel]; // 取后快照
    if (
      Boolean(beforeFile?.exists) !== Boolean(afterFile?.exists) || // 存在性变化
      beforeFile?.sha256 !== afterFile?.sha256 || // 内容哈希变化
      beforeFile?.size !== afterFile?.size // 文件大小变化
    ) { // 检测到文件摘要变动
      result.changedFiles.push(rel); // 记录变动文件
      result.unchanged = false; // 标记快照有变动
    } // 结束变动判定
  } // 结束文件摘要比对

  // 2) 比对 multi-workspaces 目录条目清单
  const beforeEntries = new Set(beforeSnapshot.multiWorkspacesEntries || []); // 前条目集合
  const afterEntries = new Set(afterSnapshot.multiWorkspacesEntries || []); // 后条目集合
  for (const entry of afterEntries) { // 查找新增目录/文件
    if (!beforeEntries.has(entry)) result.multiWorkspacesDiff.added.push(entry); // 记录新增项
  } // 结束新增检测
  for (const entry of beforeEntries) { // 查找移除目录/文件
    if (!afterEntries.has(entry)) result.multiWorkspacesDiff.removed.push(entry); // 记录移除项
  } // 结束移除检测
  if (result.multiWorkspacesDiff.added.length > 0 || result.multiWorkspacesDiff.removed.length > 0) { // 目录清单有变化
    result.unchanged = false; // 标记快照有变动
  } // 结束目录比对

  // 3) 对持久化文件与 multi-workspaces 条目名执行只读唯一标识泄露扫描（仅输出是否命中测试 token，绝不泄露真实配置原文）
  const leakedSet = new Set(); // 去重收集命中的测试标识
  for (const token of normalizedTokens) { // 先检查 multi-workspaces 目录名是否含本次测试标识
    for (const entry of afterSnapshot.multiWorkspacesEntries || []) { // 遍历目录名
      if (entry.includes(token)) leakedSet.add(`multi-workspaces:${token}`); // 命中则记泄露
    } // 结束目录名检查
  } // 结束目录 token 检查
  const scanFiles = [ // 仅在项目/工作区/插件配置等持久化 JSON 文件中做只读 token 存在检测
    path.join("projects", "projects.json"), // 项目清单
    path.join("projects", "workspaces.json"), // 工作区清单
    "projects.json", // 兼容项目清单
    "workspaces.json", // 兼容工作区清单
    path.join("plugin-settings", "paseo-multi-repo", "settings.json"), // 插件设置
    "config.json", // 主配置
  ]; // 结束扫描清单
  for (const rel of scanFiles) { // 逐个只读检查是否意外写入了本次测试唯一标识
    const full = path.join(afterSnapshot.realHomePath, rel); // 拼接完整路径
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue; // 不存在跳过
    try { // 内存只读文本搜索，绝不输出文件内容
      const content = fs.readFileSync(full, "utf8"); // 仅在内存检视
      for (const token of normalizedTokens) { // 检查每个唯一标识
        if (content.includes(token)) leakedSet.add(`${rel}:${token}`); // 命中即确认错写污染
      } // 结束标识循环
    } catch { // 忽略单文件只读失败（如临时锁）
      // ignore
    } // 结束捕获
  } // 结束文件扫描
  result.leakedTokens = Array.from(leakedSet); // 转为数组落盘

  // 4) TC-MRW001-18/23：严格区分真实测试污染（FAIL）、并发宿主工作区良性刷新（PASS + 审计留痕）与无法归因变更（BLOCKED）
  const wsJsonRel = path.join("projects", "workspaces.json"); // 宿主工作区持久化相对路径
  const strictForbiddenChangedFiles = result.changedFiles.filter( // config.json、projects.json 与插件设置文件严禁任何变更
    (rel) =>
      rel === "config.json" || // 主配置变化严格判 FAIL
      rel === path.join("projects", "projects.json") || // 项目注册清单变化严格判 FAIL
      rel === "projects.json" || // 扁平项目清单变化严格判 FAIL
      rel === path.join("plugin-settings", "paseo-multi-repo", "settings.json"), // 插件配置变化严格判 FAIL
  ); // 结束严格禁止变更文件筛选

  if (result.leakedTokens.length > 0) { // 真实 ~/.paseo 出现本次测试唯一标识 -> 确认错写，判 FAIL
    result.status = "FAIL"; // 明确失败
    result.reason = `真实 ~/.paseo 检测到本次测试污染标识：${result.leakedTokens.join(", ")}`; // 列出泄露项
  } else if (result.multiWorkspacesDiff.added.length > 0 || result.multiWorkspacesDiff.removed.length > 0) { // multi-workspaces 有任何增删严格判 FAIL
    result.status = "FAIL"; // 明确失败
    result.reason = `真实 ~/.paseo/multi-workspaces 发生增删：added=${result.multiWorkspacesDiff.added.join(",") || "none"}, removed=${result.multiWorkspacesDiff.removed.join(",") || "none"}`; // 记录差异
  } else if (strictForbiddenChangedFiles.length > 0) { // config.json / projects.json / settings.json 发生变更严格判 FAIL
    result.status = "FAIL"; // 明确失败
    result.reason = `真实 ~/.paseo 核心配置或项目清单发生变更：changedFiles=${strictForbiddenChangedFiles.join(",")}`; // 记录失败文件
  } else if (!result.unchanged) { // 核查是否仅 projects/workspaces.json 发生宿主并发良性刷新
    const onlyHostWorkspacesJsonChanged =
      result.changedFiles.length === 1 && result.changedFiles[0] === wsJsonRel; // 仅 projects/workspaces.json 单个文件变化
    if (onlyHostWorkspacesJsonChanged && beforeSnapshot.workspacesParsedOk && afterSnapshot.workspacesParsedOk) { // 逐条比对 workspaces.json 确认零测试污染
      const afterWsIndex = readJsonEntityIndexReadOnly(path.join(afterSnapshot.realHomePath, wsJsonRel), "workspaces"); // 内存只读解析最新 workspaces.json
      const beforeDigests = beforeSnapshot.workspaceEntryDigests || {}; // 读取基线各工作区摘要
      const beforeWsIds = new Set(beforeSnapshot.workspaceIds || Object.keys(beforeDigests)); // 基线既有工作区 ID 集
      const afterWsIds = new Set(afterWsIndex.ids); // 当前工作区 ID 集
      const addedIds = afterWsIndex.ids.filter((id) => !beforeWsIds.has(id)); // 新增的工作区 ID
      const removedIds = Array.from(beforeWsIds).filter((id) => !afterWsIds.has(id)); // 移除的工作区 ID
      const modifiedIds = afterWsIndex.ids.filter( // 既有工作区中内容哈希发生变化的条目
        (id) => beforeWsIds.has(id) && beforeDigests[id]?.sha256 !== afterWsIndex.entryDigests[id]?.sha256,
      ); // 结束变更条目筛选
      const suspiciousTestMatches = []; // 收集任何命中测试标识/路径/ID 的可疑条目
      for (const id of [...addedIds, ...modifiedIds]) { // 对全部新增或修改条目做内存级零污染复核
        const rawEntry = afterWsIndex.rawEntriesById[id] || ""; // 取条目内存文本（绝不落盘）
        for (const token of normalizedTokens) { // 逐一比对 RUN_ID / TMP_PASEO_HOME / tempReposDir / 测试 projectId / 测试 workspaceId
          if (id.includes(token) || rawEntry.includes(token)) { // 命中任意测试标识立即记为污染
            suspiciousTestMatches.push(`${id}:${token}`); // 记录污染证据
          } // 结束标识命中判断
        } // 结束标识循环
      } // 结束条目复核
      result.hostWorkspaceChangeSummary = { // 仅落盘脱敏条目 ID 级变更摘要供 QA 审计留痕
        addedIds, // 新增宿主工作区 ID（若存在）
        removedIds, // 移除宿主工作区 ID（若存在）
        modifiedIds, // 刷新时间戳的既有宿主工作区 ID
        existingOnly: addedIds.length === 0 && removedIds.length === 0, // 是否仅既有宿主工作区刷新
      }; // 结束审计摘要
      if (suspiciousTestMatches.length > 0) { // 新增或修改条目含任何测试标识 -> 严格判 FAIL
        result.status = "FAIL"; // 明确判污染失败
        result.reason = `真实 ~/.paseo/projects/workspaces.json 检测到测试相关变更条目：${suspiciousTestMatches.join(", ")}`; // 给出污染依据
      } else { // 仅 projects/workspaces.json 变化、零测试标识、config/projects/multi-workspaces 零变化 -> 确认为并发宿主良性刷新，判 PASS 并留痕
        result.status = "PASS"; // 通过零污染核验
        result.benignHostWorkspaceRefresh = true; // 显式标记良性宿主刷新供 QA 审计
        result.reason = `仅真实 ~/.paseo/projects/workspaces.json 发生并发宿主工作区刷新（modified=${modifiedIds.length}, added=${addedIds.length}, removed=${removedIds.length}），config.json/projects.json/multi-workspaces 零变化且测试标识零命中`; // 审计说明
      } // 结束良性刷新裁定
    } else { // 其他非预期文件变更或 JSON 无法安全解析 -> 保守记 BLOCKED，绝不盲目放行
      result.status = "BLOCKED"; // 无法归因的并发外部写入记阻塞
      result.reason = `对照窗口内真实 ~/.paseo 发生外部变更（未检出本次测试标识）：changedFiles=${result.changedFiles.join(",") || "none"}, addedWs=${result.multiWorkspacesDiff.added.join(",") || "none"}`; // 说明原因
    } // 结束非 workspaces.json 变更分支
  } // 结束状态裁定

  return result; // 返回复核结果
} // 结束真实 ~/.paseo 零污染复核函数

/**
 * 内部辅助：初始化单个带初始提交与本地 bare remote 的临时 Git 仓库。
 * 原因：DATA-MRW001-04/05 需要多个独立临时 Git 仓（未注册 3 仓 + 同名双仓）。
 * 业务背景：保证每个夹具仓拥有合法 Git 历史、本地身份与 origin/main，不依赖外部网络或用户全局 git config。
 * 影响范围：setupMrw001Fixtures。
 */
function initTempGitRepo({ dir, remoteDir, initialFile, initialContent, execSafe }) { // 定义临时 Git 仓初始化辅助
  execSafe("git", ["init", "--bare", remoteDir]); // 创建本地 bare remote 仓
  fs.mkdirSync(path.join(dir, path.dirname(initialFile)), { recursive: true }); // 创建初始文件父目录
  execSafe("git", ["init", "-b", "main"], { cwd: dir }); // 以 main 分支初始化仓库
  execSafe("git", ["config", "user.name", "Paseo E2E"], { cwd: dir }); // 配置仓库本地提交者姓名
  execSafe("git", ["config", "user.email", "paseo-e2e@example.com"], { cwd: dir }); // 配置仓库本地提交者邮箱
  fs.writeFileSync(path.join(dir, initialFile), initialContent, "utf8"); // 写入初始代码文件
  execSafe("git", ["add", "."], { cwd: dir }); // 暂存全部初始文件
  execSafe("git", ["commit", "-m", `chore: init ${path.basename(dir)}`], { cwd: dir }); // 生成初始提交
  execSafe("git", ["remote", "add", "origin", remoteDir], { cwd: dir }); // 关联本地 bare remote
  execSafe("git", ["push", "-u", "origin", "main"], { cwd: dir }); // 推送 main 至 origin 并建立跟踪
  execSafe("git", ["remote", "set-head", "origin", "main"], { cwd: dir }); // 显式写入 origin/HEAD 指向 main
  const mainSha = execSafe("git", ["rev-parse", "HEAD"], { cwd: dir }).trim(); // 读取 main 提交 SHA
  return { dir, realPath: resolveRealPathSafe(dir), remoteDir, mainSha }; // 返回规范夹具元数据
} // 结束单仓初始化辅助

/**
 * 内部辅助：在已有临时 Git 仓中创建一个带独立提交的分支并返回其精确 HEAD SHA。
 * 原因：TC-MRW001-17 需要通过比对新 worktree 的 HEAD SHA 验证基准分支和检出分支起点真实生效。
 * 业务背景：若分支与 main 指向同一提交则无法区分是否真正基于目标分支创建，必须写入区别性提交。
 * 影响范围：setupMrw001Fixtures 构造 single-svc / svc-a / svc-b 多分支夹具。
 */
function createDistinctBranchCommit({ repoDir, branchName, relFile, content, commitMsg, pushToOrigin, execSafe }) { // 定义差异提交分支创建辅助
  execSafe("git", ["checkout", "-b", branchName, "main"], { cwd: repoDir }); // 从 main 切出新分支
  const fullFile = path.join(repoDir, relFile); // 构造写入文件路径
  fs.mkdirSync(path.dirname(fullFile), { recursive: true }); // 确保目录存在
  fs.writeFileSync(fullFile, content, "utf8"); // 写入区别于 main 的内容
  execSafe("git", ["add", relFile], { cwd: repoDir }); // 暂存差异文件
  execSafe("git", ["commit", "-m", commitMsg], { cwd: repoDir }); // 提交独立历史节点
  const sha = execSafe("git", ["rev-parse", "HEAD"], { cwd: repoDir }).trim(); // 记录该分支精确提交哈希
  if (pushToOrigin) { // 按需推送至本地 bare origin
    execSafe("git", ["push", "-u", "origin", branchName], { cwd: repoDir }); // 推送分支至远端
  } // 结束推送分支
  execSafe("git", ["checkout", "main"], { cwd: repoDir }); // 切回 main 保持主仓默认状态整洁
  return sha; // 返回精确 SHA 供后续真实 Git 起点断言
} // 结束差异分支辅助

/**
 * 准备 MRW-001 所需的 DATA-MRW001-03..05 全量真实 Git / 文件系统 / 同名双仓夹具，并登记清理列表。
 * 原因：为 TC-MRW001-13..21, 23 提供多分支（>4）、仅远端分支、占用 worktree、未注册 3 仓+子目录、非法路径与同名双仓。
 * 业务背景：严格落实 04-test-plan.md §2 数据契约，所有夹具均建在 TEMP_REPO_ROOT 内并由主脚本 finally 强清理。
 * 影响范围：仅修改 TEMP_REPO_ROOT 下的临时测试目录与临时 isolated daemon 项目清单，零触碰宿主机文件。
 */
export function setupMrw001Fixtures({ // 导出 MRW-001 夹具构造函数
  tempRepoRoot, // 本次运行的 TEMP_REPO_ROOT 根目录
  runId, // 本次运行的唯一 RUN_ID
  baseRepos, // 主脚本 createTempGitRepos 创建的基础三仓（svc-a / svc-b / single-svc）
  paseoArgs, // 主脚本的 paseoArgs 构造器（隔离模式自动带 --home）
  execSafe, // 安全无 shell 命令执行器
  realTmpDir, // 固定安全工作目录
}) { // 函数主体开始
  const svcA = baseRepos.find((r) => r.alias === "svc-a"); // 定位 svc-a 基础仓
  const svcB = baseRepos.find((r) => r.alias === "svc-b"); // 定位 svc-b 基础仓
  const singleSvc = baseRepos.find((r) => r.alias === "single-svc"); // 定位 single-svc 基础仓
  assert.ok(svcA && svcB && singleSvc, "基础三仓 svc-a / svc-b / single-svc 必须已初始化"); // 校验前置基础仓完整

  const occupiedWorktrees = []; // 记录全部临时占用 worktree（供 finally 优先 git worktree remove）
  const registeredProjectIds = []; // 记录本函数额外注册到临时 daemon 的同名双仓 Project ID

  // 1) DATA-MRW001-05：增强 single-svc 多分支（>4 条）、仅远端分支与占用 worktree
  const singleMainSha = execSafe("git", ["rev-parse", "main"], { cwd: singleSvc.dir }).trim(); // 记录 single-svc main SHA
  const singleBaseCustomSha = createDistinctBranchCommit({ // 创建区别于 main 的基准分支 base/custom
    repoDir: singleSvc.dir, // 目标 single-svc 仓
    branchName: "base/custom", // 契约规定分支名
    relFile: "src/base-custom.ts", // 差异文件
    content: `export const baseCustom = '${runId}';\n`, // 差异内容
    commitMsg: "feat(single): distinct base/custom commit", // 差异提交说明
    pushToOrigin: true, // 推送到 origin 方便基准校验
    execSafe, // 执行器
  }); // 结束 base/custom 构造
  const singleLocalOnlySha = createDistinctBranchCommit({ // 创建仅本地分支 feat/local-only
    repoDir: singleSvc.dir, // 目标 single-svc 仓
    branchName: "feat/local-only", // 契约规定分支名
    relFile: "src/local-only.ts", // 差异文件
    content: `export const localOnly = '${runId}';\n`, // 差异内容
    commitMsg: "feat(single): local only branch", // 提交说明
    pushToOrigin: false, // 严格不推送至远端
    execSafe, // 执行器
  }); // 结束 feat/local-only 构造
  createDistinctBranchCommit({ // 创建将被临时 worktree 占用的分支 feat/occupied
    repoDir: singleSvc.dir, // 目标 single-svc 仓
    branchName: "feat/occupied", // 契约规定占用分支名
    relFile: "src/occupied.ts", // 差异文件
    content: `export const occupied = '${runId}';\n`, // 差异内容
    commitMsg: "feat(single): occupied branch", // 提交说明
    pushToOrigin: false, // 仅本地分支即可
    execSafe, // 执行器
  }); // 结束 feat/occupied 构造
  createDistinctBranchCommit({ // 创建额外本地分支 1（确保总可搜索分支数 > 4）
    repoDir: singleSvc.dir, // 目标仓
    branchName: "feat/extra-alpha", // 额外本地分支名
    relFile: "src/alpha.ts", // 文件
    content: "export const alpha = 1;\n", // 内容
    commitMsg: "chore(single): extra alpha", // 提交说明
    pushToOrigin: false, // 不推送
    execSafe, // 执行器
  }); // 结束额外分支 1
  createDistinctBranchCommit({ // 创建额外本地分支 2（确保总可搜索分支数 > 4）
    repoDir: singleSvc.dir, // 目标仓
    branchName: "feat/extra-beta", // 额外本地分支名
    relFile: "src/beta.ts", // 文件
    content: "export const beta = 2;\n", // 内容
    commitMsg: "chore(single): extra beta", // 提交说明
    pushToOrigin: false, // 不推送
    execSafe, // 执行器
  }); // 结束额外分支 2

  // 构造仅在 origin 存在的 feat/remote-only（本地无同名分支，更新 remote-tracking ref）
  const singleRemoteOnlySha = createDistinctBranchCommit({ // 先建本地提交并推至 origin
    repoDir: singleSvc.dir, // 目标仓
    branchName: "feat/remote-only", // 仅远端分支名
    relFile: "src/remote-only.ts", // 差异文件
    content: `export const remoteOnly = '${runId}';\n`, // 差异内容
    commitMsg: "feat(single): remote only branch", // 提交说明
    pushToOrigin: true, // 推送到 bare origin
    execSafe, // 执行器
  }); // 结束远端推送
  execSafe("git", ["branch", "-D", "feat/remote-only"], { cwd: singleSvc.dir }); // 删除本地同名分支，确保本地无 feat/remote-only
  execSafe("git", ["fetch", "origin"], { cwd: singleSvc.dir }); // 刷新 origin/feat/remote-only 远端跟踪引用
  const localRemoteOnlyCheck = execSafe("git", ["branch", "--list", "feat/remote-only"], { cwd: singleSvc.dir }).trim(); // 核查本地确实不存在
  assert.equal(localRemoteOnlyCheck, "", "feat/remote-only 本地必须不存在同名分支"); // 强制契约断言
  const remoteTrackCheck = execSafe("git", ["branch", "-r", "--list", "origin/feat/remote-only"], { cwd: singleSvc.dir }).trim(); // 核查远端跟踪引用存在
  assert.ok(remoteTrackCheck.includes("origin/feat/remote-only"), "origin/feat/remote-only 必须存在"); // 强制契约断言

  // 在 TEMP_REPO_ROOT 内建立临时 worktree 占用 single-svc 的 feat/occupied
  const singleOccupiedWt = path.join(tempRepoRoot, "occupied-wt-single"); // 构造临时占用 worktree 目录
  execSafe("git", ["worktree", "add", singleOccupiedWt, "feat/occupied"], { cwd: singleSvc.dir }); // 挂载占用 worktree
  occupiedWorktrees.push({ repoDir: singleSvc.dir, worktreePath: singleOccupiedWt }); // 登记清理

  // 2) DATA-MRW001-05：在 svc-a 与 svc-b 上分别准备区别于 main 的基准分支、额外分支及已占用分支
  const svcABaseCustomSha = createDistinctBranchCommit({ // svc-a 独立基准分支
    repoDir: svcA.dir, // svc-a 目录
    branchName: "base/svc-a-custom", // 独立基准分支名
    relFile: "src/svc-a-custom.ts", // 差异文件
    content: `export const svcACustom = '${runId}';\n`, // 差异内容
    commitMsg: "feat(svc-a): custom base branch", // 提交说明
    pushToOrigin: true, // 推送远端
    execSafe, // 执行器
  }); // 结束 svc-a 基准分支
  createDistinctBranchCommit({ // svc-a 占用目标分支
    repoDir: svcA.dir, // svc-a 目录
    branchName: "feat/occupied-a", // 占用分支名
    relFile: "src/occ-a.ts", // 文件
    content: "export const occA = true;\n", // 内容
    commitMsg: "feat(svc-a): occupied branch", // 说明
    pushToOrigin: false, // 仅本地
    execSafe, // 执行器
  }); // 结束 svc-a 占用分支
  const svcAOccupiedWt = path.join(tempRepoRoot, "occupied-wt-svca"); // svc-a 占用 worktree 目录
  execSafe("git", ["worktree", "add", svcAOccupiedWt, "feat/occupied-a"], { cwd: svcA.dir }); // 挂载占用 worktree
  occupiedWorktrees.push({ repoDir: svcA.dir, worktreePath: svcAOccupiedWt }); // 登记清理

  const svcBBaseCustomSha = createDistinctBranchCommit({ // svc-b 独立基准分支
    repoDir: svcB.dir, // svc-b 目录
    branchName: "base/svc-b-custom", // 独立基准分支名
    relFile: "src/svc-b-custom.ts", // 差异文件
    content: `export const svcBCustom = '${runId}';\n`, // 差异内容
    commitMsg: "feat(svc-b): custom base branch", // 提交说明
    pushToOrigin: true, // 推送远端
    execSafe, // 执行器
  }); // 结束 svc-b 基准分支
  createDistinctBranchCommit({ // svc-b 占用目标分支
    repoDir: svcB.dir, // svc-b 目录
    branchName: "feat/occupied-b", // 占用分支名
    relFile: "src/occ-b.ts", // 文件
    content: "export const occB = true;\n", // 内容
    commitMsg: "feat(svc-b): occupied branch", // 说明
    pushToOrigin: false, // 仅本地
    execSafe, // 执行器
  }); // 结束 svc-b 占用分支
  const svcBOccupiedWt = path.join(tempRepoRoot, "occupied-wt-svcb"); // svc-b 占用 worktree 目录
  execSafe("git", ["worktree", "add", svcBOccupiedWt, "feat/occupied-b"], { cwd: svcB.dir }); // 挂载占用 worktree
  occupiedWorktrees.push({ repoDir: svcB.dir, worktreePath: svcBOccupiedWt }); // 登记清理

  // 3) DATA-MRW001-05：另建并预注册两个路径不同、basename 相同的临时 Git 仓（验证默认别名互异）
  const dupRepo1 = initTempGitRepo({ // 同名仓 1：dup-group-1/same-name
    dir: path.join(tempRepoRoot, "dup-group-1", "same-name"), // 目录 1
    remoteDir: path.join(tempRepoRoot, "remote-dup-1.git"), // 本地 bare remote 1
    initialFile: "src/one.ts", // 初始文件
    initialContent: "export const dupOne = 1;\n", // 内容
    execSafe, // 执行器
  }); // 结束同名仓 1 初始化
  const dupRepo2 = initTempGitRepo({ // 同名仓 2：dup-group-2/same-name
    dir: path.join(tempRepoRoot, "dup-group-2", "same-name"), // 目录 2
    remoteDir: path.join(tempRepoRoot, "remote-dup-2.git"), // 本地 bare remote 2
    initialFile: "src/two.ts", // 初始文件
    initialContent: "export const dupTwo = 2;\n", // 内容
    execSafe, // 执行器
  }); // 结束同名仓 2 初始化
  for (const dup of [dupRepo1, dupRepo2]) { // 预注册两个同名仓到临时实例
    const out = execSafe("paseo", paseoArgs(["project", "create", dup.dir, "--json"]), { cwd: realTmpDir }); // 注册至临时 daemon
    const parsed = JSON.parse(out); // 解析项目 ID
    if (parsed?.projectId) { // 记录已注册 ID 供清理与校验
      dup.projectId = parsed.projectId; // 挂到夹具对象
      registeredProjectIds.push(parsed.projectId); // 加入待删项目列表
    } // 结束 ID 记录
  } // 结束同名双仓预注册

  // 4) DATA-MRW001-04：准备 3 个未注册 Git 仓（绝不预注册）、子目录、非 Git 目录与普通文件
  const newRepo = initTempGitRepo({ // 未注册仓 1：new-${RUN_ID}（供 TC-MRW001-18/23）
    dir: path.join(tempRepoRoot, `new-${runId}`), // 唯一目录名
    remoteDir: path.join(tempRepoRoot, `remote-new-${runId}.git`), // 本地 bare remote
    initialFile: "src/nested/marker.ts", // 同时在仓内建立 src/nested 子目录
    initialContent: `export const newRepoRun = '${runId}';\n`, // 差异内容
    execSafe, // 执行器
  }); // 结束 new-${RUN_ID} 初始化
  newRepo.nestedSubdir = path.join(newRepo.dir, "src", "nested"); // 记录子目录绝对路径
  newRepo.nestedSubdirRealPath = resolveRealPathSafe(newRepo.nestedSubdir); // 记录子目录物理路径

  const attachRepo = initTempGitRepo({ // 未注册仓 2：attach-${RUN_ID}（供 TC-MRW001-20/21）
    dir: path.join(tempRepoRoot, `attach-${runId}`), // 唯一目录名
    remoteDir: path.join(tempRepoRoot, `remote-attach-${runId}.git`), // 本地 bare remote
    initialFile: "src/attach.ts", // 初始文件
    initialContent: `export const attachRepoRun = '${runId}';\n`, // 内容
    execSafe, // 执行器
  }); // 结束 attach-${RUN_ID} 初始化

  const setRepo = initTempGitRepo({ // 未注册仓 3：set-${RUN_ID}（供 TC-MRW001-20）
    dir: path.join(tempRepoRoot, `set-${runId}`), // 唯一目录名
    remoteDir: path.join(tempRepoRoot, `remote-set-${runId}.git`), // 本地 bare remote
    initialFile: "src/set.ts", // 初始文件
    initialContent: `export const setRepoRun = '${runId}';\n`, // 内容
    execSafe, // 执行器
  }); // 结束 set-${RUN_ID} 初始化

  const notARepoDir = path.join(tempRepoRoot, "not-a-repo"); // 外部非 Git 目录
  fs.mkdirSync(notARepoDir, { recursive: true }); // 创建普通非 Git 目录
  fs.writeFileSync(path.join(notARepoDir, "README.txt"), "not a git repository\n", "utf8"); // 写入普通文本文件
  const plainFilePath = path.join(tempRepoRoot, "plain-file.txt"); // 普通文件路径
  fs.writeFileSync(plainFilePath, "plain file fixture for mrw001\n", "utf8"); // 写入普通文件
  const missingPath = path.join(tempRepoRoot, `missing-path-${runId}`); // 确定不存在的路径

  // 5) 严格按 DATA-MRW001-04 要求：开始用例前通过临时实例项目列表确认 3 个未注册仓均未注册
  const existingProjects = JSON.parse(execSafe("paseo", paseoArgs(["project", "ls", "--json"]), { cwd: realTmpDir })); // 读取临时实例全部项目
  const registeredRealPaths = new Set( // 构建已注册物理路径集合
    (Array.isArray(existingProjects) ? existingProjects : []) // 容错数组校验
      .map((p) => p?.path || p?.rootPath || p?.directory || "") // 提取路径字段
      .filter(Boolean) // 过滤空串
      .map((p) => resolveRealPathSafe(p)), // 统一转 realpath
  ); // 结束集合构造
  for (const unreg of [newRepo, attachRepo, setRepo]) { // 逐一确认绝未被预注册
    assert.equal(registeredRealPaths.has(unreg.realPath), false, `未注册夹具 ${unreg.realPath} 开始前不得出现在项目列表中`); // 强契约断言
  } // 结束未注册校验

  return { // 返回完整 MRW-001 夹具描述符供全部测试用例与清理流程复用
    runId, // 运行唯一 ID
    tempRepoRootRealPath: resolveRealPathSafe(tempRepoRoot), // 临时仓根目录物理路径
    svcA: { ...svcA, realPath: resolveRealPathSafe(svcA.dir), baseCustomSha: svcABaseCustomSha, occupiedBranch: "feat/occupied-a" }, // svc-a 增强元数据
    svcB: { ...svcB, realPath: resolveRealPathSafe(svcB.dir), baseCustomSha: svcBBaseCustomSha, occupiedBranch: "feat/occupied-b" }, // svc-b 增强元数据
    singleSvc: { // single-svc 增强元数据
      ...singleSvc, // 继承基础字段
      realPath: resolveRealPathSafe(singleSvc.dir), // 物理根路径
      mainSha: singleMainSha, // main 提交哈希
      baseCustomSha: singleBaseCustomSha, // base/custom 提交哈希
      localOnlySha: singleLocalOnlySha, // feat/local-only 提交哈希
      remoteOnlySha: singleRemoteOnlySha, // origin/feat/remote-only 提交哈希
      occupiedBranch: "feat/occupied", // 已占用分支名
      occupiedWorktreePath: resolveRealPathSafe(singleOccupiedWt), // 占用 worktree 路径
    }, // 结束 single-svc 描述
    dupRepos: [dupRepo1, dupRepo2], // 同名双仓描述符
    unregistered: { newRepo, attachRepo, setRepo }, // 3 个未注册 Git 仓
    invalid: { // 3 类非法路径夹具
      notARepo: resolveRealPathSafe(notARepoDir), // 非 Git 目录
      plainFile: resolveRealPathSafe(plainFilePath), // 普通文件
      missingPath, // 不存在路径
    }, // 结束非法路径描述
    occupiedWorktrees, // 需在 finally 清理的临时占用 worktree 列表
    registeredProjectIds, // 本函数额外预注册的 Project ID 列表
    preCreatedCollisionDirs: [], // 用例期间预置的撞名目录（由 finally 经安全守卫清理）
  }; // 结束夹具返回
} // 结束 setupMrw001Fixtures 函数

/**
 * 在主脚本 `finally` 中安全移除 `setupMrw001Fixtures` 创建的临时占用 worktree 与撞名哨兵目录。
 * 原因：确保删除 TEMP_REPO_ROOT 与 TMP_PASEO_HOME 前无残留 worktree 锁或哨兵目录。
 * 业务背景：04-test-plan.md §2 要求清理覆盖全部实际创建的临时路径并经白名单守卫删除。
 * 影响范围：仅被 paseo-multi-repo.e2e.mjs 的 finally 块调用。
 */
export function cleanupMrw001Fixtures({ fixtures, execSafe, safeRmUnder, allowedBaseDirs, cleanupReport }) { // 导出 MRW-001 夹具清理辅助
  if (!fixtures) return; // 未初始化夹具直接返回
  for (const wt of fixtures.occupiedWorktrees || []) { // 先卸载全部临时占用 worktree
    if (!wt?.worktreePath || !fs.existsSync(wt.worktreePath)) continue; // 已不存在则跳过
    try { // 通过 git worktree remove --force 干净卸载
      execSafe("git", ["worktree", "remove", "--force", wt.worktreePath], { cwd: wt.repoDir }); // 解除主仓 worktree 注册
      cleanupReport?.tempWorktreesRemoved?.push(wt.worktreePath); // 记录到清理报告
    } catch { // 容错：后续目录清理会兜底回收
      // best-effort worktree cleanup
    } // 结束捕获
  } // 结束 worktree 清理循环
  for (const dirPath of fixtures.preCreatedCollisionDirs || []) { // 经白名单守卫清理预置撞名目录
    if (!dirPath) continue; // 空路径跳过
    safeRmUnder(dirPath, allowedBaseDirs, `mrw001CollisionDir:${path.basename(dirPath)}`); // 严格经 safeRmUnder 删除
  } // 结束撞名目录清理
} // 结束 cleanupMrw001Fixtures 函数

/**
 * 内部辅助：为任意 Playwright Locator 叠加 `visible=true` 交集过滤，彻底屏蔽 React Navigation 隐藏历史屏幕中的残留 DOM。
 * 原因：React Navigation 在页面切换后会将历史屏幕隐藏保留在 DOM 栈前部，全局 `.first()` 会误中不可见旧屏幕节点。
 * 业务背景：TC-MRW001-13..21 需多次重开向导与弹窗，必须始终命中当前活跃可见屏幕内的元素。
 * 影响范围：mrw001-cases.mjs 全部向导、弹窗与断言定位。
 */
function onlyVisible(_page, locator) { // 将任意定位器约束到当前可见节点集合
  return locator.locator("visible=true"); // 利用 Playwright 链式 visible=true 过滤引擎屏蔽隐藏历史屏幕
} // 结束可见过滤封装

/**
 * 内部辅助：基于当前页面 URL 构造带 `/h/<hostId>` 前缀的工作区绝对路由，防止直跳 `/workspace/<id>` 丢失宿主上下文。
 * 原因：Paseo Web App 工作区路由格式为 `/h/<hostId>/workspace/<workspaceId>`，缺前缀会落入 404/无宿主侧栏状态。
 * 业务背景：TC-MRW001-13 需要在向导页与单仓工作区之间来回跳转测试四处入口。
 * 影响范围：TC-MRW001-13 中转导航。
 */
function buildHostWorkspaceUrl(baseUrl, workspaceId) { // 构造带宿主前缀的工作区 URL
  const target = new URL(baseUrl); // 基于当前同源 URL 复制
  const hostPrefixMatch = target.pathname.match(/^(\/h\/[^/]+)/); // 提取 /h/<hostId> 路由前缀
  const hostPrefix = hostPrefixMatch ? hostPrefixMatch[1] : ""; // 保留前缀（无前缀则回退根路径）
  target.pathname = `${hostPrefix}/workspace/${workspaceId}`; // 拼接合法工作区路径
  target.search = ""; // 清空查询参数
  return target.toString(); // 返回完整导航 URL
} // 结束工作区 URL 构造辅助

/**
 * 内部辅助：按 CSS 选择器定位当前可见活跃屏幕内的元素（可选 options 如 hasText）。
 */
function vis(page, selector, options) { // 可见 CSS 定位器封装
  return onlyVisible(page, page.locator(selector, options)); // 仅返回可见元素
} // 结束 vis 封装

/**
 * 内部辅助：按文本定位当前可见活跃屏幕内的元素。
 */
function visText(page, text, options) { // 可见文本定位器封装
  return onlyVisible(page, page.getByText(text, options)); // 仅返回可见文本元素
} // 结束 visText 封装

/**
 * 内部辅助：按占位符定位当前可见活跃屏幕内的输入框。
 */
function visPlaceholder(page, text, options) { // 可见占位符定位器封装
  return onlyVisible(page, page.getByPlaceholder(text, options)); // 仅返回可见输入框
} // 结束 visPlaceholder 封装

/**
 * 内部辅助：按无障碍角色定位当前可见活跃屏幕内的元素。
 */
function visRole(page, role, options) { // 可见角色定位器封装
  return onlyVisible(page, page.getByRole(role, options)); // 仅返回可见角色元素
} // 结束 visRole 封装

/**
 * 内部辅助：判断 Playwright 元素是否处于禁用态（同时兼容 HTML disabled 属性与 React Native Web aria-disabled="true"）。
 * 原因：React Native Web Pressable 禁用时渲染为 `aria-disabled="true"` 而非原生 `<button disabled>`。
 * 业务背景：TC-MRW001-13/15/17/19 均需严格断言按钮或分支选项的禁用状态。
 * 影响范围：runMrw001E2eCases 内所有禁用态断言。
 */
async function isElementDisabled(locator) { // 定义跨 HTML/RNW 禁用态判断函数
  const target = locator.last(); // 优先取栈顶最新活跃节点避免命中隐藏旧屏幕
  const ariaDisabled = await target.getAttribute("aria-disabled").catch(() => null); // 读取 RNW 无障碍禁用属性
  if (ariaDisabled === "true") return true; // RNW 明确标为禁用
  const htmlDisabled = await target.isDisabled().catch(() => false); // 兼容标准 HTML button disabled
  return Boolean(htmlDisabled); // 返回布尔禁用结论
} // 结束禁用态判断

/**
 * 内部辅助：等待并确认进入「新建工作区」重构向导页（用插件向导独有的仓库搜索框精准区分宿主原生新建页）。
 * 原因：Paseo 宿主与插件均有「新建工作区」文案，必须用插件向导特征元素验证确实打开了正确屏幕。
 * 业务背景：TC-MRW001-13 需要连续验证四处入口全部进入同一重构向导。
 * 影响范围：runMrw001E2eCases 中所有打开向导动作。
 */
async function waitForWizardReady(page, timeoutMs = 8000) { // 定义向导就绪等待辅助
  await visPlaceholder(page, "搜索本地 Git 仓库名或路径...").last().waitFor({ state: "visible", timeout: timeoutMs }); // 等待活跃屏幕内的插件向导搜索框可见
  await vis(page, '[aria-label^="当前形态 "]').last().waitFor({ state: "visible", timeout: timeoutMs }); // 等待活跃屏幕内的形态推导徽标可见
} // 结束向导就绪等待

/**
 * 内部辅助：通过 Command Center（兼容 Meta+k / Control+k）仅用插件唯一关键词 `multi-repo` 精准搜索并点击插件「新建工作区」菜单项（绝不盲按 Enter，绝不回退搜通用「新建工作区」误点宿主原生 `/new`）。
 * 原因：index.client.tsx:91 注册了插件专属关键词 `multi-repo`；宿主原生 `/new` 命令不含该关键词，因此限定搜索 `multi-repo` 可 100% 规避误命中宿主新建页（TC-MRW001-14）。
 * 业务背景：修复全新 Chrome context 下插件刚激活期间回退搜「新建工作区」误落宿主 `https://app.paseo.sh/new` 的问题，并复用于 TC-MRW001-13 入口 3。
 * 影响范围：TC-MRW001-13 入口 3 与 TC-MRW001-14。
 */
async function openWizardViaCommandCenter(targetPage, timeoutMs = 10_000) { // 定义通过 Command Center 精准打开插件向导辅助
  const cmdInputSelector = 'input[placeholder*="Search" i], input[placeholder*="搜索" i], input[placeholder*="Command" i], input[placeholder*="命令" i]'; // 兼容中英文命令搜索框
  const pluginOnlyKeyword = "multi-repo"; // 仅使用 index.client.tsx:91 注册的插件唯一关键词，杜绝命中宿主原生 /new 命令
  const deadline = Date.now() + Math.max(timeoutMs, 10_000); // 为全新 Chrome context 预留等待客户端插件注册 Command Center 条目的预算
  let clickedPluginItem = false; // 记录是否已显式点击插件菜单项

  while (!clickedPluginItem && Date.now() < deadline) { // 在超时预算内等待插件命令就绪并精准点击（避免冷启动插件尚未挂载即失败）
    const cmdInput = vis(targetPage, cmdInputSelector).last(); // 锁定当前可见命令搜索框
    if (!(await cmdInput.isVisible().catch(() => false))) { // 命令面板未打开时先尝试 Meta+k
      await targetPage.keyboard.press("Meta+k").catch(() => {}); // macOS 快捷键唤起 Command Center
      await targetPage.waitForTimeout(400); // 等待面板挂载
    } // 结束 Meta+k 尝试
    if (!(await cmdInput.isVisible().catch(() => false))) { // 若未唤起则兼容 Control+k
      await targetPage.keyboard.press("Control+k").catch(() => {}); // 跨平台快捷键兜底
      await targetPage.waitForTimeout(400); // 等待面板挂载
    } // 结束 Control+k 兜底
    await cmdInput.waitFor({ state: "visible", timeout: 6000 }); // 确认命令面板搜索框就绪

    await cmdInput.fill(pluginOnlyKeyword); // 仅填入插件专属唯一关键词 multi-repo（绝不回退搜「新建工作区」）
    await targetPage.waitForTimeout(500); // 等待命令列表按关键词筛选刷新
    const cmdInputBox = await cmdInput.boundingBox().catch(() => null); // 读取命令搜索框几何边界，确保只命中搜索框正下方的命令项而非左侧边栏按钮

    // 优先定位包含当前命令搜索框的弹窗根容器，并补充从 cmdInput 上溯的容器避免宿主结构变动漏匹配，同时绝不匹配侧边栏按钮
    const commandContainers = [ // 按精确度从高到低排列命令面板容器
      targetPage.locator('[role="dialog"]').filter({ has: cmdInput }).last(), // 包含命令搜索框的 dialog 容器
      targetPage.locator("#overlay-root").filter({ has: cmdInput }).last(), // 包含命令搜索框的 overlay 容器
      cmdInput.locator('xpath=ancestor::*[.//*[normalize-space(text())="新建工作区"]][1]'), // 直接从命令输入框上溯至同时包含结果项的最近弹层容器
      targetPage.locator("#overlay-root"), // 兜底覆盖层容器
      targetPage.locator('[role="dialog"]').last(), // 兜底弹窗容器
    ]; // 结束容器候选

    for (const container of commandContainers) { // 逐容器查找由 multi-repo 筛选出的唯一插件菜单项
      if (!(await container.isVisible().catch(() => false))) continue; // 容器未显示跳过
      const matches = onlyVisible(targetPage, container.getByText("新建工作区", { exact: true })); // 查找容器内精确匹配条目
      const count = await matches.count().catch(() => 0); // 统计可见候选数
      if (count === 0) continue; // 当前容器无匹配则试下一容器

      let chosen = null; // 记录选中的插件命令条目
      for (let i = 0; i < count; i++) { // 遍历当前容器全部候选条目，排除误跨入侧边栏或带宿主原生快捷键的节点
        const item = matches.nth(i); // 取出第 i 项
        const meta = await item // 检查节点是否位于命令弹层中且非侧边栏/宿主原生快捷键项
          .evaluate((el, inputBox) => { // 在页面侧校验候选行归属、几何范围与文本特征
            if (el.closest('[data-testid="sidebar-nav-scroll"]')) { // 严禁点中侧边栏导航里的同名按钮
              return { skip: true, rowText: "" }; // 标记跳过侧栏项
            } // 结束侧栏排除
            if (inputBox) { // 校验结果项位于命令输入框正下方同列区域内，防止祖先上溯跨入左侧 MultiRepoSidebar 工具栏
              const rect = el.getBoundingClientRect(); // 读取候选条目视口坐标
              const belowInput = rect.top >= inputBox.y + inputBox.height - 4; // 菜单结果必须位于搜索框下方
              const alignedX = rect.left >= inputBox.x - 80 && rect.left <= inputBox.x + inputBox.width + 40; // 菜单结果水平对齐命令框
              if (!belowInput || !alignedX) { // 不在命令面板结果列表几何区域内则跳过
                return { skip: true, rowText: "" }; // 标记越界跳过
              } // 结束几何范围校验
            } // 结束输入框坐标对齐校验
            let cur = el; // 从文本节点向上查找可点击命令项行容器
            for (let step = 0; step < 4 && cur?.parentElement; step++) { // 最多上溯 4 层到达菜单行容器
              cur = cur.parentElement; // 上移父节点
              const role = cur.getAttribute("role"); // 读取无障碍角色
              if (role === "button" || role === "option" || role === "menuitem" || cur.tagName === "BUTTON") break; // 命中行容器即停
            } // 结束回溯
            const rowText = (cur?.innerText || el.textContent || "").trim(); // 提取行内可见文本
            const isHostNativeShortcut = /⌘\s*N|Ctrl\s*\+\s*N/i.test(rowText); // 宿主原生新建项带有 ⌘N / Ctrl+N 快捷键
            return { skip: isHostNativeShortcut, rowText }; // 返回判定结果
          }, cmdInputBox) // 传入命令搜索框坐标供几何边界核验
          .catch(() => ({ skip: true, rowText: "" })); // 容错读取失败
        if (!meta.skip) { // 命中由 multi-repo 筛出的插件命令条目
          chosen = item; // 锁定插件条目
          break; // 命中即停
        } // 结束筛选判断
      } // 结束候选行遍历

      if (chosen && (await chosen.isVisible().catch(() => false))) { // 找到可见插件菜单项并显式点击
        await chosen.click({ timeout: 6000 }); // 显式点击插件「新建工作区」菜单项（绝不盲按 Enter）
        clickedPluginItem = true; // 标记已触发点击
        break; // 跳出容器循环
      } // 结束点击判断
    } // 结束容器遍历

    if (!clickedPluginItem && Date.now() < deadline) { // 若全新 context 下插件命令尚未注册完毕，先关闭再重开 Command Center 重试
      await targetPage.keyboard.press("Escape").catch(() => {}); // 关闭当前命令面板促使下次重新拉取最新注册命令集
      await targetPage.waitForTimeout(450); // 等待客户端插件完成激活注册
    } // 结束重试准备
  } // 结束等待与点击循环

  assert.ok(clickedPluginItem, `Command Center 搜索唯一关键词 "${pluginOnlyKeyword}" 后应能显式找到并点击插件「新建工作区」菜单项`); // 强断言命中唯一插件命令
  await waitForWizardReady(targetPage, timeoutMs); // 确认确实打开了插件重构向导页（含插件专属搜索框与形态徽标）
  const finalUrl = targetPage.url(); // 读取跳转后真实页面 URL
  assert.ok(!/\/new(?:[/?#]|$)/.test(new URL(finalUrl).pathname), `Command Center 必须进入插件向导而非宿主原生 /new 页，实际 URL=${finalUrl}`); // 明确断言未落入宿主原生 /new
} // 结束 Command Center 打开向导辅助

/**
 * 内部辅助：从 Multi-Repo 自定义侧栏顶部工具栏精准点击「新建工作区」打开插件向导（避开宿主同名按钮）。
 * 原因：宿主顶部和插件侧栏都有「新建工作区」按钮，从插件侧栏搜索框祖先节点限定作用域最稳定。
 * 业务背景：保障 TC-MRW001-13..21 每轮重新打开向导都能 100% 命中插件向导。
 * 影响范围：runMrw001E2eCases。
 */
export async function openWizardFromPluginSidebar(page, closeSettingsToMain) { // 定义从插件侧栏打开向导辅助
  if (closeSettingsToMain) await closeSettingsToMain(page); // 先确保离开 Settings 页面
  const scopedBtn = onlyVisible( // 仅匹配可见工具栏容器下的插件「新建工作区」按钮
    page, // 当前页面对象
    page // 从 Multi-Repo 侧栏独有搜索框定位同工具栏下的新建工作区按钮
      .getByPlaceholder("筛选标题 / 分支 / 子仓 alias") // 定位插件侧栏搜索框
      .locator('xpath=ancestor::*[.//*[@aria-label="新建工作区"]][1]') // 上溯至含新建按钮的工具栏容器
      .getByRole("button", { name: "新建工作区", exact: true }), // 精准定位插件按钮
  ).last(); // 取当前可见按钮
  if (await scopedBtn.isVisible().catch(() => false)) { // 工具栏展开态直接点击
    await scopedBtn.click({ timeout: 6000 }); // 点击打开向导
  } else { // 若工具栏被折叠则直接点击唯一可见的新建工作区按钮
    await vis(page, '[aria-label="新建工作区"]').last().click({ timeout: 6000 }); // 兜底点击可见无障碍标签按钮
  } // 结束分支点击
  await waitForWizardReady(page, 9000); // 等待插件向导完成挂载
} // 结束插件侧栏打开向导辅助

/**
 * 内部辅助：定位并点击左侧边栏 `[data-testid="sidebar-nav-scroll"]` 中「计划」下方、非宿主顶部按钮的插件 SidebarHeaderItem「新建工作区」。
 * 原因：复用 TC-13 入口 2 已实测通过的精准定位逻辑，并在全新 context 的 `/open-project` 路由（Command Center 搜 `multi-repo` 不可用）上稳定进入空向导。
 * 业务背景：修复 QA Round 5 TC-MRW001-14 在新 Chrome context 无法经 Meta+k 命中插件命令项的问题，同时消除 TC-13 入口 2 与 TC-14 重复定位代码。
 * 影响范围：TC-MRW001-13 入口 2、TC-MRW001-14。
 */
async function openWizardFromPluginSidebarHeader(targetPage, timeoutMs = 10_000) { // 定义通过左侧栏插件 SidebarHeaderItem 打开空向导的复用辅助
  const expandHostNav = vis(targetPage, '[aria-label="展开顶部菜单"]').last(); // 检查当前可见的宿主顶部导航折叠按钮
  if (await expandHostNav.isVisible().catch(() => false)) { // 若宿主顶部菜单被收起则先展开
    await expandHostNav.click({ timeout: 4000 }); // 点击展开顶部菜单
    await targetPage.waitForTimeout(300); // 等待导航项显示
  } // 结束顶部菜单展开判断
  const deadline = Date.now() + Math.max(timeoutMs, 5000); // 预留新 context 下插件 SidebarHeaderItem 异步挂载的等待预算
  let headerClicked = false; // 记录是否已点击插件 SidebarHeaderItem
  while (!headerClicked && Date.now() < deadline) { // 在预算内轮询定位插件侧栏头部入口
    const allNewWsTexts = onlyVisible(targetPage, targetPage.getByText("新建工作区", { exact: true })); // 获取页面全部精确匹配「新建工作区」的可见文本节点
    const textCount = await allNewWsTexts.count(); // 统计可见候选数量
    const headerCandidates = []; // 收集位于左侧栏头部导航区的插件 SidebarHeaderItem 候选节点
    for (let i = 0; i < textCount; i++) { // 逐个筛查左侧栏候选项
      const candidate = allNewWsTexts.nth(i); // 取第 i 个候选节点
      const meta = await candidate // 在页面侧检视所属容器特征与坐标位置
        .evaluate((el) => { // 精准区分宿主原生项、插件 SidebarHeaderItem 与 MultiRepoSidebar 自定义工具栏按钮
          const rect = el.getBoundingClientRect(); // 读取视口坐标（侧栏位于左侧 x < 360）
          const inSidebar = rect.left < 360 && rect.width > 0; // 限定在左侧栏区域内
          const hasHostNavScroll = Boolean(document.querySelector('[data-testid="sidebar-nav-scroll"]')); // 检测宿主顶部导航容器是否存在
          const inHostNavScroll = Boolean(el.closest('[data-testid="sidebar-nav-scroll"]')); // 插件 SidebarHeaderItem 位于 sidebar-nav-scroll 内
          let inCustomToolbar = false; // 通过 MultiRepoSidebar 专属控件识别自定义工具栏按钮，避免误伤 SidebarHeaderItem
          let toolbarCur = el; // 从文本节点向上回溯检查是否位于自定义工具栏容器内
          for (let step = 0; step < 6 && toolbarCur?.parentElement; step++) { // 向上最多检查 6 层
            toolbarCur = toolbarCur.parentElement; // 上移父节点
            if (toolbarCur === document.body || toolbarCur.matches?.('[data-testid="sidebar-nav-scroll"]')) break; // 到达文档根或宿主导航区停止
            if (
              toolbarCur.querySelector?.(
                'input[placeholder="筛选标题 / 分支 / 子仓 alias"], [aria-label="收起工具栏"], [aria-label="展开工具栏"], [aria-label="收起顶部菜单"], [aria-label="展开顶部菜单"]',
              )
            ) { // 命中 MultiRepoSidebar 专属工具栏控件即确认为自定义侧栏按钮
              inCustomToolbar = true; // 标记为自定义工具栏按钮并排除
              break; // 确认后提前停止上溯
            } // 结束专属控件匹配
          } // 结束自定义工具栏识别
          let cur = el; // 向上检查行容器是否存在宿主原生 ⌘N 快捷键或 /new 链接
          let rowText = ""; // 缓存行文本
          let isNativeLink = false; // 标记是否指向宿主原生 /new 链接
          for (let step = 0; step < 4 && cur?.parentElement; step++) { // 向上最多检查 4 层到达交互行节点
            cur = cur.parentElement; // 上移父节点
            if (cur.tagName === "A" && (cur.getAttribute("href") || "").includes("/new")) { // 宿主原生新建入口锚点
              isNativeLink = true; // 标为宿主原生入口
            } // 结束链接检查
            const txt = (cur.innerText || "").trim(); // 读取当前容器文本
            if (txt.includes("⌘N") || txt.includes("Ctrl+N")) { // 命中宿主原生快捷键标记
              rowText = txt; // 记录用于排除
              break; // 已确认是宿主原生项
            } // 结束快捷键判断
            if (cur.getAttribute("role") === "button" || cur.tagName === "BUTTON" || cur.tagName === "A") { // 到达交互行元素
              rowText = txt; // 记录行文本
              break; // 停止上溯
            } // 结束行容器判断
          } // 结束上溯
          const isFirstNativeHeader = inSidebar && rect.top < 72; // 宿主原生「+ 新建工作区」固定位于侧栏最顶部（y < 72）
          return {
            inSidebar, // 是否位于左侧栏
            hasHostNavScroll, // 页面是否存在宿主导航容器
            inHostNavScroll, // 是否位于宿主导航容器（SidebarHeaderItem 所在区域）
            inCustomToolbar, // 是否属于 MultiRepoSidebar 自定义工具栏
            isNativeLink, // 是否为宿主 /new 链接
            isFirstNativeHeader, // 是否为侧栏最顶部宿主原生入口
            hasNativeShortcut: /⌘\s*N|Ctrl\s*\+\s*N/i.test(rowText), // 是否携带宿主原生快捷键
            top: rect.top, // 纵坐标用于排序定位「计划」下方的插件 SidebarHeaderItem
          }; // 返回判定特征
        })
        .catch(() => null); // 容错页面瞬态节点变化
      if (
        meta &&
        meta.inSidebar && // 位于左侧栏
        (!meta.hasHostNavScroll || meta.inHostNavScroll) && // 存在宿主导航区时严格限定在 sidebar-nav-scroll 内
        !meta.inCustomToolbar && // 排除 MultiRepoSidebar 自定义工具栏按钮
        !meta.isNativeLink && // 排除宿主原生 /new 链接
        !meta.hasNativeShortcut && // 排除宿主原生带 ⌘N 快捷键项
        !meta.isFirstNativeHeader // 排除侧栏最顶部宿主原生项
      ) { // 命中插件注册的 SidebarHeaderItem（「计划」下方入口）
        headerCandidates.push({ candidate, top: meta.top }); // 收入合法候选列表
      } // 结束命中判断
    } // 结束候选项遍历
    headerCandidates.sort((a, b) => b.top - a.top); // 插件 SidebarHeaderItem 位于「计划」下方，按纵坐标降序取最靠下的有效项
    if (headerCandidates.length > 0) { // 找到合法插件入口立即点击
      await headerCandidates[0].candidate.click({ timeout: 5000 }); // 点击插件侧栏头部条目
      headerClicked = true; // 标记点击成功
      break; // 退出等待循环
    } // 结束候选点击
    await targetPage.waitForTimeout(250); // 插件头部条目尚未挂载时短暂等待后重试
  } // 结束轮询定位
  assert.ok(headerClicked, "应能点击插件侧栏头部 SidebarHeaderItem「新建工作区」入口（避开宿主原生 /new 与自定义侧栏按钮）"); // 断言精准命中插件头部入口
  await waitForWizardReady(targetPage, timeoutMs); // 验证向导搜索框与形态徽标均已可见
  const finalUrl = targetPage.url(); // 读取点击后的页面 URL
  assert.ok(!/\/new(?:[/?#]|$)/.test(new URL(finalUrl).pathname), `点击插件 SidebarHeaderItem 应进入插件向导而非宿主 /new，实际 URL=${finalUrl}`); // 断言未误入宿主 /new
} // 结束插件侧栏头部入口打开向导辅助

/**
 * 内部辅助：若向导当前存在已选仓库（可见「清空已选仓库」按钮），则点击清空并确认回到严格 empty 空态。
 * 原因：防止前序用例（如带 ?setId=... 预选模板）遗留选仓状态污染后续单仓/双仓用例。
 * 业务背景：修复 QA Round 5 TC-MRW001-15 因复用 TC-13 预选双仓向导导致单仓用例变成 3 仓聚合工作区的问题。
 * 影响范围：TC-MRW001-13 结尾清理、TC-MRW001-15。
 */
async function clearWizardSelectionIfPresent(targetPage) { // 定义向导已选仓库空态复位辅助
  const clearBtn = vis(targetPage, '[aria-label="清空已选仓库"]').last(); // 定位当前可见的「清空已选仓库」按钮
  if (await clearBtn.isVisible().catch(() => false)) { // 仅当存在已选仓库时执行一键清空
    await clearBtn.click({ timeout: 5000 }); // 点击清空已选仓库
    await targetPage.waitForTimeout(250); // 等待向导状态复位为 empty
    assert.ok((await vis(targetPage, '[aria-label^="当前形态 "]').last().innerText()).includes("未选仓库"), "清空已选仓库后向导应恢复严格 empty 空态"); // 断言已回到严格空态
  } // 结束空态清理判断
} // 结束向导已选仓库空态复位辅助

/**
 * 内部辅助：展开或折叠向导页「高级设置」区块至目标状态。
 * 原因：MRW-001 将单/多仓高级设置默认折叠，用例按需精准切换并验证折叠态行为。
 * 业务背景：兼容展开和折叠两种目标，避免重复点击导致状态反转。
 * 影响范围：TC-MRW001-14/15/17/21。
 */
async function setAdvancedSectionExpanded(page, desiredExpanded) { // 定义高级设置展开态控制辅助
  const toggle = vis(page, '[aria-label="高级设置"]').last(); // 仅定位当前活跃可见屏幕内的高级设置折叠开关
  await toggle.waitFor({ state: "visible", timeout: 6000 }); // 确认开关可见
  const current = (await toggle.getAttribute("aria-expanded").catch(() => "false")) === "true"; // 读取当前展开态
  if (current !== desiredExpanded) { // 仅当当前态与目标态不同时点击切换
    await toggle.click({ timeout: 6000 }); // 触发折叠或展开
    await page.waitForTimeout(250); // 等待渲染稳定
  } // 结束状态切换
  const after = (await toggle.getAttribute("aria-expanded").catch(() => "false")) === "true"; // 二次确认切换结果
  assert.equal(after, desiredExpanded, `高级设置展开态应为 ${desiredExpanded}，实际 ${after}`); // 强断言
} // 结束高级设置控制辅助

/**
 * 内部辅助：在当前向导页面按显示名（可选匹配路径子串以区分同名双仓）勾选或取消仓库行。
 * 原因：向导第 1 区可能存在路径不同但 displayName 相同的双仓（DATA-MRW001-05），需要支持按路径消歧。
 * 业务背景：确保勾选状态准确可断言且不误点其他仓库。
 * 影响范围：TC-MRW001-13..21。
 */
export async function setWizardRepoChecked(page, { displayName, pathSubstring, checked }) { // 定义向导仓库行勾选控制辅助
  let row; // 目标复选框定位器
  if (pathSubstring) { // 提供路径子串时精准按路径文本限定当前可见行（用于同名双仓消歧）
    row = vis(page, `[role="checkbox"][aria-label="选择仓库 ${displayName}"]`, { hasText: pathSubstring }).last(); // 仅匹配活跃可见屏幕内同名指定路径行
  } else { // 常规唯一仓名直接按 aria-label 定位可见节点
    row = vis(page, `[role="checkbox"][aria-label="选择仓库 ${displayName}"]`).last(); // 仅定位活跃可见屏幕内目标仓库行
  } // 结束定位构造
  await row.waitFor({ state: "visible", timeout: 7000 }); // 等待仓库行可见
  const isChecked = (await row.getAttribute("aria-checked").catch(() => "false")) === "true"; // 读取当前勾选态
  if (isChecked !== checked) { // 仅在状态不符时点击切换
    await row.click({ timeout: 6000 }); // 点击复选框
    const pollDeadline = Date.now() + 2000; // 最多轮询 2s 等待 React 写回 aria-checked，避免渲染慢帧误判
    while (Date.now() < pollDeadline) { // 轮询复选框无障碍选中态
      const current = (await row.getAttribute("aria-checked").catch(() => "false")) === "true"; // 读取最新属性
      if (current === checked) break; // 达到目标态立即退出等待
      await page.waitForTimeout(100); // 短间隔等待状态提交
    } // 结束状态等待
  } // 结束切换
  const afterChecked = (await row.getAttribute("aria-checked").catch(() => "false")) === "true"; // 复核勾选态
  assert.equal(afterChecked, checked, `仓库 ${displayName} 勾选态应为 ${checked}`); // 断言生效
} // 结束向导仓库行勾选辅助

/**
 * 内部辅助：等待向导页所有后台分支探测完成后再进行依赖分支状态的断言或提交。
 * 原因：RepoBranchProbe 异步拉取 listBranchesRpc，避免在数据尚未到达前做冲突或默认检出断言产生竞态抖动。
 * 业务背景：BranchPicker 加载中显示「正在加载分支列表...」，仅检测可见节点的加载提示避免隐藏历史屏幕干扰。
 * 影响范围：TC-MRW001-15/17。
 */
export async function waitForWizardBranchesIdle(page, timeoutMs = 10_000) { // 定义分支加载完成等待辅助
  await visText(page, "正在加载分支列表...", { exact: false }) // 仅监控当前可见屏幕内的分支加载文案
    .first() // 任意可见加载文案消失即完成
    .waitFor({ state: "hidden", timeout: timeoutMs }) // 等待加载文案变为不可见
    .catch(() => {}); // 超时兜底交由后续具体断言判定
  await page.waitForTimeout(300); // 给 React 状态同步留出短暂缓冲
} // 结束分支加载等待

/**
 * 内部辅助：读取临时隔离实例的 workspace 列表并等待出现不在 `knownIds` 中的新工作区（优先锁定 URL 中的 workspaceId）。
 * 原因：单仓和中文标题多次创建时标题可能重复（例如两次「支付联调」），必须通过排除已知 ID 精确捕获本次新建工作区。
 * 业务背景：TC-MRW001-14/15/17/18/21 均需获取新工作区 ID 与磁盘 cwd 做真实 Git 校验。
 * 影响范围：runMrw001E2eCases 所有创建提交断言。
 */
async function waitForNewWorkspaceRecord({ page, knownIds, paseoArgs, execSafe, realTmpDir, timeoutMs = 20_000 }) { // 定义新工作区捕获辅助
  const deadline = Date.now() + timeoutMs; // 计算截止时间
  while (Date.now() < deadline) { // 轮询直到新工作区出现在 URL 与临时 daemon 列表中
    const list = JSON.parse(execSafe("paseo", paseoArgs(["workspace", "ls", "--json"]), { cwd: realTmpDir })); // 读取临时实例工作区清单
    const urlMatch = page.url().match(/\/workspace\/(wks_[^/?#]+)/); // 优先从导航后的 URL 读取新工作区 ID
    if (urlMatch && !knownIds.has(urlMatch[1])) { // URL 已跳转到新工作区
      const hit = list.find((w) => w.workspaceId === urlMatch[1]); // 从 daemon 列表取出完整记录
      if (hit) return hit; // 返回真实记录
    } // 结束 URL 优先匹配
    const fallback = list.find((w) => w?.workspaceId && !knownIds.has(w.workspaceId)); // 兜底匹配任意新增工作区
    if (fallback) { // CLI 已观察到新工作区时，额外等待前端完成 navigateToWorkspace 离开向导页，防止延迟跳转打断下一回合操作（修复 TC-15 check 4 竞态）
      await page
        .waitForFunction(() => !window.location.pathname.includes("/create-multi-repo"), null, { timeout: 6000 }) // 等待客户端完成跳转离开向导页
        .catch(() => {}); // 超时不阻塞返回，交由后续逻辑继续
      return fallback; // 返回新增记录
    } // 结束兜底匹配与导航同步
    await page.waitForTimeout(400); // 间隔轮询避免空转
  } // 结束轮询
  throw new Error(`等待新工作区创建超时（${timeoutMs}ms），当前 URL=${page.url()}`); // 超时报错
} // 结束新工作区捕获辅助

/**
 * 内部辅助：解析隔离临时实例中指定工作区的真实 `projectId`（绕过 `paseo workspace ls --json` 投影省略 `projectId` 字段的问题）。
 * 原因：Paseo 0.18.1 `paseo workspace ls --json` 通过 `toWorkspaceRow` 仅输出 `project` 展示名而不含 `projectId`（TC-MRW001-18 根因）。
 * 业务背景：先通过已连接的隔离 `DaemonClient.findWorkspace` 查询，缺失时回退读取 `TMP_PASEO_HOME/projects/workspaces.json` 中的持久化真实 `projectId`。
 * 影响范围：TC-MRW001-18 归属断言及后续 TC-MRW001-23 `u4PostRegister` 链路。
 */
async function resolveWorkspaceProjectId({ daemonClient, tmpPaseoHome, workspaceId }) { // 定义隔离工作区真实 projectId 解析辅助
  if (!workspaceId) return null; // 缺少工作区 ID 时直接返回空
  if (daemonClient && typeof daemonClient.findWorkspace === "function") { // 优先通过已连接的隔离 DaemonClient 实时查询
    try { // 容错单次 RPC 字段差异
      const entry = await daemonClient.findWorkspace(workspaceId); // 按 workspaceId 精确查询
      const rpcProjectId = entry?.projectId || entry?.project?.id || null; // 提取真实 projectId 字段
      if (rpcProjectId) return rpcProjectId; // 命中直接返回
    } catch { // 若 RPC 不可用或未携带该字段，降级读取隔离临时 home 持久化文件
      // fallback to TMP_PASEO_HOME workspaces.json
    } // 结束 RPC 容错
  } // 结束 DaemonClient 查询分支
  const candidateFiles = [ // 仅读取隔离 TMP_PASEO_HOME 下的工作区持久化清单（绝不触碰真实 ~/.paseo）
    path.join(tmpPaseoHome, "projects", "workspaces.json"), // Paseo 0.18.1 标准工作区清单路径
    path.join(tmpPaseoHome, "workspaces.json"), // 兼容扁平目录结构路径
  ]; // 结束候选文件清单
  for (const filePath of candidateFiles) { // 逐个检查隔离清单文件
    if (!fs.existsSync(filePath)) continue; // 不存在跳过
    try { // 解析 JSON 数组并匹配目标 workspaceId
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")); // 读取隔离工作区持久化数组
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.workspaces) ? parsed.workspaces : []; // 兼容数组或包裹对象形态
      const matched = list.find((item) => (item?.workspaceId || item?.id) === workspaceId); // 按 workspaceId 精确匹配
      if (matched?.projectId) return matched.projectId; // 返回持久化真实 projectId
    } catch { // 忽略瞬时解析异常并尝试下一路径
      // ignore parse error
    } // 结束文件解析容错
  } // 结束文件遍历
  return null; // 未找到返回 null 交由上层强断言报错
} // 结束真实 projectId 解析辅助

function oneRepoWorktree(ws, expectedRepoRoot) { // MRS-001 单仓隔离工作区从聚合镜像解析子仓，而不是对聚合根执行 Git。
  const root = ws.cwd || ws.directory; // CLI 返回的 cwd 现在是 1-repo 容器根。
  const meta = JSON.parse(fs.readFileSync(path.join(root, ".multi-repo.json"), "utf8")); // 容器必须持久化真实 Meta v1 镜像。
  assert.equal(meta.version, 1, "单仓隔离工作区必须使用 Meta v1"); // 保留版本兼容性门禁。
  assert.equal(meta.repos.length, 1, "单仓隔离工作区必须恰有一个服务"); // 严格验证本轮形态变更。
  const repo = meta.repos[0]; // 分支和 HEAD 断言仍从真实 Git 子仓读取。
  assert.equal(resolveRealPathSafe(repo.repoRoot), expectedRepoRoot, "容器唯一成员必须来自手选仓库"); // 确保并非同名或其他仓。
  assert.equal(path.dirname(resolveRealPathSafe(repo.worktreePath)), resolveRealPathSafe(root)); // 成员必须在聚合根直属目录内。
  return repo.worktreePath; // 供现有 branch-off 与 checkout-branch 回归复用。
} // 结束单成员镜像校验。

/**
 * 内部辅助：在 Multi-Repo 侧边栏对目标多仓工作区行执行 hover 后点击其「操作菜单」按钮。
 * 原因：MultiRepoSidebar L1 行尾操作条改为 hover-reveal（RowTrailingStatusOrActions），不先 hover 则操作菜单按钮未挂载。
 * 业务背景：修复旧 E2E 未 hover 导致找不到操作菜单的问题，同时服务 TC-MRW001-20/21。
 * 影响范围：runMrw001E2eCases 中打开挂载兄弟仓与安全归档弹窗操作。
 */
async function openMultiWorkspaceActionMenu(page, workspaceTitle) { // 定义侧边栏多仓操作菜单打开辅助
  const wsRow = vis(page, `[aria-label="多仓工作区 ${workspaceTitle}"]`).last(); // 仅定位当前可见的 L1 多仓工作区行
  await wsRow.waitFor({ state: "visible", timeout: 8000 }); // 等待侧边栏条目可见
  await wsRow.hover(); // 触发 hover 渲染行尾紧凑操作条
  await page.waitForTimeout(250); // 等待 hover 状态提交
  const menuBtn = vis(page, `[aria-label="多仓工作区 ${workspaceTitle} 操作菜单"]`).last(); // 仅定位当前可见操作菜单按钮
  await menuBtn.waitFor({ state: "visible", timeout: 5000 }); // 等待菜单按钮可见
  await menuBtn.click({ timeout: 5000 }); // 打开操作菜单弹窗
  await page.waitForTimeout(350); // 等待弹窗渲染
} // 结束操作菜单打开辅助

/**
 * 内部辅助：打开 Multi-Repo 插件设置页（RepoSetsScreen），自动处理新版设置下拉遮罩。
 * 原因：TC-MRW001-13 与 TC-MRW001-20 需要通过真实 UI 创建单仓模板及在仓库组弹窗内现场新增项目。
 * 业务背景：复用主脚本的 openSettingsSubPage 与 clickFirstMatching，并清理 overlay 遮罩防误拦截。
 * 影响范围：runMrw001E2eCases 中设置页相关步骤。
 */
async function openMultiRepoSettingsPage(page, openSettingsSubPage, clickFirstMatching) { // 定义打开插件设置页辅助
  const opened = await openSettingsSubPage(page, [/^插件$|^Plugins$/i, /插件|Plugins/i]); // 进入 Settings -> Plugins
  assert.ok(opened, "应能打开 Settings -> Plugins 页面"); // 断言插件页签打开
  await clickFirstMatching( // 点击 Multi-Repo 设置条目
    page, // 页面对象
    [ // 候选匹配器
      (p) => p.getByText("Multi-Repo Workspace", { exact: true }), // 精确标题 1
      (p) => p.getByText("Multi-Repo", { exact: true }), // 精确标题 2
      (p) => p.getByText("Multi-Repo", { exact: false }), // 模糊兜底
    ], // 结束候选
    6000, // 超时
  ); // 结束点击
  await visText(page, "Repository Sets 预设模板", { exact: false }).last().waitFor({ state: "visible", timeout: 8000 }); // 等待活跃屏幕模板区渲染完成
} // 结束打开插件设置页辅助

/**
 * 执行 MRW-001 全部真实浏览器 E2E 用例（TC-MRW001-13..21, 23，U4 已在进入前由主脚本通过硬门槛）。
 * 原因：按 04-test-plan.md §3 矩阵逐条在真实 Chrome + 隔离 daemon + 真实 Git 下验证全部验收标准。
 * 业务背景：保留每项用例独立检查记录与截图产物，单项失败不阻断后续可独立执行的用例；TC-MRW001-23 的最终定稿延后至主脚本 finally 清理复核完成后闭环。
 * 影响范围：写入 report.cases["TC-MRW001-*"]、report.mrw001 与清理追踪集合（createdProjectIds / createdWorkspaceIds）。
 */
export async function runMrw001E2eCases({ // 导出 MRW-001 浏览器 E2E 主执行入口
  browser, // 当前 Playwright Browser 实例（TC-MRW001-14 需新 Chrome context）
  page, // 当前已登录隔离 daemon 的主页面
  report, // 共享 E2E 报告对象
  runId, // 本次唯一 RUN_ID
  paseoAppUrl, // Paseo Web App URL（新 context 登录用）
  daemonHost, // 临时隔离 daemon 主机（127.0.0.1）
  daemonPort, // 临时隔离 daemon 端口
  tmpPaseoHome, // 临时隔离 TMP_PASEO_HOME
  effectiveWorkspaceBaseDir, // 临时隔离多仓聚合父目录
  pluginRootDir, // 当前插件源码根路径（用于静态核查三处共用 AddProjectModal）
  dualSetName, // Case 2 已创建的双仓模板名称
  singleWorkspaceId, // 预创建的单仓对照工作区 ID
  fixtures, // setupMrw001Fixtures 返回的全量夹具对象
  u4BeforeSnapshot, // 启动前真实 ~/.paseo 基线快照
  u4GateEvidence, // 启动后注册前 U4 硬门槛实测证据
  createdProjectIds, // 主脚本清理用 Project ID 列表（就地追加）
  createdWorkspaceIds, // 主脚本清理用 Workspace ID 列表（就地追加）
  paseoArgs, // 隔离模式 CLI 参数构造器
  execSafe, // 安全无 shell 命令执行器
  realTmpDir, // 安全固定 cwd
  isStrictSubpath, // 白名单子路径校验器
  capture, // 截屏并采样 DOM 指标辅助
  openSettingsSubPage, // 打开 Settings 子页辅助
  closeSettingsToMain, // 退出 Settings 回到主工作区辅助
  clickFirstMatching, // 候选定位器点击辅助
  switchSidebarView, // 切换侧边栏视图辅助
}) { // 主函数主体开始
  // 初始化全部 MRW-001 用例报告槽位，保证任一环节中断都有明确状态与详情
  for (const id of MRW001_CASE_IDS) { // 遍历 10 条必测用例
    report.cases[id] = { status: "BLOCKED", details: "尚未到达此用例", checks: [] }; // 预设初始阻塞槽位
  } // 结束槽位初始化

  const evidence = (report.mrw001 = { // 在报告中挂接 MRW-001 独立结构化证据对象
    runId, // 本次运行 ID
    u4Gate: u4GateEvidence, // 记录注册前硬门槛证据
    u4PostRegister: null, // 注册后真实 ~/.paseo 零污染复核证据
    u4TmpHomeProjectCheck: null, // 临时实例唯一落点校验结果
    u4PostCleanup: null, // 清理后真实 ~/.paseo 复核结果（由主脚本 finally 填充）
    createdMultiWorkspaceDirs: [], // 记录本套件创建的全部多仓聚合目录（供 finally 安全回收）
    uniqueTokens: [ // 汇总本次测试唯一污染排查标识（注册出新 Project ID 后动态追加）
      runId, // 运行时间戳 ID
      `new-${runId}`, // 未注册仓 1 目录名
      `attach-${runId}`, // 未注册仓 2 目录名
      `set-${runId}`, // 未注册仓 3 目录名
      fixtures.unregistered.newRepo.realPath, // 未注册仓 1 物理路径
      fixtures.unregistered.attachRepo.realPath, // 未注册仓 2 物理路径
      fixtures.unregistered.setRepo.realPath, // 未注册仓 3 物理路径
      resolveRealPathSafe(tmpPaseoHome), // 临时隔离 home 物理路径
    ], // 结束唯一标识初始集合
    observations: {}, // 各用例关键观测值（工作区 ID、Git SHA、分支名、别名等）
  }); // 结束证据对象初始化

  // 登记单条用例执行与异常归类封装，保障独立用例互不连坐
  const runCase = async (caseId, fn, screenshotName) => { // 定义单用例执行器
    const slot = report.cases[caseId]; // 获取对应报告槽位
    const checks = []; // 收集当前用例全部细分断言结果
    const check = async (name, task) => { // 细分断言记录器
      try { // 执行单步断言
        await task(); // 等待断言通过
        checks.push({ name, status: "PASS" }); // 记通过
      } catch (err) { // 捕获断言失败或环境阻塞
        checks.push({ // 记录失败或阻塞详情
          name, // 步骤名
          status: err?.blocked ? "BLOCKED" : "FAIL", // 区分阻塞与失败
          details: String(err?.message || err).slice(0, 1200), // 截断错误详情防报告爆炸
        }); // 结束记录
        throw err; // 中止当前用例余下依赖步骤（外层 catch 会捕获并继续下一独立用例）
      } // 结束捕获
    }; // 结束 check 定义

    try { // 运行用例回调
      await fn(check); // 执行用例体
    } catch (err) { // 捕获未在 check 中记录的顶层异常
      if (checks.length === 0 || checks[checks.length - 1].status === "PASS") { // 避免重复追加已记录的 check 失败
        checks.push({ // 记录顶层失败
          name: "用例执行异常", // 统一标签
          status: err?.blocked ? "BLOCKED" : "FAIL", // 状态分类
          details: String(err?.message || err).slice(0, 1200), // 截断错误信息
        }); // 结束记录
      } // 结束去重判断
    } finally { // 无论成功失败都按需采集截图证据
      if (screenshotName) { // 指定截图文件名时落盘
        try { // 容错截图防止页面已关闭时二次抛错
          report.artifacts.push(await capture(screenshotName)); // 保存截图与 DOM 指标
        } catch { // 忽略截图异常
          // ignore screenshot error
        } // 结束容错
      } // 结束截图判断
      slot.checks = checks; // 写入细分断言列表
      slot.status = checks.some((c) => c.status === "FAIL") // 任一 FAIL 判 FAIL
        ? "FAIL" // 用例失败
        : checks.some((c) => c.status === "BLOCKED") // 否则任一 BLOCKED 判 BLOCKED
          ? "BLOCKED" // 用例阻塞
          : checks.length > 0 // 全部检查均 PASS 且至少执行 1 项
            ? "PASS" // 用例通过
            : "BLOCKED"; // 零执行按阻塞处理
      slot.details = checks.map((c) => `${c.status}:${c.name}${c.details ? `(${c.details.slice(0, 160)})` : ""}`).join(" | "); // 汇总精简详情
    } // 结束 finally 结算
  }; // 结束 runCase 封装

  // 记录当前已知全部工作区 ID，供后续精确识别每次新建的工作区
  const knownWorkspaceIds = new Set( // 初始化已知工作区集合
    JSON.parse(execSafe("paseo", paseoArgs(["workspace", "ls", "--json"]), { cwd: realTmpDir })) // 读取初始工作区列表
      .map((w) => w?.workspaceId) // 提取 ID
      .filter(Boolean), // 过滤空项
  ); // 结束初始化

  // 辅助：创建后登记新工作区 ID 与目录（供清理和后续断言复用）
  const trackCreatedWorkspace = (wsRecord) => { // 定义新建工作区登记函数
    if (!wsRecord?.workspaceId) return; // 无效记录跳过
    knownWorkspaceIds.add(wsRecord.workspaceId); // 加入已知集合防止下次误匹配
    if (!createdWorkspaceIds.includes(wsRecord.workspaceId)) { // 去重加入主脚本清理数组
      createdWorkspaceIds.push(wsRecord.workspaceId); // 供 finally 归档清理
    } // 结束去重
    if (!evidence.uniqueTokens.includes(wsRecord.workspaceId)) { // TC-MRW001-18/23：将隔离新建 workspaceId 纳入真实 ~/.paseo 零污染检测标识集
      evidence.uniqueTokens.push(wsRecord.workspaceId); // 防止隔离测试工作区误写入真实 workspaces.json 漏检
    } // 结束测试工作区标识登记
    const wsDir = wsRecord.cwd || wsRecord.directory; // 读取工作区物理目录
    if (wsDir && isStrictSubpath(wsDir, [effectiveWorkspaceBaseDir])) { // 仅登记隔离聚合父目录下的真实目录
      evidence.createdMultiWorkspaceDirs.push(wsDir); // 供 finally 经 safeRmUnder 回收
    } // 结束目录登记
  }; // 结束登记函数

  // 建立到临时隔离 daemon 的直连 DaemonClient（供 TC-MRW001-20/21 调用插件只读/移除 RPC 核验）
  const daemonClient = new DaemonClient({ // 初始化隔离 daemon RPC 客户端
    url: `ws://${daemonHost}:${daemonPort}/ws`, // 连接临时回环端口
    clientId: crypto.randomUUID(), // 独立客户端 ID
    clientType: "cli", // CLI 类型客户端
    connectTimeoutMs: 8000, // 8s 连接超时
    reconnect: { enabled: false }, // 验收脚本禁用自动重连
  }); // 结束客户端构造
  let daemonClientConnected = false; // 标记连接态便于 finally 关闭

  try { // 包裹全部 MRW-001 用例，确保退出前断开 daemonClient
    await daemonClient.connect(); // 连接临时隔离 daemon
    daemonClientConnected = true; // 标记已连接

    // =========================================================================
    // TC-MRW001-13 · 四入口、搜索、手选形态推导、单/双仓模板与 URL params 兼容
    // =========================================================================
    const singleSetName = `Single-Set-${runId}`; // 1 仓模板名称（验证 1 仓模板进 multi 态与退出模板回 single 态）
    await runCase(
      "TC-MRW001-13", // 用例编号
      async (check) => { // 用例步骤
        // 前置：通过真实 RepoSetsScreen UI 创建一个仅含 svc-a 的 1 仓模板
        await check("创建 1 仓模板 Single-Set", async () => { // 步骤：创建 1 仓模板
          await openMultiRepoSettingsPage(page, openSettingsSubPage, clickFirstMatching); // 打开插件设置页
          await visText(page, "新建组合", { exact: false }).last().click({ timeout: 6000 }); // 打开新建模板弹窗
          await visPlaceholder(page, "例如：订单支付联调组合").last().fill(singleSetName); // 填写 1 仓模板名称
          await visPlaceholder(page, "简要说明该组合涵盖的服务职责").last().fill("MRW-001 单仓模板验收"); // 填写描述
          await visText(page, `paseo-e2e-repos-${runId}/svc-a`, { exact: false }).last().click({ timeout: 6000 }); // 仅勾选 svc-a
          await visText(page, "保存模板", { exact: false }).last().click({ timeout: 6000 }); // 保存模板
          await vis(page, '[role="dialog"]').first().waitFor({ state: "hidden", timeout: 8000 }).catch(() => {}); // 等待内层模板 Modal 彻底关闭卸载避免遮挡后续退出设置
          await visText(page, singleSetName, { exact: false }).last().waitFor({ state: "visible", timeout: 8000 }); // 等待模板卡片出现在设置列表
          await closeSettingsToMain(page); // 返回主工作区
        }); // 结束 1 仓模板准备

        // 从临时 settings.json 只读解析双仓模板真实 ID（供 params.setId URL 校验）
        const settingsJsonPath = path.join(tmpPaseoHome, "plugin-settings", "paseo-multi-repo", "settings.json"); // 临时设置文件路径
        const settingsObj = JSON.parse(fs.readFileSync(settingsJsonPath, "utf8")); // 读取已持久化模板列表
        const dualSetRecord = (settingsObj?.values?.repositorySets || []).find((s) => s.name === dualSetName); // 查找双仓模板
        assert.ok(dualSetRecord?.id, `临时 settings.json 中应存在双仓模板 ${dualSetName}`); // 确认双仓模板 ID 存在

        // 验证 4 个创建入口均进入同一重构向导
        await check("入口 1/2/3/4 均打开同一重构向导", async () => { // 逐一触发四入口
          // 入口 1：Multi-Repo 自定义侧栏顶部「新建工作区」
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 触发入口 2（自定义侧栏）
          const wizardUrl = page.url(); // 记录标准向导 URL

          // 入口 2：侧栏头部 SidebarHeaderItem（先离开向导进入单仓对照工作区，避免点击当前页入口无导航变化）
          if (singleWorkspaceId) { // 跳往单仓对照工作区作为中转页（保留 /h/<hostId> 路由前缀）
            await gotoWithTransientRetry(page, buildHostWorkspaceUrl(wizardUrl, singleWorkspaceId), { waitUntil: "domcontentloaded", timeout: 30_000 }); // 导航至单仓工作区（带外网瞬态重试）
            await page.waitForTimeout(800); // 等待主工作区稳定
          } // 结束中转导航
          await openWizardFromPluginSidebarHeader(page, 9000); // 复用侧栏头部插件 SidebarHeaderItem 精准点击并验证非 /new 与向导就绪

          // 入口 3：Command Center（Cmd+K / Ctrl+K）精准定位并点击插件「新建工作区」
          if (singleWorkspaceId) { // 再次切回单仓工作区确保路由实际切换（保留 /h/<hostId> 路由前缀）
            await gotoWithTransientRetry(page, buildHostWorkspaceUrl(wizardUrl, singleWorkspaceId), { waitUntil: "domcontentloaded", timeout: 30_000 }); // 跳转（带瞬态重试）
            await page.waitForTimeout(700); // 等待页面稳定
          } // 结束中转
          await openWizardViaCommandCenter(page, 9000); // 复用 Command Center 精准点击辅助打开插件向导

          // 入口 4：Changes Panel 空态入口（在单仓工作区打开 Multi-Repo Changes 面板后点击创建按钮）
          let changesPanelEntryOk = false; // 记录 Changes Panel 入口触发结果
          if (singleWorkspaceId) { // 仅当存在单仓对照工作区时测试单仓空态入口（保留 /h/<hostId> 路由前缀）
            await gotoWithTransientRetry(page, buildHostWorkspaceUrl(wizardUrl, singleWorkspaceId), { waitUntil: "domcontentloaded", timeout: 30_000 }); // 进入单仓工作区（带瞬态重试）
            await page.waitForTimeout(900); // 等待工作区面板加载
            const panelTabClicked = await clickFirstMatching( // 点击 Multi-Repo Changes 面板页签/按钮
              page, // 页面对象
              [ // 候选定位器
                (p) => p.locator('[aria-label*="Multi-Repo Changes"]'), // 按无障碍标签匹配
                (p) => p.getByText("Multi-Repo Changes", { exact: false }), // 按面板标题匹配
              ], // 结束候选
              5000, // 超时
            ); // 结束点击
            if (panelTabClicked) { // 面板打开后点击空态引导创建按钮
              await page.waitForTimeout(600); // 等待空态卡片渲染
              const emptyBtn = visRole(page, "button", { name: "新建多仓工作区", exact: true }).last(); // TC13 只命中 Changes 空态 CTA；侧栏项目行的「在…新建工作区」会打开原生向导。
              if (await emptyBtn.isVisible().catch(() => false)) { // 找到空态创建按钮
                await emptyBtn.click({ timeout: 5000 }); // 点击打开向导
                await waitForWizardReady(page, 9000); // 验证打开同一重构向导
                changesPanelEntryOk = true; // 标记入口 4 通过
              } // 结束按钮点击
            } // 结束面板触发
          } // 结束单仓工作区判断
          if (!changesPanelEntryOk) { // 若当前视口隐藏了 explorer panel tab，记录清晰诊断并回到向导继续后续断言
            throw Object.assign(new Error("单仓工作区未找到可点击的 Multi-Repo Changes 面板入口或空态创建按钮"), { blocked: false }); // 真实报错不静默吞掉
          } // 结束入口 4 门禁
        }); // 结束四入口校验

        // 空态不可提交且无顶部单/多仓模式切换按钮
        await check("空态不可提交且无顶部单/多仓显式切换", async () => { // 步骤：空态检查
          await expectNoLegacyModeToggle(page); // 验证顶部已彻底移除旧单/多仓模式按钮
          const badgeText = await vis(page, '[aria-label^="当前形态 "]').last().innerText(); // 读取当前活跃屏幕状态徽标
          assert.ok(badgeText.includes("未选仓库"), `空态徽标应含「未选仓库」，实际：${badgeText}`); // 对齐 CreateWorkspaceScreen.tsx 空态徽标文案「未选仓库」（原「未选择仓库」漂移修复）
          const primaryBtn = vis(page, '[aria-label="创建并打开工作区"]').last(); // 定位当前活跃屏幕底部主按钮
          assert.equal(await isElementDisabled(primaryBtn), true, "未选择仓库时主按钮必须处于禁用态"); // 断言空态不可提交
        }); // 结束空态校验

        // 按名称与路径搜索、手选 1->2->1 形态推导与一键清空
        await check("搜索过滤、手选 1->2->1 推导与一键清空", async () => { // 步骤：搜索与形态推导
          const searchInput = vis(page, '[aria-label="搜索本地 Git 仓库"]').last(); // 定位活跃屏幕仓库搜索框
          await searchInput.fill("single-svc"); // 按仓库名搜索
          await page.waitForTimeout(300); // 等待过滤生效
          assert.equal(await vis(page, '[role="checkbox"][aria-label="选择仓库 single-svc"]').last().isVisible(), true, "按名称搜索应展示 single-svc"); // 断言命中
          assert.equal(await vis(page, '[role="checkbox"][aria-label="选择仓库 svc-a"]').count(), 0, "按名称搜索不应展示未匹配的 svc-a"); // 断言排除

          await searchInput.fill(`paseo-e2e-repos-${runId}/svc-a`); // 按路径子串搜索
          await page.waitForTimeout(300); // 等待过滤
          assert.equal(await vis(page, '[role="checkbox"][aria-label="选择仓库 svc-a"]').last().isVisible(), true, "按路径搜索应命中 svc-a"); // 断言路径命中

          await searchInput.fill(`__no_such_repo_${runId}__`); // 输入无匹配词验证空态
          await page.waitForTimeout(300); // 等待空态渲染
          assert.equal(await visText(page, "未找到匹配", { exact: false }).last().isVisible(), true, "搜索无命中时应展示清晰空态提示"); // 断言搜索空态

          await vis(page, '[aria-label="清空仓库搜索"]').last().click({ timeout: 5000 }); // 一键清空搜索词
          await page.waitForTimeout(300); // 等待列表恢复

          // 手选 1 仓 -> single，加选第 2 仓 -> multi，退回 1 仓 -> single，点击清空 -> empty
          await setWizardRepoChecked(page, { displayName: "svc-a", checked: true }); // 选 1 仓
          assert.ok((await vis(page, '[aria-label^="当前形态 "]').last().innerText()).includes("单仓库"), "手选 1 仓应进入 single 态"); // 断言 single
          await setWizardRepoChecked(page, { displayName: "svc-b", checked: true }); // 选 2 仓
          assert.ok((await vis(page, '[aria-label^="当前形态 "]').last().innerText()).includes("多仓库聚合 · 2 仓"), "手选 2 仓应进入 multi 态"); // 断言 multi
          await setWizardRepoChecked(page, { displayName: "svc-b", checked: false }); // 取消第 2 仓回到 1 仓
          assert.ok((await vis(page, '[aria-label^="当前形态 "]').last().innerText()).includes("单仓库"), "退回 1 仓应恢复 single 态"); // 断言回到 single
          await vis(page, '[aria-label="清空已选仓库"]').last().click({ timeout: 5000 }); // 点击一键清空
          await page.waitForTimeout(250); // 等待状态复位
          assert.ok((await vis(page, '[aria-label^="当前形态 "]').last().innerText()).includes("未选仓库"), "清空后应恢复 empty 空态（徽标「未选仓库」）"); // 对齐 CreateWorkspaceScreen.tsx 空态徽标文案
        }); // 结束搜索与推导校验

        // 1 仓模板进 multi 保留 setId + 退出模板回 single + 双仓模板批量勾选与再点取消
        await check("1 仓模板与双仓模板切换及退出模板语义", async () => { // 步骤：模板验证
          await vis(page, `[aria-label="仓库组模板 ${singleSetName}"]`).last().click({ timeout: 6000 }); // 点击活跃屏幕内 1 仓模板 Chip
          await page.waitForTimeout(300); // 等待状态更新
          assert.ok((await vis(page, '[aria-label^="当前形态 "]').last().innerText()).includes("多仓库聚合 · 1 仓"), "套用 1 仓模板必须进入 multi 态并显示 1 仓"); // 断言 1 仓模板进 multi
          const exitTplBtn = vis(page, '[aria-label="退出模板"]').last(); // 定位可见退出模板按钮（标志保留 setId 关联）
          assert.equal(await exitTplBtn.isVisible(), true, "套用 1 仓模板时必须提供「退出模板」按钮以证明保留 setId"); // 断言保留 setId
          await exitTplBtn.click({ timeout: 5000 }); // 点击退出模板
          await page.waitForTimeout(250); // 等待重推导
          assert.ok((await vis(page, '[aria-label^="当前形态 "]').last().innerText()).includes("单仓库"), "退出 1 仓模板后保留已选 1 仓并应退回 single 态"); // 断言回到 single

          const dualChip = vis(page, `[aria-label="仓库组模板 ${dualSetName}"]`).last(); // 定位可见双仓模板 Chip
          await dualChip.click({ timeout: 6000 }); // 点击套用双仓模板
          await page.waitForTimeout(300); // 等待批量勾选
          assert.equal(await visText(page, "已选 2 个", { exact: false }).last().isVisible(), true, "双仓模板应准确批量勾选 2 个仓库"); // 断言 2 仓勾选
          assert.ok((await vis(page, '[aria-label^="当前形态 "]').last().innerText()).includes("多仓库聚合 · 2 仓"), "双仓模板应进入 multi · 2 仓态"); // 断言 multi
          await dualChip.click({ timeout: 6000 }); // 再次点击同一双仓模板 Chip 取消选择
          await page.waitForTimeout(300); // 等待清空
          assert.ok((await vis(page, '[aria-label^="当前形态 "]').last().innerText()).includes("未选仓库"), "再次点击已激活模板 Chip 应取消选择恢复空态（徽标「未选仓库」）"); // 对齐 CreateWorkspaceScreen.tsx 空态徽标文案
        }); // 结束模板验证

        // 经宿主 URL 打开带 params.setId 与旧 params.mode 的向导，验证预选一致且零页面异常
        await check("宿主 URL params.setId 与旧 params.mode 兼容", async () => { // 步骤：URL 参数兼容
          const beforePageErrs = report.pageErrors.length; // 记录跳转前页面异常计数
          const paramUrl = new URL(page.url()); // 读取当前向导完整 URL
          paramUrl.searchParams.set("setId", dualSetRecord.id); // 注入合法模板 setId
          paramUrl.searchParams.set("mode", "single"); // 注入历史旧参数 mode=single（应静默忽略）
          await gotoWithTransientRetry(page, paramUrl.toString(), { waitUntil: "domcontentloaded", timeout: 30_000 }); // TC-MRW001-13/14：经宿主路由打开带参向导（含外网瞬态抖动重试）
          await waitForWizardReady(page, 10_000); // 等待向导挂载完成
          await visText(page, "已选 2 个", { exact: false }).last().waitFor({ state: "visible", timeout: 8000 }); // 等待模板自动预选生效
          assert.ok((await vis(page, '[aria-label^="当前形态 "]').last().innerText()).includes("多仓库聚合 · 2 仓"), "params.setId 应预选双仓模板且忽略旧 params.mode=single"); // 断言预选一致
          assert.equal(report.pageErrors.length, beforePageErrs, "带旧 params.mode 参数打开向导不得触发页面异常"); // 断言零 pageError
          evidence.observations.tc13 = { dualSetId: dualSetRecord.id, singleSetName, paramUrl: paramUrl.toString() }; // 记录观测证据
          await clearWizardSelectionIfPresent(page); // QA R5 修复：断言通过后清空 URL 预选的双仓模板，避免遗留选仓污染后续 TC-15
          if (singleWorkspaceId) { // 导航回普通主工作区以离开带 ?setId=... 的向导 URL，杜绝后续用例复用带参向导
            await gotoWithTransientRetry(page, buildHostWorkspaceUrl(page.url(), singleWorkspaceId), { waitUntil: "domcontentloaded", timeout: 30_000 }); // 跳转回普通单仓工作区（自动清除 query 参数）
            await page.waitForTimeout(700); // 等待普通主工作区稳定加载
          } // 结束 TC-13 后置脏状态清理
        }); // 结束 URL 参数校验
      },
      "mrw001-13-wizard-entries-and-templates.png", // 留存用例截图
    ); // 结束 TC-MRW001-13

    // =========================================================================
    // TC-MRW001-14 · 单仓两步创建（使用全新 Chrome context 验证默认态与零 alias / 单目标分支框）
    // =========================================================================
    await runCase(
      "TC-MRW001-14", // 用例编号
      async (check) => { // 用例步骤
        let freshContext = null; // 独立干净 Chrome context（无历史 localStorage 干扰）
        let freshPage = null; // 独立干净页面句柄（供 finally 截取新 context 真实画面）
        try { // 在独立 context 内验证首次开箱两步创建
          freshContext = await browser.newContext({ viewport: { width: 1440, height: 900 } }); // 启动全新上下文
          freshPage = await freshContext.newPage(); // 打开新页面
          await gotoWithTransientRetry(freshPage, paseoAppUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }); // TC-MRW001-14：打开 Paseo Web App（捕获 ERR_CONNECTION_CLOSED/RESET/TIMED_OUT 最多重试 3 次）
          await freshPage.getByText("直接连接", { exact: false }).waitFor({ timeout: 20_000 }); // 等待欢迎连接页
          await freshPage.getByText("直接连接", { exact: false }).click(); // 选择直接连接
          await freshPage.waitForTimeout(300); // 等待表单渲染
          await freshPage.locator('input[aria-label="Host"], input[type="url"]').first().fill(daemonHost); // 填写临时回环主机
          await freshPage.locator('input[aria-label="端口"]').first().fill(String(daemonPort)); // 填写临时回环端口
          await freshPage.getByText("连接", { exact: true }).click(); // 提交无密码直连
          await freshPage.waitForFunction(() => !window.location.pathname.includes("/welcome"), null, { timeout: 20_000 }); // 等待进入主界面
          await freshPage.getByText("新建工作区", { exact: false }).first().waitFor({ timeout: 12_000 }); // 等待插件入口就绪
          await freshPage.waitForTimeout(500); // 等待客户端状态同步

          // QA R5 修复：新 Chrome context 直连后停在 /open-project，Meta+k 搜 multi-repo 无法命中；改点左侧栏「计划」下方已渲染可见的插件 SidebarHeaderItem「新建工作区」进入空向导
          await openWizardFromPluginSidebarHeader(freshPage, 10_000); // 点击插件 SidebarHeaderItem 并断言 URL 非 /new、搜索框与形态徽标均可见

          // 步 1：仅勾选 single-svc；点击主按钮前断言默认 Worktree、高级区折叠且可提交
          let createdWs = null; // 承接新建单仓工作区记录
          await check("空向导两步创建 single-svc 并核验真实标题与 Git 分支", async () => { // 步 1+2 验证
            await setWizardRepoChecked(freshPage, { displayName: "single-svc", checked: true }); // 步 1：勾选 single-svc
            await waitForWizardBranchesIdle(freshPage); // 等待默认自动避冲突探测完成
            const branchOffRadio = vis(freshPage, '[role="radio"][aria-label="新建 Worktree 分支"]').last(); // 定位当前可见默认分段
            assert.equal(await branchOffRadio.getAttribute("aria-checked"), "true", "新 context 默认单仓模式必须为「新建 Worktree 分支」"); // 断言默认模式
            const advToggle = vis(freshPage, '[aria-label="高级设置"]').last(); // 定位当前可见高级设置开关
            assert.equal(await advToggle.getAttribute("aria-expanded"), "false", "默认进入时高级设置必须处于折叠态"); // 断言折叠
            const primaryBtn = vis(freshPage, '[aria-label="创建并打开工作区"]').last(); // 定位当前可见主按钮
            assert.equal(await isElementDisabled(primaryBtn), false, "勾选 single-svc 后无需额外输入即可提交"); // 断言可直接提交

            await primaryBtn.click({ timeout: 6000 }); // 步 2：直接点击主按钮提交
            createdWs = await waitForNewWorkspaceRecord({ // 捕获新建单仓工作区记录
              page: freshPage, // 新上下文页面
              knownIds: knownWorkspaceIds, // 排除已有 ID
              paseoArgs, // 隔离 CLI 参数
              execSafe, // 执行器
              realTmpDir, // 安全目录
            }); // 结束等待
            trackCreatedWorkspace(createdWs); // 登记以便 finally 归档清理
            const wsTitle = String(createdWs.title || createdWs.name || "").trim(); // 读取实际工作区标题
            assert.equal(wsTitle, "single-svc", `单仓留空标题创建后工作区标题应为仓库名 single-svc，实际：${wsTitle}`); // 断言标题为仓库名
            const wsDir = createdWs.cwd || createdWs.directory; // 读取新 worktree 目录
            assert.ok(wsDir && fs.existsSync(wsDir), `新单仓 worktree 目录应存在：${wsDir}`); // 断言目录存在
            const actualBranch = execSafe("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: oneRepoWorktree(createdWs, fixtures.singleSvc.realPath) }).trim(); // MRS 容器根内的唯一子仓持有真实分支。
            assert.match(actualBranch, AUTO_BRANCH_REGEX, `自动创建的 Git 分支应符合 feat/ws-MMDD-xxxx，实际：${actualBranch}`); // 断言分支格式
            assert.notEqual(actualBranch, fixtures.singleSvc.occupiedBranch, "自动创建分支不得与已占用分支冲突"); // 断言非占用分支
            evidence.observations.tc14 = { workspaceId: createdWs.workspaceId, title: wsTitle, cwd: wsDir, branch: actualBranch }; // 留存观测值
          }); // 结束两步创建断言

          // 另开一个向导回合展开高级设置，核实零 alias 与仅 1 个可编辑目标分支输入
          await check("单仓高级设置零 alias 且仅 1 个可编辑目标分支输入", async () => { // 表单结构精简验证
            await openWizardFromPluginSidebarHeader(freshPage, 10_000); // QA R5 修复：复用插件 SidebarHeaderItem 重进向导并断言 URL 非 /new、搜索框与形态徽标可见
            await setWizardRepoChecked(freshPage, { displayName: "single-svc", checked: true }); // 勾选 single-svc
            await setAdvancedSectionExpanded(freshPage, true); // 展开高级设置
            assert.equal(await vis(freshPage, '[aria-label^="子仓别名"]').count(), 0, "单仓高级设置严禁展示子仓别名 alias 输入框"); // 断言零 alias
            assert.equal(await visText(freshPage, "目录别名", { exact: false }).count(), 0, "单仓高级设置严禁出现目录别名文案"); // 断言无 alias 文案
            assert.equal(await vis(freshPage, '[aria-label="目标分支"]').count(), 1, "单仓高级设置目标分支输入框必须恰好有 1 个"); // 断言单分支框
            assert.equal(await vis(freshPage, '[aria-label="统一目标分支"]').count(), 0, "单仓模式不得再叠加统一目标分支框"); // 断言无重复分支框
          }); // 结束表单精简断言
        } finally { // 关闭新 context 前始终对当前活跃 freshPage 截屏留证（无论成功或失败），防止误截主 page
          if (freshPage) { // 存在新上下文页面时优先采样其真实画面
            try { // 容错截屏防止页面已提前关闭导致二次异常
              report.artifacts.push(await capture("mrw001-14-single-two-step.png", freshPage)); // 保存新 context 真实画面与 DOM 指标
            } catch { // 忽略截屏瞬态异常
              // ignore freshPage screenshot error
            } // 结束容错
          } // 结束新页截图
          if (freshContext) await freshContext.close().catch(() => {}); // 安全关闭新上下文释放资源
        } // 结束新上下文生命周期
      },
      null, // 禁止 runCase 用主 page 覆盖 freshPage 截图
    ); // 结束 TC-MRW001-14

    // =========================================================================
    // TC-MRW001-15 · 中文命名、目录撞名自动换 4 位后缀重试与折叠冲突外露一键避冲突
    // =========================================================================
    await runCase(
      "TC-MRW001-15", // 用例编号
      async (check) => { // 用例步骤
        // 1) 单仓新 Worktree 连续创建两次「支付联调」
        await check("单仓连续两次创建中文标题「支付联调」均生成合法且互异 slug/分支", async () => { // 单仓双回合验证
          const singleRuns = []; // 保存两次创建的目录名与分支
          for (let i = 0; i < 2; i++) { // 连续执行两次独立创建
            await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
            await clearWizardSelectionIfPresent(page); // QA R5 修复：若存在残留已选仓库则先清空，确保单仓用例从严格 empty 空态起步
            await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc
            await waitForWizardBranchesIdle(page); // 等待分支列表就绪
            await setAdvancedSectionExpanded(page, true); // 展开高级区填写中文标题
            await vis(page, '[aria-label="工作区标题"]').last().fill("支付联调"); // 在当前可见屏幕填入纯中文标题
            await page.waitForTimeout(250); // 等待自动 slug 联动
            await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 点击可见主按钮提交创建
            const ws = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 捕获新工作区
            trackCreatedWorkspace(ws); // 登记清理
            const wsDir = ws.cwd || ws.directory; // 读取目录路径
            const dirBase = path.basename(wsDir); // 提取工作区目录名
            const branch = execSafe("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: oneRepoWorktree(ws, fixtures.singleSvc.realPath) }).trim(); // TC15 隔离单仓使用聚合容器，中文标题分支断言读取唯一真实子仓。
            assert.match(dirBase, AUTO_SLUG_REGEX, `单仓中文标题第 ${i + 1} 次目录名应严格符合 ws-MMDD-xxxx，实际：${dirBase}`); // 校验目录名
            assert.match(branch, AUTO_BRANCH_REGEX, `单仓中文标题第 ${i + 1} 次分支应严格符合 feat/ws-MMDD-xxxx，实际：${branch}`); // 校验分支名
            singleRuns.push({ workspaceId: ws.workspaceId, dirBase, branch }); // 记录本次结果
          } // 结束双回合循环
          assert.notEqual(singleRuns[0].dirBase, singleRuns[1].dirBase, "单仓两次创建「支付联调」目录名必须互异"); // 断言目录不冲突
          assert.notEqual(singleRuns[0].branch, singleRuns[1].branch, "单仓两次创建「支付联调」分支名必须互异"); // 断言分支不冲突
          evidence.observations.tc15Single = singleRuns; // 保存观测值
        }); // 结束单仓中文命名检查

        // 2) 双仓连续创建两次「支付联调」
        await check("双仓连续两次创建中文标题「支付联调」均生成合法且互异聚合目录与分支", async () => { // 双仓双回合验证
          const multiRuns = []; // 保存两次创建记录
          for (let i = 0; i < 2; i++) { // 连续创建两次
            await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
            await clearWizardSelectionIfPresent(page); // QA R5 修复：若存在残留已选仓库则先清空，确保双仓用例从严格 empty 空态起步
            await setWizardRepoChecked(page, { displayName: "svc-a", checked: true }); // 选 svc-a
            await setWizardRepoChecked(page, { displayName: "svc-b", checked: true }); // 选 svc-b
            await waitForWizardBranchesIdle(page); // 等待分支就绪
            await vis(page, '[aria-label="工作区标题"]').last().fill("支付联调"); // 在当前可见屏幕填入纯中文标题
            await page.waitForTimeout(250); // 等待联动
            await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 点击可见主按钮提交创建
            const ws = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 捕获新多仓工作区
            trackCreatedWorkspace(ws); // 登记清理
            const wsDir = ws.cwd || ws.directory; // 读取聚合根目录
            const dirBase = path.basename(wsDir); // 提取聚合目录名
            const branchA = execSafe("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: path.join(wsDir, "svc-a") }).trim(); // 读取 svc-a 分支
            const branchB = execSafe("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: path.join(wsDir, "svc-b") }).trim(); // 读取 svc-b 分支
            assert.match(dirBase, AUTO_SLUG_REGEX, `双仓中文标题第 ${i + 1} 次聚合目录名应符合 ws-MMDD-xxxx，实际：${dirBase}`); // 校验目录
            assert.match(branchA, AUTO_BRANCH_REGEX, `双仓第 ${i + 1} 次 svc-a 分支应符合 feat/ws-MMDD-xxxx，实际：${branchA}`); // 校验 svc-a 分支
            assert.match(branchB, AUTO_BRANCH_REGEX, `双仓第 ${i + 1} 次 svc-b 分支应符合 feat/ws-MMDD-xxxx，实际：${branchB}`); // 校验 svc-b 分支
            multiRuns.push({ workspaceId: ws.workspaceId, dirBase, branchA, branchB }); // 记录结果
          } // 结束双回合循环
          assert.notEqual(multiRuns[0].dirBase, multiRuns[1].dirBase, "双仓两次创建「支付联调」聚合目录必须互异"); // 断言聚合目录互异
          assert.notEqual(multiRuns[0].branchA, multiRuns[1].branchA, "双仓两次创建「支付联调」分支必须互异"); // 断言分支互异
          evidence.observations.tc15Multi = multiRuns; // 保存观测值
        }); // 结束双仓中文命名检查

        // 3) 仅聚合目录撞名时自动换合法 4 位后缀重试成功且既有目录无损
        await check("预置同名聚合目录触发自动换 4 位后缀重试成功且哨兵目录完好无损", async () => { // 目录撞名重试真实验证
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
          await clearWizardSelectionIfPresent(page); // QA R5 修复：若存在残留已选仓库则先清空，确保撞名重试用例从严格 empty 空态起步
          await setWizardRepoChecked(page, { displayName: "svc-a", checked: true }); // 选 svc-a
          await setWizardRepoChecked(page, { displayName: "svc-b", checked: true }); // 选 svc-b
          await waitForWizardBranchesIdle(page); // 等待分支加载完成
          await setAdvancedSectionExpanded(page, true); // 展开高级设置读取当前待提交的自动 slug
          const predictedSlug = (await vis(page, '[aria-label="工作区目录名"]').last().inputValue()).trim(); // 读取当前可见屏幕自动生成的 slug
          assert.match(predictedSlug, AUTO_SLUG_REGEX, `自动预览目录名应符合 ws-MMDD-xxxx，实际：${predictedSlug}`); // 校验自动格式
          await setAdvancedSectionExpanded(page, false); // 重新折叠保持默认自动态

          // 在隔离聚合父目录下预先占用同名目录并放入哨兵文件
          const preOccupiedDir = path.join(effectiveWorkspaceBaseDir, predictedSlug); // 构造撞名目录路径
          fs.mkdirSync(preOccupiedDir, { recursive: true }); // 预先占位
          const sentinelFile = path.join(preOccupiedDir, "sentinel.txt"); // 构造哨兵文件路径
          fs.writeFileSync(sentinelFile, `keep-intact-${runId}`, "utf8"); // 写入哨兵内容
          fixtures.preCreatedCollisionDirs.push(preOccupiedDir); // 登记清理

          await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 点击可见主按钮提交自动创建，触发 EEXIST 自动重试
          const ws = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 等待重试成功创建工作区
          trackCreatedWorkspace(ws); // 登记清理
          const actualSlug = path.basename(ws.cwd || ws.directory); // 获取重试后最终聚合目录名
          assert.notEqual(actualSlug, predictedSlug, "遇同名聚合目录应自动更换新 4 位后缀，不得覆盖原目录"); // 断言已换后缀
          assert.match(actualSlug, AUTO_SLUG_REGEX, `自动重试生成目录名仍须严格符合 ws-MMDD-xxxx，实际：${actualSlug}`); // 断言无时间戳后缀
          assert.equal(fs.readFileSync(sentinelFile, "utf8"), `keep-intact-${runId}`, "既有同名占位目录及其哨兵文件必须完好无损"); // 断言零副作用
          evidence.observations.tc15CollisionRetry = { predictedSlug, actualSlug, workspaceId: ws.workspaceId }; // 记录证据
        }); // 结束目录撞名重试验证

        // 4) 单仓与双仓折叠态分支冲突外露与「一键避冲突」恢复提交
        await check("单仓与双仓手填占用分支后折叠仍外露冲突且一键避冲突解锁", async () => { // 折叠冲突与一键避冲突验证
          // 单仓验证：手填 feat/occupied 后折叠高级区
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
          await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc
          await waitForWizardBranchesIdle(page); // 等待占用映射到达
          await setAdvancedSectionExpanded(page, true); // 展开高级设置
          await vis(page, '[aria-label="目标分支"]').last().fill(fixtures.singleSvc.occupiedBranch); // 手填已占用分支
          await page.waitForTimeout(250); // 等待校验触发
          await setAdvancedSectionExpanded(page, false); // 重新折叠高级设置验证外露告警
          const singleSubmit = vis(page, '[aria-label="创建并打开工作区"]').last(); // 定位可见主按钮
          assert.equal(await isElementDisabled(singleSubmit), true, "单仓折叠态存在分支占用冲突时主按钮必须禁用"); // 断言禁用
          const singleAvoidBtn = vis(page, '[aria-label="一键避冲突"]').last(); // 定位外露可见一键避冲突按钮
          await singleAvoidBtn.waitFor({ state: "visible", timeout: 10_000 }); // 等真实分支占用探测返回再核验折叠区冲突入口。
          assert.equal(await singleAvoidBtn.isVisible(), true, "单仓折叠态必须在主按钮上方外露「一键避冲突」"); // 断言冲突外露
          await singleAvoidBtn.click({ timeout: 5000 }); // 点击一键避冲突
          await singleSubmit.and(page.locator(':not([aria-disabled="true"]):not(:disabled)')).waitFor({ state: "visible", timeout: 10_000 }); // 等避冲突后新候选分支探测完成并真实恢复可提交。
          assert.equal(await isElementDisabled(singleSubmit), false, "单仓点击「一键避冲突」后主按钮必须恢复可用"); // 断言解锁

          // 双仓验证：对 svc-a 覆写占用分支 feat/occupied-a 后折叠高级区
          await vis(page, '[aria-label="清空已选仓库"]').last().click({ timeout: 5000 }); // 清空选仓
          await setWizardRepoChecked(page, { displayName: "svc-a", checked: true }); // 选 svc-a
          await setWizardRepoChecked(page, { displayName: "svc-b", checked: true }); // 选 svc-b
          await waitForWizardBranchesIdle(page); // 等待双仓占用映射就绪
          await setAdvancedSectionExpanded(page, true); // 展开高级设置
          await vis(page, '[aria-label="目标分支 svc-a"]').last().fill(fixtures.svcA.occupiedBranch); // 覆写 svc-a 为占用分支
          await page.waitForTimeout(250); // 等待冲突判定
          await setAdvancedSectionExpanded(page, false); // 折叠高级设置
          const multiSubmit = vis(page, '[aria-label="创建并打开工作区"]').last(); // 定位可见主按钮
          assert.equal(await isElementDisabled(multiSubmit), true, "双仓某仓覆写占用分支折叠后主按钮必须禁用"); // 断言禁用
          const multiAvoidBtn = vis(page, '[aria-label="一键避冲突"]').last(); // 定位可见一键避冲突按钮
          await multiAvoidBtn.waitFor({ state: "visible", timeout: 10_000 }); // 等真实分支占用探测返回再核验折叠区冲突入口。
          assert.equal(await multiAvoidBtn.isVisible(), true, "双仓折叠态必须外露冲突告警与「一键避冲突」"); // 断言外露
          await multiAvoidBtn.click({ timeout: 5000 }); // 点击一键避冲突
          await multiSubmit.and(page.locator(':not([aria-disabled="true"]):not(:disabled)')).waitFor({ state: "visible", timeout: 10_000 }); // 等避冲突后新候选分支探测完成并真实恢复可提交。
          assert.equal(await isElementDisabled(multiSubmit), false, "双仓点击「一键避冲突」后主按钮必须恢复可用"); // 断言恢复
        }); // 结束折叠冲突校验
      },
      "mrw001-15-chinese-and-conflict.png", // 留存截图
    ); // 结束 TC-MRW001-15

    // =========================================================================
    // TC-MRW001-16 · 直开本地复用、零新增 worktree 与跨刷新恢复单仓模式
    // =========================================================================
    await runCase(
      "TC-MRW001-16", // 用例编号
      async (check) => { // 用例步骤
        await check("三段式切换、直开本地二次复用同一 ID 且零新增 worktree 并跨刷新记忆模式", async () => { // 完整直开本地与模式持久化校验
          const beforeWorktrees = execSafe("git", ["worktree", "list", "--porcelain"], { cwd: fixtures.singleSvc.dir }).trim(); // 记录打开前 worktree 快照
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
          await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc

          // 在三个单仓分段间切换并停在「直接打开本地目录」
          await vis(page, '[role="radio"][aria-label="检出已有分支"]').last().click({ timeout: 5000 }); // 切换至检出模式
          await page.waitForTimeout(200); // 等待切换
          await vis(page, '[role="radio"][aria-label="直接打开本地目录"]').last().click({ timeout: 5000 }); // 切换至直开本地模式
          await page.waitForTimeout(250); // 等待渲染更新

          assert.equal(await vis(page, '[aria-label="高级设置"]').count(), 0, "直开本地模式不得渲染高级设置折叠区"); // 断言当前活跃屏幕无高级设置
          assert.equal(await vis(page, '[aria-label="目标分支"]').count(), 0, "直开本地模式不得渲染目标分支输入框"); // 断言当前活跃屏幕无分支输入
          const openLocalBtn = vis(page, '[aria-label="打开本地工作区"]').last(); // 定位活跃屏幕本地直开主按钮
          assert.equal(await openLocalBtn.isVisible(), true, "直开本地模式主按钮文案必须为「打开本地工作区」"); // 断言文案
          assert.equal(await isElementDisabled(openLocalBtn), false, "直开本地模式主按钮必须可点击"); // 断言可用

          // 第一次打开本地工作区
          await openLocalBtn.click({ timeout: 6000 }); // 触发首次打开
          await page.waitForFunction(() => /\/workspace\/wks_/.test(window.location.pathname), null, { timeout: 15_000 }); // 等待跳转工作区路由
          const wsId1 = page.url().match(/\/workspace\/(wks_[^/?#]+)/)?.[1]; // 提取首次打开的 workspaceId
          assert.ok(wsId1, "首次打开本地工作区必须导航到有效 workspaceId"); // 断言有效 ID
          const wsList1 = JSON.parse(execSafe("paseo", paseoArgs(["workspace", "ls", "--json"]), { cwd: realTmpDir })); // 读取 daemon 清单
          const wsRec1 = wsList1.find((w) => w.workspaceId === wsId1); // 查找对应记录
          assert.ok(wsRec1, `临时 daemon 列表应包含本地工作区 ${wsId1}`); // 断言存在
          assert.equal(resolveRealPathSafe(wsRec1.cwd || wsRec1.directory), fixtures.singleSvc.realPath, "直开本地工作区 cwd 必须等于原仓根路径"); // 断言 cwd 为仓根
          const nativeAggregateList = await daemonClient.invokePluginRpc("paseo-multi-repo", "multi_repo.list_multi_repo_workspaces", { workspaceIds: [wsId1] }); // 从隔离插件的权威聚合索引核验 Direct/Open。
          assert.equal(nativeAggregateList.workspaces.some((entry) => entry.workspaceId === wsId1), false, "直开 local 应保持原生且没有 multiRepo"); // MRS 仅转换隔离 Worktree，保持 local 原生对照。
          trackCreatedWorkspace(wsRec1); // 登记（若为新 ID）

          // 第二次打开向导验证模式恢复 + 再次打开复用同一 ID + 零新增 worktree
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 重新打开向导
          await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc
          assert.equal(await vis(page, '[role="radio"][aria-label="直接打开本地目录"]').last().getAttribute("aria-checked"), "true", "重开向导应恢复最近选中的「直接打开本地目录」模式"); // 断言重开恢复
          await vis(page, '[aria-label="打开本地工作区"]').last().click({ timeout: 6000 }); // 第二次点击打开
          await page.waitForFunction(() => /\/workspace\/wks_/.test(window.location.pathname), null, { timeout: 15_000 }); // 等待跳转
          const wsId2 = page.url().match(/\/workspace\/(wks_[^/?#]+)/)?.[1]; // 提取第二次打开的 workspaceId
          assert.equal(wsId2, wsId1, `二次打开同一本地目录必须复用同一 workspaceId（${wsId2} !== ${wsId1}）`); // 断言复用
          const afterWorktrees = execSafe("git", ["worktree", "list", "--porcelain"], { cwd: fixtures.singleSvc.dir }).trim(); // 读取打开后 worktree 列表
          assert.equal(afterWorktrees, beforeWorktrees, "直开本地目录绝不得新增任何 Git worktree"); // 断言零新增 worktree

          // 同一 Chrome context 下刷新页面验证持久化恢复（local -> reload -> checkout-branch -> reload -> 复位 branch-off）
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 回到向导页
          await page.reload({ waitUntil: "domcontentloaded" }); // 刷新浏览器页面
          await waitForWizardReady(page, 10_000); // 等待刷新后向导恢复
          await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc 展示单仓分段
          assert.equal(await vis(page, '[role="radio"][aria-label="直接打开本地目录"]').last().getAttribute("aria-checked"), "true", "刷新页面后必须仍恢复为「直接打开本地目录」"); // 断言跨刷新记忆 local

          await vis(page, '[role="radio"][aria-label="检出已有分支"]').last().click({ timeout: 5000 }); // 切换至检出已有分支
          await page.waitForTimeout(250); // 等待写入 localStorage
          await page.reload({ waitUntil: "domcontentloaded" }); // 再次刷新页面
          await waitForWizardReady(page, 10_000); // 等待向导重载
          await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc
          assert.equal(await vis(page, '[role="radio"][aria-label="检出已有分支"]').last().getAttribute("aria-checked"), "true", "切换至检出模式并刷新后必须恢复为「检出已有分支」"); // 断言跨刷新记忆 checkout-branch

          // 恢复默认「新建 Worktree 分支」模式供后续用例使用
          await vis(page, '[role="radio"][aria-label="新建 Worktree 分支"]').last().click({ timeout: 5000 }); // 恢复默认模式
          await page.waitForTimeout(200); // 等待落盘
          evidence.observations.tc16 = { reusedWorkspaceId: wsId1, worktreesUnchanged: true }; // 记录观测证据
        }); // 结束直开本地与持久化校验
      },
      "mrw001-16-local-open-and-persist.png", // 留存截图
    ); // 结束 TC-MRW001-16

    // =========================================================================
    // TC-MRW001-17 · 单/多仓可搜索基准分支真实起点 & 单仓检出本地/远端/禁选占用分支
    // =========================================================================
    await runCase(
      "TC-MRW001-17", // 用例编号
      async (check) => { // 用例步骤
        // 1) 单仓搜索基准分支 base/custom 并验证新 worktree HEAD === base/custom SHA
        await check("单仓搜索并选中 base/custom，新 worktree HEAD 严格匹配其提交", async () => { // 单仓基准分支校验
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
          await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc
          await vis(page, '[role="radio"][aria-label="新建 Worktree 分支"]').last().click({ timeout: 5000 }); // 确保处于新建 Worktree 模式
          await setAdvancedSectionExpanded(page, true); // 展开高级设置展示基准分支 BranchPicker
          await waitForWizardBranchesIdle(page); // 等待分支列表到达
          await vis(page, '[aria-label="搜索基准分支"]').last().fill("custom"); // 用关键词搜索 base/custom
          await page.waitForTimeout(250); // 等待过滤结果
          await vis(page, '[role="button"][aria-label="base/custom"]').last().click({ timeout: 6000 }); // 选中 base/custom
          await page.waitForTimeout(250); // 等待更新
          await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 提交创建
          const ws = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 捕获新工作区
          trackCreatedWorkspace(ws); // 登记清理
          const headSha = execSafe("git", ["rev-parse", "HEAD"], { cwd: oneRepoWorktree(ws, fixtures.singleSvc.realPath) }).trim(); // 基准覆写 HEAD 位于 1-repo 容器的唯一子仓。
          assert.equal(headSha, fixtures.singleSvc.baseCustomSha, `单仓基准分支起点 SHA 不符：${headSha} !== ${fixtures.singleSvc.baseCustomSha}`); // 强断言真实起点
          assert.notEqual(headSha, fixtures.singleSvc.mainSha, "验证起点确实不同于 main"); // 确认区别于 main
          evidence.observations.tc17SingleBase = { workspaceId: ws.workspaceId, headSha }; // 留存证据
        }); // 结束单仓基准分支验证

        // 2) 多仓分别搜索并应用 svc-a / svc-b 各自基准覆写，分别校验两仓 HEAD SHA
        await check("多仓分别搜索应用各仓基准分支覆写并校验真实 HEAD 提交", async () => { // 多仓基准覆写校验
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
          await setWizardRepoChecked(page, { displayName: "svc-a", checked: true }); // 选 svc-a
          await setWizardRepoChecked(page, { displayName: "svc-b", checked: true }); // 选 svc-b
          await setAdvancedSectionExpanded(page, true); // 展开高级设置
          await waitForWizardBranchesIdle(page); // 等待双仓分支到达
          await vis(page, '[aria-label="搜索基准分支（svc-a）"]').last().fill("svc-a-custom"); // 搜索 svc-a 基准分支
          await page.waitForTimeout(250); // 等待过滤
          await vis(page, '[role="button"][aria-label="base/svc-a-custom"]').last().click({ timeout: 6000 }); // 选中 svc-a 基准分支
          await vis(page, '[aria-label="搜索基准分支（svc-b）"]').last().fill("svc-b-custom"); // 搜索 svc-b 基准分支
          await page.waitForTimeout(250); // 等待过滤
          await vis(page, '[role="button"][aria-label="base/svc-b-custom"]').last().click({ timeout: 6000 }); // 选中 svc-b 基准分支
          await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 提交创建
          const ws = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 捕获新多仓工作区
          trackCreatedWorkspace(ws); // 登记清理
          const wsRoot = ws.cwd || ws.directory; // 读取聚合根目录
          const shaA = execSafe("git", ["rev-parse", "HEAD"], { cwd: path.join(wsRoot, "svc-a") }).trim(); // 读取 svc-a worktree HEAD
          const shaB = execSafe("git", ["rev-parse", "HEAD"], { cwd: path.join(wsRoot, "svc-b") }).trim(); // 读取 svc-b worktree HEAD
          assert.equal(shaA, fixtures.svcA.baseCustomSha, `svc-a 基准起点 SHA 不符：${shaA} !== ${fixtures.svcA.baseCustomSha}`); // 断言 svc-a 起点
          assert.equal(shaB, fixtures.svcB.baseCustomSha, `svc-b 基准起点 SHA 不符：${shaB} !== ${fixtures.svcB.baseCustomSha}`); // 断言 svc-b 起点
          evidence.observations.tc17MultiBase = { workspaceId: ws.workspaceId, shaA, shaB }; // 留存证据
        }); // 结束多仓基准覆写验证

        // 3) 单仓检出模式：默认预选可用非默认分支 + 占用分支展示占用路径且禁选 + 检出 local-only
        await check("单仓检出模式默认预选、占用禁选并成功检出 feat/local-only", async () => { // 检出本地分支校验
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
          await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc
          await vis(page, '[role="radio"][aria-label="检出已有分支"]').last().click({ timeout: 5000 }); // 切到检出模式
          await waitForWizardBranchesIdle(page); // 等待分支探测与默认预选完成

          // 验证默认预选了一个可用非默认分支（既非 main 亦非 feat/occupied）
          const selectedBranchBtn = vis(page, '[role="button"][aria-selected="true"]').last(); // 定位当前活跃屏幕已选中分支项
          await selectedBranchBtn.waitFor({ state: "visible", timeout: 6000 }); // 等待预选生效
          const defaultPickedLabel = (await selectedBranchBtn.getAttribute("aria-label")) || ""; // 读取预选分支标签
          assert.ok(defaultPickedLabel && !defaultPickedLabel.startsWith("main") && !defaultPickedLabel.includes("feat/occupied"), `检出模式应默认预选可用非默认分支，实际：${defaultPickedLabel}`); // 断言默认预选正确

          // 搜索 feat/occupied 断言展示占用路径且处于禁用态不可点击
          const checkoutSearch = vis(page, '[aria-label="搜索选择要检出的已有分支"]').last(); // 定位可见检出分支搜索框
          await checkoutSearch.fill("feat/occupied"); // 搜索被占用的分支
          await page.waitForTimeout(250); // 等待过滤
          const occupiedRow = vis(page, '[role="button"][aria-label^="feat/occupied 已被占用 "]').last(); // 定位可见占用行
          await occupiedRow.waitFor({ state: "visible", timeout: 6000 }); // 确认可见
          assert.equal(await isElementDisabled(occupiedRow), true, "检出模式下被占用的 feat/occupied 必须处于禁用态"); // 断言不可选
          assert.ok((await occupiedRow.innerText()).includes("占用路径："), "被占用分支必须显示占用路径提示"); // 断言展示占用路径

          // 搜索并检出 feat/local-only
          await checkoutSearch.fill("local-only"); // 搜索仅本地分支
          await page.waitForTimeout(250); // 等待过滤
          await vis(page, '[role="button"][aria-label="feat/local-only"]').last().click({ timeout: 6000 }); // 选中 feat/local-only
          await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 提交检出
          const wsLocal = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 捕获检出工作区
          trackCreatedWorkspace(wsLocal); // 登记清理
          const localDir = oneRepoWorktree(wsLocal, fixtures.singleSvc.realPath); // checkout-branch 的真实工作目录为容器子仓。
          const localBranch = execSafe("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: localDir }).trim(); // 读取检出分支名
          const localSha = execSafe("git", ["rev-parse", "HEAD"], { cwd: localDir }).trim(); // 读取检出提交哈希
          assert.equal(localBranch, "feat/local-only", `检出本地分支名应为 feat/local-only，实际：${localBranch}`); // 断言分支一致
          assert.equal(localSha, fixtures.singleSvc.localOnlySha, `检出本地分支 HEAD 不符：${localSha} !== ${fixtures.singleSvc.localOnlySha}`); // 断言提交一致
          evidence.observations.tc17CheckoutLocal = { workspaceId: wsLocal.workspaceId, localBranch, localSha, defaultPickedLabel }; // 留存证据
        }); // 结束本地检出校验

        // 4) 独立回合检出仅远端分支 origin/feat/remote-only 并校验真实 HEAD
        try { // 无论远端检出检查通过或失败，finally 均将单仓模式复位回默认「新建 Worktree 分支」，避免污染后续 TC-MRW001-18
          await check("独立回合检出远端分支 origin/feat/remote-only 并核对真实 HEAD", async () => { // 检出远端分支校验
            await openWizardFromPluginSidebar(page, closeSettingsToMain); // 新回合打开向导
            await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc
            await vis(page, '[role="radio"][aria-label="检出已有分支"]').last().click({ timeout: 5000 }); // 切到检出模式
            await waitForWizardBranchesIdle(page); // 等待分支到达
            const checkoutSearch = vis(page, '[aria-label="搜索选择要检出的已有分支"]').last(); // 定位可见搜索框
            await checkoutSearch.fill("remote-only"); // 搜索仅远端分支
            await page.waitForTimeout(250); // 等待过滤
            await vis(page, '[role="button"][aria-label="origin/feat/remote-only 远端分支"]').last().click({ timeout: 6000 }); // 选中远端分支
            await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 提交检出
            const wsRemote = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 捕获工作区
            trackCreatedWorkspace(wsRemote); // 登记清理
            const remoteSha = execSafe("git", ["rev-parse", "HEAD"], { cwd: oneRepoWorktree(wsRemote, fixtures.singleSvc.realPath) }).trim(); // TC17 远端检出的真实 HEAD 位于 1-repo 容器的唯一子仓。
            assert.equal(remoteSha, fixtures.singleSvc.remoteOnlySha, `检出远端分支 HEAD 不符：${remoteSha} !== ${fixtures.singleSvc.remoteOnlySha}`); // 断言真实起点
            evidence.observations.tc17CheckoutRemote = { workspaceId: wsRemote.workspaceId, remoteSha }; // 留存证据
          }); // 结束远端检出校验
        } finally { // 始终将单仓隔离模式复位为默认「新建 Worktree 分支」，确保后续用例起点干净
          try { // 容错复位防止二次抛错掩盖原始断言
            await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
            await setWizardRepoChecked(page, { displayName: "single-svc", checked: true }); // 勾选 single-svc 展示单仓分段
            await vis(page, '[role="radio"][aria-label="新建 Worktree 分支"]').last().click({ timeout: 5000 }); // 复位默认模式并持久化
            await page.waitForTimeout(200); // 等待持久化落盘
          } catch { // 忽略复位瞬态异常
            // ignore mode reset error
          } // 结束容错复位
        } // 结束检出模式保护块
      },
      "mrw001-17-branch-picker-and-checkout.png", // 留存截图
    ); // 结束 TC-MRW001-17

    // =========================================================================
    // TC-MRW001-18 · 向导现场新增本地项目（浏览/过滤/子目录切根）后立即创建 + U4 首次注册后即时复核
    // =========================================================================
    let registeredNewProjectId = null; // 跨 TC-MRW001-18 与 TC-MRW001-23 传递新注册 Project ID
    await runCase(
      "TC-MRW001-18", // 用例编号
      async (check) => { // 用例步骤
        await check("打开 AddProjectModal 浏览快捷根/上级/过滤、粘贴子目录切根注册并立即创建工作区", async () => { // 现场新增并创建全链路
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开空向导
          await vis(page, '[aria-label="新增本地项目"]').last().click({ timeout: 6000 }); // 打开现场新增项目弹窗
          await visText(page, "新增本地 Git 项目", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 确认弹窗就绪

          // 1) 点击一个可用快捷根，若存在子目录则进入后点「.. 上级」返回
          const firstQuickRoot = vis(page, '[aria-label^="快捷目录 "]').first(); // 定位当前可见首个快捷根 Chip
          await firstQuickRoot.waitFor({ state: "visible", timeout: 6000 }); // 确认快捷根可见
          await firstQuickRoot.click({ timeout: 5000 }); // 点击快捷根浏览
          await page.waitForTimeout(500); // 等待目录加载
          const parentBtn = vis(page, '[aria-label="返回上级目录"]').last(); // 定位可见返回上级按钮
          if (!(await isElementDisabled(parentBtn))) { // 若当前非卷根则验证返回上级可用
            await parentBtn.click({ timeout: 5000 }); // 点击返回上级目录
            await page.waitForTimeout(450); // 等待目录更新
          } // 结束上级导航测试

          // 2) 定位到 TEMP_REPO_ROOT 并过滤查找 new-${RUN_ID}，检查 Git 标记与默认分支 main
          const pathInput = vis(page, '[aria-label="本地仓库路径"]').last(); // 定位可见路径输入框
          await pathInput.fill(fixtures.tempRepoRootRealPath); // 填入临时仓父目录
          await vis(page, '[aria-label="定位路径"]').last().click({ timeout: 5000 }); // 定位浏览该父目录
          await page.waitForTimeout(600); // 等待目录条目返回
          await vis(page, '[aria-label="过滤子目录"]').last().fill(`new-${runId}`); // 按名称过滤子目录
          await page.waitForTimeout(500); // 等待防抖筛选完成
          const newRepoDirRow = vis(page, `[aria-label="new-${runId} Git 仓库"]`).last(); // 断言命中带 Git 标记的可见条目
          await newRepoDirRow.waitFor({ state: "visible", timeout: 7000 }); // 确认 Git 徽标行可见
          await newRepoDirRow.click({ timeout: 5000 }); // 点选该目录触发探测
          await visText(page, "默认分支：main", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 验证探测出默认分支 main

          // 3) 粘贴子目录 new-${RUN_ID}/src/nested 探测并验证展示实际仓根
          await pathInput.fill(fixtures.unregistered.newRepo.nestedSubdirRealPath); // 粘贴 Git 子目录路径
          await vis(page, '[aria-label="定位路径"]').last().click({ timeout: 5000 }); // 立即探测子目录
          await visText(page, "检测到为 Git 子目录", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 等待子目录提示可见
          assert.equal(await visText(page, fixtures.unregistered.newRepo.realPath, { exact: false }).last().isVisible(), true, "子目录探测必须明确展示规范仓库根目录"); // 断言展示真实仓根

          // 4) 点击「添加并选中」完成真实注册，验证弹窗关闭、向导保持且新项唯一勾选
          await vis(page, '[aria-label="添加并选中"]').last().click({ timeout: 6000 }); // 提交注册
          await visText(page, "新增本地 Git 项目", { exact: false }).first().waitFor({ state: "hidden", timeout: 10_000 }); // 等待弹窗关闭
          await waitForWizardReady(page, 6000); // 确认仍留在向导页
          await visText(page, "已选 1 个", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 确认唯一勾选 1 仓
          const newRepoRows = vis(page, `[role="checkbox"][aria-label="选择仓库 new-${runId}"]`); // 仅查询当前活跃屏幕内的新仓复选行
          assert.equal(await newRepoRows.count(), 1, `向导中 new-${runId} 应恰好展示 1 条无重复行`); // 断言无双行
          assert.equal(await newRepoRows.last().getAttribute("aria-checked"), "true", `注册后 new-${runId} 应自动处于勾选态`); // 断言自动选中

          // 5) 立即点击主按钮创建工作区，核对临时 daemon 唯一注册真实仓根且工作区归属该 Project ID
          await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 立即提交创建
          const ws = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 捕获新工作区
          trackCreatedWorkspace(ws); // 登记清理

          const tmpCheck = verifyProjectOnlyInTmpHome({ // 核对临时实例唯一落点
            tmpPaseoHome, // 临时隔离 home
            expectedRootRealPath: fixtures.unregistered.newRepo.realPath, // 期望仓根
            execSafe, // 执行器
            realTmpDir, // 安全目录
          }); // 结束唯一落点校验
          registeredNewProjectId = tmpCheck.projectId; // 保存已注册新项目 ID
          createdProjectIds.push(registeredNewProjectId); // 纳入清理删除清单
          evidence.uniqueTokens.push(registeredNewProjectId); // 加入 U4 泄露排查 token 集
          evidence.u4TmpHomeProjectCheck = tmpCheck; // 记录唯一落点证据
          oneRepoWorktree(ws, fixtures.unregistered.newRepo.realPath); // TC18 要求新注册仓是聚合容器的唯一真实子仓，先验证仓根和工作树。
          const { repos: [binding] } = JSON.parse(fs.readFileSync(path.join(ws.cwd || ws.directory, ".multi-repo.json"), "utf8")); // TC18 从容器 Meta v1 读取唯一仓库绑定以验证源项目归属。
          const hostContainerProjectId = ws.projectId || (await resolveWorkspaceProjectId({ daemonClient, tmpPaseoHome, workspaceId: ws.workspaceId })); // TC18 保留宿主容器 ID 观测以区分真实宿主与源仓项目。
          assert.equal(
            binding.projectId, // TC18 用唯一仓绑定的项目 ID 校验登记归属。
            registeredNewProjectId, // 期望归属刚注册的新项目 ID
            `立即创建的容器子仓应绑定新注册项目 ${registeredNewProjectId}，实际：${binding.projectId}`, // TC18 失败时报告值便于核对实际仓库映射。
          ); // 断言归属一致
          evidence.observations.tc18 = {
            projectId: registeredNewProjectId, // 新注册项目 ID
            workspaceProjectId: binding.projectId, // TC18 的实际源仓项目归属取持久化绑定。
            hostContainerProjectId, // TC18 另记宿主容器项目 ID 便于和源仓归属对账。
            workspaceId: ws.workspaceId, // 新建工作区 ID
            rootRealPath: tmpCheck.rootRealPath, // 规范仓根路径
          }; // 留存证据

          // 同步触发 TC-MRW001-23 注册后即时真实 ~/.paseo 零污染复核
          evidence.u4PostRegister = verifyRealHomeUnpolluted({ // 执行注册后复核
            beforeSnapshot: u4BeforeSnapshot, // 启动前基线
            uniqueTokens: evidence.uniqueTokens, // 含刚注册的唯一 Project ID 与 RUN_ID
            phaseLabel: "postRegister", // 阶段标识
          }); // 结束即时复核
          assert.equal(evidence.u4PostRegister.status, "PASS", `注册后真实 ~/.paseo 复核未通过：${evidence.u4PostRegister.reason || evidence.u4PostRegister.status}`); // 强断言零污染
        }); // 结束 TC-MRW001-18 检查
      },
      "mrw001-18-add-project-and-create.png", // 留存截图
    ); // 结束 TC-MRW001-18

    // =========================================================================
    // TC-MRW001-19 · 无效路径阻断与 ~/ 已注册项目幂等复用
    // =========================================================================
    await runCase(
      "TC-MRW001-19", // 用例编号
      async (check) => { // 用例步骤
        await check("非 Git/缺失/文件三类非法路径原值保留且禁用确认；~/ 已注册路径幂等复用且不增项目数", async () => { // 完整非法与幂等校验
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开空向导
          await vis(page, '[aria-label="新增本地项目"]').last().click({ timeout: 6000 }); // 打开新增项目弹窗
          await visText(page, "新增本地 Git 项目", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 确认弹窗打开

          const pathInput = vis(page, '[aria-label="本地仓库路径"]').last(); // 可见路径输入框
          const locateBtn = vis(page, '[aria-label="定位路径"]').last(); // 可见定位按钮

          // 逐一验证三类非法路径：保留原路径、可见中文提示、确认按钮禁用
          const invalidCases = [ // 定义三类非法路径矩阵
            { label: "非 Git 目录", value: fixtures.invalid.notARepo, expectedHint: /不是 Git 仓库|未检测到 \.git/ }, // 非 Git
            { label: "缺失路径", value: fixtures.invalid.missingPath, expectedHint: /不存在/ }, // 不存在
            { label: "普通文件", value: fixtures.invalid.plainFile, expectedHint: /不是目录|文件夹/ }, // 普通文件
          ]; // 结束矩阵定义
          for (const item of invalidCases) { // 逐项粘贴定位并断言
            await pathInput.clear(); // 改动原因：填充前显式清空路径框消除初始默认目录回填残留前缀（F3 TC-MRW001-19）；业务背景：防止 /Users/didi 与目标绝对路径拼接；影响范围：TC-MRW001-19
            await pathInput.fill(item.value); // 粘贴非法路径
            await locateBtn.click({ timeout: 5000 }); // 立即触发探测
            await page.waitForTimeout(550); // 等待探测回包渲染
            assert.equal(await pathInput.inputValue(), item.value, `${item.label} 探测失败后必须保留原始输入路径`); // 断言保留输入
            await visText(page, item.expectedHint).last().waitFor({ state: "visible", timeout: 6000 }); // 断言错误提示可见
            const confirmBtn = vis(page, '[aria-label="添加并选中"], [aria-label="直接选中"]').last(); // 定位可见确认按钮
            assert.equal(await isElementDisabled(confirmBtn), true, `${item.label} 下确认按钮必须严格禁用`); // 断言禁用
          } // 结束非法路径遍历

          // 将已注册夹具 single-svc 构造为 ~/<从 daemon 用户 home 到夹具的相对路径>
          const beforeProjectList = JSON.parse(execSafe("paseo", paseoArgs(["project", "ls", "--json"]), { cwd: realTmpDir })); // 记录当前项目清单
          const singleProjectBefore = beforeProjectList.find( // 查找既有 single-svc 项目记录
            (p) => resolveRealPathSafe(p?.path || p?.rootPath || "") === fixtures.singleSvc.realPath, // 按物理路径匹配
          ); // 结束查找
          assert.ok(singleProjectBefore?.projectId, "临时实例中应已预注册 single-svc 项目"); // 确认既有 ID 存在
          const tildeRelPath = `~/${path.relative(os.homedir(), fixtures.singleSvc.realPath)}`; // 构造 ~/ 相对路径表达

          // 第 1 次通过 ~/ 路径确认直接选中
          await pathInput.fill(tildeRelPath); // 填入 ~/ 路径
          await locateBtn.click({ timeout: 5000 }); // 触发探测
          await visText(page, "已注册", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 等待识别已注册态
          const directSelectBtn = vis(page, '[aria-label="直接选中"]').last(); // 定位可见幂等选中按钮
          await directSelectBtn.waitFor({ state: "visible", timeout: 6000 }); // 确认按钮文案切为「直接选中」
          await directSelectBtn.click({ timeout: 6000 }); // 确认幂等选中
          await visText(page, "新增本地 Git 项目", { exact: false }).first().waitFor({ state: "hidden", timeout: 8000 }); // 等待弹窗关闭
          assert.equal(await vis(page, '[role="checkbox"][aria-label="选择仓库 single-svc"]').last().getAttribute("aria-checked"), "true", "幂等选中后向导必须勾选 single-svc"); // 断言已勾选

          // 第 2 次重复添加同一目录，验证保持 1 条勾选且临时 daemon 项目总数不增、仍用原 ID
          await vis(page, '[aria-label="新增本地项目"]').last().click({ timeout: 6000 }); // 再次打开弹窗
          await vis(page, '[aria-label="本地仓库路径"]').last().fill(tildeRelPath); // 再次输入同一 ~/ 路径
          await vis(page, '[aria-label="定位路径"]').last().click({ timeout: 5000 }); // 触发探测
          await vis(page, '[aria-label="直接选中"]').last().waitFor({ state: "visible", timeout: 7000 }); // 等待按钮就绪
          await vis(page, '[aria-label="直接选中"]').last().click({ timeout: 6000 }); // 再次点击直接选中
          await visText(page, "新增本地 Git 项目", { exact: false }).first().waitFor({ state: "hidden", timeout: 8000 }); // 等待关闭
          const singleRowsAfter = vis(page, '[role="checkbox"][aria-label="选择仓库 single-svc"]'); // 仅检查活跃屏幕的 single-svc 复选行
          assert.equal(await singleRowsAfter.count(), 1, "重复添加同一项目不得出现重复仓库行"); // 断言唯一行
          assert.equal(await singleRowsAfter.last().getAttribute("aria-checked"), "true", "重复添加同一项目必须保持勾选态不反转取消"); // 断言未反选
          const afterProjectList = JSON.parse(execSafe("paseo", paseoArgs(["project", "ls", "--json"]), { cwd: realTmpDir })); // 重新读取项目列表
          assert.equal(afterProjectList.length, beforeProjectList.length, "重复添加已注册项目后临时实例项目总数不得增加"); // 断言数量不变
          const singleProjectAfter = afterProjectList.find( // 复查原项目 ID
            (p) => resolveRealPathSafe(p?.path || p?.rootPath || "") === fixtures.singleSvc.realPath, // 物理路径匹配
          ); // 结束查找
          assert.equal(singleProjectAfter?.projectId, singleProjectBefore.projectId, "已注册项目必须复用原 Project ID"); // 断言 ID 不变
          evidence.observations.tc19 = { tildeRelPath, reusedProjectId: singleProjectBefore.projectId, projectCount: afterProjectList.length }; // 留存证据
        }); // 结束 TC-MRW001-19 检查
      },
      "mrw001-19-invalid-and-idempotent.png", // 留存截图
    ); // 结束 TC-MRW001-19

    // =========================================================================
    // TC-MRW001-20 · 追加仓库弹窗与仓库组设置复用 AddProjectModal 现场新增及源码同源核对
    // =========================================================================
    let attachHostWorkspace = null; // 供 TC-MRW001-20 追加并在 TC-MRW001-21 移除与归档的多仓工作区
    let attachedRepoId = null; // 记录新追加子仓 repoId 供 TC-MRW001-21 detach 验证
    await runCase(
      "TC-MRW001-20", // 用例编号
      async (check) => { // 用例步骤
        // 1) 创建一个双仓工作区并在「挂载兄弟仓」弹窗现场注册 attach-${RUN_ID} 并追加
        await check("追加仓库弹窗现场注册 attach-${RUN_ID} 自动选中并成功追加到工作区与 Git worktree", async () => { // 追加入口校验
          const attachWsTitle = `MRW-Attach-${runId}`; // 唯一工作区标题方便侧栏精确定位
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
          await setWizardRepoChecked(page, { displayName: "svc-a", checked: true }); // 选 svc-a
          await setWizardRepoChecked(page, { displayName: "svc-b", checked: true }); // 选 svc-b
          await waitForWizardBranchesIdle(page); // 等待分支探测
          await vis(page, '[aria-label="工作区标题"]').last().fill(attachWsTitle); // 填唯一标题
          await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 创建双仓工作区
          const ws = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 捕获工作区
          trackCreatedWorkspace(ws); // 登记清理
          attachHostWorkspace = { workspaceId: ws.workspaceId, title: attachWsTitle, rootDir: ws.cwd || ws.directory }; // 保存供 TC-21 复用

          // 在侧边栏 hover 打开操作菜单 -> 挂载兄弟仓
          await openMultiWorkspaceActionMenu(page, attachWsTitle); // 打开操作菜单
          await visText(page, "挂载兄弟仓", { exact: false }).last().click({ timeout: 6000 }); // 打开 AttachRepoModal
          await visText(page, "追加子仓库到工作区", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 确认弹窗就绪

          // 点击弹窗内「新增本地项目」注册 attach-${RUN_ID}
          await vis(page, '[aria-label="新增本地项目"]').last().click({ timeout: 6000 }); // 打开嵌套 AddProjectModal
          await visText(page, "新增本地 Git 项目", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 等待新增弹窗
          await vis(page, '[aria-label="本地仓库路径"]').last().fill(fixtures.unregistered.attachRepo.realPath); // 粘贴未注册仓路径
          await vis(page, '[aria-label="定位路径"]').last().click({ timeout: 5000 }); // 探测
          await vis(page, '[aria-label="添加并选中"]').last().waitFor({ state: "visible", timeout: 7000 }); // 等待可提交
          await vis(page, '[aria-label="添加并选中"]').last().click({ timeout: 6000 }); // 注册并选中
          await visText(page, "新增本地 Git 项目", { exact: false }).first().waitFor({ state: "hidden", timeout: 10_000 }); // 等待新增弹窗关闭

          // 断言回到 AttachRepoModal 且已自动选中（出现第 2 步别名/分支配置区）
          await visText(page, "2. 配置子仓别名与分支", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 确认自动选中生效
          await visText(page, "正在检查分支占用状态...", { exact: true }).last().waitFor({ state: "hidden", timeout: 10_000 }); // TC20 注册新仓后先等默认分支占用探测收口。
          await visText(page, "确认追加", { exact: true }).last().locator('xpath=parent::*[not(@aria-disabled="true") and not(@disabled)]').click({ timeout: 10_000 }); // TC20 显式等待无按钮角色的 RN Web Pressable 可提交。
          await visText(page, "追加子仓库到工作区", { exact: false }).first().waitFor({ state: "hidden", timeout: 15_000 }); // 等待追加完成关闭

          // 通过真实 DaemonClient 插件 RPC 与真实 git worktree list 核验（list_multi_repo_workspaces 返回 { workspaceId, meta: { repos } }）
          const wsListRes = await daemonClient.invokePluginRpc("paseo-multi-repo", "multi_repo.list_multi_repo_workspaces", {}); // 读取服务端权威多仓清单
          const targetEntry = (wsListRes?.workspaces || []).find((w) => w.workspaceId === attachHostWorkspace.workspaceId); // 定位目标工作区条目
          assert.ok(targetEntry, "服务端多仓清单应包含目标工作区"); // 断言存在
          const targetRepos = targetEntry.meta?.repos || targetEntry.repos || []; // 兼容读取标准嵌套结构 meta.repos
          const attachedBinding = targetRepos.find( // 查找刚追加的子仓绑定
            (r) => resolveRealPathSafe(r.repoRoot) === fixtures.unregistered.attachRepo.realPath, // 按物理仓根匹配
          ); // 结束查找
          assert.ok(attachedBinding, "工作区仓库清单中应可见新追加的 attach-${RUN_ID} 子仓"); // 断言清单可见
          attachedRepoId = attachedBinding.id; // 记录 repoId 供 TC-21 执行移除
          assert.equal(fs.existsSync(attachedBinding.worktreePath), true, "新追加子仓的 worktree 目录应在磁盘存在"); // 断言磁盘存在
          const wtList = execSafe("git", ["worktree", "list", "--porcelain"], { cwd: fixtures.unregistered.attachRepo.dir }); // 查询真实 Git worktree
          assert.ok(wtList.includes(resolveRealPathSafe(attachedBinding.worktreePath)), "Git worktree list 中必须包含新追加 worktree"); // 断言 Git 一致

          // 将新注册的 attach Project ID 纳入清理与 U4 排查清单
          const attachPrjCheck = verifyProjectOnlyInTmpHome({ // 校验唯一注册
            tmpPaseoHome, // 隔离 home
            expectedRootRealPath: fixtures.unregistered.attachRepo.realPath, // 期望物理路径
            execSafe, // 执行器
            realTmpDir, // 安全目录
          }); // 结束校验
          createdProjectIds.push(attachPrjCheck.projectId); // 纳入清理
          evidence.uniqueTokens.push(attachPrjCheck.projectId); // 纳入 U4 检查
          evidence.observations.tc20Attach = { workspaceId: attachHostWorkspace.workspaceId, attachedRepoId, worktreePath: attachedBinding.worktreePath }; // 留存证据
        }); // 结束追加入口校验

        // 2) 仓库组设置内现场注册 set-${RUN_ID}，验证自动加入、保存重开仍在、重复选入仅 1 条
        await check("仓库组设置现场注册 set-${RUN_ID} 自动加入草稿、保存持久化且重复选入去重", async () => { // 仓库组入口校验
          const setName = `MRW-RepoSet-${runId}`; // 唯一模板名称
          await openMultiRepoSettingsPage(page, openSettingsSubPage, clickFirstMatching); // 打开插件设置页
          await visText(page, "新建组合", { exact: false }).last().click({ timeout: 6000 }); // 打开新建组合弹窗
          await visPlaceholder(page, "例如：订单支付联调组合").last().fill(setName); // 填写模板名称
          await visPlaceholder(page, "简要说明该组合涵盖的服务职责").last().fill("MRW-001 仓库组现场新增验证"); // 填写描述

          // 第 1 次点击弹窗内「新增本地项目」注册 set-${RUN_ID}
          await vis(page, '[aria-label="新增本地项目"]').last().click({ timeout: 6000 }); // 打开公共 AddProjectModal
          await visText(page, "新增本地 Git 项目", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 确认打开
          await vis(page, '[aria-label="本地仓库路径"]').last().fill(fixtures.unregistered.setRepo.realPath); // 粘贴 set-${RUN_ID}
          await vis(page, '[aria-label="定位路径"]').last().click({ timeout: 5000 }); // 探测
          await vis(page, '[aria-label="添加并选中"]').last().waitFor({ state: "visible", timeout: 7000 }); // 等待可注册
          await vis(page, '[aria-label="添加并选中"]').last().click({ timeout: 6000 }); // 注册并选中
          await visText(page, "新增本地 Git 项目", { exact: false }).first().waitFor({ state: "hidden", timeout: 10_000 }); // 等待关闭
          await visText(page, "选择本地 Git 仓库 (1 已选)", { exact: false }).last().waitFor({ state: "visible", timeout: 7000 }); // 断言自动加入草稿

          // 第 2 次重复通过弹窗选中同一项目，验证草稿仍仅保留 1 条无重复
          await vis(page, '[aria-label="新增本地项目"]').last().click({ timeout: 6000 }); // 再次打开弹窗
          await vis(page, '[aria-label="本地仓库路径"]').last().fill(fixtures.unregistered.setRepo.realPath); // 输入同一路径
          await vis(page, '[aria-label="定位路径"]').last().click({ timeout: 5000 }); // 探测
          await vis(page, '[aria-label="直接选中"]').last().waitFor({ state: "visible", timeout: 7000 }); // 幂等直接选中
          await vis(page, '[aria-label="直接选中"]').last().click({ timeout: 6000 }); // 提交
          await visText(page, "新增本地 Git 项目", { exact: false }).first().waitFor({ state: "hidden", timeout: 8000 }); // 等待关闭
          await visText(page, "选择本地 Git 仓库 (1 已选)", { exact: false }).last().waitFor({ state: "visible", timeout: 6000 }); // 断言草稿仍为 1 条

          // 保存模板并等待内层 dialog 卸载后再返回主界面
          await visText(page, "保存模板", { exact: false }).last().click({ timeout: 6000 }); // 保存模板
          await vis(page, '[role="dialog"]').first().waitFor({ state: "hidden", timeout: 8000 }).catch(() => {}); // 等待内层模板编辑弹窗关闭卸载
          await visText(page, setName, { exact: false }).last().waitFor({ state: "visible", timeout: 8000 }); // 确认卡片落盘
          const setPrjCheck = verifyProjectOnlyInTmpHome({ // 获取 set-${RUN_ID} 唯一 Project ID
            tmpPaseoHome, // 隔离 home
            expectedRootRealPath: fixtures.unregistered.setRepo.realPath, // 期望仓根
            execSafe, // 执行器
            realTmpDir, // 安全目录
          }); // 结束校验
          createdProjectIds.push(setPrjCheck.projectId); // 纳入清理
          evidence.uniqueTokens.push(setPrjCheck.projectId); // 纳入 U4 检查

          // 读取持久化 settings.json 验证该组确实保存了对应的 projectId 且唯一无重复
          const settingsAfter = JSON.parse(fs.readFileSync(path.join(tmpPaseoHome, "plugin-settings", "paseo-multi-repo", "settings.json"), "utf8")); // 读取临时配置
          const savedSet = (settingsAfter?.values?.repositorySets || []).find((s) => s.name === setName); // 查找已保存组
          assert.ok(savedSet, `临时 settings.json 中应持久化仓库组 ${setName}`); // 断言已保存
          assert.equal(savedSet.repos.length, 1, "重复选入同一项目后保存的仓库组应仅含 1 条记录"); // 断言无重复
          assert.equal(savedSet.repos[0].projectId, setPrjCheck.projectId, "保存的仓库组必须包含正确的 projectId"); // 断言 ID 一致
          await closeSettingsToMain(page); // 返回主界面

          // 3) 源码核查：确认三处入口均直接引用同一 AddProjectModal 组件
          const sharedModalUsers = [ // 待核查的三处入口源文件
            path.join(pluginRootDir, "client", "wizard", "CreateWorkspaceScreen.tsx"), // 入口 1：向导页
            path.join(pluginRootDir, "client", "wizard", "AttachRepoModal.tsx"), // 入口 2：追加仓库弹窗
            path.join(pluginRootDir, "client", "settings", "RepoSetsScreen.tsx"), // 入口 3：仓库组设置页
          ]; // 结束文件列表
          for (const filePath of sharedModalUsers) { // 逐文件验证均引入并渲染 AddProjectModal
            const src = fs.readFileSync(filePath, "utf8"); // 只读检查源码
            assert.match(src, /from\s+["'](?:\.|..\/wizard)\/AddProjectModal["']/, `${path.basename(filePath)} 必须引入公共 AddProjectModal`); // 断言同源导入
            assert.ok(src.includes("<AddProjectModal"), `${path.basename(filePath)} 必须渲染公共 <AddProjectModal />`); // 断言真实挂载
          } // 结束同源核查
          evidence.observations.tc20RepoSet = { setName, setProjectId: setPrjCheck.projectId, sharedModalVerified: true }; // 留存证据
        }); // 结束仓库组与同源核查
      },
      "mrw001-20-attach-and-reposets.png", // 留存截图
    ); // 结束 TC-MRW001-20

    // =========================================================================
    // TC-MRW001-21 · 既有多仓生命周期（同名双仓别名互异、创建并保存模板、移除子仓、干净归档与未推送拦截）
    // =========================================================================
    await runCase(
      "TC-MRW001-21", // 用例编号
      async (check) => { // 用例步骤
        // 1) 同名不同路径双仓自动别名互异 + 创建并保存为新 Repository Set
        let dupWorkspace = null; // 保存同名双仓工作区用于后续干净已推送归档验证
        await check("同名不同路径双仓自动生成互异别名、创建多仓并保存为新 Repository Set", async () => { // 同名双仓与保存模板验证
          const dupWsTitle = `MRW-DupAlias-${runId}`; // 唯一工作区标题
          const dupSetName = `MRW-DupSet-${runId}`; // 唯一新模板名称
          await openWizardFromPluginSidebar(page, closeSettingsToMain); // 打开向导
          await setWizardRepoChecked(page, { displayName: "same-name", pathSubstring: "dup-group-1/same-name", checked: true }); // 勾选同名仓 1
          await setWizardRepoChecked(page, { displayName: "same-name", pathSubstring: "dup-group-2/same-name", checked: true }); // 勾选同名仓 2
          await waitForWizardBranchesIdle(page); // 等待分支就绪
          await vis(page, '[aria-label="工作区标题"]').last().fill(dupWsTitle); // 填写标题
          await setAdvancedSectionExpanded(page, true); // 展开高级区查看自动别名与保存模板开关

          const aliasInputs = vis(page, '[aria-label="子仓别名 same-name"]'); // 仅读取当前可见屏幕两张卡片的别名输入框
          assert.equal(await aliasInputs.count(), 2, "同名双仓在高级设置中应渲染 2 个子仓别名输入框"); // 断言数量为 2
          const alias1 = (await aliasInputs.nth(0).inputValue()).trim(); // 读取第 1 个自动别名
          const alias2 = (await aliasInputs.nth(1).inputValue()).trim(); // 读取第 2 个自动别名
          assert.ok(alias1 && alias2, `自动别名均应非空：alias1=${alias1}, alias2=${alias2}`); // 断言均非空
          assert.notEqual(alias1.toLowerCase(), alias2.toLowerCase(), `同名不同路径双仓自动别名必须互异：${alias1} vs ${alias2}`); // 断言互异

          // 打开「创建后保存为新的 Repository Set」开关并填新模板名
          const switchEl = vis(page, 'input[type="checkbox"], [role="switch"]').last(); // 定位当前可见高级设置末尾保存模板开关
          await switchEl.click({ timeout: 5000 }); // 开启保存为模板开关
          await vis(page, '[aria-label="新模板名称"]').last().waitFor({ state: "visible", timeout: 5000 }); // 等待模板名称框出现
          await vis(page, '[aria-label="新模板名称"]').last().fill(dupSetName); // 填写新模板名

          await vis(page, '[aria-label="创建并打开工作区"]').last().click({ timeout: 6000 }); // 提交创建
          const ws = await waitForNewWorkspaceRecord({ page, knownIds: knownWorkspaceIds, paseoArgs, execSafe, realTmpDir }); // 捕获新多仓工作区
          trackCreatedWorkspace(ws); // 登记清理
          const wsRoot = ws.cwd || ws.directory; // 读取聚合根目录
          assert.equal(fs.existsSync(path.join(wsRoot, alias1)), true, `子仓目录 ${alias1} 应存在`); // 断言子仓 1 存在
          assert.equal(fs.existsSync(path.join(wsRoot, alias2)), true, `子仓目录 ${alias2} 应存在`); // 断言子仓 2 存在
          const savedSettings = JSON.parse(fs.readFileSync(path.join(tmpPaseoHome, "plugin-settings", "paseo-multi-repo", "settings.json"), "utf8")); // 核对模板持久化
          assert.ok((savedSettings?.values?.repositorySets || []).some((s) => s.name === dupSetName), `新建后应保存 Repository Set ${dupSetName}`); // 断言模板落盘
          dupWorkspace = { workspaceId: ws.workspaceId, title: dupWsTitle, rootDir: wsRoot, aliases: [alias1, alias2] }; // 保存供干净归档验证
          evidence.observations.tc21DupAlias = { workspaceId: ws.workspaceId, alias1, alias2, dupSetName }; // 留存证据
        }); // 结束同名双仓检查

        // 2) 移除 TC-MRW001-20 追加的测试仓，核对工作区清单与对应 Git worktree 同步移除
        await check("追加后移除测试仓 attach-${RUN_ID}，清单与 Git worktree 同步消失", async () => { // 移除子仓校验
          assert.ok(attachHostWorkspace && attachedRepoId, "需先完成 TC-MRW001-20 的追加仓库步骤"); // 前置校验
          const detachRes = await daemonClient.invokePluginRpc("paseo-multi-repo", "multi_repo.detach_repo", { // 调用真实服务端 detach_repo RPC
            workspaceId: attachHostWorkspace.workspaceId, // 目标多仓工作区
            repoId: attachedRepoId, // 目标移除子仓 ID
            force: false, // 默认安全移除（干净仓允许卸载）
          }); // 结束 RPC 调用
          assert.ok(detachRes, "detach_repo 应返回移除结果"); // 断言调用成功
          const afterList = await daemonClient.invokePluginRpc("paseo-multi-repo", "multi_repo.list_multi_repo_workspaces", {}); // 重新读取服务端清单
          const entryAfter = (afterList?.workspaces || []).find((w) => w.workspaceId === attachHostWorkspace.workspaceId); // 定位目标工作区条目
          assert.ok(entryAfter, "移除单子仓后多仓工作区本身仍应存在"); // 断言工作区存活
          const reposAfter = entryAfter.meta?.repos || entryAfter.repos || []; // 读取标准嵌套结构 meta.repos，避免未解包导致假阴性
          assert.equal(reposAfter.some((r) => r.id === attachedRepoId), false, "移除后工作区清单不得再包含 attach-${RUN_ID}"); // 断言清单移除
          const wtListAfter = execSafe("git", ["worktree", "list", "--porcelain"], { cwd: fixtures.unregistered.attachRepo.dir }); // 查询真实 Git worktree
          assert.equal(wtListAfter.includes(attachHostWorkspace.rootDir), false, "移除后 attach 仓库的 Git worktree 列表不得再残留该目录"); // 断言 worktree 清理
        }); // 结束移除子仓校验

        // 3) 干净且已推送聚合 workspace 归档成功 + 有未推送提交的工作区归档保留拦截
        await check("干净已推送多仓归档彻底清理，有未推送提交的多仓归档触发拦截保留现场", async () => { // 归档双路径校验
          // 路径 A：先将 dupWorkspace 的两个干净子仓分支推送至本地 bare remote，使其完全干净且无未推送提交
          for (const al of dupWorkspace.aliases) { // 遍历两个同名仓子目录
            execSafe("git", ["push", "-u", "origin", "HEAD"], { cwd: path.join(dupWorkspace.rootDir, al) }); // 推送当前分支建立跟踪
          } // 结束推送
          await openMultiWorkspaceActionMenu(page, dupWorkspace.title); // 打开干净多仓操作菜单
          await visText(page, "安全归档工作区", { exact: false }).last().click({ timeout: 6000 }); // 打开 ArchiveConfirmModal
          await visText(page, "所有子仓均干净且无未推送提交", { exact: false }).last().waitFor({ state: "visible", timeout: 12_000 }); // 断言识别为完全安全
          const allowArchiveWrite = report.runMrs001 !== true; // MRS QA 票禁止真实归档写入，独立 MRW 继续覆盖原有归档路径。
          if (allowArchiveWrite) { // 只在非 MRS 回归使用工作区归档写接口。
            await visText(page, "确认归档", { exact: true }).last().click({ timeout: 6000 }); // 执行归档
            await visText(page, "确认归档", { exact: true }).first().waitFor({ state: "hidden", timeout: 15_000 }); // 等待归档弹窗关闭
            // 异步 cleanupArchivedMultiRepo 清理子仓 worktree 与未修改 AGENTS.md，但保留聚合根目录与 .multi-repo.json 以支持取消归档
            const dupCleanupDeadline = Date.now() + 10_000; // 设定最多 10s 的异步清理等待上限
            while (
              Date.now() < dupCleanupDeadline &&
              (dupWorkspace.aliases.some((al) => fs.existsSync(path.join(dupWorkspace.rootDir, al))) ||
                fs.existsSync(path.join(dupWorkspace.rootDir, "AGENTS.md")))
            ) { // 轮询直至干净子仓 worktree 与未修改受管 AGENTS.md 均已移除
              await page.waitForTimeout(300); // 每 300ms 复检一次
            } // 结束轮询等待
            for (const al of dupWorkspace.aliases) {
              assert.equal(fs.existsSync(path.join(dupWorkspace.rootDir, al)), false, `干净且已推送的多仓归档后子仓 ${al} worktree 应被移除`);
            }
            assert.equal(fs.existsSync(path.join(dupWorkspace.rootDir, "AGENTS.md")), false, "干净归档后未修改受管 AGENTS.md 应被移除");
            assert.equal(fs.existsSync(dupWorkspace.rootDir), true, "干净归档后聚合根目录应保留以兼容宿主取消归档");
            assert.equal(fs.existsSync(path.join(dupWorkspace.rootDir, ".multi-repo.json")), true, "干净归档后 .multi-repo.json 应保留以支持取消归档恢复");
          } else { // MRS 回归仅采集真实可归档预检与取消效果。
            await visText(page, "取消", { exact: true }).last().click({ timeout: 5000 }); // 关闭已验证的可归档弹窗。
            assert.equal(fs.existsSync(dupWorkspace.rootDir), true); // 验证取消后隔离工作区仍存活。
          } // 结束归档写入选择。

          // 路径 B：在 attachHostWorkspace 的 svc-a 写入一个未推送本地提交，验证归档弹窗拦截标记「保留现场」且原状态保留
          const svcADir = path.join(attachHostWorkspace.rootDir, "svc-a"); // 定位 svc-a worktree
          const unpushedFile = path.join(svcADir, "src", "unpushed-check.ts"); // 写入新文件
          fs.writeFileSync(unpushedFile, `export const unpushedCheck = '${runId}';\n`, "utf8"); // 写入内容
          execSafe("git", ["add", "src/unpushed-check.ts"], { cwd: svcADir }); // 暂存
          execSafe("git", ["commit", "-m", "feat(svc-a): unpushed commit for archive guard"], { cwd: svcADir }); // 生成未推送提交（绝不 push）
          const unpushedSha = execSafe("git", ["rev-parse", "HEAD"], { cwd: svcADir }).trim(); // 记录未推送提交 SHA

          await openMultiWorkspaceActionMenu(page, attachHostWorkspace.title); // 打开带未推送提交的多仓操作菜单
          await visText(page, "安全归档工作区", { exact: false }).last().click({ timeout: 6000 }); // 打开安全归档弹窗
          await visText(page, "保留现场", { exact: false }).last().waitFor({ state: "visible", timeout: 12_000 }); // 等待预检标记「保留现场」
          const modalBodyText = await page.evaluate(() => document.body?.innerText || ""); // 读取弹窗诊断正文
          assert.ok(modalBodyText.includes("未推送") || modalBodyText.includes("存在未提交、未推送或高风险状态"), "有未推送提交时归档弹窗必须明确告警并保留现场"); // 断言告警内容
          await visText(page, "取消", { exact: true }).last().click({ timeout: 5000 }); // 取消归档保留工作区
          await page.waitForTimeout(400); // 等待关闭
          assert.equal(fs.existsSync(unpushedFile), true, "取消归档后未推送文件必须完整保留"); // 断言现场完好
          assert.equal(execSafe("git", ["rev-parse", "HEAD"], { cwd: svcADir }).trim(), unpushedSha, "取消归档后未推送提交 HEAD 必须保持不变"); // 断言提交未丢
          evidence.observations.tc21Archive = { cleanArchivedRootRemoved: allowArchiveWrite ? false : null, archiveWriteExcluded: !allowArchiveWrite, unpushedGuardedSha: unpushedSha }; // 留存证据
        }); // 结束归档双路径校验

        // 4) 核对一期 Case 1–5 基础回归状态（侧栏、Diff、主题与安全归档联检）
        await check("一期基础 Case 1–5 侧栏/Diff/主题/安全归档断言全部 PASS", async () => { // 绑定一期回归门禁
          const phase1Ids = [ // 一期全部 5 项核心验收用例键
            "case1_entryReachability", // Case 1 入口可达性
            "case2_repoSetsAndWizard", // Case 2 模板与向导创建
            "case3_unifiedSidebar", // Case 3 统一侧边栏
            "case4_changesDiffAndTheme", // Case 4 Diff 实时推送与主题
            "case5_archiveSafetyAndCleanup", // Case 5 归档安全预检与清理
          ]; // 结束一期用例键列表
          const failed = phase1Ids.filter((k) => report.cases[k]?.status !== "PASS" && !(k === "case5_archiveSafetyAndCleanup" && report.cases[k]?.archiveWriteExcluded === true && report.cases[k]?.preflightPassed === true)); // 筛选非 PASS 项
          assert.equal(failed.length, 0, `一期既有回归用例未全绿：${failed.join(", ")}`); // 断言一期不退化
        }); // 结束一期联检
      },
      "mrw001-21-lifecycle-and-archive.png", // 留存截图
    ); // 结束 TC-MRW001-21

    // =========================================================================
    // TC-MRW001-23 · 先记录运行期 U4 门禁、唯一落点与注册后复核结果（最终清理复核由主脚本 finally 闭环）
    // =========================================================================
    await runCase(
      "TC-MRW001-23", // 用例编号
      async (check) => { // 运行期半段校验（清理与 postCleanup 在 finally 补齐并更新状态）
        await check("U4 启动前基线、插件进程 PASEO_HOME 硬门槛、临时落点与注册后零污染全部通过", async () => { // 汇总 U4 前三项
          assert.equal(u4GateEvidence?.ok, true, "U4 插件进程 PASEO_HOME 硬门槛必须通过"); // 断言硬门槛通过
          assert.equal(u4GateEvidence?.strictlyEqual, true, "插件进程 PASEO_HOME realpath 必须与 TMP_PASEO_HOME 严格相等"); // 断言严格相等
          assert.ok(evidence.u4TmpHomeProjectCheck?.projectId, "临时隔离实例必须已核验唯一注册项目落点"); // 断言唯一落点
          assert.equal(evidence.u4PostRegister?.status, "PASS", `注册后真实 ~/.paseo 零污染复核必须 PASS，实际：${evidence.u4PostRegister?.status}`); // 断言注册后零污染
        }); // 结束运行期 U4 断言
      },
      null, // 纯环境与取证用例无需额外截图
    ); // 结束 TC-MRW001-23 运行期阶段
  } finally { // 确保退出前释放直连 DaemonClient 句柄
    if (daemonClientConnected) { // 仅在已连接时尝试关闭
      try { // 容错关闭连接
        await daemonClient.close?.(); // 兼容 close 方法
        await daemonClient.disconnect?.(); // 兼容 disconnect 方法
      } catch { // 忽略关闭瞬态异常
        // ignore close error
      } // 结束容错
    } // 结束连接释放
  } // 结束主 try/finally
} // 结束 runMrw001E2eCases 主函数

/**
 * TC-MRW001-13/14：针对外网 TLS/网络瞬态抖动（ERR_CONNECTION_CLOSED / ERR_CONNECTION_RESET / ERR_TIMED_OUT）的页面导航重试辅助（最多 3 次）。
 * 原因：全新 Chrome context 首次直连 https://app.paseo.sh/ 偶发 TLS 建连瞬态关闭，导致 TC-MRW001-14 未进入连接页即误报失败。
 * 影响范围：`tests/e2e/mrw001-cases.mjs` 中 TC-MRW001-13/14 等页面 `goto` 导航调用。
 */
async function gotoWithTransientRetry(page, url, options = {}, maxAttempts = 3) { // 定义带瞬态网络错误重试的页面导航辅助函数
  const transientErrRe = /ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT/i; // 仅对明确瞬态连接抖动重试，不掩盖真实业务错误
  let lastErr = null; // 记录最后一次导航错误
  for (let attempt = 1; attempt <= maxAttempts; attempt++) { // 最多尝试 3 次
    try { // 发起 Playwright 页面导航
      return await page.goto(url, options); // 导航成功立即返回响应
    } catch (err) { // 捕获导航异常判定是否可重试
      lastErr = err; // 记录异常
      const msg = String(err?.message || err || ""); // 提取错误文本
      if (attempt >= maxAttempts || !transientErrRe.test(msg)) { // 耗尽次数或非瞬态连接错误立即原样上抛
        throw err; // 上抛原始错误
      } // 结束不可重试判断
      await page.waitForTimeout(800 * attempt); // 线性退避短暂等待后重试建连
    } // 结束异常捕获
  } // 结束重试循环
  throw lastErr; // 兜底抛出最后一次异常
} // 结束瞬态重试导航辅助

/**
 * 内部辅助：校验向导页顶部已彻底移除旧版「单仓库模式 / 多仓库模式」显式切换按钮（AC-MRW001-01）。
 * 原因：确保重构后形态完全由已选仓库数与模板绑定态自动推导。
 * 业务背景：TC-MRW001-13 明确要求无顶部单/多仓切换按钮。
 * 影响范围：TC-MRW001-13 空态检查。
 */
async function expectNoLegacyModeToggle(page) { // 定义旧模式按钮缺失断言
  const legacyLabels = ["单仓库模式", "多仓库模式", "单仓工作区", "多仓聚合模式"]; // 历史旧按钮候选文案
  for (const text of legacyLabels) { // 逐一确认当前可见活跃屏幕中不存在旧切换按钮
    const cnt = await visRole(page, "button", { name: text, exact: true }).count(); // 仅统计活跃可见屏幕内的匹配按钮数
    assert.equal(cnt, 0, `向导页顶部不得存在旧显式模式切换按钮「${text}」`); // 断言为 0
  } // 结束遍历
} // 结束旧按钮检查
