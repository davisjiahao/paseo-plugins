// 改动原因：新建单仓 / linked worktree 服务端只读归档预检模块；业务背景：解耦多仓 provisioner.ts 与并行分支改动，为普通单仓与 worktree 提供实时 Git 脏状态及会话统计；影响范围：index.server.ts 与 tests/single-workspace-archive.test.ts
import fs from "node:fs/promises"; // 引入异步文件系统用于只读检查工作区目录与 .git 标记是否存在
import path from "node:path"; // 引入路径工具拼接目标目录 .git 标记路径（P0-S2）
import type { SingleWorkspaceArchiveInspect } from "../shared/rpc"; // 引入前后端共享的单仓预检输出类型
import { parsePorcelainStatusDetailedZ } from "./git-engine"; // 复用既有 porcelain -z -uall 精确解析器
import { runGit, runGitRaw } from "./git-exec"; // 复用无 shell 注入的只读 Git 子进程执行器

// 改动原因：定义兼容真实 PaseoApi 与轻量单测替身的最小工作区快照接口；业务背景：同时兼容 Paseo 协议字段 workspaceDirectory/workspaceKind 与快照别名 directory/kind；影响范围：inspectSingleWorkspaceArchive
export interface InspectableWorkspaceSnapshot { // 服务端工作区最小只读快照结构
  readonly id: string; // 工作区唯一 ID
  readonly workspaceDirectory?: string; // 真实 PaseoWorkspace 协议目录字段
  readonly directory?: string; // 兼容快照或测试替身目录字段
  readonly projectRootPath?: string; // 所属项目根目录兜底路径
  readonly workspaceKind?: string; // 真实 PaseoWorkspace 协议类型字段（worktree / checkout / local_checkout / directory）
  readonly kind?: string; // 兼容快照或测试替身类型字段
  readonly name?: string; // 工作区默认名称
  readonly title?: string | null; // 工作区可选自定义标题
  readonly branch?: string | null; // 兼容分支字段
  readonly gitRuntime?: { readonly currentBranch?: string | null } | null; // 真实 PaseoWorkspace git 运行态分支字段
} // 结束 InspectableWorkspaceSnapshot

// 改动原因：定义兼容真实 FetchAgentsEntry 嵌套 `{ agent }` 与扁平替身的会话记录接口；业务背景：避免直接强转 PaseoApi 导致字段漂移；影响范围：collectWorkspaceAgentCounts
interface InspectableAgentFields { // 单个会话用于归档统计的最小字段
  readonly id: string; // 会话 ID（用于分页去重）
  readonly workspaceId?: string; // 归属工作区 ID
  readonly status: string; // 会话运行状态（running / initializing / idle / error / closed）
  readonly archivedAt?: string | null; // 归档时间戳（非空视为已归档）
} // 结束 InspectableAgentFields

type InspectableAgentListEntry = InspectableAgentFields | { readonly agent: InspectableAgentFields }; // 兼容真实 `{ agent }` 包装条目与扁平对象

// 改动原因：定义服务端只读预检依赖的最小 PaseoApi 契约；业务背景：直接兼容真实 PluginHandlerContext["paseo"] 而无需 as unknown as 双重断言；影响范围：index.server.ts 与单测
export interface InspectSingleWorkspacePaseoApi { // 单仓预检所需最小宿主 API
  readonly workspaces: { // 工作区只读查询接口
    ref?(workspace: string): { // 按工作区 ID 获取只读句柄
      readonly id: string; // 工作区 ID
      readonly directory?: string | null; // 句柄缓存目录
      current?(): InspectableWorkspaceSnapshot | null; // 同步读取当前缓存快照
      refresh?(options?: { requestId?: string }): Promise<InspectableWorkspaceSnapshot | null>; // 异步刷新最新快照
    }; // 结束 ref 定义
    list?(options?: { // 分页列出全部工作区（句柄缺失时兜底查找）
      page?: { limit?: number; cursor?: string }; // 分页参数
    }): Promise<{ // 分页返回结构
      readonly entries: readonly InspectableWorkspaceSnapshot[]; // 当前页工作区条目
      readonly pageInfo?: { readonly hasMore?: boolean; readonly nextCursor?: string | null }; // 分页游标
    }>; // 结束 list 定义
  }; // 结束 workspaces
  readonly agents?: { // 可选会话列表只读接口
    list(options?: { // 支持分页与后台会话可见性拉取全部会话（P1-S5）
      readonly includeBackground?: boolean; // 显式支持 Paseo 0.18.2 后台会话枚举开关（兼容 FetchAgentsOptions）
      readonly page?: { readonly limit?: number; readonly cursor?: string }; // 分页参数
    }): Promise<{ // 分页返回结构
      readonly entries: readonly InspectableAgentListEntry[]; // 会话条目列表
      readonly pageInfo?: { readonly hasMore?: boolean; readonly nextCursor?: string | null }; // 分页游标
    }>; // 结束 list 定义
  }; // 结束 agents
} // 结束 InspectSingleWorkspacePaseoApi

const MAX_LIST_PAGES = 50; // 分页拉取安全上限，防止异常游标导致死循环
const PAGE_LIMIT = 200; // 单页拉取条数，减少往返次数
const HEX_SHA_PATTERN = /^[0-9a-f]{40,64}$/i; // 校验完整 SHA-1 / SHA-256 十六进制提交号格式（P0-S2）
const SHORT_SHA_PATTERN = /^[0-9a-f]{4,64}$/i; // 校验 detached HEAD 短提交号格式（P0-S2）
const INTEGER_COUNT_PATTERN = /^\d+$/; // 校验 git rev-list --count 严格非负整数输出（P0-S2）

// 改动原因：封装分页游标异常检测与推进辅助函数；业务背景：消除 hasMore 缺游标或重复游标导致静默截断（P1-S4）；影响范围：resolveWorkspaceSnapshot 与 collectWorkspaceAgentCounts
function advancePaginationCursor( // 严格校验分页响应游标完整性
  pageInfo: { readonly hasMore?: boolean; readonly nextCursor?: string | null } | undefined, // 宿主分页元信息
  currentCursor: string | undefined, // 当前请求游标
  seenCursors: Set<string>, // 已访问游标集合
  resourceLabel: string, // 中文资源名称用于报错定位
): string | null { // 返回下一页游标，若已到末页返回 null
  if (!pageInfo?.hasMore) { // 明确无更多页时正常结束
    return null; // 返回末页标记
  } // 结束末页判断
  const nextCursor = typeof pageInfo.nextCursor === "string" ? pageInfo.nextCursor.trim() : ""; // 规范化下一页游标
  if (!nextCursor) { // hasMore 为真但缺少游标属于协议截断异常，必须 fail-closed
    throw new Error(`分页拉取${resourceLabel}失败：hasMore 为 true 但缺少下一页游标`); // 严禁按末页截断返回
  } // 结束空游标拦截
  if (nextCursor === currentCursor || seenCursors.has(nextCursor)) { // 检测到重复/循环游标立即 fail-closed 报错
    throw new Error(`分页拉取${resourceLabel}失败：检测到重复分页游标 (${nextCursor})`); // 严禁吞掉循环直接退出
  } // 结束重复游标拦截
  seenCursors.add(nextCursor); // 登记已消费游标防循环
  return nextCursor; // 返回合法下一页游标
} // 结束 advancePaginationCursor

// 改动原因：封装工作区快照解析辅助函数；业务背景：优先经 workspaces.ref(id).refresh() 获取最新权威快照，不可用或返回 null 时回退严格分页扫描 workspaces.list()；影响范围：inspectSingleWorkspaceArchive
async function resolveWorkspaceSnapshot( // 查找目标 workspaceId 对应最新工作区快照
  paseo: InspectSingleWorkspacePaseoApi, // 宿主 API
  workspaceId: string, // 目标工作区 ID
): Promise<{ readonly workspace: InspectableWorkspaceSnapshot; readonly handleDirectory: string | null }> { // 返回工作区快照与句柄目录兜底
  let handleDirectory: string | null = null; // 记录句柄上可能附带的目录兜底值
  if (typeof paseo.workspaces.ref === "function") { // 优先使用按 ID 直查句柄
    const handle = paseo.workspaces.ref(workspaceId); // 获取工作区句柄
    handleDirectory = handle.directory ?? null; // 读取句柄缓存目录
    const refreshed =
      typeof handle.refresh === "function"
        ? await handle.refresh() // 刷新服务端最新快照
        : typeof handle.current === "function"
          ? handle.current() // 无 refresh 时回退 current
          : null; // 无可用快照方法
    if (refreshed) { // 命中工作区直接返回
      return { workspace: refreshed, handleDirectory }; // 返回权威快照
    } // 结束命中返回
  } // 结束 ref 直查分支

  if (typeof paseo.workspaces.list === "function") { // 回退分页扫描工作区列表
    let cursor: string | undefined; // 分页游标
    const seenCursors = new Set<string>(); // 追踪已访问游标防止死循环（P1-S4）
    let completed = false; // 标记是否完整扫完所有页
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) { // 有界翻页防死循环
      const res = await paseo.workspaces.list({ page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) } }); // 拉取当前页
      const found = res.entries.find((item) => item.id === workspaceId); // 按 ID 精确查找
      if (found) { // 命中目标工作区
        return { workspace: found, handleDirectory }; // 返回找到的快照
      } // 结束命中判断
      const nextCursor = advancePaginationCursor(res.pageInfo, cursor, seenCursors, "工作区列表"); // 严格校验游标推进
      if (nextCursor === null) { // 确认到达末页
        completed = true; // 标记全量扫描完成
        break; // 停止翻页
      } // 结束末页判断
      cursor = nextCursor; // 推进下一页游标
    } // 结束翻页循环
    if (!completed) { // 达到安全页上限仍有后页时 fail-closed 抛错（P1-S4）
      throw new Error(`分页拉取工作区列表超出安全上限 (${MAX_LIST_PAGES} 页)，无法定位工作区: ${workspaceId}`); // 禁止截断误判找不到
    } // 结束分页上限校验
  } // 结束 list 回退分支

  throw new Error(`未找到工作区: ${workspaceId}`); // 找不到目标工作区时抛出明确中文错误触发前端 fail-closed
} // 结束 resolveWorkspaceSnapshot

// 改动原因：统计目标工作区下未归档会话数与运行中会话数（含后台会话）；业务背景：补齐 P1-S4 分页完整性 fail-closed 与 P1-S5 includeBackground:true 后台会话纳入统计；影响范围：inspectSingleWorkspaceArchive
async function collectWorkspaceAgentCounts( // 汇总目标工作区的未归档与运行中会话数
  paseo: InspectSingleWorkspacePaseoApi, // 宿主 API
  workspaceId: string, // 目标工作区 ID
): Promise<{ readonly unarchivedAgentCount: number; readonly runningAgentCount: number }> { // 返回两项精确计数
  if (typeof paseo.agents?.list !== "function") { // P1-S4：缺失 agents.list 能力严禁静默返回 0，必须 fail-closed 抛错
    throw new Error("宿主未提供会话列表查询能力 (agents.list)，无法确认工作区活跃会话状态"); // 阻断漏检运行中会话的误归档
  } // 结束能力检测

  const seenAgentIds = new Set<string>(); // 跨页去重防止并发翻页重复计数
  const seenCursors = new Set<string>(); // 记录已消费分页游标防止重复循环（P1-S4）
  let unarchivedAgentCount = 0; // 未归档会话计数
  let runningAgentCount = 0; // 运行中（running / initializing）会话计数
  let cursor: string | undefined; // 分页游标
  let completed = false; // 标记分页是否完整结束

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) { // 有界分页遍历会话列表
    const res = await paseo.agents.list({ // P1-S5：显式传 includeBackground:true 纳入后台运行会话（注：宿主 0.18.2 fetch_agents_request 未开放 internal-only 会话，但已完整覆盖普通与后台用户会话）
      includeBackground: true, // 防止后台运行会话漏统计导致 worktree 门禁失效
      page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) }, // 传递分页游标与页大小
    }); // 结束本页请求
    for (const rawEntry of res.entries) { // 遍历本页全部会话条目
      const agent = "agent" in rawEntry && rawEntry.agent ? rawEntry.agent : (rawEntry as InspectableAgentFields); // 兼容宿主 `{ agent }` 嵌套结构与扁平结构
      if (!agent || agent.workspaceId !== workspaceId) continue; // 仅统计归属目标工作区的会话
      if (agent.archivedAt) continue; // 排除已归档会话
      if (seenAgentIds.has(agent.id)) continue; // 跳过跨页重复条目
      seenAgentIds.add(agent.id); // 登记已统计会话 ID
      unarchivedAgentCount += 1; // 累加未归档会话数
      if (agent.status === "running" || agent.status === "initializing") { // running 与 initializing 均视为活跃运行态
        runningAgentCount += 1; // 累加运行中会话数
      } // 结束活跃状态判断
    } // 结束本页遍历
    const nextCursor = advancePaginationCursor(res.pageInfo, cursor, seenCursors, "会话列表"); // P1-S4：缺游标或重复游标直接抛错
    if (nextCursor === null) { // 确认到达末页
      completed = true; // 标记完整扫描完毕
      break; // 退出翻页
    } // 结束末页判断
    cursor = nextCursor; // 推进游标
  } // 结束分页遍历

  if (!completed) { // P1-S4：达到 50 页上限仍有后续页严禁返回部分计数，必须 fail-closed 抛错
    throw new Error(`分页拉取会话列表超出安全上限 (${MAX_LIST_PAGES} 页)，无法确认完整会话计数`); // 阻止第 51 页运行中会话被遗漏
  } // 结束分页上限校验

  return { unarchivedAgentCount, runningAgentCount }; // 返回权威汇总计数
} // 结束 collectWorkspaceAgentCounts

// 改动原因：检测目标目录下是否存在 `.git` 文件或目录标记；业务背景：P0-S2 防止损坏的 `.git` 或 worktree `.git` 指针被 git 报错后误降级为非 Git 目录；影响范围：probeIsGitWorkTree
async function hasGitDirectoryMarker(directory: string): Promise<boolean> { // 使用 lstat 检查是否存在 .git 标记（含悬空符号链接）
  const gitMarkerPath = path.join(directory, ".git"); // 构造 .git 标记路径
  try { // 读取符号链接/文件/目录自身元信息
    await fs.lstat(gitMarkerPath); // 只要存在 .git 文件、目录或符号链接即返回 true
    return true; // 存在 .git 标记
  } catch (err) { // 捕获文件系统异常
    const code = (err as NodeJS.ErrnoException)?.code; // 提取系统错误码
    if (code === "ENOENT" || code === "ENOTDIR") { // 明确不存在 .git 标记
      return false; // 无 .git 标记
    } // 结束缺失判断
    throw new Error(`检查工作区 .git 元数据失败 (${gitMarkerPath}): ${err instanceof Error ? err.message : String(err)}`); // 权限或其他 IO 异常 fail-closed 抛错
  } // 结束 lstat 异常捕获
} // 结束 hasGitDirectoryMarker

// 改动原因：判断给定已存在目录是否为合法 Git 工作树；业务背景：P0-S2 严格阻止损坏的 linked worktree 或带 .git 标记目录静默降级为 isGitRepo=false；影响范围：inspectSingleWorkspaceArchive
async function probeIsGitWorkTree( // 只读探测目录是否位于合法 Git 工作树内
  directory: string, // 目标工作区目录
  isLinkedWorktree: boolean, // 宿主工作区类型是否为 linked worktree
): Promise<boolean> { // 返回 true 表示合法 Git 工作树，false 仅限确认普通非 Git 目录
  const [hasGitMarker, res] = await Promise.all([ // 并发核查 .git 标记与 git rev-parse 探测
    hasGitDirectoryMarker(directory), // 探测目录内是否存在 .git 文件或目录
    runGitRaw(directory, ["--no-optional-locks", "rev-parse", "--is-inside-work-tree"]), // 使用 --no-optional-locks 只读探测
  ]); // 结束并发探测
  if (res.killed || res.timedOut || res.errorMessage) { // 超时、被终止或子进程启动故障一律 fail-closed 抛错
    throw new Error(res.errorMessage || `探测 Git 仓库状态失败: ${directory}`); // 上抛脱敏错误
  } // 结束进程异常检查
  if (res.code === 0) { // 退出码 0 时校验输出格式、工作树属性与防父仓穿透校验
    const trimmed = res.stdout.trim(); // 规范化标准输出
    if (trimmed === "true") { // 确认为 Git 工作树后，进一步核验残缺 .git 是否穿透到祖先父仓（P0-S2）
      if (isLinkedWorktree || hasGitMarker) { // 凡工作树或目录自身带 .git 标记，均必须确认仓库根严格等于自身目录
        const [toplevelRes, gitDirRes, dirRealpath] = await Promise.all([ // 并发解析工作树根、git-dir 与真实路径
          runGitRaw(directory, ["--no-optional-locks", "rev-parse", "--show-toplevel"]), // 探测实际命中的工作树根目录
          runGitRaw(directory, ["--no-optional-locks", "rev-parse", "--git-dir"]), // 探测实际生效的 git-dir 指向
          fs.realpath(directory), // 规范化目标工作区真实路径消除符号链接差异
        ]); // 结束并发校验
        if (toplevelRes.killed || toplevelRes.timedOut || toplevelRes.errorMessage || toplevelRes.code !== 0) { // --show-toplevel 异常一律 fail-closed
          throw new Error( // 阻止损坏仓库被静默放行
            `检测到损坏的本地 .git 元数据（无法解析工作树根目录），已阻止静默归档: ${toplevelRes.errorMessage || toplevelRes.stderr.trim() || directory}`,
          ); // 结束抛错
        } // 结束 toplevel 进程与退出码校验
        if (gitDirRes.killed || gitDirRes.timedOut || gitDirRes.errorMessage || gitDirRes.code !== 0) { // --git-dir 异常一律 fail-closed
          throw new Error( // 阻止无效 git-dir 静默放行
            `检测到损坏的本地 .git 元数据（无效 git-dir 指向），已阻止静默归档: ${gitDirRes.errorMessage || gitDirRes.stderr.trim() || directory}`,
          ); // 结束抛错
        } // 结束 git-dir 进程与退出码校验
        const toplevelRaw = toplevelRes.stdout.trim(); // 提取仓库根目录输出
        const gitDirRaw = gitDirRes.stdout.trim(); // 提取 git-dir 输出
        if (!toplevelRaw || !gitDirRaw) { // 任一输出为空均属于格式异常
          throw new Error(`检测到损坏的本地 .git 元数据（空路径输出），已阻止静默归档: ${directory}`); // fail-closed 抛错
        } // 结束空输出校验
        let toplevelRealpath: string; // 规范化后的仓库根真实路径
        try { // 解析 --show-toplevel 真实路径
          toplevelRealpath = await fs.realpath(toplevelRaw); // 消除 macOS /var 与 /private/var 等符号链接差异
        } catch (err) { // 真实路径不可达一律 fail-closed
          throw new Error(`校验本地 .git 根目录失败 (${toplevelRaw}): ${err instanceof Error ? err.message : String(err)}`); // 上抛异常
        } // 结束 realpath 解析
        if (toplevelRealpath !== dirRealpath) { // P0-S2：命中祖先父仓而非工作区自身，说明本地 .git 损坏被父仓掩盖
          throw new Error( // 立即 fail-closed 阻断静默归档
            `检测到损坏的本地 .git 元数据（被祖先仓库掩盖），已阻止静默归档: ${directory} -> ${toplevelRealpath}`,
          ); // 结束祖先仓穿透拦截
        } // 结束根路径严格相等校验
        const resolvedGitDir = path.resolve(directory, gitDirRaw); // 解析 git-dir 绝对路径
        try { // 校验 git-dir 必须指向真实存在的目录（防止残缺空 .git 目录）
          const gitDirStat = await fs.stat(resolvedGitDir); // 读取目标 git-dir 状态
          if (!gitDirStat.isDirectory()) { // 非目录说明指向损坏
            throw new Error(`git-dir 非目录 (${resolvedGitDir})`); // 抛出内部校验失败
          } // 结束目录态校验
          if (hasGitMarker) { // 若当前目录存在本地 .git 标记且为目录，校验 git-dir 严格指向自身 .git 目录
            const localMarkerPath = path.join(directory, ".git"); // 本地 .git 标记路径
            const markerStat = await fs.lstat(localMarkerPath); // 读取本地标记元信息
            if (markerStat.isDirectory()) { // 本地 .git 为目录时，解析到的 git-dir 必须就是它自身
              const [resolvedGitDirReal, localMarkerReal] = await Promise.all([ // 对比真实路径
                fs.realpath(resolvedGitDir), // 解析到的 git-dir 真实路径
                fs.realpath(localMarkerPath), // 本地 .git 目录真实路径
              ]); // 结束真实路径对比
              if (resolvedGitDirReal !== localMarkerReal) { // 指向错位说明本地 .git 目录残缺失效
                throw new Error(`本地 .git 目录未生效（实际指向 ${resolvedGitDirReal}）`); // 抛出内部校验失败
              } // 结束目录一致性校验
            } // 结束本地目录类型判断
          } // 结束本地标记复核
        } catch (err) { // git-dir 校验任意失败一律 fail-closed 抛错
          throw new Error( // 阻止残缺 .git 静默放行
            `检测到损坏的本地 .git 元数据（git-dir 校验失败），已阻止静默归档: ${err instanceof Error ? err.message : String(err)}`,
          ); // 结束抛错
        } // 结束 git-dir 有效性校验
      } // 结束 linked worktree 与 .git 标记根目录核验
      return true; // 放行进入 Git 状态采集
    } // 结束合法工作树判断
    throw new Error(`检测到损坏或非工作树 Git 元数据 (${directory}, is-inside-work-tree=${trimmed || "empty"})，已阻止静默归档`); // 拒绝 bare/.git 内部目录或异常输出降级
  } // 结束成功分支
  if (/not a git repository/i.test(res.stderr)) { // git 报告未找到合法仓库
    if (isLinkedWorktree || hasGitMarker) { // P0-S2：linked worktree 或目录含 .git 标记时绝不允许当作普通非 Git 目录放行
      throw new Error( // 抛出明确中文阻塞报错触发前端 fail-closed
        `检测到损坏或不可读取的 Git Worktree/仓库元数据，已阻止静默归档: ${res.stderr.trim() || directory}`,
      ); // 结束抛错
    } // 结束高危元数据损坏拦截
    return false; // 仅当 !isLinkedWorktree 且无 .git 标记且明确非 Git 仓时才判定为普通非 Git 目录
  } // 结束非 Git 目录判断
  throw new Error(`探测 Git 仓库失败 (code=${String(res.code)}): ${res.stderr.trim() || "git rev-parse failed"}`); // 其余异常退出码严禁静默当作干净
} // 结束 probeIsGitWorkTree

// 改动原因：对已确认为 Git 工作树的目录执行只读状态采集；业务背景：P0-S3 显式覆盖 submodule ignore=all，P0-S2 严格分支校验全部 git 退出码与输出格式；影响范围：inspectSingleWorkspaceArchive
export async function inspectGitState( // 给服务端原生单仓归档补偿复用同一只读 Git 门禁
  directory: string, // 目标工作区目录
  fallbackBranch: string | null, // 宿主快照携带的分支兜底值
): Promise<{ // 返回完整 Git 预检计数与元信息
  readonly branch: string | null; // 当前分支名
  readonly dirtyCount: number; // 已跟踪去重脏文件数
  readonly untrackedCount: number; // 未跟踪新文件数
  readonly unpushedCount: number; // 未推送提交数
  readonly hasUpstream: boolean; // 是否存在 upstream 跟踪分支
}> { // 结束返回类型
  // 1. 并发采集 status（含 --ignore-submodules=none）、当前分支、HEAD 存在性与 upstream 探测（全部携带 --no-optional-locks）
  const [statusOut, symbolicRes, headRes, upstreamRes] = await Promise.all([ // 并发只读探测减少响应延迟
    runGit(directory, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"]), // P0-S3：显式覆盖 submodule ignore=all 防隐藏将删改动
    runGitRaw(directory, ["--no-optional-locks", "symbolic-ref", "--short", "HEAD"]), // 探测具名分支（detached HEAD 返回 code=128）
    runGitRaw(directory, ["--no-optional-locks", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]), // 判断仓库是否已有至少一次提交（unborn HEAD 返回 code=1 且无 stderr）
    runGitRaw(directory, ["--no-optional-locks", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]), // 判断当前分支是否配置 upstream
  ]); // 结束第一阶段并发采集

  if (symbolicRes.killed || symbolicRes.timedOut || symbolicRes.errorMessage) { // symbolic-ref 进程异常直接 fail-closed 抛错
    throw new Error(symbolicRes.errorMessage || "读取 Git 分支信息失败"); // 上抛异常
  } // 结束 symbolicRes 进程校验
  if (headRes.killed || headRes.timedOut || headRes.errorMessage) { // HEAD 探测进程异常直接 fail-closed 抛错
    throw new Error(headRes.errorMessage || "读取 Git HEAD 提交失败"); // 上抛异常
  } // 结束 headRes 进程校验
  if (upstreamRes.killed || upstreamRes.timedOut || upstreamRes.errorMessage) { // upstream 探测进程异常直接 fail-closed 抛错
    throw new Error(upstreamRes.errorMessage || "探测 Git 上游跟踪分支失败"); // 上抛异常
  } // 结束 upstreamRes 进程校验

  // 1b. P0-S2：严格核验 HEAD 与 symbolic-ref 退出码与输出格式，非预期非零退出码一律 fail-closed 抛错
  const isExpectedUnbornHead = headRes.code === 1 && headRes.stderr.trim() === ""; // 空仓尚无提交时 --verify --quiet 固定返回 code=1 且 stderr 为空
  if (headRes.code === 0) { // 有提交时校验 stdout 必须为合法 SHA
    if (!HEX_SHA_PATTERN.test(headRes.stdout.trim())) { // 格式异常不得静默放行
      throw new Error(`解析 Git HEAD 提交哈希格式异常: ${headRes.stdout.trim() || "empty"}`); // 上抛格式异常
    } // 结束 SHA 格式校验
  } else if (!isExpectedUnbornHead) { // 非预期非零退出码或含报错 stderr 一律 fail-closed
    throw new Error(`校验 Git HEAD 失败 (code=${String(headRes.code)}): ${headRes.stderr.trim() || "git rev-parse HEAD failed"}`); // 禁止吞成无提交
  } // 结束 headRes 严格分支校验
  const hasHead = headRes.code === 0; // 是否存在有效 HEAD 提交

  const isExpectedDetachedHead = symbolicRes.code === 128 && /ref HEAD is not a symbolic ref/i.test(symbolicRes.stderr); // 游离 HEAD 固定特征
  if (symbolicRes.code === 0) { // 具名分支必须输出非空分支名
    if (symbolicRes.stdout.trim().length === 0) { // 空分支名属于格式异常
      throw new Error("读取 Git 具名分支返回空值，已阻止静默归档"); // 上抛格式异常
    } // 结束空分支校验
  } else if (!isExpectedDetachedHead) { // 其他非零退出码（非 detached HEAD）严禁回退吞错
    throw new Error(`读取 Git 当前分支失败 (code=${String(symbolicRes.code)}): ${symbolicRes.stderr.trim() || "git symbolic-ref failed"}`); // 阻断损坏 HEAD
  } // 结束 symbolicRes 严格分支校验

  const upstreamStderr = upstreamRes.stderr.trim(); // 提取 upstream 错误文本
  const isExpectedMissingUpstream =
    upstreamRes.code === 128 && // 无 upstream / [gone] 失效引用 / 游离 / unborn 分支统一退出码 128
    (/no upstream configured|does not point to a branch/i.test(upstreamStderr) || // 已提交分支无 upstream 或 detached HEAD
      /no such branch|not stored as a remote-tracking branch/i.test(upstreamStderr) || // P0-S2：unborn HEAD 或上游跟踪引用缺失
      /ambiguous argument '@\{u\}'.*unknown revision|unknown revision.*@\{u\}/i.test(upstreamStderr) || // P0-S2：远端跟踪分支被删形成 [gone] 时 @{u} 报 unknown revision
      /\[gone\]/i.test(upstreamStderr)); // P0-S2：显式 [gone] 标记同样归类为失效上游而非进程报错
  if (upstreamRes.code === 0) { // 成功解析 upstream 时必须输出非空引用名
    if (upstreamRes.stdout.trim().length === 0) { // 格式异常不得静默忽略
      throw new Error("解析 Git 上游分支返回空值，已阻止静默归档"); // 上抛格式异常
    } // 结束空 upstream 校验
  } else if (!isExpectedMissingUpstream) { // 非预期退出码/错误严禁吞作无 upstream
    throw new Error(`探测 Git 上游分支失败 (code=${String(upstreamRes.code)}): ${upstreamStderr || "git rev-parse @{u} failed"}`); // 上抛异常
  } // 结束 upstreamRes 严格分支校验

  // 2. 解析已跟踪脏文件（对同时 staged + unstaged 的 MM 文件按 path 去重）与未跟踪文件数
  const statusSplit = parsePorcelainStatusDetailedZ(statusOut); // 复用 git-engine 解析器
  const dirtyPaths = new Set<string>(); // 合并 staged 与 unstaged 唯一文件路径
  for (const item of statusSplit.staged) { // 收集暂存区已跟踪改动
    dirtyPaths.add(item.path); // 去重登记
  } // 结束 staged 遍历
  for (const item of statusSplit.unstaged) { // 收集工作区已跟踪改动与冲突
    dirtyPaths.add(item.path); // 去重登记
  } // 结束 unstaged 遍历
  const dirtyCount = dirtyPaths.size; // 已跟踪脏文件总数
  const untrackedCount = statusSplit.untracked.length; // `-uall` 展开的全部未跟踪新文件总数

  // 3. 解析当前分支名（具名分支优先，detached HEAD 回退短 SHA 或宿主快照分支）
  let branch: string | null = symbolicRes.code === 0 ? symbolicRes.stdout.trim() : null; // 具名分支取 symbolic-ref 精确结果
  if (!branch && hasHead) { // detached HEAD 时展示短 SHA，格式异常直接抛错
    const shortHead = (await runGit(directory, ["--no-optional-locks", "rev-parse", "--short", "HEAD"])).trim(); // 读取短提交号
    if (!SHORT_SHA_PATTERN.test(shortHead)) { // P0-S2：短提交号格式异常不得静默回退
      throw new Error(`解析 detached HEAD 短提交号格式异常: ${shortHead || "empty"}`); // 上抛格式异常
    } // 结束短 SHA 校验
    branch = `detached@${shortHead}`; // 构造明确 detached 标识
  } else if (!branch) { // 空仓尚无提交时回退宿主快照分支
    branch = fallbackBranch; // 保持可展示分支信息
  } // 结束分支名推导

  // 4. 计算 hasUpstream 与相对 upstream/origin 的 unpushedCount
  const hasUpstream = upstreamRes.code === 0; // 仅当 upstreamRes 严格 exit 0 且非空时视为有上游
  let unpushedCount = 0; // 默认未推送提交数为 0
  if (hasHead) { // 仅存在本地提交时统计未推送数量
    if (hasUpstream) { // 已配置 upstream 时直接精确统计 @{u}..HEAD
      const countOut = (await runGit(directory, ["--no-optional-locks", "rev-list", "--count", "@{u}..HEAD"])).trim(); // 失败直接抛错触发 fail-closed
      if (!INTEGER_COUNT_PATTERN.test(countOut)) { // P0-S2：非整数输出严禁 || 0 吞错
        throw new Error(`解析 Git 未推送提交数格式异常: ${countOut || "empty"}`); // 上抛格式异常
      } // 结束整数校验
      unpushedCount = Number.parseInt(countOut, 10); // 解析未推送提交整数
    } else { // 未配置 upstream 时，优先与 origin/<branch> 比对，否则统计未推送到任何远端分支的提交数
      const originBranchRef = branch && !branch.startsWith("-") && !branch.startsWith("detached@")
        ? `refs/remotes/origin/${branch}` // 同名 origin 跟踪分支引用
        : null; // detached 或异常分支名不拼装 origin/<branch>
      let baseRemoteRef: string | null = null; // 候选远端对照引用
      if (originBranchRef) { // 优先检查 origin/<branch> 是否存在
        const probeOriginBranch = await runGitRaw(directory, ["--no-optional-locks", "rev-parse", "--verify", "--quiet", `${originBranchRef}^{commit}`]); // 只读校验引用
        if (probeOriginBranch.killed || probeOriginBranch.timedOut || probeOriginBranch.errorMessage) { // 进程异常 fail-closed
          throw new Error(probeOriginBranch.errorMessage || "校验 origin 远端分支失败"); // 上抛异常
        } // 结束异常检查
        const isExpectedMissingRef = probeOriginBranch.code === 1 && probeOriginBranch.stderr.trim() === ""; // 引用不存在固定特征
        if (probeOriginBranch.code === 0) { // 存在同名远端跟踪分支
          if (!HEX_SHA_PATTERN.test(probeOriginBranch.stdout.trim())) { // 校验输出为合法 SHA
            throw new Error(`校验 origin 远端分支哈希格式异常: ${probeOriginBranch.stdout.trim() || "empty"}`); // 上抛格式异常
          } // 结束 SHA 校验
          baseRemoteRef = originBranchRef; // 采用 origin/<branch> 对照
        } else if (!isExpectedMissingRef) { // 非预期退出码（非正常缺失引用）严禁吞掉
          throw new Error(`校验 origin 远端分支失败 (code=${String(probeOriginBranch.code)}): ${probeOriginBranch.stderr.trim() || "git rev-parse failed"}`); // 上抛异常
        } // 结束命中分支
      } // 结束 origin/<branch> 探测
      const revListArgs = baseRemoteRef
        ? ["--no-optional-locks", "rev-list", "--count", `${baseRemoteRef}..HEAD`] // 统计相对 origin/<branch> 的未推送提交
        : ["--no-optional-locks", "rev-list", "--count", "HEAD", "--not", "--remotes"]; // 无同名远端分支时统计全部未推至任何远端的提交
      const countOut = (await runGit(directory, revListArgs)).trim(); // 失败直接抛错触发 fail-closed
      if (!INTEGER_COUNT_PATTERN.test(countOut)) { // P0-S2：非整数输出严禁 || 0 吞错
        throw new Error(`解析 Git 未推送提交数格式异常: ${countOut || "empty"}`); // 上抛格式异常
      } // 结束整数校验
      unpushedCount = Number.parseInt(countOut, 10); // 解析未推送提交整数
    } // 结束无 upstream 分支
  } // 结束 hasHead 判断

  return { branch, dirtyCount, untrackedCount, unpushedCount, hasUpstream }; // 返回完整 Git 预检结果
} // 结束 inspectGitState

/**
 * 改动原因：实现单仓 / linked worktree 归档前服务端只读预检主入口；
 * 业务背景：实时采集磁盘目录存在性、Git 脏改动/未跟踪/未推送/上游配置与未归档/运行中会话数，输出风险结论与中文明细；
 * 影响范围：`inspectSingleWorkspaceArchiveRpc` 与 `SingleWorkspaceArchiveModal`。
 */
export async function inspectSingleWorkspaceArchive( // 导出单仓安全归档预检主函数
  paseo: InspectSingleWorkspacePaseoApi, // 宿主服务端 PaseoApi
  workspaceId: string, // 待归档工作区 ID
): Promise<SingleWorkspaceArchiveInspect> { // 返回结构化只读预检结果
  const { workspace, handleDirectory } = await resolveWorkspaceSnapshot(paseo, workspaceId); // 1. 获取工作区最新权威快照（找不到直接抛错）
  const directory = workspace.workspaceDirectory ?? workspace.directory ?? workspace.projectRootPath ?? handleDirectory ?? ""; // 解析工作区磁盘目录
  const workspaceKind = workspace.workspaceKind ?? workspace.kind ?? "directory"; // 解析工作区类型
  const isLinkedWorktree = workspaceKind === "worktree"; // 严格依据 kind === "worktree" 判定是否会删除工作树目录
  const workspaceTitle = workspace.title?.trim() || workspace.name || workspaceId; // 展示标题优先取 title，回退 name/ID
  const fallbackBranch = workspace.branch ?? workspace.gitRuntime?.currentBranch ?? null; // 提取宿主分支兜底值

  // 2. 使用 fs.stat 检查目录是否存在（ENOENT/ENOTDIR 视为不存在，其他权限异常直接抛错）
  let directoryExists = false; // 默认标记目录不存在
  if (directory.trim().length > 0) { // 仅目录非空时检查文件系统
    try { // 探测目录状态
      const stat = await fs.stat(directory); // 读取目录元信息
      directoryExists = stat.isDirectory(); // 仅确认是真实目录
    } catch (err) { // 捕获文件系统错误
      const code = (err as NodeJS.ErrnoException)?.code; // 读取错误码
      if (code === "ENOENT" || code === "ENOTDIR") { // 目录缺失或非目录安全记为 false
        directoryExists = false; // 标记目录不存在
      } else { // 权限拒绝或其他 IO 错误 fail-closed 抛错
        throw new Error(`检查工作区目录失败 (${directory}): ${err instanceof Error ? err.message : String(err)}`); // 上抛异常
      } // 结束错误码区分
    } // 结束 stat 检查
  } // 结束非空目录检查

  // 3. 并发执行 Git 仓库只读检查与宿主会话统计
  const [gitResult, agentCounts] = await Promise.all([ // 并发降低弹窗首屏等待时间
    (async () => { // 局部异步 IIFE 执行 Git 探测
      if (!directoryExists) { // 目录缺失时不执行 git 命令
        return { isGitRepo: false, branch: fallbackBranch, dirtyCount: 0, untrackedCount: 0, unpushedCount: 0, hasUpstream: false }; // 全部归零不报错
      } // 结束目录缺失早退
      const isGitRepo = await probeIsGitWorkTree(directory, isLinkedWorktree); // P0-S2：透传 isLinkedWorktree 防止损坏工作树被当作非 Git 目录放行
      if (!isGitRepo) { // 普通非 Git 目录直接返回全 0 不报错
        return { isGitRepo: false, branch: null, dirtyCount: 0, untrackedCount: 0, unpushedCount: 0, hasUpstream: false }; // 非 Git 零值结果
      } // 结束非 Git 早退
      const state = await inspectGitState(directory, fallbackBranch); // 已确认是 Git 仓，内部异常将直接抛错触发 fail-closed
      return { isGitRepo: true, ...state }; // 返回真实 Git 统计
    })(), // 执行 Git 探测分支
    collectWorkspaceAgentCounts(paseo, workspaceId), // 并发统计未归档与运行中会话数
  ]); // 结束并发采集

  const { isGitRepo, branch, dirtyCount, untrackedCount, unpushedCount, hasUpstream } = gitResult; // 解构 Git 结果
  const { unarchivedAgentCount, runningAgentCount } = agentCounts; // 解构会话计数

  // 4. 组装清晰中文风险明细与风险判定标志
  const warnings: string[] = []; // 逐项收集可读中文风险告警
  if (!directoryExists) { // 目录已缺失提示
    warnings.push("工作区目录在磁盘上已不存在，归档仅会清理侧栏与元数据记录。"); // 目录缺失说明
  } // 结束目录缺失提示
  if (isGitRepo) { // 仅 Git 仓生成 Git 相关风险告警
    if (dirtyCount > 0) { // 已跟踪改动告警
      warnings.push(`存在 ${dirtyCount} 个未提交的已跟踪改动文件（含暂存/未暂存/冲突）。`); // 脏文件提示
    } // 结束脏文件判断
    if (untrackedCount > 0) { // 未跟踪文件告警
      warnings.push(`存在 ${untrackedCount} 个未跟踪的新增文件。`); // 未跟踪文件提示
    } // 结束未跟踪判断
    if (unpushedCount > 0) { // 未推送提交告警
      warnings.push(`存在 ${unpushedCount} 个尚未推送到远端的本地提交。`); // 未推送提交提示
    } // 结束未推送判断
    if (!hasUpstream) { // 未配置或已失效（[gone]）上游跟踪分支告警（P0-S2）
      warnings.push("当前分支未配置或已失效上游跟踪分支（upstream），无法确认远端备份状态。"); // 保守风险提示（不阻断正常工作区）
    } // 结束无上游判断
  } // 结束 Git 告警汇总
  if (runningAgentCount > 0) { // 运行中会话告警
    warnings.push(`存在 ${runningAgentCount} 个正在运行中的会话，归档将中断或关闭这些会话。`); // 运行中会话提示
  } else if (unarchivedAgentCount > 0) { // 存在空闲未归档会话提示
    warnings.push(`存在 ${unarchivedAgentCount} 个尚未归档的会话，归档工作区将一并归档这些会话。`); // 未归档会话提示
  } // 结束会话告警汇总

  // P1-S5：0.18.2 宿主目录接口屏蔽 internal 会话，但宿主归档会停止 includeInternal:true 全部会话，必须在返回值保守披露该边界
  const sessionScopeNote = isLinkedWorktree
    ? "归档会同时停止该工作区下全部会话（含后台及宿主内部会话）；受 0.18.2 宿主目录边界限制，预检仅实时统计普通与后台用户会话。" // linked worktree 保守边界披露
    : "归档会同时停止该工作区下全部会话（含后台及宿主内部会话）。"; // 普通工作区保守边界披露

  const hasGitRisk = isGitRepo && (dirtyCount > 0 || untrackedCount > 0 || unpushedCount > 0 || !hasUpstream); // 判定是否存在 Git 改动/未推送/无上游风险
  const requiresRiskAck = isLinkedWorktree && (hasGitRisk || runningAgentCount > 0); // 高危 linked worktree 强制要求二次勾选风险确认
  const hasRisk = hasGitRisk || runningAgentCount > 0 || unarchivedAgentCount > 0 || !directoryExists; // 汇总总体风险标记

  return { // 返回完整结构化预检结果
    workspaceId, // 工作区 ID
    workspaceTitle, // 展示标题
    directory, // 磁盘路径
    workspaceKind, // 工作区类型
    isLinkedWorktree, // 是否为 linked worktree
    directoryExists, // 目录是否存在
    isGitRepo, // 是否为 Git 仓库
    branch, // 当前分支名
    dirtyCount, // 已跟踪脏文件数
    untrackedCount, // 未跟踪文件数
    unpushedCount, // 未推送提交数
    hasUpstream, // 是否配置上游
    unarchivedAgentCount, // 未归档会话数
    runningAgentCount, // 运行中会话数
    hasRisk, // 总体风险标志
    requiresRiskAck, // 高危 worktree 二次勾选标志
    warnings, // 中文风险告警明细
    sessionScopeNote, // P1-S5：宿主会话范围保守披露说明
  }; // 结束返回值
} // 结束 inspectSingleWorkspaceArchive
