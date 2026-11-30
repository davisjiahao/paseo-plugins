import { execFile as nodeExecFile } from "node:child_process"; // 引入 execFile（严禁 shell 拼接），安全执行 git 与 paseo CLI 子进程
import type { Dirent, Stats } from "node:fs"; // 引入文件系统条目与 stat 类型用于清晰的 DI 接口声明
import nodeFs from "node:fs/promises"; // 引入异步文件系统作为默认实现，负责目录浏览与 realpath 校验
import os from "node:os"; // 引入 os.homedir() 作为默认用户主目录入口
import path from "node:path"; // 引入 path 工具处理跨平台路径解析、卷根判断与目录拼接
import { // 引入 MRW-001 共享 Schema 与类型，确保服务端输入输出严格符合 CONTRACT-01..03
  BrowseDirectoryInputSchema, // 目录浏览入参 Schema（校验上限与 NUL 拦截）
  type BrowseDirectoryEntry, // 目录浏览子项类型
  type BrowseDirectoryErrorCode, // 目录浏览结构化错误码类型
  type BrowseDirectoryOutput, // 目录浏览出参类型
  type BrowseDirectoryQuickRoot, // 快捷根目录项类型
  type BrowseDirectoryRawInput, // 目录浏览原始入参类型（允许省略默认字段）
  ProbeGitRepoInputSchema, // Git 探测入参 Schema
  type ProbeGitRepoOutput, // Git 探测出参类型
  RegisterProjectInputSchema, // 项目注册入参 Schema
  type RegisterProjectOutput, // 项目注册出参类型
  type RegisterProjectRawInput, // 项目注册原始入参类型（允许省略 useGitRoot）
} from "../shared/schema"; // 指向零宿主依赖共享 Schema 模块
import { mapWithConcurrency } from "./git-exec"; // 复用已有异步并发池严格限制 .git 探测并发上限 <= 16

const BROWSE_ACCESS_CONCURRENCY = 16; // DEC-MRW001-03：目录浏览并发上限严格限制为 16，避免大目录打满文件句柄
const GIT_PROBE_TIMEOUT_MS = 3_000; // CONTRACT-MRW001-02：单次 Git 探测超时 3s，避免慢挂载阻塞弹窗防抖交互
const REGISTER_CLI_TIMEOUT_MS = 15_000; // CONTRACT-MRW001-03：注册 CLI 超时 15s，覆盖本地 daemon 落盘与响应耗时
const MAX_QUICK_ROOTS = 8; // CONTRACT-MRW001-01：快捷根目录去重后总数上限 8 个
const MAX_PROJECT_PARENT_ROOTS = 4; // CONTRACT-MRW001-01：已有项目高频父目录最多取前 4 个
const COMMON_CODE_DIR_NAMES = [ // CONTRACT-MRW001-01：常见本地代码根目录探测候选列表
  "Desktop", // macOS/Windows 常见桌面目录
  "Projects", // 常见首字母大写项目目录
  "projects", // 常见全小写项目目录
  "code", // 常见代码根目录
  "workspace", // 常见工作区根目录
  "dev", // 常见开发目录
  "src", // 常见源码目录
] as const; // 冻结候选目录列表避免运行时意外修改

/**
 * 服务端项目浏览模块依赖的文件系统最小子集，便于单测注入权限错误与并发屏障（MOCK-MRW001-04）。
 */
export interface ProjectBrowserFsApi { // 定义可注入的异步 fs 接口
  stat(targetPath: string): Promise<Pick<Stats, "isDirectory"> & { dev?: number; ino?: number }>; // 读取目录或文件元信息
  realpath(targetPath: string): Promise<string>; // 解析符号链接得到真实规范路径
  readdir(targetPath: string, options: { withFileTypes: true }): Promise<readonly Pick<Dirent, "name">[]>; // 读取目录子项列表
  access(targetPath: string): Promise<void>; // 轻量探测 `.git` 标记存在性
} // 结束 ProjectBrowserFsApi 定义

/**
 * 服务端 `execFile` 调用选项与函数签名，便于单测审计 argv、timeout、env 隔离及模拟故障（MOCK-MRW001-01）。
 */
export interface ProjectBrowserExecFileOptions { // 定义子进程执行选项（显式不暴露 shell 字段以杜绝 shell 注入）
  readonly env?: NodeJS.ProcessEnv; // 子进程环境变量副本
  readonly timeout?: number; // 执行超时毫秒数
  readonly windowsHide?: boolean; // Windows 下隐藏控制台窗口
} // 结束执行选项定义

export type ProjectBrowserExecFileFn = ( // 定义统一异步子进程执行函数签名
  file: string, // 可执行文件名或路径
  args: readonly string[], // 独立参数数组，严禁字符串拼接
  options: ProjectBrowserExecFileOptions, // 安全执行选项
) => Promise<{ stdout: string; stderr: string }>; // 返回 UTF-8 标准输出与错误输出

/**
 * 目标 Paseo 实例已注册项目条目最小字段子集，兼容 `@getpaseo/client` 与单测 mock（MOCK-MRW001-02）。
 */
export interface ProjectBrowserProjectEntry { // 定义项目清单条目最小结构
  readonly projectId: string; // Paseo 项目唯一 ID
  readonly projectDisplayName?: string; // 项目展示名
  readonly projectRootPath: string; // 项目仓库根目录路径
  readonly projectKind?: "directory" | "git" | "non_git"; // 项目类型标记
} // 结束项目条目定义

export interface ProjectBrowserPaseoApi { // 定义模块依赖的最小 Paseo API 子集
  readonly projects?: { // 项目查询命名空间
    list?(): Promise<{ projects: readonly ProjectBrowserProjectEntry[] }>; // 列出当前目标 daemon 已注册项目
  }; // 结束 projects 定义
} // 结束 Paseo API 定义

export interface ProjectBrowserDeps { // 定义三个服务端核心函数的统一依赖注入选项
  readonly fs?: ProjectBrowserFsApi; // 可选文件系统替身，默认 node:fs/promises
  readonly execFile?: ProjectBrowserExecFileFn; // 可选子进程执行器替身，默认无 shell 原生 execFile
  readonly env?: NodeJS.ProcessEnv; // 可选环境变量替身，默认 process.env
  readonly homedir?: () => string; // 可选主目录解析替身，默认 os.homedir
  readonly sep?: string; // 可选路径分隔符替身，默认 path.sep
  readonly paseo?: ProjectBrowserPaseoApi; // 目标实例 Paseo API（用于快捷根与幂等查重）
} // 结束 DI 选项定义

const defaultFsApi: ProjectBrowserFsApi = { // 默认真实文件系统适配层
  stat: (targetPath) => nodeFs.stat(targetPath), // 委托真实 fs.stat
  realpath: (targetPath) => nodeFs.realpath(targetPath), // 委托真实 fs.realpath
  readdir: (targetPath, options) => nodeFs.readdir(targetPath, options), // 委托真实 fs.readdir
  access: (targetPath) => nodeFs.access(targetPath), // 委托真实 fs.access
}; // 结束默认 fs 适配

const defaultExecFile: ProjectBrowserExecFileFn = (file, args, options) => // 默认原生 execFile 异步封装（绝不启用 shell）
  new Promise((resolve, reject) => { // 包装回调式 execFile 为 Promise
    nodeExecFile( // 直接以 argv 数组启动子进程防止命令注入
      file, // 目标可执行文件
      [...args], // 复制参数数组避免外部修改
      { // 传递受控子进程选项
        timeout: options.timeout, // 超时毫秒数
        windowsHide: options.windowsHide ?? true, // 默认隐藏 Windows 控制台
        maxBuffer: 4 * 1024 * 1024, // 4MB 输出缓冲足以覆盖探测与 JSON 响应
        ...(options.env ? { env: options.env } : {}), // 按需传递环境副本
      }, // 结束选项
      (err, stdout, stderr) => { // 统一处理子进程退出结果
        if (err) { // 非零退出、超时或找不到命令时透传 stderr 便于上层构造脱敏错误
          const enriched = err as Error & { stderr?: string; stdout?: string }; // 附加标准错误与输出供诊断
          enriched.stderr = typeof stderr === "string" ? stderr : String(stderr ?? ""); // 保存字符串 stderr
          enriched.stdout = typeof stdout === "string" ? stdout : String(stdout ?? ""); // 保存字符串 stdout
          reject(enriched); // 拒绝 Promise
          return; // 终止回调
        } // 结束错误分支
        resolve({ // 正常退出返回 stdout 与 stderr 文本
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""), // 规范为字符串
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""), // 规范为字符串
        }); // 结束 resolve
      }, // 结束回调
    ); // 结束 nodeExecFile 调用
  }); // 结束 Promise 构造

/**
 * 校验字符串不含 NUL (`\0`) 控制字符，确保在任何系统调用或子进程启动前立即拒绝（TC-MRW001-12）。
 */
function assertNoNullByte(value: string | undefined, label: string): void { // 定义 NUL 前置守卫
  if (typeof value === "string" && value.includes("\0")) { // 检测到非法 NUL 字节
    throw new Error(`${label}包含非法 NUL 字符，已拒绝执行`); // 抛出明确中文错误阻断后续流程
  } // 结束检测
} // 结束 NUL 守卫函数

/**
 * 将含 `~` 前缀的路径按注入的 `homedir` 展开为绝对路径，避免直接硬编码 `os.homedir()` 影响测试隔离。
 */
function expandPathWithHome(rawPath: string, homeDir: string): string { // 定义可注入主目录的路径展开函数
  const trimmed = rawPath.trim(); // 去除首尾空白
  if (trimmed === "~") { // 精确匹配主目录简写
    return path.resolve(homeDir); // 返回规范主目录路径
  } // 结束精确 ~ 分支
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) { // 匹配主目录下子路径（兼容双平台分隔符）
    return path.resolve(homeDir, trimmed.slice(2)); // 相对主目录拼接并规范化
  } // 结束 ~/ 分支
  return path.resolve(trimmed); // 其余绝对或相对路径统一规范化
} // 结束路径展开函数

/**
 * 判断规范化路径是否为文件系统卷根（如 POSIX `/` 或 Windows `C:\`），用于防误注册卷根（P1-04）。
 */
function isFsRoot(targetPath: string): boolean { // 定义卷根判定辅助
  const resolved = path.resolve(targetPath); // 先规范化路径消除尾斜杠差异
  return path.parse(resolved).root === resolved; // 等于卷根即返回 true
} // 结束卷根判定函数

/**
 * 安全解析真实物理路径（消除符号链接差异），解析失败时回退 `path.resolve`。
 */
async function realpathSafe(targetPath: string, fsApi: ProjectBrowserFsApi): Promise<string> { // 定义容错 realpath 辅助
  const resolved = path.resolve(targetPath); // 先取词法规范路径作为兜底
  try { // 尝试读取真实物理路径
    return await fsApi.realpath(resolved); // 返回消除符号链接后的路径
  } catch { // 路径暂不可访问或测试 mock 未建物理路径时安全回退
    return resolved; // 返回词法绝对路径
  } // 结束容错捕获
} // 结束 realpathSafe 函数

/**
 * 将底层文件系统错误码统一映射为 CONTRACT-01/02 的结构化错误码与中文提示（P2：EACCES/EPERM 均映射 permission_denied）。
 */
function mapFsError(err: unknown): { code: BrowseDirectoryErrorCode; message: string } | null { // 定义系统错误码映射表
  const code = (err as { code?: unknown } | null)?.code; // 读取 NodeJS.ErrnoException.code
  if (code === "ENOENT") { // 路径不存在
    return { code: "not_found", message: "目标路径不存在" }; // 映射 not_found 与中文提示
  } // 结束 ENOENT 分支
  if (code === "ENOTDIR") { // 路径或其父段不是目录
    return { code: "not_directory", message: "目标路径不是目录" }; // 映射 not_directory 与中文提示
  } // 结束 ENOTDIR 分支
  if (code === "EACCES" || code === "EPERM") { // 权限拒绝（同时兼容 POSIX EACCES 与 macOS/沙箱 EPERM）
    return { code: "permission_denied", message: "无权限访问目标路径" }; // 统一映射 permission_denied
  } // 结束权限错误分支
  return null; // 其余未预期系统故障交由上层处理
} // 结束错误码映射函数

/**
 * 对错误摘要进行敏感信息脱敏，避免 Authorization/Bearer/token/敏感环境变量泄露至前端或日志（TC-MRW001-12）。
 */
function sanitizeErrorDetail(rawText: string, env?: NodeJS.ProcessEnv): string { // 定义敏感信息清洗辅助
  let sanitized = rawText; // 初始化待清洗文本
  sanitized = sanitized.replace(/(authorization\s*[:=]\s*(?:bearer\s+)?)\S+/gi, "$1[REDACTED]"); // 遮罩 Authorization / Bearer 凭据
  sanitized = sanitized.replace(/((?:token|password|secret|cookie|apikey|api_key)\s*[:=]\s*)\S+/gi, "$1[REDACTED]"); // 遮罩常见键值型敏感字段
  if (env) { // 遍历环境中的敏感键名对应值执行精确替换，防止合成敏感标记经 stderr 回显泄露
    for (const [key, value] of Object.entries(env)) { // 逐项检查环境变量
      if (typeof value === "string" && value.length >= 6 && /TOKEN|SECRET|PASSWORD|COOKIE|AUTH|KEY/i.test(key)) { // 仅对敏感键名且足够长的值脱敏避免误伤普通词
        sanitized = sanitized.split(value).join("[REDACTED]"); // 全量替换为占位符
      } // 结束敏感键判断
    } // 结束环境遍历
  } // 结束 env 判空
  const compact = sanitized.replace(/\s+/g, " ").trim(); // 压缩空白便于单行错误展示
  return compact.length > 300 ? `${compact.slice(0, 300)}...` : compact; // 限制摘要最大 300 字符防止大文本刷屏
} // 结束脱敏函数

/**
 * 安全读取目标 Paseo 实例的已注册项目列表（不可用或异常时降级为空数组，不阻断只读目录浏览）。
 */
async function listRegisteredProjectsSafe(paseo?: ProjectBrowserPaseoApi): Promise<readonly ProjectBrowserProjectEntry[]> { // 定义容错项目列表读取
  if (typeof paseo?.projects?.list !== "function") { // 宿主上下文未提供 projects.list 时直接返回空列表
    return []; // 空数组兜底
  } // 结束能力检测
  try { // 调用宿主项目清单接口
    const res = await paseo.projects.list(); // 获取项目快照
    return Array.isArray(res?.projects) ? res.projects : []; // 防御性校验返回数组
  } catch { // 宿主瞬态失败时不阻断只读探测/浏览流程
    return []; // 安全回退空列表
  } // 结束异常捕获
} // 结束项目列表安全读取

/**
 * 动态探测并构建去重后的快捷根目录列表（CONTRACT-MRW001-01）：
 * 顺序为 `~`（主目录）→ 已有 Git 项目前 4 个高频去重父目录 → 存在的常见代码目录，总数不超过 8 个。
 */
async function buildQuickRoots( // 定义快捷根目录构造函数
  homeDir: string, // 当前用户主目录绝对路径
  fsApi: ProjectBrowserFsApi, // 文件系统依赖
  paseo?: ProjectBrowserPaseoApi, // Paseo API（用于统计高频项目父目录）
): Promise<BrowseDirectoryQuickRoot[]> { // 返回存在且去重后的快捷根数组
  const roots: BrowseDirectoryQuickRoot[] = []; // 累积合法快捷根列表
  const seenPathKeys = new Set<string>(); // 按规范路径去重集合
  const seenInodeKeys = new Set<string>(); // 按设备与 inode 去重集合（兼容 macOS 大小写不敏感 FS 下 Projects/projects 同目录）

  const tryAddRoot = async (label: string, candidatePath: string): Promise<boolean> => { // 尝试探测并追加单个存在目录
    if (roots.length >= MAX_QUICK_ROOTS) return false; // 已达上限 8 个立即停止
    try { // 校验候选路径真实存在且为目录
      const st = await fsApi.stat(candidatePath); // 读取目录属性
      if (!st.isDirectory()) return false; // 跳过非目录
      const real = await realpathSafe(candidatePath, fsApi); // 规范化真实路径用于展示与去重
      const inodeKey = typeof st.dev === "number" && typeof st.ino === "number" && st.ino > 0 ? `${st.dev}:${st.ino}` : null; // 构造物理 inode 唯一键
      if (seenPathKeys.has(real) || (inodeKey && seenInodeKeys.has(inodeKey))) { // 已存在等价目录则跳过
        return false; // 去重命中
      } // 结束去重判断
      seenPathKeys.add(real); // 登记规范路径
      if (inodeKey) seenInodeKeys.add(inodeKey); // 登记物理 inode
      roots.push({ label, path: real }); // 追加有效快捷根
      return true; // 标记添加成功
    } catch { // 目录不存在或无权访问时静默跳过
      return false; // 跳过不可用候选
    } // 结束异常捕获
  }; // 结束 tryAddRoot 辅助

  // 1. 首位固定探测用户主目录 `~`
  await tryAddRoot("主目录 (~)", homeDir); // 优先添加主目录

  // 2. 统计已有 Git 项目的高频父目录，按频次降序取前 4 个存在且未重复目录
  const projects = await listRegisteredProjectsSafe(paseo); // 读取已注册项目清单
  const parentFreq = new Map<string, number>(); // 记录每个父目录出现频次
  for (const proj of projects) { // 遍历已注册项目
    if (proj.projectKind && proj.projectKind !== "git") continue; // 仅统计 Git 项目的代码父目录
    const rootRaw = proj.projectRootPath?.trim(); // 读取项目根路径
    if (!rootRaw) continue; // 跳过空路径
    const resolvedRoot = path.resolve(rootRaw); // 规范化项目路径
    const parentDir = path.dirname(resolvedRoot); // 提取直接父目录
    if (!parentDir || parentDir === resolvedRoot) continue; // 跳过无效父目录
    parentFreq.set(parentDir, (parentFreq.get(parentDir) ?? 0) + 1); // 累加父目录频次
  } // 结束频次统计

  const sortedParents = Array.from(parentFreq.entries()).sort((a, b) => { // 按频次降序、路径字典序升序稳定排序
    if (b[1] !== a[1]) return b[1] - a[1]; // 高频父目录优先
    return a[0].localeCompare(b[0]); // 同频次按路径稳定排序
  }); // 结束排序

  let addedProjectParents = 0; // 记录已入选的高频项目父目录个数
  for (const [parentDir] of sortedParents) { // 依次尝试追加高频父目录
    if (addedProjectParents >= MAX_PROJECT_PARENT_ROOTS || roots.length >= MAX_QUICK_ROOTS) break; // 满足前 4 个或总数 8 个即止
    const label = path.basename(parentDir) || parentDir; // 以末级目录名作为紧凑 Chip 文案
    if (await tryAddRoot(label, parentDir)) { // 成功探测并去重加入
      addedProjectParents++; // 高频父目录计数 +1
    } // 结束加入判断
  } // 结束高频父目录循环

  // 3. 依次探测主目录下常见代码根目录并补足剩余槽位（总数 <= 8）
  for (const dirName of COMMON_CODE_DIR_NAMES) { // 遍历预设常见代码目录名
    if (roots.length >= MAX_QUICK_ROOTS) break; // 已满 8 个立即停止
    await tryAddRoot(dirName, path.join(homeDir, dirName)); // 探测并去重追加
  } // 结束常见目录循环

  return roots; // 返回最终快捷根目录列表
} // 结束 buildQuickRoots 函数

/**
 * CONTRACT-MRW001-01：浏览目标主机本地目录，仅返回目录项并并发受限（<=16）探测 `.git` 标记，绝不启动 Git 子进程。
 */
export async function browseDirectory( // 导出服务端目录浏览核心实现
  rawInput: BrowseDirectoryRawInput = {}, // 允许省略全部字段默认浏览主目录
  deps: ProjectBrowserDeps = {}, // 可选 DI 依赖用于单测与集成测试
): Promise<BrowseDirectoryOutput> { // 返回严格符合 BrowseDirectoryOutputSchema 的响应
  assertNoNullByte(rawInput?.path, "目录路径"); // 启动任何 fs 操作前先阻断 path 中 NUL 字符
  assertNoNullByte(rawInput?.query, "查询关键字"); // 同步阻断 query 中 NUL 字符
  const input = BrowseDirectoryInputSchema.parse(rawInput ?? {}); // 执行 Zod 契约校验并应用默认值（showHidden=false, limit=200）

  const fsApi = deps.fs ?? defaultFsApi; // 取注入或默认 fs 实现
  const homeDir = path.resolve((deps.homedir ?? os.homedir)()); // 解析当前目标用户主目录
  const sep = deps.sep ?? path.sep; // 取目标主机路径分隔符

  const targetPath = input.path?.trim() ? expandPathWithHome(input.path, homeDir) : homeDir; // 省略或空串默认进入主目录
  const parentPath = isFsRoot(targetPath) ? null : path.dirname(targetPath); // 计算上级目录，卷根时为 null
  const quickRoots = await buildQuickRoots(homeDir, fsApi, deps.paseo); // 提前准备有效快捷根目录，即使目标目录报错前端仍可一键跳转

  try { // 校验目标路径存在且为目录
    const targetStat = await fsApi.stat(targetPath); // 读取目标路径元信息
    if (!targetStat.isDirectory()) { // 普通文件等非目录路径返回结构化 not_directory
      return { // 返回结构化非目录响应，避免前端整页崩溃
        currentPath: targetPath, // 保留目标路径便于用户修改
        parentPath, // 保留上级目录便于返回
        sep, // 返回分隔符
        quickRoots, // 返回快捷根
        entries: [], // 空列表
        truncated: false, // 未截断
        errorCode: "not_directory", // 结构化错误码
        message: "目标路径不是目录", // 可读中文提示
      }; // 结束返回
    } // 结束非目录分支
  } catch (err) { // 捕获 ENOENT/ENOTDIR/EACCES/EPERM 映射为结构化响应
    const mapped = mapFsError(err); // 尝试映射已知系统错误
    if (mapped) { // 命中已知结构化错误码
      return { // 返回结构化错误响应
        currentPath: targetPath, // 当前路径
        parentPath, // 上级路径
        sep, // 分隔符
        quickRoots, // 快捷根
        entries: [], // 空列表
        truncated: false, // 未截断
        errorCode: mapped.code, // 结构化错误码
        message: mapped.message, // 中文提示
      }; // 结束返回
    } // 结束已知错误分支
    throw err; // 未知系统异常原样抛出
  } // 结束 stat 校验

  let rawDirents: readonly Pick<Dirent, "name">[]; // 声明目录子项列表变量
  try { // 读取目标目录内容
    rawDirents = await fsApi.readdir(targetPath, { withFileTypes: true }); // 读取直接子项列表
  } catch (err) { // 捕获目录读权限或瞬态缺失错误
    const mapped = mapFsError(err); // 映射结构化错误码
    if (mapped) { // 命中已知错误返回结构化响应
      return { // 返回结构化错误响应
        currentPath: targetPath, // 当前路径
        parentPath, // 上级路径
        sep, // 分隔符
        quickRoots, // 快捷根
        entries: [], // 空列表
        truncated: false, // 未截断
        errorCode: mapped.code, // 结构化错误码
        message: mapped.message, // 中文提示
      }; // 结束返回
    } // 结束已知错误分支
    throw err; // 其余未预期错误上抛
  } // 结束 readdir 校验

  const queryLower = input.query?.trim().toLowerCase() ?? ""; // 预处理大小写不敏感过滤关键字
  const candidateNames = rawDirents // 先按名称规则过滤与排序，大幅减少大目录 stat/access 次数
    .map((dirent) => String(dirent.name)) // 提取子项名称字符串
    .filter((name) => { // 应用隐藏项、node_modules、.git 与关键字过滤
      if (!name || name === ".git") return false; // 无论 showHidden 真假始终跳过 .git 目录
      if (!input.showHidden && (name.startsWith(".") || name === "node_modules")) { // 默认跳过点开头隐藏目录与 node_modules
        return false; // 过滤默认隐藏与依赖目录
      } // 结束默认过滤
      if (queryLower && !name.toLowerCase().includes(queryLower)) { // 大小写不敏感子串过滤
        return false; // 不匹配查询词则排除
      } // 结束关键字过滤
      return true; // 保留通过名称过滤的候选条目
    }) // 结束名称过滤
    .sort((a, b) => a.localeCompare(b)); // 按目录名称字典序稳定排序

  // 分批以并发度 <= 16 执行 stat 校验目录有效性（静默跳过普通文件、坏 symlink 与单条无权限项），凑足 limit + 1 即停止以判定 truncated
  const validDirs: Array<{ name: string; path: string }> = []; // 收集确认可访问的目录条目
  const targetCollectCount = input.limit + 1; // 多探测 1 条以精确判定是否存在后续截断
  for (let offset = 0; offset < candidateNames.length && validDirs.length < targetCollectCount; offset += BROWSE_ACCESS_CONCURRENCY) { // 按 16 条分块推进
    const batch = candidateNames.slice(offset, offset + BROWSE_ACCESS_CONCURRENCY); // 取出当前批次候选名
    const checked = await mapWithConcurrency(batch, BROWSE_ACCESS_CONCURRENCY, async (name) => { // 并发度 <= 16 执行 stat 核验
      const entryPath = path.join(targetPath, name); // 拼接子项绝对路径
      try { // 校验条目存在且指向目录（符号链接会自动跟随，坏链抛 ENOENT 被静默跳过）
        const st = await fsApi.stat(entryPath); // 读取子项属性
        return st.isDirectory() ? { name, path: entryPath } : null; // 仅保留目录项，跳过普通文件
      } catch { // 坏 symlink 或单条权限错误静默跳过，不中断整体目录浏览
        return null; // 静默忽略异常条目
      } // 结束容错捕获
    }); // 结束本批次并发 stat
    for (const item of checked) { // 顺序归集本批次有效目录保持排序稳定性
      if (item) { // 仅追加有效目录
        validDirs.push(item); // 加入有效目录列表
        if (validDirs.length >= targetCollectCount) break; // 已足够判定截断即提前终止
      } // 结束有效判断
    } // 结束归集循环
  } // 结束分批 stat 循环

  const truncated = validDirs.length > input.limit; // 存在第 limit + 1 条有效目录即标记发生截断
  const pageDirs = truncated ? validDirs.slice(0, input.limit) : validDirs; // 按上限截断本页返回条目

  // DEC-MRW001-03：仅用并发度 <= 16 的 fs.access(join(entry, ".git")) 标记 Git 仓，绝不启动 git 子进程
  const entries: BrowseDirectoryEntry[] = await mapWithConcurrency( // 并发受限探测每个可见目录的 .git 存在性
    pageDirs, // 仅对本页最多 200 条目录做探测
    BROWSE_ACCESS_CONCURRENCY, // 严格锁定并发上限 16
    async (dir): Promise<BrowseDirectoryEntry> => { // 单目录探测任务
      let isGitRepo = false; // 默认标记非 Git 仓
      try { // 探测 <dir>/.git 文件或目录（同时兼容主仓 .git 目录与 worktree .git 文件）
        await fsApi.access(path.join(dir.path, ".git")); // 轻量 access 检查
        isGitRepo = true; // 存在即标记为 Git 仓
      } catch { // 不存在或不可访问则保持 false
        isGitRepo = false; // 保持非 Git 仓标记
      } // 结束捕获
      return { name: dir.name, path: dir.path, isGitRepo }; // 返回完整目录项
    }, // 结束单目录任务
  ); // 结束并发探测

  return { // 返回完整目录浏览成功响应
    currentPath: targetPath, // 当前浏览目录绝对路径
    parentPath, // 上级目录路径
    sep, // 路径分隔符
    quickRoots, // 动态快捷根目录列表
    entries, // 按名排序并附带 Git 标记的目录列表
    truncated, // 截断标志
    errorCode: null, // 成功无错误码
    message: null, // 成功无错误提示
  }; // 结束成功返回
} // 结束 browseDirectory 实现

/**
 * 构造 `probeGitRepo` 非合法 Git 仓时的标准失败输出对象，减少重复样板字段。
 */
function buildProbeFailure( // 定义探测失败结果工厂函数
  params: { // 失败输出上下文参数
    inputPath: string; // 原始输入路径
    resolvedPath: string; // 规范化路径
    exists: boolean; // 是否存在
    isDirectory: boolean; // 是否目录
    errorCode: NonNullable<ProbeGitRepoOutput["errorCode"]>; // 结构化错误码
    message: string; // 中文错误提示
  }, // 结束参数类型
): ProbeGitRepoOutput { // 返回完整结构化 ProbeGitRepoOutput
  return { // 填充所有失败态默认字段
    inputPath: params.inputPath, // 透传输入路径
    resolvedPath: params.resolvedPath, // 透传规范路径
    exists: params.exists, // 存在状态
    isDirectory: params.isDirectory, // 目录状态
    isGitRepo: false, // 非合法可注册 Git 仓
    isSubdirectory: false, // 非子目录
    gitRoot: null, // 无合法仓根
    repoName: null, // 无仓库名
    defaultBranch: null, // 无默认分支
    alreadyRegistered: false, // 非已注册状态
    existingProjectId: null, // 无既有项目 ID
    errorCode: params.errorCode, // 结构化错误码
    message: params.message, // 中文错误说明
  }; // 结束对象构造
} // 结束失败工厂函数

/**
 * 轻量探测 Git 仓库默认分支：优先 `origin/HEAD`（剥离 `origin/`），缺失时回退当前 `HEAD` 分支名，失败返回 null。
 */
async function detectDefaultBranch( // 定义轻量默认分支探测函数
  gitRoot: string, // 已验证规范化的 Git 仓库根目录
  execFileFn: ProjectBrowserExecFileFn, // 子进程执行器
): Promise<string | null> { // 返回默认分支名或 null
  try { // 优先查询远端 origin/HEAD 指向的默认分支
    const originRes = await execFileFn( // 使用独立 argv 调用 git symbolic-ref
      "git", // Git 可执行文件
      ["-C", gitRoot, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], // 查询 origin/HEAD 短名
      { timeout: GIT_PROBE_TIMEOUT_MS, windowsHide: true }, // 3s 短超时兜底
    ); // 结束调用
    const originHead = originRes.stdout.trim(); // 去除换行空白
    if (originHead) { // 成功解析 origin/HEAD
      return originHead.startsWith("origin/") ? originHead.slice("origin/".length) : originHead; // 剥离 origin/ 前缀
    } // 结束非空判断
  } catch { // 无远端或未设置 origin/HEAD 时回退当前 HEAD
    // 忽略异常继续尝试当前分支
  } // 结束 origin/HEAD 查询

  try { // 回退读取当前检出分支名
    const headRes = await execFileFn( // 使用独立 argv 调用 git rev-parse
      "git", // Git 可执行文件
      ["-C", gitRoot, "rev-parse", "--abbrev-ref", "HEAD"], // 查询当前 HEAD 分支短名
      { timeout: GIT_PROBE_TIMEOUT_MS, windowsHide: true }, // 3s 超时
    ); // 结束调用
    const currentHead = headRes.stdout.trim(); // 去除换行空白
    if (currentHead && currentHead !== "HEAD") { // 排除 detached HEAD 字面值
      return currentHead; // 返回当前分支名
    } // 结束有效分支判断
  } catch { // 空仓或异常时静默回退 null
    // 忽略异常返回 null
  } // 结束当前 HEAD 查询

  return null; // 无法解析默认分支时返回 null
} // 结束默认分支探测函数

/**
 * CONTRACT-MRW001-02：探测本地路径是否为合法 Git 仓库，执行输入与仓根双 `realpath` 卷根校验，识别子目录与已注册状态。
 */
export async function probeGitRepo( // 导出 Git 仓库探测核心实现
  rawInput: { path: string }, // 待探测原始路径输入
  deps: ProjectBrowserDeps = {}, // 可选 DI 依赖
): Promise<ProbeGitRepoOutput> { // 返回完整结构化探测结果
  assertNoNullByte(rawInput?.path, "探测路径"); // 启动任何 fs/git 前先阻断含 NUL 路径
  const input = ProbeGitRepoInputSchema.parse(rawInput); // 校验路径非空与长度上限

  const fsApi = deps.fs ?? defaultFsApi; // 取注入或默认 fs
  const execFileFn = deps.execFile ?? defaultExecFile; // 取注入或默认 execFile
  const homeDir = path.resolve((deps.homedir ?? os.homedir)()); // 解析当前主目录

  const inputPath = input.path; // 已由 Schema trim 的输入路径
  const resolvedPath = expandPathWithHome(inputPath, homeDir); // 展开 ~ 并规范为绝对路径

  // 1. 先通过 fs.stat 校验目标路径存在且为目录
  try { // 执行 stat 校验
    const stat = await fsApi.stat(resolvedPath); // 读取路径元信息
    if (!stat.isDirectory()) { // 普通文件等非目录直接返回 not_directory
      return buildProbeFailure({ // 构造非目录结构化结果
        inputPath, // 输入路径
        resolvedPath, // 规范路径
        exists: true, // 文件本身存在
        isDirectory: false, // 但不是目录
        errorCode: "not_directory", // 非目录错误码
        message: "目标路径不是目录", // 中文提示
      }); // 结束返回
    } // 结束非目录分支
  } catch (err) { // 捕获缺失或无权限异常
    const mapped = mapFsError(err); // 映射结构化错误码
    if (mapped) { // 返回结构化结果
      return buildProbeFailure({ // 构造失败输出
        inputPath, // 输入路径
        resolvedPath, // 规范路径
        exists: false, // 不可访问或不存在
        isDirectory: false, // 非目录
        errorCode: mapped.code, // 错误码
        message: mapped.message, // 中文提示
      }); // 结束返回
    } // 结束已知错误分支
    throw err; // 未知异常上抛
  } // 结束 stat 校验

  // 2. P1-04：对存在目录先取 realpath，再做卷根校验（防符号链接指向 `/` 绕过），命中即零次启动 Git 返回 root_forbidden
  let realPath: string; // 声明真实规范路径变量
  try { // 解析输入路径真实物理路径
    realPath = await fsApi.realpath(resolvedPath); // 消除符号链接与系统别名
  } catch (err) { // 处理 realpath 权限或瞬态缺失
    const mapped = mapFsError(err); // 映射错误码
    if (mapped) { // 返回结构化错误
      return buildProbeFailure({ // 构造失败输出
        inputPath, // 输入路径
        resolvedPath, // 规范路径
        exists: false, // 不可解析
        isDirectory: false, // 非目录
        errorCode: mapped.code, // 错误码
        message: mapped.message, // 中文提示
      }); // 结束返回
    } // 结束已知错误
    throw err; // 未预期错误上抛
  } // 结束 realpath 解析

  if (isFsRoot(realPath)) { // 第一次卷根安全拦截（输入本身或符号链接目标为卷根）
    return buildProbeFailure({ // 零 Git 调用直接拦截
      inputPath, // 输入路径
      resolvedPath: realPath, // 返回真实规范卷根路径
      exists: true, // 卷根存在
      isDirectory: true, // 卷根是目录
      errorCode: "root_forbidden", // 禁止注册文件系统卷根
      message: "禁止将文件系统根目录注册为项目", // 中文拦截原因
    }); // 结束拦截返回
  } // 结束首次卷根校验

  // 3. 对规范路径执行 3s 超时的 git rev-parse --show-toplevel 探测仓根
  let rawGitRoot = ""; // 保存 git 返回的仓根原始输出
  try { // 执行无 shell 参数数组 git 探测
    const topRes = await execFileFn( // 启动 git rev-parse
      "git", // Git 命令
      ["-C", realPath, "rev-parse", "--show-toplevel"], // 独立 argv 防止路径含空格/元字符被解析
      { timeout: GIT_PROBE_TIMEOUT_MS, windowsHide: true }, // 严格 3s 超时与隐藏窗口
    ); // 结束调用
    rawGitRoot = topRes.stdout.trim(); // 提取仓根路径文本
  } catch { // 非 Git 仓库或探测超时按 not_git_repo 返回
    return buildProbeFailure({ // 返回非 Git 仓结构化状态
      inputPath, // 输入路径
      resolvedPath: realPath, // 规范路径
      exists: true, // 目录存在
      isDirectory: true, // 是目录
      errorCode: "not_git_repo", // 非 Git 仓库
      message: "目标目录不是 Git 仓库", // 中文提示
    }); // 结束返回
  } // 结束 git 探测捕获

  if (!rawGitRoot) { // 防御空 stdout 输出
    return buildProbeFailure({ // 空输出视为非 Git 仓
      inputPath, // 输入路径
      resolvedPath: realPath, // 规范路径
      exists: true, // 目录存在
      isDirectory: true, // 是目录
      errorCode: "not_git_repo", // 非 Git 仓库
      message: "目标目录不是 Git 仓库", // 中文提示
    }); // 结束返回
  } // 结束空输出判断

  // 4. P1-04 & P1-6：对 git 返回的 toplevel 执行严格 realpath 校验（严禁吞错回退词法路径）并执行二次卷根拦截
  let realGitRoot: string; // 声明经物理校验确认的 Git 仓根路径
  const resolvedGitRoot = path.resolve(rawGitRoot); // 先规范化 git 返回的仓根路径
  try { // 对仓根执行严格 realpath，失败按错误码映射并立即终止，确保 registerProject 零 CLI 调用
    realGitRoot = await fsApi.realpath(resolvedGitRoot); // 严格解析真实物理路径
  } catch (err) { // 捕获权限拒绝、目录缺失等文件系统错误
    const mapped = mapFsError(err); // 映射 EACCES/EPERM/ENOENT/ENOTDIR 为结构化错误码
    if (mapped) { // 命中已知文件系统错误码直接返回阻断探测结果
      return buildProbeFailure({ // 返回结构化失败，阻断后续注册流程
        inputPath, // 原始输入路径
        resolvedPath: realPath, // 输入目录已确认的真实路径
        exists: true, // 输入目录存在
        isDirectory: true, // 输入目录为文件夹
        errorCode: mapped.code, // 返回 permission_denied / not_found / not_directory
        message: `Git 仓库根目录解析失败：${mapped.message}`, // 明确中文错误说明
      }); // 结束结构化失败返回
    } // 结束已知错误码分支
    throw err; // 未知底层异常直接上抛，严禁回退词法路径进入注册
  } // 结束严格仓根 realpath 校验
  if (isFsRoot(realGitRoot)) { // 若探测返回的仓根为卷根同样强拦截
    return buildProbeFailure({ // 二次卷根拦截
      inputPath, // 输入路径
      resolvedPath: realPath, // 规范路径
      exists: true, // 目录存在
      isDirectory: true, // 是目录
      errorCode: "root_forbidden", // 禁止卷根注册
      message: "探测到的 Git 根目录为文件系统根目录，禁止注册", // 明确中文原因
    }); // 结束拦截返回
  } // 结束二次卷根校验

  // 5. 计算子目录关系、仓库名、默认分支与目标 daemon 已注册查重状态
  const isSubdirectory = realPath !== realGitRoot; // 物理路径与仓根不同则判定为子目录
  const repoName = path.basename(realGitRoot) || null; // 取仓根末级目录名作为展示名
  const [defaultBranch, registeredProjects] = await Promise.all([ // 并行探测默认分支与拉取已注册项目清单降低延迟
    detectDefaultBranch(realGitRoot, execFileFn), // 轻量探测默认分支
    listRegisteredProjectsSafe(deps.paseo), // 读取已注册项目列表
  ]); // 结束并行查询

  let alreadyRegistered = false; // 初始化已注册状态
  let existingProjectId: string | null = null; // 初始化匹配项目 ID
  for (const proj of registeredProjects) { // 逐项用 realpathSafe 比对已注册项目仓根（兼容符号链接）
    if (!proj.projectRootPath?.trim()) continue; // 跳过空路径记录
    const projRealRoot = await realpathSafe(proj.projectRootPath, fsApi); // 规范化已注册项目根路径
    if (projRealRoot === realGitRoot) { // 命中同一物理 Git 仓根
      alreadyRegistered = true; // 标记已注册
      existingProjectId = proj.projectId; // 记录原项目 ID 供幂等复用
      break; // 命中即止
    } // 结束匹配判断
  } // 结束查重遍历

  return { // 返回完整合法 Git 仓库探测结果
    inputPath, // 输入路径
    resolvedPath: realPath, // 规范路径
    exists: true, // 存在
    isDirectory: true, // 是目录
    isGitRepo: true, // 合法 Git 仓
    isSubdirectory, // 是否子目录
    gitRoot: realGitRoot, // 规范仓根
    repoName, // 仓库名
    defaultBranch, // 默认分支
    alreadyRegistered, // 是否已注册
    existingProjectId, // 既有项目 ID
    errorCode: null, // 无错误码
    message: null, // 无错误提示
  }; // 结束成功返回
} // 结束 probeGitRepo 实现

/**
 * CONTRACT-MRW001-03：以 Fail-Closed 策略将本地 Git 仓库注册到当前目标 Paseo Daemon：
 * 1. 先执行 `probeGitRepo` 全量校验（含双卷根拦截与子目录切根控制）；
 * 2. 若已注册直接幂等返回（零 CLI 调用）；
 * 3. 强校验 `env.PASEO_HOME?.trim()` 非空（P1-01，缺失/空白直接报错且零 CLI 调用）；
 * 4. 仅在环境副本中移除 `PASEO_HOST` 并显式传 `--home <PASEO_HOME>` 调用 `paseo project create <gitRoot> --json`。
 */
export async function registerProject( // 导出项目注册核心实现
  rawInput: RegisterProjectRawInput, // 待注册路径与是否允许子目录切根开关
  deps: ProjectBrowserDeps = {}, // 可选 DI 依赖
): Promise<RegisterProjectOutput> { // 返回注册或幂等复用结果
  assertNoNullByte(rawInput?.path, "注册路径"); // 启动探测或子进程前先拦截含 NUL 路径
  const input = RegisterProjectInputSchema.parse(rawInput); // 执行入参校验并补全 useGitRoot=true

  const fsApi = deps.fs ?? defaultFsApi; // 取注入或默认 fs
  const execFileFn = deps.execFile ?? defaultExecFile; // 取注入或默认 execFile
  const env = deps.env ?? process.env; // 取注入或当前进程环境变量

  // 1. 前置复用 probeGitRepo 做全量 Fail-Closed 校验（任何非法目标均在启动 CLI 前阻断）
  const probe = await probeGitRepo({ path: input.path }, deps); // 执行探测
  if (probe.errorCode !== null || !probe.exists || !probe.isDirectory || !probe.isGitRepo || !probe.gitRoot) { // 非合法可注册 Git 仓一律拒止
    throw new Error(`[${probe.errorCode ?? "invalid_repo"}] ${probe.message ?? "目标路径不是合法 Git 仓库，无法注册"}`); // 抛出明确中文业务错误
  } // 结束前置失败拦截

  if (probe.isSubdirectory && !input.useGitRoot) { // 当目标为子目录且调用方显式关闭自动切根时拒绝注册
    throw new Error("[subdirectory_requires_root] 目标路径为 Git 仓库子目录，请确认改用仓库根目录注册"); // 要求调用方确认切根
  } // 结束子目录拦截

  const targetRoot = probe.gitRoot; // 锁定经 realpath 规范化后的 Git 仓根作为唯一注册目标
  if (isFsRoot(targetRoot)) { // 防御性再次确认绝不向 CLI 传递卷根
    throw new Error("[root_forbidden] 禁止将文件系统根目录注册为项目"); // 防御拦截
  } // 结束卷根防御检查

  const resolvedFromSubdirectory = probe.isSubdirectory; // 记录是否由 Git 子目录切根解析

  // 2. 幂等查重快速通道：若已在目标实例注册，直接返回原 Project ID（零 CLI 调用）
  if (probe.alreadyRegistered && probe.existingProjectId) { // 命中已注册项目
    return { // 幂等返回既有项目信息
      projectId: probe.existingProjectId, // 复用原项目 ID
      displayName: probe.repoName ?? (path.basename(targetRoot) || targetRoot), // 展示仓库名
      rootPath: targetRoot, // 规范化仓根路径
      alreadyRegistered: true, // 标记幂等命中
      resolvedFromSubdirectory, // 透传子目录切根标志
    }; // 结束幂等返回
  } // 结束幂等分支

  // 3. P1-01：强校验当前插件进程环境变量 PASEO_HOME 非空，缺失或空白立即 fail-closed（绝不回落默认 ~/.paseo）
  const paseoHome = env.PASEO_HOME?.trim(); // 读取目标 daemon home 目录
  if (!paseoHome) { // 缺失或纯空白直接阻断
    throw new Error("无法确定当前 Paseo Daemon home 目录（缺少 PASEO_HOME），已阻止注册"); // 明确报错且 CLI 调用为 0
  } // 结束 PASEO_HOME 强校验

  // 4. 构造子进程环境副本：剥离 PASEO_HOST 避免 TARGET_AMBIGUOUS，原 env 保持只读不变（DEC-MRW001-02）
  const childEnv: NodeJS.ProcessEnv = { ...env }; // 浅拷贝环境变量副本
  delete childEnv.PASEO_HOST; // 仅在副本中移除 PASEO_HOST，强制路由到本地 --home 实例
  const paseoBin = env.PASEO_CLI?.trim() || "paseo"; // 优先使用 PASEO_CLI，缺失时回退 "paseo"

  let stdout = ""; // 保存 CLI 标准输出用于 JSON 解析
  try { // 以独立参数数组调用 Paseo CLI 注册项目
    const cliRes = await execFileFn( // 启动 Paseo CLI（无 shell）
      paseoBin, // Paseo CLI 可执行文件
      ["--home", paseoHome, "project", "create", targetRoot, "--json"], // 显式指定 --home 与 JSON 输出
      { env: childEnv, timeout: REGISTER_CLI_TIMEOUT_MS, windowsHide: true }, // 15s 超时与隔离环境副本
    ); // 结束 CLI 调用
    stdout = cliRes.stdout; // 提取 JSON 响应文本
  } catch (err) { // 捕获非零退出、超时或启动失败并脱敏错误信息
    const errObj = err as { stderr?: unknown; message?: unknown; killed?: unknown; code?: unknown }; // 读取错误细节字段
    const rawDetail = // 优先提取 stderr 摘要，其次取 Error.message
      typeof errObj?.stderr === "string" && errObj.stderr.trim() // 存在非空 stderr
        ? errObj.stderr // 使用 stderr 摘要
        : errObj?.message // 否则取错误消息
          ? String(errObj.message) // 转为字符串
          : String(err); // 兜底字符串化
    const safeDetail = sanitizeErrorDetail(rawDetail, env); // 清洗敏感凭据标记防止泄露
    const isTimeout = errObj?.killed === true || errObj?.code === "ETIMEDOUT"; // 识别超时故障给出清晰提示
    throw new Error( // 抛出脱敏后的明确中文失败原因
      isTimeout // 区分超时与一般退出失败
        ? `注册项目超时（15s），请稍后重试${safeDetail ? `: ${safeDetail}` : ""}` // 超时错误提示
        : `注册项目失败${safeDetail ? `: ${safeDetail}` : ""}`, // 通用 CLI 失败提示
    ); // 结束抛错
  } // 结束 CLI 异常捕获

  // 5. 严格解析 JSON 输出并校验非空 projectId 与 path 字段
  let parsed: unknown; // 保存反序列化后的 JSON 对象
  try { // 解析 CLI JSON 响应
    parsed = JSON.parse(stdout.trim()); // 解析标准输出
  } catch { // 坏 JSON 明确报错
    throw new Error("注册项目失败：Paseo CLI 返回了无法解析的 JSON 响应"); // 拒绝非法响应
  } // 结束 JSON 解析捕获

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { // 校验顶层为普通对象
    throw new Error("注册项目失败：Paseo CLI 响应格式无效"); // 拒绝非对象响应
  } // 结束对象类型校验

  const record = parsed as Record<string, unknown>; // 收窄为键值记录读取必填字段
  const projectId = typeof record.projectId === "string" ? record.projectId.trim() : ""; // 读取非空 projectId
  const rawReturnedPath = typeof record.path === "string" ? record.path.trim() : ""; // 读取非空 path
  if (!projectId || !rawReturnedPath) { // 缺失任一关键字段立即 fail-closed 报错
    throw new Error("注册项目失败：Paseo CLI 返回缺少必填字段 projectId 或 path"); // 明确指出缺字段错误
  } // 结束必填字段校验

  const displayName = // 优先取 CLI 返回 name/displayName，其次回退仓根目录名
    (typeof record.name === "string" && record.name.trim()) || // 优先 name
    (typeof record.displayName === "string" && record.displayName.trim()) || // 兼容 displayName
    probe.repoName || // 回退探测仓库名
    path.basename(targetRoot) || // 回退目录名
    targetRoot; // 最终兜底路径

  const rootPath = await realpathSafe(rawReturnedPath, fsApi); // 规范化 CLI 返回的项目根路径

  return { // 返回完整注册成功结果
    projectId, // 新注册项目 ID
    displayName, // 项目展示名
    rootPath, // 规范化项目根路径
    alreadyRegistered: false, // 标记为本次新注册
    resolvedFromSubdirectory, // 标记是否由子目录自动切根
  }; // 结束成功返回
} // 结束 registerProject 实现
