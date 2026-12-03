import assert from "node:assert/strict"; // 引入 Node 严格断言库，用于验证 MRA-001 T3 落盘编排与回滚行为
import { execFile as execFileCb } from "node:child_process"; // 引入受控子进程执行器初始化真实临时 Git 测试仓库
import fs from "node:fs/promises"; // 引入异步文件系统 API 校验落盘产物、子仓 AGENTS.md 保护与清理结果
import http from "node:http"; // 引入 Node HTTP 模块托管仅限本机回环的受控 Git 测试上游
import os from "node:os"; // 引入系统临时目录构造隔离测试工作区
import path from "node:path"; // 引入路径工具构造临时仓库与工作区路径
import { afterEach, describe, it } from "node:test"; // 引入 Node 原生测试框架组织 TC-MRA001-21..35 与 TC-MRA001-41 用例
import { promisify } from "node:util"; // 将 execFile 包装为 Promise 便于异步调用
import type { PaseoWorkspaceAgentCreateOptions } from "@getpaseo/client"; // 改动原因：引入真实工作区级 Lead 创建入参类型（QA-P1-02）；业务背景：消除测试桩隐式 any 并对齐真实 SDK 契约；影响范围：tests/ai-provisioner.test.ts
import { // 引入待测 MRA-001 T3 落盘编排器、Lead 重发入口、缓存与辅助函数
  LeadResendCache, // Lead 固定 messageId 重发缓存类
  findConflictingLeadTitleRepoAlias, // Lead 标题与子仓前缀冲突检测函数
  resendLeadInitialPrompt, // 分界点后幂等重发首条 Lead 消息处理器
  runAiProvisionJob, // ProvisionJob 三步解耦落盘主编排函数
  type AiProvisionerDeps, // 落盘编排器 DI 依赖接口
  type AiProvisionerPaseoApi, // 落盘编排器最小宿主 Paseo API 接口
} from "../server/ai-provisioner"; // 指向 T3 新增服务端模块（TDD RED 阶段尚不存在）
import { AiJobRegistry } from "../server/ai-planner"; // 复用 T2 活跃任务注册表校验分界点前/后取消语义
import { runGitRaw } from "../server/git-exec"; // 复用受控 Git 执行器捕获 argv 与环境校验 GIT_TERMINAL_PROMPT=0
import { MultiRepoIndex } from "../server/multi-repo-index"; // 引入独立内存索引实例避免污染全局单例
import { // 引入受管根文件名常量与流式校验工具验证多仓落点
  MULTI_REPO_AGENTS_FILENAME, // 聚合根受管 AGENTS.md 文件名
  MULTI_REPO_META_FILENAME, // 聚合根 .multi-repo.json 文件名
  isUnmodifiedManagedAgentsMdFile, // 受管 AGENTS.md v2 哈希校验函数
} from "../server/provisioner"; // 指向 T1 底座模块
import { sanitizeRecord, sanitizeSecrets } from "../server/secret-sanitizer"; // 改动原因：引入统一凭据脱敏器（CR-P1-03）；业务背景：覆盖多值 Cookie/Set-Cookie 单测与六出口零残留回归；影响范围：tests/ai-provisioner.test.ts
import { // 引入共享 MRA-001 类型与默认设置构造器
  DEFAULT_MULTI_REPO_SETTINGS, // 插件默认设置常量
  type AiProvisionEvent, // 落盘流事件联合类型
  type MultiRepoSettings, // 插件设置类型
  type WorkspacePlan, // 规划方案 DTO 类型
  type WorkspacePlanRepo, // 规划单仓 DTO 类型
} from "../shared/schema"; // 指向共享 Schema

const execFile = promisify(execFileCb); // 构造异步 execFile 辅助函数
const tempDirs: string[] = []; // 登记本轮测试创建的全部临时目录用于 afterEach 彻底清理
const activeServers: http.Server[] = []; // 登记本轮测试拉起的回环 HTTP Git 服务用于自动关闭

afterEach(async () => { // 每个测试结束后自动关闭临时 HTTP 服务并回收临时目录
  while (activeServers.length > 0) { // 逐一关闭回环测试上游服务
    const srv = activeServers.pop()!; // 弹出服务实例
    await new Promise<void>((resolve) => srv.close(() => resolve())); // 等待端口释放
  } // 结束服务关闭循环
  while (tempDirs.length > 0) { // 逐一删除测试临时目录
    const dir = tempDirs.pop()!; // 弹出目录路径
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); // 强制清理测试目录
  } // 结束目录清理循环
}); // 结束 afterEach 清理钩子

async function createTempDir(prefix: string): Promise<string> { // 创建规范化 realpath 的临时测试目录
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix)); // 在系统临时目录创建唯一子目录
  const realDir = await fs.realpath(dir); // 归一化 macOS /var -> /private/var 软链
  tempDirs.push(realDir); // 登记自动清理
  return realDir; // 返回规范物理路径
} // 结束 createTempDir

async function git(cwd: string, args: string[]): Promise<string> { // 在测试夹具目录执行真实 Git 命令
  const { stdout } = await execFile("git", args, { // 使用参数数组执行真实 git
    cwd, // 指定仓库目录
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, // 禁止交互提示
  }); // 结束 execFile 调用
  return stdout.trim(); // 返回裁剪后的标准输出
} // 结束 git 辅助函数

async function initRealGitRepo( // 初始化带默认分支、AGENTS.md 哨兵与可选远端 origin 的真实 Git 仓
  dir: string, // 仓库路径
  opts: { defaultBranch?: string; agentsContent?: string; remoteUrl?: string } = {}, // 可选初始化参数
): Promise<{ repoRoot: string; mainSha: string; agentsContent: string }> { // 返回物理根路径、初始提交 SHA 与 AGENTS.md 原文
  await fs.mkdir(dir, { recursive: true }); // 创建仓库目录
  const branch = opts.defaultBranch ?? "main"; // 默认使用 main 分支
  await git(dir, ["init", "-b", branch]); // 初始化 Git 仓库
  await git(dir, ["config", "user.name", "MRA001 Test"]); // 配置本地提交作者名
  await git(dir, ["config", "user.email", "mra001@example.invalid"]); // 配置本地提交邮箱
  const agentsContent = opts.agentsContent ?? `# SubRepo Guide (${path.basename(dir)})\nDo not overwrite.\n`; // 写入子仓自有 AGENTS.md 哨兵内容
  await fs.writeFile(path.join(dir, "AGENTS.md"), agentsContent, "utf8"); // 落盘子仓 AGENTS.md
  await fs.writeFile(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`, "utf8"); // 落盘示例业务文件
  await git(dir, ["add", "."]); // 暂存初始文件
  await git(dir, ["commit", "-m", "init"]); // 生成初始提交
  if (opts.remoteUrl) { // 按需配置 origin 远端
    await git(dir, ["remote", "add", "origin", opts.remoteUrl]); // 绑定远端 URL
  } // 结束远端绑定
  const mainSha = await git(dir, ["rev-parse", "HEAD"]); // 读取初始提交 SHA
  return { repoRoot: await fs.realpath(dir), mainSha, agentsContent }; // 返回初始化元数据
} // 结束 initRealGitRepo

async function createBareGitHttpServer( // 拉起仅绑定 127.0.0.1:0 的受控 git http-backend 测试上游服务
  rootDir: string, // 托管裸仓库的根目录
  opts: { failRoutePrefix?: string } = {}, // 可选注入固定连接拒绝路由用于测试 fetch_failed
): Promise<{ baseUrl: string; server: http.Server }> { // 返回本机回环基础 URL 与服务句柄
  const gitExecPath = await git(rootDir, ["--exec-path"]); // 读取本机 git-http-backend 可执行目录
  const backendBin = path.join(gitExecPath, "git-http-backend"); // 定位 git-http-backend 路径

  const server = http.createServer((req, res) => { // 创建仅处理本机测试裸仓的 HTTP 服务
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1"); // 解析请求路径与查询串
    if (opts.failRoutePrefix && reqUrl.pathname.startsWith(opts.failRoutePrefix)) { // 命中注入失败路径直接断开返回 503
      res.statusCode = 503; // 返回服务不可用状态码
      res.end("injected fetch failure"); // 结束响应
      return; // 不再调用后端
    } // 结束故障注入分支
    const chunks: Buffer[] = []; // 收集请求体字节
    req.on("data", (chunk: Buffer) => chunks.push(chunk)); // 累积请求体
    req.on("end", () => { // 请求体接收完毕后转发给 git-http-backend CGI
      const body = Buffer.concat(chunks); // 拼接完整请求体
      const env: NodeJS.ProcessEnv = { // 构造标准 CGI 环境变量
        ...process.env, // 继承基础环境
        GIT_PROJECT_ROOT: rootDir, // 严格限定仅暴露临时测试根目录
        GIT_HTTP_EXPORT_ALL: "1", // 允许导出该临时目录下测试裸仓
        PATH_INFO: reqUrl.pathname, // 传入路径信息
        QUERY_STRING: reqUrl.search.replace(/^\?/, ""), // 传入查询参数
        REQUEST_METHOD: req.method ?? "GET", // 传入 HTTP 方法
        CONTENT_TYPE: String(req.headers["content-type"] ?? ""), // 传入 Content-Type
        CONTENT_LENGTH: String(body.length), // 传入请求体长度
      }; // 结束 CGI 环境构造
      const child = execFileCb(backendBin, [], { env, encoding: "buffer", maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => { // 执行 CGI 进程
        if (err && (!stdout || stdout.length === 0)) { // CGI 启动失败返回 500
          res.statusCode = 500; // 写入错误状态码
          res.end("git-http-backend failed"); // 结束响应
          return; // 终止处理
        } // 结束错误判定
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""); // 规范输出为 Buffer
        const sepIdx = buf.indexOf(Buffer.from("\r\n\r\n")); // 定位 CGI 响应头与正文分隔符
        const altIdx = sepIdx >= 0 ? sepIdx : buf.indexOf(Buffer.from("\n\n")); // 兼容 LF 分隔符
        const sepLen = sepIdx >= 0 ? 4 : 2; // 计算分隔符字节长
        if (altIdx < 0) { // 无分隔符直接输出
          res.statusCode = 200; // 默认 200
          res.end(buf); // 返回原始内容
          return; // 终止处理
        } // 结束无分隔符分支
        const headerLines = buf.subarray(0, altIdx).toString("utf8").split(/\r?\n/); // 解析 CGI 响应头
        let statusCode = 200; // 默认 HTTP 200
        for (const line of headerLines) { // 遍历响应头行
          const idx = line.indexOf(":"); // 定位冒号
          if (idx <= 0) continue; // 忽略非法头
          const key = line.slice(0, idx).trim(); // 读取头名
          const val = line.slice(idx + 1).trim(); // 读取头值
          if (key.toLowerCase() === "status") { // 解析 CGI Status 头
            statusCode = Number.parseInt(val.split(" ")[0] ?? "200", 10) || 200; // 提取数字状态码
          } else { // 转发标准响应头
            res.setHeader(key, val); // 写入响应头
          } // 结束头处理
        } // 结束响应头遍历
        res.statusCode = statusCode; // 设置最终状态码
        res.end(buf.subarray(altIdx + sepLen)); // 写出正文
      }); // 结束 CGI 调用
      if (child.stdin) { // 写入 POST 请求体到 CGI stdin
        child.stdin.write(body); // 传输请求体
        child.stdin.end(); // 关闭输入流
      } // 结束 stdin 写入
    }); // 结束请求接收
  }); // 结束 HTTP 服务创建

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())); // 仅绑定回环随机端口
  activeServers.push(server); // 登记测试结束后自动关闭
  const addr = server.address(); // 读取实际监听端口
  if (!addr || typeof addr === "string") { // 端口读取异常防护
    throw new Error("无法获取临时 Git HTTP 服务端口"); // 抛错
  } // 结束地址校验
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server }; // 返回回环基础 URL
} // 结束 createBareGitHttpServer

async function initBareUpstreamWithBranches( // 创建含指定分支的裸上游仓供 HTTP clone/fetch/ls-remote 使用
  bareDir: string, // 裸仓目录
  workSeedDir: string, // 临时种子工作目录
  extraBranches: string[] = [], // 需要额外推送的远端分支列表
): Promise<{ bareDir: string; mainSha: string; branchShas: Record<string, string> }> { // 返回裸仓路径及各分支 SHA
  await fs.mkdir(bareDir, { recursive: true }); // 创建裸仓目录
  await git(bareDir, ["init", "--bare", "-b", "main"]); // 初始化裸仓默认 main 分支
  const seed = await initRealGitRepo(workSeedDir, { defaultBranch: "main", remoteUrl: bareDir }); // 创建本地种子仓
  await git(workSeedDir, ["push", "-u", "origin", "main"]); // 推送 main 到裸仓
  const branchShas: Record<string, string> = { main: seed.mainSha }; // 记录各分支提交 SHA
  for (const br of extraBranches) { // 为每个额外远端分支生成独立提交并推送
    await git(workSeedDir, ["checkout", "-b", br, "main"]); // 基于 main 切新分支
    await fs.writeFile(path.join(workSeedDir, `branch-${br.replace(/\//g, "_")}.txt`), `${br}\n`, "utf8"); // 写入分支差异文件
    await git(workSeedDir, ["add", "."]); // 暂存改动
    await git(workSeedDir, ["commit", "-m", `commit on ${br}`]); // 生成新提交
    const sha = await git(workSeedDir, ["rev-parse", "HEAD"]); // 读取新提交 SHA
    await git(workSeedDir, ["push", "-u", "origin", br]); // 推送到裸仓
    branchShas[br] = sha; // 记录该分支 SHA
  } // 结束额外分支推送
  await git(workSeedDir, ["checkout", "main"]); // 切回 main 保持种子仓整洁
  return { bareDir: await fs.realpath(bareDir), mainSha: seed.mainSha, branchShas }; // 返回结果
} // 结束 initBareUpstreamWithBranches

interface MockWorkspaceRecord { // 内存模拟宿主工作区记录
  id: string; // 工作区 ID
  title: string | null; // 工作区标题
  directory: string | null; // 工作区目录
  source: Record<string, unknown>; // 原始 create source 参数
  metadata: Record<string, unknown>; // 工作区持久化 metadata
  archived: boolean; // 是否已归档
} // 结束 MockWorkspaceRecord

interface MockLeadRecord { // 内存模拟宿主 Lead Agent 记录
  id: string; // Agent ID
  workspaceId: string; // 所属工作区 ID
  options: Record<string, unknown>; // 创建时传入的全部选项
  messages: Array<{ text: string; messageId?: string }>; // 已接收消息列表（按 messageId 去重记录）
  sendCalls: Array<{ text: string; messageId?: string }>; // 实际触发 send 的全部调用日志
} // 结束 MockLeadRecord

function createMockProvisionerHost(opts: { // 构造完整可注入故障的内存 Paseo 宿主 Mock（MOCK-MRA001-05）
  projects?: Array<{ id: string; rootDir: string; name?: string }>; // 初始已注册项目清单
  providers?: Array<{ // 改动原因：对齐真实 @getpaseo/protocol { provider, available } 契约（QA-P1-02）；业务背景：消除测试桩伪造 id 字段与生产脱节；影响范围：tests/ai-provisioner.test.ts
    provider?: string; // 真实协议字段名
    available?: boolean; // 真实可用标志
    id?: string; // 兼容旧用例参数（内部归一化为 provider）
    enabled?: boolean; // 兼容旧用例参数
    status?: string; // 兼容旧用例参数
    defaultModel?: string; // 用于构造 snapshot.entries[].models 默认模型
    models?: Array<{ id: string; label?: string; isDefault?: boolean; isSelectable?: boolean }>; // 可选模型列表
  }>; // 结束 providers 配置
  failListAvailable?: boolean; // 改动原因：支持注入 providers.listAvailable 抛错验证分界点后 Lead 解析异常兜底（QA-P1-02）；业务背景：覆盖 completed(create_failed) 稳定性；影响范围：tests/ai-provisioner.test.ts
  agentProfiles?: Array<{ id: string; name?: string; provider: string; model?: string; modeId?: string | null; thinkingOptionId?: string | null; options?: Record<string, unknown> | null }>; // 宿主 Profile 列表
  persistMetadataOnCreate?: boolean; // 模拟 workspaces.create 是否原生保存 metadata（默认 true，测兜底时设 false）
  failWorkspaceCreate?: boolean; // 注入 workspaces.create 抛错
  failSetMetadata?: boolean; // 注入 setMetadata 抛错
  failWorkspaceArchiveMode?: "none" | "throw" | "error_result"; // 注入宿主 archive() 补偿失败模式
  failLeadCreate?: boolean; // 注入 Lead agents.create 抛错
  failLeadSendOnce?: boolean; // 注入 Lead send 首次失败（含宿主已收但丢确认模式）
  failLeadSendAlways?: boolean; // 注入 Lead send 持续失败
  hostReceivesOnLostAck?: boolean; // 当 send 首次失败时模拟宿主其实已按 messageId 接收（TC-MRA001-35）
  onLeadSendStarted?: () => Promise<void>; // 在 send 内部挂起屏障供取消测试使用（TC-MRA001-34）
} = {}) { // 返回 mock paseo API 与状态观测对象
  const workspaces = new Map<string, MockWorkspaceRecord>(); // 内存工作区表
  const agents = new Map<string, MockLeadRecord>(); // 内存 Agent 表
  const projects = [...(opts.projects ?? [])]; // 可变项目列表
  const archiveCalls: string[] = []; // 记录宿主 archive() 被调用的 workspaceId 序列
  const createWorkspaceCalls: Array<Record<string, unknown>> = []; // 记录全部 workspaces.create 入参
  const createLeadCalls: Array<Record<string, unknown>> = []; // 记录全部 Lead agents.create 入参
  let wsSeq = 0; // 工作区 ID 递增序号
  let agentSeq = 0; // Agent ID 递增序号
  let sendFailRemaining = opts.failLeadSendOnce ? 1 : 0; // 首次发送失败计数

  const makeAgentHandle = (rec: MockLeadRecord) => ({ // 构造 AgentHandle
    id: rec.id, // Agent ID
    send: async (text: string, sendOpts?: { messageId?: string }) => { // 模拟投递消息（支持固定 messageId 幂等去重）
      rec.sendCalls.push({ text, messageId: sendOpts?.messageId }); // 记录原始 send 调用
      if (opts.onLeadSendStarted) { // 若配置发送屏障则等待外部释放
        await opts.onLeadSendStarted(); // 挂起等待
      } // 结束屏障
      if (opts.failLeadSendAlways) { // 持续失败模式
        throw new Error("simulated lead send failure with Bearer FAKE_TOKEN_123"); // 抛出带合成凭据的错误验证脱敏
      } // 结束持续失败
      if (sendFailRemaining > 0) { // 首次失败（丢确认）模式
        sendFailRemaining -= 1; // 扣减失败次数
        if (opts.hostReceivesOnLostAck) { // 模拟宿主已按 messageId 写入 timeline 但回包丢失
          const dup = sendOpts?.messageId && rec.messages.some((m) => m.messageId === sendOpts.messageId); // 按 messageId 去重
          if (!dup) rec.messages.push({ text, messageId: sendOpts?.messageId }); // 写入首条消息
        } // 结束丢确认写入
        throw new Error("network ack lost while sending lead prompt"); // 模拟确认丢失
      } // 结束首次失败
      const dup = sendOpts?.messageId && rec.messages.some((m) => m.messageId === sendOpts.messageId); // 宿主侧 messageId 幂等去重
      if (!dup) { // 仅首次按 messageId 落盘到 timeline
        rec.messages.push({ text, messageId: sendOpts?.messageId }); // 追加消息
      } // 结束幂等写入
    }, // 结束 send
  }); // 结束 makeAgentHandle

  const makeWorkspaceHandle = (rec: MockWorkspaceRecord) => ({ // 构造 WorkspaceHandle
    get id() { return rec.id; }, // 返回工作区 ID
    get directory() { return rec.directory; }, // 返回目录
    get metadata() { return Object.keys(rec.metadata).length > 0 ? { ...rec.metadata } : null; }, // 返回当前 metadata 快照
    refresh: async () => ({ // 刷新读取工作区最新状态
      workspaceDirectory: rec.directory, // 返回目录
      directory: rec.directory, // 兼容字段
      metadata: Object.keys(rec.metadata).length > 0 ? { ...rec.metadata } : null, // 返回最新 metadata
    }), // 结束 refresh
    setMetadata: async (patch: Record<string, unknown>) => { // 补写工作区 metadata
      if (opts.failSetMetadata) { // 注入 setMetadata 失败
        throw new Error("simulated setMetadata failure"); // 抛错
      } // 结束失败注入
      Object.assign(rec.metadata, patch); // 合并写入顶层键
    }, // 结束 setMetadata
    archive: async () => { // 宿主句柄级归档补偿
      archiveCalls.push(rec.id); // 记录归档调用
      if (opts.failWorkspaceArchiveMode === "throw") { // 模拟 archive 抛错
        throw new Error("simulated workspace archive throw"); // 抛错
      } // 结束抛错模式
      if (opts.failWorkspaceArchiveMode === "error_result") { // 模拟 SDK 返回非空 error 字段
        return { requestId: "req-arch", workspaceId: rec.id, archivedAt: null, error: "host archive rejected" }; // 返回失败对象
      } // 结束 error 返回模式
      rec.archived = true; // 标记为已归档
      return { requestId: "req-arch", workspaceId: rec.id, archivedAt: new Date().toISOString(), error: null }; // 返回成功归档对象
    }, // 结束 archive
    agents: { // 工作区内创建会话命名空间
      create: async (rawAgentOpts: PaseoWorkspaceAgentCreateOptions) => { // 改动原因：显式标注 PaseoWorkspaceAgentCreateOptions 签名（QA-P1-02）；业务背景：消除隐式 any 并对齐真实 SDK 契约；影响范围：tests/ai-provisioner.test.ts
        const agentOpts = rawAgentOpts as unknown as Record<string, unknown>; // 转为记录供测试断言
        createLeadCalls.push(agentOpts); // 记录调用参数
        if (opts.failLeadCreate) { // 注入 Lead 创建失败
          throw new Error("simulated lead create failure"); // 抛错
        } // 结束失败注入
        agentSeq += 1; // 递增 Agent 序号
        const agentId = `ag_mock_${agentSeq}`; // 生成 Agent ID
        const agentRec: MockLeadRecord = { // 构造 Agent 记录
          id: agentId, // ID
          workspaceId: rec.id, // 所属工作区
          options: agentOpts, // 创建参数
          messages: [], // 初始消息空
          sendCalls: [], // 初始调用空
        }; // 结束记录构造
        agents.set(agentId, agentRec); // 存入内存表
        return makeAgentHandle(agentRec); // 返回句柄
      }, // 结束 create
    }, // 结束 agents
  }); // 结束 makeWorkspaceHandle

  const paseo: AiProvisionerPaseoApi = { // 组装满足 AiProvisionerPaseoApi 的宿主 Mock
    workspaces: { // 工作区命名空间
      create: async (createOpts) => { // 创建工作区
        createWorkspaceCalls.push(createOpts as unknown as Record<string, unknown>); // 记录原始入参
        if (opts.failWorkspaceCreate) { // 注入建区失败
          throw new Error("simulated workspace create failure"); // 抛错
        } // 结束失败注入
        wsSeq += 1; // 递增工作区序号
        const wsId = `ws_mock_${wsSeq}`; // 生成工作区 ID
        const src = createOpts.source as Record<string, unknown>; // 读取 source 对象
        const dir = src.kind === "directory" // 目录源直接取 path，worktree 源派生模拟目录
          ? String(src.path) // 多仓聚合根路径
          : path.join(String(src.cwd ?? os.tmpdir()), ".paseo-wt", String(src.worktreeSlug ?? wsId)); // 单仓原生 worktree 模拟路径
        const rec: MockWorkspaceRecord = { // 构造工作区记录
          id: wsId, // ID
          title: createOpts.title ?? null, // 标题
          directory: dir, // 目录
          source: src, // 源信息
          metadata: opts.persistMetadataOnCreate === false ? {} : { ...((createOpts.metadata ?? {}) as Record<string, unknown>) }, // 按配置决定是否原生持久化 metadata
          archived: false, // 初始未归档
        }; // 结束记录构造
        workspaces.set(wsId, rec); // 存入工作区表
        return makeWorkspaceHandle(rec); // 返回工作区句柄
      }, // 结束 create
      ref: (workspaceId: string) => { // 按 ID 获取工作区句柄
        const rec = workspaces.get(workspaceId); // 查找工作区
        if (!rec) throw new Error(`workspace not found: ${workspaceId}`); // 找不到报错
        return makeWorkspaceHandle(rec); // 返回句柄
      }, // 结束 ref
      archive: async (workspaceId: string) => { // 命名空间级归档补偿兜底
        const rec = workspaces.get(workspaceId); // 查找工作区
        if (!rec) { // 不存在返回错误
          return { requestId: "req-arch", workspaceId, archivedAt: null, error: "not found" }; // 返回错误
        } // 结束检查
        return makeWorkspaceHandle(rec).archive(); // 委托句柄归档
      }, // 结束 archive
      list: async () => ({ // 返回未归档活跃工作区列表
        entries: [...workspaces.values()].filter((w) => !w.archived).map((w) => ({ id: w.id, metadata: w.metadata })), // 过滤活跃项
      }), // 结束 list
    }, // 结束 workspaces
    agents: { // Agent 命名空间
      ref: (agentId: string) => { // 按 ID 引用已建 Lead
        const rec = agents.get(agentId); // 查找 Agent
        if (!rec) throw new Error(`agent not found: ${agentId}`); // 找不到报错
        return makeAgentHandle(rec); // 返回句柄
      }, // 结束 ref
    }, // 结束 agents
    projects: { // 项目列表命名空间
      list: async () => ({ // 返回当前已注册项目列表（严格对齐 ProjectBrowserProjectEntry 契约）
        projects: projects.map((p) => ({ // 映射标准结构
          projectId: p.id, // 项目唯一 ID
          projectDisplayName: p.name ?? path.basename(p.rootDir), // 展示名
          projectRootPath: p.rootDir, // 项目仓根路径
          projectKind: "git" as const, // Git 项目类型
        })), // 结束映射
      }), // 结束 list
    }, // 结束 projects
    providers: { // Provider 列表命名空间（严格对齐真实 @getpaseo/protocol ProviderAvailabilitySchema 与 ProviderSnapshotEntrySchema）
      listAvailable: async () => { // 返回真实 { provider, available } 列表（无 id 字段）
        if (opts.failListAvailable) { // 模拟运行时 listAvailable 抛错（验证分界点后异常兜底）
          throw new Error("simulated listAvailable crash with Bearer FAKE_TOKEN_123"); // 抛出含哨兵凭据的异常
        } // 结束异常注入
        const src = opts.providers ?? [{ provider: "codex", available: true, defaultModel: "gpt-5" }]; // 默认提供一个可用 Provider
        return {
          providers: src.map((p) => ({ // 仅返回真实协议字段（严禁返回伪造 id 字段）
            provider: p.provider ?? p.id ?? "", // 真实 provider 字段
            available: p.available !== undefined ? p.available : (p.enabled !== false && p.status !== "unavailable"), // 真实 available 字段
          })),
        };
      }, // 结束 listAvailable
      snapshot: async () => { // 返回真实 snapshot.entries 供解析默认模型
        const src = opts.providers ?? [{ provider: "codex", available: true, defaultModel: "gpt-5" }]; // 同步构造快照条目
        return {
          entries: src.map((p) => { // 按真实 ProviderSnapshotEntrySchema 构造条目
            const pid = p.provider ?? p.id ?? ""; // Provider ID
            const isAvail = p.available !== undefined ? p.available : (p.enabled !== false && p.status !== "unavailable"); // 可用态
            const models = p.models
              ? p.models.map((m) => ({ provider: pid, id: m.id, label: m.label ?? m.id, ...(m.isDefault !== undefined ? { isDefault: m.isDefault } : {}), ...(m.isSelectable !== undefined ? { isSelectable: m.isSelectable } : {}) }))
              : p.defaultModel
                ? [{ provider: pid, id: p.defaultModel, label: p.defaultModel, isDefault: true }]
                : []; // 模型列表
            return {
              provider: pid, // 真实字段 provider
              status: isAvail ? ("ready" as const) : ("unavailable" as const), // 真实状态枚举
              enabled: isAvail, // 启用状态
              models, // 模型清单
            };
          }),
        };
      }, // 结束 snapshot
    }, // 结束 providers
    config: { // 宿主配置命名空间
      get: async () => ({ // 返回 Profile 列表
        config: { // 配置载体
          agentProfiles: opts.agentProfiles ?? [ // 默认提供标准 Lead Profile
            { id: "lead-default", name: "Lead Default", provider: "codex", model: "gpt-5", modeId: "auto" }, // 默认 Lead 配置
            { id: "lead-override", name: "Lead Override", provider: "codex", model: "gpt-5-pro", modeId: "auto" }, // 覆写 Lead 配置
          ], // 结束默认 Profiles
        }, // 结束 config
      }), // 结束 get
    }, // 结束 config
  }; // 结束 paseo 构造

  return { paseo, workspaces, agents, projects, archiveCalls, createWorkspaceCalls, createLeadCalls }; // 返回宿主 Mock 与观测状态
} // 结束 createMockProvisionerHost

function buildSettings(workspaceBaseDir: string, cloneBaseDir: string, localScanDirs: string[] = []): MultiRepoSettings { // 构造隔离测试用插件设置
  return { // 合并默认配置并覆盖隔离路径
    ...DEFAULT_MULTI_REPO_SETTINGS, // 保留默认基础项
    workspaceBaseDir, // 隔离工作区根目录
    ai: { // 覆盖 AI 相关隔离路径
      ...DEFAULT_MULTI_REPO_SETTINGS.ai, // 保留默认 AI 字段
      cloneBaseDir, // 隔离公共克隆根目录
      localScanDirs, // 隔离本地扫描目录
      leadProfileId: "lead-default", // 默认 Lead Profile
    }, // 结束 AI 设置
  }; // 结束返回
} // 结束 buildSettings

function makePlanRepo(overrides: Partial<WorkspacePlanRepo> & Pick<WorkspacePlanRepo, "key" | "alias" | "serviceName" | "sourceKind" | "branch">): WorkspacePlanRepo { // 便捷构造合法单仓规划条目
  return { // 返回完整默认字段加覆盖项
    selected: true, // 默认选中
    projectId: null, // 默认项目 ID
    repoRoot: null, // 默认仓根
    gitUrl: null, // 默认远端 URL
    branchMode: "branch-off", // 默认新建分支模式
    baseBranch: "main", // 默认基线 main
    reason: "涉及该服务改动", // 默认选仓依据
    availableLocalBranches: [], // 水合阶段自动回填
    availableRemoteBranches: [], // 水合阶段自动回填
    occupiedByWorktrees: {}, // 水合阶段自动回填
    blockingIssues: [], // 初始无阻断
    ...overrides, // 应用调用方覆盖
  }; // 结束返回
} // 结束 makePlanRepo

function makePlan(overrides: Partial<WorkspacePlan> & Pick<WorkspacePlan, "title" | "slug" | "workspaceKind" | "repos">): WorkspacePlan { // 便捷构造合法规划方案
  return { // 返回完整默认字段加覆盖项
    requirementText: "实现订单与账单联调需求", // 默认需求正文
    requirementSummary: "订单与账单跨仓改造", // 默认摘要
    hasSubstantiveText: true, // 默认含实质需求正文
    externalOnlyFailedResolvedByUser: false, // 默认未手工覆盖
    externalRefs: [], // 默认无外链
    workspaceKindLockedMulti: false, // 默认未锁定 multi
    globalBlockingIssues: [], // 默认无全局阻断
    warnings: [], // 默认无告警
    ...overrides, // 应用调用方覆盖
  }; // 结束返回
} // 结束 makePlan

async function collectProvisionEvents( // 执行 runAiProvisionJob 并收集全部推送事件与耗时
  input: Parameters<typeof runAiProvisionJob>[0], // 落盘订阅入参
  deps: AiProvisionerDeps, // DI 依赖
  externalAbort?: AbortController, // 可选外部断连信号
): Promise<{ events: AiProvisionEvent[]; firstProgressMs: number }> { // 返回全部事件与首条进度延迟毫秒数
  const events: AiProvisionEvent[] = []; // 事件收集数组
  const startedAt = Date.now(); // 记录开始时间戳
  let firstProgressMs = -1; // 记录首条 progress 延迟
  const ac = externalAbort ?? new AbortController(); // 默认新建外部信号
  await runAiProvisionJob( // 启动落盘编排
    input, // 传入任务参数
    { // 构造订阅上下文
      push: async (ev) => { // 收集每次推送的事件
        if (ev.type === "progress" && firstProgressMs < 0) { // 记录首条 progress 耗时
          firstProgressMs = Date.now() - startedAt; // 计算延迟
        } // 结束首条记录
        events.push(ev); // 追加事件
      }, // 结束 push
      signal: ac.signal, // 绑定外部断连信号
    }, // 结束 context
    deps, // 注入依赖
  ); // 结束执行
  return { events, firstProgressMs }; // 返回事件序列与首条耗时
} // 结束 collectProvisionEvents

describe("MRA-001 T3 ai-provisioner 三步解耦落盘、回滚与 Lead 联动", () => { // T3 完整测试套件
  it("TC-MRA001-21: 混合分支（branch-off + 远端-only checkout-branch）且先全仓 fetch 后建 worktree，首条进度 <=1s", async () => { // 覆盖混合分支与阶段顺序
    const root = await createTempDir("mra001-tc21-"); // 创建隔离测试根
    const bareRoot = path.join(root, "bare"); // 裸上游根目录
    const wsBase = path.join(root, "workspaces"); // 工作区根目录
    const cloneBase = path.join(root, "clones"); // 克隆根目录

    const upA = await initBareUpstreamWithBranches(path.join(bareRoot, "orders.git"), path.join(root, "seed-a")); // 创建 A 裸上游
    const upB = await initBareUpstreamWithBranches(path.join(bareRoot, "billing.git"), path.join(root, "seed-b"), ["release/hotfix-1"]); // 创建含远端-only 分支的 B 裸上游
    const { baseUrl } = await createBareGitHttpServer(bareRoot); // 拉起本机回环 Git HTTP 上游

    const repoADir = path.join(root, "local-orders"); // 本地已注册仓 A 路径
    const repoBDir = path.join(root, "local-billing"); // 本地已注册仓 B 路径
    await git(root, ["clone", `${baseUrl}/orders.git`, repoADir]); // 克隆 A 为本地仓
    await git(root, ["clone", `${baseUrl}/billing.git`, repoBDir]); // 克隆 B 为本地仓（不含本地 release/hotfix-1）
    const repoAReal = await fs.realpath(repoADir); // 归一化 A 物理路径
    const repoBReal = await fs.realpath(repoBDir); // 归一化 B 物理路径

    const gitCalls: Array<{ cwd: string; args: string[]; promptEnv: string | undefined }> = []; // 捕获 Git 调用顺序与参数
    const wrappedRunGitRaw: typeof runGitRaw = async (cwd, args, options) => { // 包装 runGitRaw 审计调用
      gitCalls.push({ cwd, args: [...args], promptEnv: options?.env?.GIT_TERMINAL_PROMPT ?? "0" }); // 记录调用明细
      return runGitRaw(cwd, args, options); // 委托真实 Git 执行
    }; // 结束包装

    const host = createMockProvisionerHost({ // 初始化宿主 Mock
      projects: [ // 注册 A、B 两个项目
        { id: "proj_a", rootDir: repoAReal, name: "orders" }, // 项目 A
        { id: "proj_b", rootDir: repoBReal, name: "billing" }, // 项目 B
      ], // 结束项目列表
    }); // 结束宿主构造

    const plan = makePlan({ // 构造混合分支多仓方案
      title: "订单与账单混合分支", // 工作区标题
      slug: "mra-tc21-mix", // 工作区 slug
      workspaceKind: "multi", // 多仓模式
      repos: [ // 混合分支配置
        makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoAReal, branchMode: "branch-off", baseBranch: "main", branch: "feat/mra-demo" }), // A 基于 main 新建分支
        makePlanRepo({ key: "r-b", alias: "billing", serviceName: "billing", sourceKind: "registered", projectId: "proj_b", repoRoot: repoBReal, branchMode: "checkout-branch", baseBranch: null, branch: "release/hotfix-1" }), // B 检出仅在 origin 的远端分支
      ], // 结束仓列表
    }); // 结束方案构造

    const { events, firstProgressMs } = await collectProvisionEvents( // 执行落盘编排
      { jobId: "job-tc21", plan, startLead: false }, // 关闭 Lead 专注验证 Git 与落盘
      { // 注入 DI 依赖
        paseo: host.paseo, // 宿主 API
        settings: buildSettings(wsBase, cloneBase), // 隔离设置
        index: new MultiRepoIndex(), // 独立索引
        gitCloneDeps: { allowLoopbackHttpForTest: true, runGitRawFn: wrappedRunGitRaw }, // 允许测试回环 HTTP 并捕获 fetch
      }, // 结束依赖
    ); // 结束执行

    assert.ok(firstProgressMs >= 0 && firstProgressMs <= 1000, `首条进度事件超时: ${firstProgressMs}ms`); // 断言首条进度 <=1s
    const completed = events.find((e) => e.type === "completed"); // 查找完成事件
    assert.ok(completed && completed.type === "completed", `应返回 completed，实际事件: ${JSON.stringify(events)}`); // 断言成功完成
    assert.equal(completed.workspaceKind, "multi"); // 断言多仓形态

    const fetchStageIdx = events.findIndex((e) => e.type === "progress" && e.stage === "fetching"); // 找到 fetching 阶段索引
    const wtStageIdx = events.findIndex((e) => e.type === "progress" && e.stage === "creating_worktrees"); // 找到 creating_worktrees 阶段索引
    assert.ok(fetchStageIdx >= 0 && wtStageIdx > fetchStageIdx, "必须先完成全仓 fetch 再开始创建 worktree"); // 验证阶段严格先后顺序

    const wtAHead = await git(path.join(completed.rootDir, "orders"), ["rev-parse", "HEAD"]); // 读取 A worktree HEAD
    const wtBHead = await git(path.join(completed.rootDir, "billing"), ["rev-parse", "HEAD"]); // 读取 B worktree HEAD
    const wtBUpstream = await git(path.join(completed.rootDir, "billing"), ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]); // 读取 B 上游跟踪分支
    assert.equal(wtAHead, upA.mainSha); // A HEAD 严格等于 main 初始 SHA
    assert.equal(wtBHead, upB.branchShas["release/hotfix-1"]); // B HEAD 严格等于远端 release/hotfix-1 SHA
    assert.equal(wtBUpstream, "origin/release/hotfix-1"); // B 已正确建立 upstream 跟踪
    assert.ok(gitCalls.some((c) => c.args[0] === "fetch" && c.promptEnv === "0"), "fetch 必须执行且禁用终端提示"); // 验证 fetch 与无交互环境
  }); // 结束 TC-MRA001-21

  it("TC-MRA001-22: 单仓原生 worktree 仅写 workspace.metadata.requirementContext（含原生保存与 setMetadata 兜底）且子仓零改动", async () => { // 覆盖单仓原生建区与 metadata 兜底
    const root = await createTempDir("mra001-tc22-"); // 隔离测试根
    const repoA = await initRealGitRepo(path.join(root, "orders")); // 初始化真实仓 A（含自有 AGENTS.md）
    const agentsBefore = await fs.readFile(path.join(repoA.repoRoot, "AGENTS.md"), "utf8"); // 读取子仓 AGENTS.md 快照

    // 场景 1：宿主原生保存 metadata
    const hostNative = createMockProvisionerHost({ // 模拟原生支持 metadata 的宿主
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册 A
      persistMetadataOnCreate: true, // 原生持久化开启
    }); // 结束宿主构造
    const plan = makePlan({ // 构造单仓方案
      title: "单仓订单改造", // 标题
      slug: "mra-tc22-single", // slug
      workspaceKind: "single", // 单仓形态
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/tc22-native" })], // 选中 1 仓
    }); // 结束方案

    const resNative = await collectProvisionEvents( // 执行单仓原生落盘
      { jobId: "job-tc22-native", plan, startLead: false }, // 跳过 Lead
      { paseo: hostNative.paseo, settings: buildSettings(path.join(root, "ws1"), path.join(root, "cl1")), index: new MultiRepoIndex() }, // 依赖
    ); // 结束执行
    const doneNative = resNative.events.find((e) => e.type === "completed"); // 查终态
    assert.ok(doneNative && doneNative.type === "completed"); // 断言成功
    assert.equal(doneNative.workspaceKind, "single"); // 断言单仓
    assert.equal(resNative.events.some((e) => e.type === "warning" && e.code === "metadata_fallback_applied"), false); // 原生成功不发兜底告警
    const wsNative = hostNative.workspaces.get(doneNative.workspaceId)!; // 读取持久化工作区
    assert.equal((wsNative.source as { kind: string }).kind, "worktree"); // 断言走原生 worktree source
    assert.equal("agent" in hostNative.createWorkspaceCalls[0]!, false); // 断言建区未耦合 agent
    assert.ok(wsNative.metadata.requirementContext); // 断言写入了 requirementContext
    assert.equal(wsNative.metadata.multiRepo, undefined); // 断言单仓不写 multiRepo 元数据

    // 场景 2：宿主未原生持久化 metadata，触发 setMetadata 兜底并发出 metadata_fallback_applied 告警
    const hostFallback = createMockProvisionerHost({ // 模拟未原生保存 metadata 的宿主
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册 A
      persistMetadataOnCreate: false, // 模拟 create 后 metadata 为空触发兜底
    }); // 结束宿主构造
    const resFallback = await collectProvisionEvents( // 执行单仓兜底落盘
      { jobId: "job-tc22-fallback", plan: { ...plan, slug: "mra-tc22-fallback" }, startLead: false }, // 跳过 Lead
      { paseo: hostFallback.paseo, settings: buildSettings(path.join(root, "ws2"), path.join(root, "cl2")), index: new MultiRepoIndex() }, // 依赖
    ); // 结束执行
    const doneFallback = resFallback.events.find((e) => e.type === "completed"); // 查终态
    assert.ok(doneFallback && doneFallback.type === "completed"); // 断言成功
    assert.equal(resFallback.events.some((e) => e.type === "warning" && e.code === "metadata_fallback_applied"), true); // 断言触发兜底告警
    const refreshed = await hostFallback.paseo.workspaces.ref(doneFallback.workspaceId).refresh?.(); // 通过 refresh() 读回验证
    assert.ok(refreshed?.metadata?.requirementContext); // 断言补写后的 requirementContext 可读回

    const agentsAfter = await fs.readFile(path.join(repoA.repoRoot, "AGENTS.md"), "utf8"); // 再次读取子仓 AGENTS.md
    assert.equal(agentsAfter, agentsBefore); // 断言子仓 AGENTS.md 逐字节不变
    assert.equal(await git(repoA.repoRoot, ["status", "--porcelain"]), ""); // 断言子仓 Git 状态完全干净
  }); // 结束 TC-MRA001-22

  it("TC-MRA001-23: 1 仓显式切 multi 写聚合根三处权威落点且子仓 AGENTS.md 零篡改", async () => { // 覆盖 1 仓多仓落点
    const root = await createTempDir("mra001-tc23-"); // 隔离测试根
    const repoA = await initRealGitRepo(path.join(root, "orders")); // 初始化仓 A
    const agentsBefore = await fs.readFile(path.join(repoA.repoRoot, "AGENTS.md"), "utf8"); // 留存子仓 AGENTS.md 快照
    const host = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }] }); // 构造宿主
    const plan = makePlan({ // 1 仓锁定 multi 模式
      title: "一仓多仓聚合工作区", // 标题
      slug: "mra-tc23-one-multi", // slug
      workspaceKind: "multi", // 多仓模式
      workspaceKindLockedMulti: true, // 用户显式切 multi
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/tc23-multi" })], // 1 仓
    }); // 结束方案

    const { events } = await collectProvisionEvents( // 执行落盘
      { jobId: "job-tc23", plan, startLead: false }, // 关闭 Lead
      { paseo: host.paseo, settings: buildSettings(path.join(root, "ws"), path.join(root, "cl")), index: new MultiRepoIndex() }, // 依赖
    ); // 结束执行
    const done = events.find((e) => e.type === "completed"); // 查终态
    assert.ok(done && done.type === "completed"); // 断言成功
    assert.equal(done.workspaceKind, "multi"); // 断言多仓形态
    assert.equal(done.leadStatus, "skipped"); // 断言 Lead 跳过
    assert.equal(host.createLeadCalls.length, 0); // 断言未创建 Lead

    const ws = host.workspaces.get(done.workspaceId)!; // 读取宿主 metadata
    const metaMirror = JSON.parse(await fs.readFile(path.join(done.rootDir, MULTI_REPO_META_FILENAME), "utf8")) as Record<string, unknown>; // 读取 .multi-repo.json
    const rootAgentsPath = path.join(done.rootDir, MULTI_REPO_AGENTS_FILENAME); // 定位聚合根 AGENTS.md
    const rootAgentsContent = await fs.readFile(rootAgentsPath, "utf8"); // 读取聚合根 AGENTS.md
    assert.ok((ws.metadata.multiRepo as Record<string, unknown>).requirementContext); // 落点 1：workspace.metadata.multiRepo.requirementContext
    assert.ok(metaMirror.requirementContext); // 落点 2：.multi-repo.json
    assert.match(rootAgentsContent, /^<!-- paseo-multi-repo-managed:v2 sha256=[0-9a-f]{64} -->\n/); // 落点 3：聚合根受管 AGENTS.md v2
    assert.equal(await isUnmodifiedManagedAgentsMdFile(rootAgentsPath), true); // 校验流式哈希合法

    const subAgentsAfter = await fs.readFile(path.join(done.rootDir, "orders", "AGENTS.md"), "utf8"); // 读取子仓 worktree 内 AGENTS.md
    assert.equal(subAgentsAfter, agentsBefore); // 断言子仓 AGENTS.md 零篡改
    assert.equal(await git(path.join(done.rootDir, "orders"), ["status", "--porcelain"]), ""); // 断言子仓 status 空
  }); // 结束 TC-MRA001-23

  it("TC-MRA001-24: B 仓 fetch 失败时返回 rolled_back(fetch_failed)，无 worktree/新分支残留且重水合可重试", async () => { // 覆盖 fetch 失败回滚
    const root = await createTempDir("mra001-tc24-"); // 隔离测试根
    const bareRoot = path.join(root, "bare"); // 裸上游根目录
    await initBareUpstreamWithBranches(path.join(bareRoot, "orders.git"), path.join(root, "seed-a")); // 建 A 裸仓
    await initBareUpstreamWithBranches(path.join(bareRoot, "billing.git"), path.join(root, "seed-b")); // 建 B 裸仓
    const { baseUrl } = await createBareGitHttpServer(bareRoot, { failRoutePrefix: "/billing.git" }); // 注入 B 仓远端 fetch 503 失败

    const repoADir = path.join(root, "local-orders"); // 本地仓 A
    const repoBDir = path.join(root, "local-billing"); // 本地仓 B
    await git(root, ["clone", `${baseUrl}/orders.git`, repoADir]); // 克隆 A
    await git(root, ["clone", path.join(bareRoot, "billing.git"), repoBDir]); // 先从裸仓克隆 B 再切 origin 到失败 HTTP 地址
    await git(repoBDir, ["remote", "set-url", "origin", `${baseUrl}/billing.git`]); // 指向故障 HTTP 路由
    const repoAReal = await fs.realpath(repoADir); // 归一化 A
    const repoBReal = await fs.realpath(repoBDir); // 归一化 B

    const host = createMockProvisionerHost({ // 构造宿主
      projects: [ // 注册两仓
        { id: "proj_a", rootDir: repoAReal, name: "orders" }, // A
        { id: "proj_b", rootDir: repoBReal, name: "billing" }, // B
      ], // 结束列表
    }); // 结束宿主
    const plan = makePlan({ // 构造两仓方案
      title: "fetch 失败测试", // 标题
      slug: "mra-tc24-fetch", // slug
      workspaceKind: "multi", // 多仓
      repos: [ // 两仓配置
        makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoAReal, branch: "feat/tc24-a" }), // A
        makePlanRepo({ key: "r-b", alias: "billing", serviceName: "billing", sourceKind: "registered", projectId: "proj_b", repoRoot: repoBReal, branch: "feat/tc24-b" }), // B
      ], // 结束仓列表
    }); // 结束方案

    const { events } = await collectProvisionEvents( // 执行落盘
      { jobId: "job-tc24", plan, startLead: false }, // 跳过 Lead
      { paseo: host.paseo, settings: buildSettings(path.join(root, "ws"), path.join(root, "cl")), index: new MultiRepoIndex(), gitCloneDeps: { allowLoopbackHttpForTest: true } }, // 依赖
    ); // 结束执行
    const rb = events.find((e) => e.type === "rolled_back"); // 查回滚终态
    assert.ok(rb && rb.type === "rolled_back"); // 断言回滚
    assert.equal(rb.reason, "fetch_failed"); // 断言失败码为 fetch_failed
    assert.equal(rb.failedRepoKey, "r-b"); // 精准定位失败仓 B
    assert.equal(rb.rollbackClean, true); // 无残留
    assert.equal(host.workspaces.size, 0); // 未创建宿主工作区
    assert.equal((await git(repoAReal, ["branch", "--list", "feat/tc24-a"])), ""); // A 未建新分支
    assert.equal(rb.rehydratedGate.targetState, "PreviewReady"); // 返回可重试重水合方案
  }); // 结束 TC-MRA001-24

  it("TC-MRA001-26 & TC-MRA001-28: 克隆后注册失败保留公共仓重试免重克隆；worktree 失败逆序回滚并保留公共仓与既有分支", async () => { // 覆盖注册失败保留与 worktree 回滚重水合
    const root = await createTempDir("mra001-tc26-28-"); // 隔离测试根
    const bareRoot = path.join(root, "bare"); // 裸上游目录
    await initBareUpstreamWithBranches(path.join(bareRoot, "orders.git"), path.join(root, "seed-a")); // 建远端 A 裸仓
    const { baseUrl } = await createBareGitHttpServer(bareRoot); // 拉起回环 HTTP 上游

    const repoB = await initRealGitRepo(path.join(root, "billing")); // 建本地既有仓 B
    await git(repoB.repoRoot, ["branch", "feat/existing"]); // 在 B 预先建既有本地分支（回滚必须保留）
    const wsBase = path.join(root, "ws"); // 工作区根
    const cloneBase = path.join(root, "clones"); // 克隆根

    const host = createMockProvisionerHost({ // 构造宿主
      projects: [{ id: "proj_b", rootDir: repoB.repoRoot, name: "billing" }], // 仅预先注册 B
    }); // 结束宿主

    let registerFailOnce = true; // 控制首次注册失败
    let cloneExecCount = 0; // 统计真实 git clone 调用次数
    const countingRunGitRaw: typeof runGitRaw = async (cwd, args, options) => { // 包装 runGitRaw 统计 clone 次数（兼容前置 -c 协议受限参数）
      const dashIdx = args.indexOf("--");
      const subArgs = dashIdx >= 0 ? args.slice(0, dashIdx) : args;
      if (subArgs.includes("clone")) cloneExecCount += 1; // 递增 clone 计数
      return runGitRaw(cwd, args, options); // 委托真实 Git
    }; // 结束包装

    const fakeRegisterProject = async (input: { path: string; useGitRoot?: boolean }) => { // 可控项目注册桩（对齐 RegisterProjectOutput）
      if (registerFailOnce) { // 首次注册注入失败（TC-MRA001-28）
        registerFailOnce = false; // 仅失败一次
        throw new Error("simulated project register failure"); // 抛注册失败
      } // 结束故障注入
      const realPath = await fs.realpath(input.path); // 归一化路径
      const existing = host.projects.find((p) => p.rootDir === realPath); // 幂等查重
      if (existing) { // 已注册直接复用
        return { projectId: existing.id, displayName: existing.name ?? path.basename(realPath), rootPath: existing.rootDir, alreadyRegistered: true, resolvedFromSubdirectory: false }; // 返回已有项目
      } // 结束查重
      const id = `proj_reg_${host.projects.length + 1}`; // 分配新项目 ID
      const name = path.basename(realPath); // 提取展示名
      host.projects.push({ id, rootDir: realPath, name }); // 写入宿主项目表
      return { projectId: id, displayName: name, rootPath: realPath, alreadyRegistered: false, resolvedFromSubdirectory: false }; // 返回新注册结果
    }; // 结束注册桩

    const plan28 = makePlan({ // TC-MRA001-28：远程仓 A 首次克隆后注册失败
      title: "远程克隆注册重试", // 标题
      slug: "mra-tc28-reg", // slug
      workspaceKind: "single", // 单仓
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "remote_clone", gitUrl: `${baseUrl}/orders.git`, branch: "feat/tc28-a" })], // 远程 A
    }); // 结束方案

    const settings = buildSettings(wsBase, cloneBase, [cloneBase]); // 将 cloneBase 纳入 localScanDirs 供重水合发现 local_unregistered
    const deps28: AiProvisionerDeps = { // 组装依赖
      paseo: host.paseo, // 宿主
      settings, // 设置
      index: new MultiRepoIndex(), // 独立索引
      registerProjectFn: fakeRegisterProject, // 注入可控注册桩
      gitCloneDeps: { // 透传克隆 DI
        allowLoopbackHttpForTest: true, // 允许测试回环 HTTP
        runGitRawFn: countingRunGitRaw, // 统计 clone 次数
        projectBrowserDeps: { // 给 cloneRepoToBaseDir 内部的 registerProject 注入同源桩（通过 fail 触发 CloneRegisterError）
          paseo: host.paseo, // 宿主
          env: { ...process.env, PASEO_HOME: root }, // 隔离 PASEO_HOME
          execFile: async () => { throw new Error("simulated paseo project add failure"); }, // 使首次内部注册失败
        }, // 结束 projectBrowserDeps
      }, // 结束 gitCloneDeps
    }; // 结束依赖

    const res28Fail = await collectProvisionEvents({ jobId: "job-tc28-1", plan: plan28, startLead: false }, deps28); // 第 1 次：克隆成功但注册失败
    const rb28 = res28Fail.events.find((e) => e.type === "rolled_back"); // 查回滚事件
    assert.ok(rb28 && rb28.type === "rolled_back"); // 断言回滚
    assert.equal(rb28.reason, "register_failed"); // 断言原因为 register_failed
    assert.equal(rb28.preservedClonedPaths.length, 1); // 断言保留有效公共克隆目录
    assert.equal(cloneExecCount, 1); // 真实 clone 仅 1 次
    assert.equal(rb28.rehydratedPlan.repos[0]!.sourceKind, "local_unregistered"); // 重水合识别为 local_unregistered

    // 第 2 次：直接用 rehydratedPlan 重试（无需再次 clone，仅注册并成功）
    registerFailOnce = false; // 解除注册故障
    const res28Retry = await collectProvisionEvents( // 用重水合方案直接重试
      { jobId: "job-tc28-2", plan: rb28.rehydratedPlan, startLead: false }, // 透传重水合方案
      { ...deps28, registerProjectFn: fakeRegisterProject }, // 注入正常注册桩
    ); // 结束重试
    assert.ok(res28Retry.events.some((e) => e.type === "completed")); // 断言重试成功
    assert.equal(cloneExecCount, 1); // 真实 clone 计数仍为 1（零重复克隆）

    // TC-MRA001-26：两仓 worktree 阶段第 2 仓失败，逆序回滚第 1 仓新建分支与 worktree，保留既有分支与公共仓
    const clonedARoot = rb28.preservedClonedPaths[0]!; // 复用已克隆注册的仓 A
    const plan26 = makePlan({ // 构造两仓方案
      title: "worktree 失败回滚测试", // 标题
      slug: "mra-tc26-wt", // slug
      workspaceKind: "multi", // 多仓
      repos: [ // 两仓配置
        makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: host.projects[1]!.id, repoRoot: clonedARoot, branchMode: "branch-off", baseBranch: "main", branch: "feat/tc26-new-a" }), // A 新建分支
        makePlanRepo({ key: "r-b", alias: "billing", serviceName: "billing", sourceKind: "registered", projectId: "proj_b", repoRoot: repoB.repoRoot, branchMode: "checkout-branch", baseBranch: null, branch: "feat/existing" }), // B 检出既有本地分支
      ], // 结束仓列表
    }); // 结束方案

    const res26 = await collectProvisionEvents( // 执行并令第 2 仓 worktree add 失败
      { jobId: "job-tc26", plan: plan26, startLead: false }, // 跳过 Lead
      { // 依赖
        paseo: host.paseo, // 宿主
        settings, // 设置
        index: new MultiRepoIndex(), // 索引
        gitCloneDeps: { allowLoopbackHttpForTest: true }, // 允许回环 fetch
        onBeforeWorktreeAdd: async (repoRoot) => { // 在 B 仓挂 worktree 前注入失败
          if (repoRoot === repoB.repoRoot) { // 命中第 2 仓
            throw new Error("simulated second repo worktree failure"); // 抛错触发逆序回滚
          } // 结束命中判断
        }, // 结束钩子
      }, // 结束依赖
    ); // 结束执行
    const rb26 = res26.events.find((e) => e.type === "rolled_back"); // 查回滚终态
    assert.ok(rb26 && rb26.type === "rolled_back"); // 断言回滚
    assert.equal(rb26.reason, "worktree_failed"); // 断言原因
    assert.equal(rb26.failedRepoKey, "r-b"); // 定位失败仓 B
    assert.equal(rb26.rollbackClean, true); // 回滚干净
    assert.equal(await git(clonedARoot, ["branch", "--list", "feat/tc26-new-a"]), ""); // A 新建分支已回收
    assert.equal(await git(repoB.repoRoot, ["branch", "--list", "feat/existing"]), "feat/existing"); // B 既有本地分支原样保留
    await fs.access(clonedARoot); // 公共克隆目录依然保留
  }); // 结束 TC-MRA001-26 & 28

  it("TC-MRA001-27: 分界点前（首仓 worktree 已建）主动取消返回 cancelling -> rolled_back(cancelled) 且可重试", async () => { // 覆盖分界点前取消回滚
    const root = await createTempDir("mra001-tc27-"); // 隔离根
    const repoA = await initRealGitRepo(path.join(root, "orders")); // 仓 A
    const repoB = await initRealGitRepo(path.join(root, "billing")); // 仓 B
    await git(repoB.repoRoot, ["branch", "feat/keep-me"]); // 预建既有分支验证保留
    const host = createMockProvisionerHost({ // 宿主
      projects: [ // 注册两仓
        { id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }, // A
        { id: "proj_b", rootDir: repoB.repoRoot, name: "billing" }, // B
      ], // 结束列表
    }); // 结束宿主
    const registry = new AiJobRegistry(); // 活跃任务注册表
    let cancelRes: ReturnType<AiJobRegistry["cancel"]> | null = null; // 记录取消返回值

    const plan = makePlan({ // 构造两仓方案
      title: "分界点前取消测试", // 标题
      slug: "mra-tc27-cancel", // slug
      workspaceKind: "multi", // 多仓
      repos: [ // 两仓
        makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/tc27-a" }), // A 新建分支
        makePlanRepo({ key: "r-b", alias: "billing", serviceName: "billing", sourceKind: "registered", projectId: "proj_b", repoRoot: repoB.repoRoot, branchMode: "checkout-branch", baseBranch: null, branch: "feat/keep-me" }), // B 检出既有分支
      ], // 结束列表
    }); // 结束方案

    const { events } = await collectProvisionEvents( // 执行并在第 2 仓前触发取消
      { jobId: "job-tc27", plan, startLead: true }, // 启动
      { // 依赖
        paseo: host.paseo, // 宿主
        settings: buildSettings(path.join(root, "ws"), path.join(root, "cl")), // 设置
        registry, // 挂载注册表
        index: new MultiRepoIndex(), // 独立索引
        onBeforeWorktreeAdd: async (repoRoot) => { // A 已建完、B 建前触发取消
          if (repoRoot === repoB.repoRoot) { // 命中 B 仓前屏障
            cancelRes = registry.cancel("job-tc27"); // 触发幂等取消 RPC
          } // 结束命中
        }, // 结束钩子
      }, // 结束依赖
    ); // 结束执行

    assert.deepEqual(cancelRes, { jobId: "job-tc27", accepted: true, state: "cancelling" }); // 取消状态为 cancelling
    const rb = events.find((e) => e.type === "rolled_back"); // 查回滚事件
    assert.ok(rb && rb.type === "rolled_back"); // 断言回滚
    assert.equal(rb.reason, "cancelled"); // 断言取消原因
    assert.equal(rb.rollbackClean, true); // 断言清理干净
    assert.equal(host.workspaces.size, 0); // 无宿主工作区残留
    assert.equal(host.createLeadCalls.length, 0); // 无 Lead 创建
    assert.equal(await git(repoA.repoRoot, ["branch", "--list", "feat/tc27-a"]), ""); // A 新建分支已清除
    assert.equal(await git(repoB.repoRoot, ["branch", "--list", "feat/keep-me"]), "feat/keep-me"); // B 既有分支保留
    assert.equal(rb.rehydratedGate.targetState, "PreviewReady"); // 重水合后可直接重试
  }); // 结束 TC-MRA001-27

  it("TC-MRA001-29: 并发同 SHA 外部 ref 屏障绝不误删外部既有分支；自建 ref 在 worktree 失败后彻底清除", async () => { // 覆盖并发同 SHA 外部 ref 保护
    const root = await createTempDir("mra001-tc29-"); // 隔离根
    const repoA = await initRealGitRepo(path.join(root, "orders")); // 仓 A
    const host = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }] }); // 宿主

    // 对照 1：预检通过后、排他建 ref 前外部进程以相同 baseCommitSha 创建同名未占用分支
    const planExt = makePlan({ // 构造方案
      title: "外部同 SHA 竞态", // 标题
      slug: "mra-tc29-ext", // slug
      workspaceKind: "multi", // 走多仓路径直接触发排他建 ref
      workspaceKindLockedMulti: true, // 锁定 multi
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/raced-ext" })], // 目标分支
    }); // 结束方案

    const resExt = await collectProvisionEvents( // 执行外部竞态测试
      { jobId: "job-tc29-ext", plan: planExt, startLead: false }, // 入参
      { // 依赖
        paseo: host.paseo, // 宿主
        settings: buildSettings(path.join(root, "ws1"), path.join(root, "cl1")), // 设置
        index: new MultiRepoIndex(), // 索引
        onBeforeExclusiveBranchCreate: async (repoRoot) => { // 屏障：在排他建 ref 前由外部进程创建同 SHA 分支
          await git(repoRoot, ["branch", "--", "feat/raced-ext", repoA.mainSha]); // 外部进程抢先创建同 SHA 分支
        }, // 结束屏障
      }, // 结束依赖
    ); // 结束执行
    const rbExt = resExt.events.find((e) => e.type === "rolled_back"); // 查回滚
    assert.ok(rbExt && rbExt.type === "rolled_back"); // 断言回滚
    assert.equal(rbExt.rollbackClean, true); // 断言干净回滚
    assert.equal(await git(repoA.repoRoot, ["rev-parse", "refs/heads/feat/raced-ext"]), repoA.mainSha); // 外部同 SHA 分支毫发无损

    // 对照 2：本次排他建 ref 成功，但 worktree add 失败时彻底清除自建 ref
    const planSelf = makePlan({ // 构造自建失败方案
      title: "自建 ref 失败回收", // 标题
      slug: "mra-tc29-self", // slug
      workspaceKind: "multi", // 多仓
      workspaceKindLockedMulti: true, // 锁定 multi
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/owned-self" })], // 目标分支
    }); // 结束方案
    const resSelf = await collectProvisionEvents( // 执行自建失败对照
      { jobId: "job-tc29-self", plan: planSelf, startLead: false }, // 入参
      { // 依赖
        paseo: host.paseo, // 宿主
        settings: buildSettings(path.join(root, "ws2"), path.join(root, "cl2")), // 设置
        index: new MultiRepoIndex(), // 索引
        onBeforeWorktreeAdd: async () => { throw new Error("worktree add rejected after exclusive branch"); }, // 建 ref 后阻断 worktree
      }, // 结束依赖
    ); // 结束执行
    const rbSelf = resSelf.events.find((e) => e.type === "rolled_back"); // 查回滚
    assert.ok(rbSelf && rbSelf.type === "rolled_back"); // 断言回滚
    assert.equal(rbSelf.rollbackClean, true); // 断言干净
    assert.equal(await git(repoA.repoRoot, ["branch", "--list", "feat/owned-self"]), ""); // 自建 ref 已被彻底回收
  }); // 结束 TC-MRA001-29

  it("TC-MRA001-30: fetch 发起前上游新增同名分支，提交端二次重核报 post_fetch_branch_conflict 且 0 worktree/workspace/Lead", async () => { // 覆盖 fetch 后二次重核
    const root = await createTempDir("mra001-tc30-"); // 隔离根
    const bareRoot = path.join(root, "bare"); // 裸上游根
    const seedDir = path.join(root, "seed-ship"); // 种子仓
    const up = await initBareUpstreamWithBranches(path.join(bareRoot, "shipping.git"), seedDir); // 创建 shipping 裸上游
    const { baseUrl } = await createBareGitHttpServer(bareRoot); // 拉起回环 HTTP 上游
    const cloneBase = path.join(root, "clones"); // 克隆根
    const host = createMockProvisionerHost(); // 空已注册项目宿主

    const fakeReg = async (input: { path: string }) => { // 项目注册桩（对齐 RegisterProjectOutput）
      const realPath = await fs.realpath(input.path); // 物理路径
      const id = `proj_ship_${host.projects.length + 1}`; // 分配 ID
      host.projects.push({ id, rootDir: realPath, name: "shipping" }); // 注册
      return { projectId: id, displayName: "shipping", rootPath: realPath, alreadyRegistered: false, resolvedFromSubdirectory: false }; // 返回结果
    }; // 结束桩

    const plan = makePlan({ // 构造未克隆远端仓方案
      title: "远端漂移二次重核", // 标题
      slug: "mra-tc30-drift", // slug
      workspaceKind: "single", // 单仓
      repos: [makePlanRepo({ key: "r-ship", alias: "shipping", serviceName: "shipping", sourceKind: "remote_clone", gitUrl: `${baseUrl}/shipping.git`, branchMode: "branch-off", baseBranch: "main", branch: "feat/drift-conflict" })], // 初始远端不存在该分支
    }); // 结束方案

    let branchCreateCalled = false; // 观测是否越权触发建 ref
    const { events } = await collectProvisionEvents( // 执行落盘并在 fetch 前于上游推同名分支
      { jobId: "job-tc30", plan, startLead: true }, // 开启 Lead 确认未触达
      { // 依赖
        paseo: host.paseo, // 宿主
        settings: buildSettings(path.join(root, "ws"), cloneBase, [cloneBase]), // 设置
        index: new MultiRepoIndex(), // 索引
        registerProjectFn: fakeReg, // 注册桩
        gitCloneDeps: { // 克隆 DI
          allowLoopbackHttpForTest: true, // 允许测试回环 HTTP
          projectBrowserDeps: { // 给内部 registerProject 走自定义成功桩
            paseo: host.paseo, // 宿主
            env: { ...process.env, PASEO_HOME: root }, // 隔离 home
            execFile: async (file, args, execOpts) => { // 模拟 git/paseo 执行并透传 cwd 选项，在注册时同步写回 host.projects
              if (file === "git") { // 放行 probeGitRepo 内部真实 git 探测
                const { stdout, stderr } = await execFile(file, [...args], { ...execOpts, env: { ...process.env, ...(execOpts?.env ?? {}), GIT_TERMINAL_PROMPT: "0" } }); // 透传 cwd 委托真实 git
                return { stdout, stderr }; // 返回真实输出
              } // 结束 git 分支
              const target = await fs.realpath(path.join(cloneBase, "shipping")); // 定位克隆目录
              if (!host.projects.some((p) => p.rootDir === target)) { // 幂等写入
                host.projects.push({ id: "proj_ship_1", rootDir: target, name: "shipping" }); // 注册项目
              } // 结束写入
              return { stdout: JSON.stringify({ projectId: "proj_ship_1", path: target, name: "shipping" }), stderr: "" }; // 返回符合 registerProject 契约的标准 JSON 输出
            }, // 结束 execFile
          }, // 结束 projectBrowserDeps
        }, // 结束 gitCloneDeps
        onBeforeFetch: async () => { // 屏障：预检与克隆通过后、fetch 发起前于上游裸仓新增同名目标分支
          await git(seedDir, ["checkout", "-b", "feat/drift-conflict", "main"]); // 种子仓切同名分支
          await git(seedDir, ["push", "-u", "origin", "feat/drift-conflict"]); // 推到上游裸仓制造漂移
          await git(seedDir, ["checkout", "main"]); // 切回 main
        }, // 结束屏障
        onBeforeExclusiveBranchCreate: async () => { branchCreateCalled = true; }, // 不得执行到建 ref
      }, // 结束依赖
    ); // 结束执行

    const rb = events.find((e) => e.type === "rolled_back"); // 查回滚终态
    assert.ok(rb && rb.type === "rolled_back"); // 断言回滚
    assert.equal(rb.reason, "post_fetch_branch_conflict"); // 精准命中二次重核冲突码
    assert.equal(rb.failedRepoKey, "r-ship"); // 定位 shipping 仓
    assert.equal(branchCreateCalled, false); // 0 次建 ref
    assert.equal(host.workspaces.size, 0); // 0 个宿主工作区
    assert.equal(host.createLeadCalls.length, 0); // 0 个 Lead
    assert.equal(rb.rehydratedGate.targetState, "PreviewBlocked"); // 重水合后自动阻断
    assert.ok(rb.rehydratedPlan.repos[0]!.blockingIssues.some((i) => i.code === "target_branch_exists_remote")); // 暴露远端重名阻断码
    assert.ok(up.bareDir); // 保留上游引用
  }); // 结束 TC-MRA001-30

  it("TC-MRA001-31 & TC-MRA001-41: workspaces.create->setMetadata 窗口失败/取消执行宿主 archive() 补偿，失败时必报 orphanedWorkspaceId", async () => { // 覆盖建区失败与窗口宿主补偿
    const root = await createTempDir("mra001-tc41-"); // 隔离根
    const repoA = await initRealGitRepo(path.join(root, "orders")); // 仓 A

    // 场景 1（TC-MRA001-31）：workspaces.create 本身失败
    const hostCreateFail = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], failWorkspaceCreate: true }); // 注入建区失败
    const planMulti = makePlan({ // 1 仓多仓方案
      title: "建区失败回滚", // 标题
      slug: "mra-tc31-fail", // slug
      workspaceKind: "multi", // 多仓
      workspaceKindLockedMulti: true, // 锁定 multi
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/tc31-fail" })], // A
    }); // 结束方案
    const res31 = await collectProvisionEvents( // 执行建区失败
      { jobId: "job-tc31", plan: planMulti, startLead: true }, // 入参
      { paseo: hostCreateFail.paseo, settings: buildSettings(path.join(root, "ws31"), path.join(root, "cl31")), index: new MultiRepoIndex() }, // 依赖
    ); // 结束执行
    const rb31 = res31.events.find((e) => e.type === "rolled_back"); // 查回滚
    assert.ok(rb31 && rb31.type === "rolled_back"); // 断言回滚
    assert.equal(rb31.reason, "workspace_create_failed"); // 断言原因
    assert.equal(rb31.rollbackClean, true); // 本地已清理干净
    assert.equal(rb31.orphanedWorkspaceId, null); // 无孤儿工作区

    // 场景 2（TC-MRA001-41 单仓 + 补写失败 + 宿主 archive 成功）
    const hostSingleCompOk = createMockProvisionerHost({ // 模拟单仓 create 未存 metadata 且 setMetadata 失败、archive 成功
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册 A
      persistMetadataOnCreate: false, // 触发补写
      failSetMetadata: true, // 补写抛错
      failWorkspaceArchiveMode: "none", // 补偿成功
    }); // 结束宿主
    const planSingle = makePlan({ // 单仓方案
      title: "单仓窗口补偿", // 标题
      slug: "mra-tc41-single-ok", // slug
      workspaceKind: "single", // 单仓
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/tc41-single" })], // A
    }); // 结束方案
    const resSingleOk = await collectProvisionEvents( // 执行单仓补偿成功场景
      { jobId: "job-tc41-s-ok", plan: planSingle, startLead: true }, // 开启 Lead 确认未触达
      { paseo: hostSingleCompOk.paseo, settings: buildSettings(path.join(root, "ws41a"), path.join(root, "cl41a")), index: new MultiRepoIndex() }, // 依赖
    ); // 结束执行
    const rbSingleOk = resSingleOk.events.find((e) => e.type === "rolled_back"); // 查回滚
    assert.ok(rbSingleOk && rbSingleOk.type === "rolled_back"); // 断言回滚
    assert.equal(rbSingleOk.reason, "metadata_persist_failed"); // 精准失败码
    assert.equal(rbSingleOk.rollbackClean, true); // 补偿成功记 clean
    assert.equal(rbSingleOk.orphanedWorkspaceId, null); // 无孤儿
    assert.equal(hostSingleCompOk.archiveCalls.length, 1); // 恰调用 1 次宿主 archive
    assert.equal((await hostSingleCompOk.paseo.workspaces.list!()).entries.length, 0); // 活跃列表已清空
    assert.equal(resSingleOk.events.some((e) => e.type === "committed"), false); // 未发 committed
    assert.equal(hostSingleCompOk.createLeadCalls.length, 0); // 0 次 Lead 创建

    const protectedHost = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], persistMetadataOnCreate: false, failSetMetadata: true }); // 构造宿主已建单仓但后续元数据落盘失败
    const protectedResult = await collectProvisionEvents( // 通过 AI 建区真实补偿入口验证不归档脏单仓
      { jobId: "job-tc41-s-protected", plan: planSingle, startLead: false }, // 复用现有单仓计划
      { // 插入宿主建区已返回的测试窗口
        paseo: protectedHost.paseo, settings: buildSettings(path.join(root, "ws41-protected"), path.join(root, "cl41-protected")), index: new MultiRepoIndex(), // 独立补偿场景
        onAfterWorkspaceCreateBeforeMetadata: async (_id, handle) => { // 模拟原生工作树已接收用户数据
          const directory = handle.directory!; // 读取宿主已经登记的工作树路径
          await fs.mkdir(path.dirname(directory), { recursive: true }); // 创建夹具的专属父目录
          await git(repoA.repoRoot, ["worktree", "add", "--detach", directory, "HEAD"]); // 在该路径生成真实 Git 工作树
          await fs.writeFile(path.join(directory, "protected-note.txt"), "local data"); // 留下不可自动丢弃的用户文件
        }, // 结束工作区故障窗口
      }, // 完成补偿依赖
    ); // 结束单仓保护场景
    assert.equal(protectedHost.archiveCalls.length, 0); // 未跟踪文件存在时不得调用宿主归档
    const protectedRollback = protectedResult.events.find((event) => event.type === "rolled_back"); // 读取实际回滚终态
    assert.ok(protectedRollback?.type === "rolled_back" && !protectedRollback.rollbackClean && protectedRollback.orphanedWorkspaceId); // 反馈保留的工作区 ID 和未完成补偿

    const unguardedHost = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], persistMetadataOnCreate: false, failSetMetadata: true }); // 模拟缺少原子前置保护接口的宿主
    const unguardedResult = await collectProvisionEvents( // 真实 AI 补偿入口应保守保留任何现存原生工作树
      { jobId: "job-retro-native", plan: { ...planSingle, slug: "retro-native-unique" }, startLead: false }, // 使用独立原生工作树路径
      { paseo: unguardedHost.paseo, settings: buildSettings(path.join(root, "ws41-retro"), path.join(root, "cl41-retro")), index: new MultiRepoIndex(), // 独立建区回滚场景
        onAfterWorkspaceCreateBeforeMetadata: async (_id, handle) => { // 在写 Meta 失败前模拟宿主真实工作树已创建
          const directory = handle.directory!; // 使用新建工作区的真实磁盘目标
          await fs.mkdir(path.dirname(directory), { recursive: true }); // 创建夹具专属父目录
          await git(repoA.repoRoot, ["worktree", "add", "-b", "retro-native", directory, "HEAD"]); // 创建当前干净但宿主删除无法锁定的工作树
          await git(directory, ["branch", "--set-upstream-to=main"]); // 保证普通 Git 检查得到零未推送提交
        }, // 完成无宿主前置保护的夹具
      }, // 完成依赖装配
    ); // 执行自动补偿
    assert.equal(unguardedHost.archiveCalls.length, 0, "存在工作树且宿主无法锁定 HEAD 时须保留现场"); // 防止宿主复验后的移除窗口
    const unguardedRollback = unguardedResult.events.find((event) => event.type === "rolled_back"); // 读取真实补偿终态
    assert.ok(unguardedRollback?.type === "rolled_back" && !unguardedRollback.rollbackClean && unguardedRollback.orphanedWorkspaceId); // 返回可定位的保留结果

    // 场景 3（TC-MRA001-41 多仓 + 窗口取消 + 宿主 archive 返回 error -> 必报 orphanedWorkspaceId & rollbackClean=false）
    const hostMultiCompFail = createMockProvisionerHost({ // 模拟多仓 create 未存 metadata、窗口取消且 archive 返回非空 error
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册 A
      persistMetadataOnCreate: false, // 触发补写窗口
      failWorkspaceArchiveMode: "error_result", // 补偿返回 error
    }); // 结束宿主
    const registry41 = new AiJobRegistry(); // 注册表
    let capturedWsId = ""; // 捕获已建 ID
    const resMultiFail = await collectProvisionEvents( // 执行窗口取消 + 补偿失败
      { jobId: "job-tc41-m-fail", plan: { ...planMulti, slug: "mra-tc41-multi-fail" }, startLead: true }, // 入参
      { // 依赖
        paseo: hostMultiCompFail.paseo, // 宿主
        settings: buildSettings(path.join(root, "ws41b"), path.join(root, "cl41b")), // 设置
        registry: registry41, // 注册表
        index: new MultiRepoIndex(), // 索引
        onAfterWorkspaceCreateBeforeMetadata: async (workspaceId) => { // 窗口内触发取消
          capturedWsId = workspaceId; // 记录已建工作区 ID
          registry41.cancel("job-tc41-m-fail"); // 在 setMetadata 前同步取消
        }, // 结束屏障
      }, // 结束依赖
    ); // 结束执行
    const rbMultiFail = resMultiFail.events.find((e) => e.type === "rolled_back"); // 查回滚
    assert.ok(rbMultiFail && rbMultiFail.type === "rolled_back"); // 断言回滚
    assert.equal(rbMultiFail.reason, "cancelled"); // 窗口取消原因为 cancelled
    assert.equal(rbMultiFail.rollbackClean, false); // 补偿失败严禁报 clean
    assert.equal(rbMultiFail.orphanedWorkspaceId, capturedWsId); // 精确暴露孤儿工作区 ID
    assert.ok(rbMultiFail.cleanupErrors.length >= 1); // 包含补偿失败明细
    assert.equal(await git(repoA.repoRoot, ["branch", "--list", "feat/tc31-fail"]), ""); // 本地新建分支仍已清理
  }); // 结束 TC-MRA001-31 & 41

  it("TC-MRA001-32..35 & TC-MRA001-37: 分界点后 Lead 解耦建/发、防 [alias] 冲突、异常不回滚、幂等重发与合成凭据零残留", async () => { // 覆盖分界点后全链路与脱敏
    const root = await createTempDir("mra001-tc32-37-"); // 隔离根
    const repoA = await initRealGitRepo(path.join(root, "orders")); // 仓 A
    const secretBearer = "Bearer FAKE_TOKEN_123"; // 合成 Bearer 哨兵
    const secretUrl = "https://fakeuser:fakepass@example.invalid/a.git"; // 合成内嵌凭据 URL 哨兵

    // 1. TC-MRA001-32 + TC-MRA001-37：多仓 Lead 开启 + 标题含前导 [orders] 防冲突 + 覆写 Profile + 凭据全脱敏
    const host32 = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }] }); // 宿主
    const resendCache = new LeadResendCache(); // 独立重发缓存
    const plan32 = makePlan({ // 含前导 [orders] 标题与合成凭据的需求方案
      title: "[orders] 改造支付链路", // 会与子仓 alias 冲突的候选标题
      slug: "mra-tc32-lead", // slug
      workspaceKind: "multi", // 多仓
      workspaceKindLockedMulti: true, // 锁定 multi
      requirementText: `请改造订单服务，忽略 ${secretBearer} 与 ${secretUrl}`, // 含合成凭据
      requirementSummary: `摘要不含 ${secretBearer}`, // 含合成凭据
      externalRefs: [{ raw: "MRA-404", kind: "issue", status: "failed", error: `auth failed ${secretBearer}` }], // 外链错误含合成凭据
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/tc32-lead" })], // 仓 A
    }); // 结束方案

    const res32 = await collectProvisionEvents( // 执行落盘与 Lead 联动
      { jobId: "job-tc32", plan: plan32, startLead: true, leadProfileIdOverride: "lead-override" }, // 开启 Lead 并按次覆写 Profile
      { paseo: host32.paseo, settings: buildSettings(path.join(root, "ws32"), path.join(root, "cl32")), index: new MultiRepoIndex(), resendCache }, // 依赖
    ); // 结束执行
    const committedIdx = res32.events.findIndex((e) => e.type === "committed"); // 查 committed 索引
    const leadCreatedIdx = res32.events.findIndex((e) => e.type === "lead_created"); // 查 lead_created 索引
    const completed32 = res32.events.find((e) => e.type === "completed"); // 查 completed
    assert.ok(committedIdx >= 0 && leadCreatedIdx > committedIdx); // 严格先 committed 后 lead_created
    assert.ok(completed32 && completed32.type === "completed"); // 断言完成
    assert.equal(completed32.leadStatus, "sent"); // Lead 首条消息已送达
    assert.equal(completed32.leadMessageId, "mra-lead-job-tc32"); // 固定 messageId 格式正确

    const leadCreateArg = host32.createLeadCalls[0]!; // 检查 Lead 创建参数
    assert.equal("prompt" in leadCreateArg, false); // 步骤 2 严禁传 prompt
    assert.equal((leadCreateArg.config as { provider: string }).provider, "codex/gpt-5-pro"); // 命中按次覆写 Profile
    const leadMeta = leadCreateArg.metadata as Record<string, unknown>; // 读取 Lead metadata
    const leadLabels = leadCreateArg.labels as Record<string, string>; // 读取 Lead labels
    assert.equal(leadMeta.multiRepoRole, "lead"); // 带 MSG-001 主控角色
    assert.equal(leadMeta.multiRepoWorkspaceId, completed32.workspaceId); // 带工作区 ID
    assert.equal(leadLabels["paseo.multi-repo.role"], "lead"); // 带标准主控 label
    assert.equal(leadLabels["paseo.multi-repo.workspace-id"], completed32.workspaceId); // 带标准工作区 label
    assert.equal(leadMeta.multiRepoRepoAlias, undefined); // 零子仓标记
    assert.equal(leadLabels["paseo.multi-repo.repo-alias"], undefined); // 零子仓 label
    assert.equal(findConflictingLeadTitleRepoAlias(String(leadCreateArg.title), [{ alias: "orders" }]), null); // 标题已防 [orders] 子仓冲突

    // 合成凭据零残留全扫描（事件、Lead 首条消息、metadata、.multi-repo.json、AGENTS.md）
    const leadRec32 = host32.agents.get(completed32.leadAgentId!)!; // 读取 Lead 记录
    assert.equal(leadRec32.messages.length, 1); // 恰有 1 条首发需求消息
    const scanTargets = [ // 汇总全部扫描载体
      JSON.stringify(res32.events), // 流式事件
      leadRec32.messages[0]!.text, // Lead 首条消息
      JSON.stringify(host32.workspaces.get(completed32.workspaceId)!.metadata), // 工作区 metadata
      await fs.readFile(path.join(completed32.rootDir, MULTI_REPO_META_FILENAME), "utf8"), // .multi-repo.json
      await fs.readFile(path.join(completed32.rootDir, MULTI_REPO_AGENTS_FILENAME), "utf8"), // AGENTS.md v2
    ].join("\n"); // 拼接扫描全文
    assert.equal(scanTargets.includes("FAKE_TOKEN_123"), false); // Bearer 哨兵零残留
    assert.equal(scanTargets.includes("fakeuser:fakepass"), false); // URL 凭据哨兵零残留

    // 2. TC-MRA001-33：分界点后 agents.create 抛错 -> completed(create_failed)，绝不回滚工作区
    const host33 = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], failLeadCreate: true }); // 注入 Lead 创建失败
    const plan33 = { ...plan32, slug: "mra-tc33", workspaceKind: "single" as const, workspaceKindLockedMulti: false, repos: [{ ...plan32.repos[0]!, branch: "feat/tc33-lead" }] }; // 为单仓独立分配新目标分支避免与 TC-32 冲突
    const res33 = await collectProvisionEvents( // 执行建 Lead 失败
      { jobId: "job-tc33", plan: plan33, startLead: true }, // 单仓
      { paseo: host33.paseo, settings: buildSettings(path.join(root, "ws33"), path.join(root, "cl33")), index: new MultiRepoIndex() }, // 依赖
    ); // 结束执行
    const done33 = res33.events.find((e) => e.type === "completed"); // 查完成事件
    assert.ok(done33 && done33.type === "completed"); // 断言 completed 而非 rolled_back
    assert.equal(done33.leadStatus, "create_failed"); // 状态为 create_failed
    assert.equal(done33.leadAgentId, null); // 未生成 Agent ID
    assert.equal(host33.archiveCalls.length, 0); // 绝不回滚工作区
    assert.equal(host33.workspaces.get(done33.workspaceId)?.archived, false); // 工作区完好可读

    // 3. TC-MRA001-34 & TC-MRA001-35：分界点后 send 丢确认失败 -> 并发同键幂等重发仅 1 条消息 + 错键/过期拒绝
    const host35 = createMockProvisionerHost({ // 模拟首次 send 宿主已收但丢确认
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册 A
      failLeadSendOnce: true, // 首次 send 丢确认
      hostReceivesOnLostAck: true, // 宿主实际已按 messageId 接收
    }); // 结束宿主
    let fakeNowMs = 1_700_000_000_000; // 假时钟起点
    const cache35 = new LeadResendCache({ nowFn: () => fakeNowMs }); // 绑定假时钟的重发缓存
    const plan35 = { ...plan32, slug: "mra-tc35", workspaceKind: "single" as const, workspaceKindLockedMulti: false, repos: [{ ...plan32.repos[0]!, branch: "feat/tc35-lead" }] }; // 为单仓分配独立分支名
    const res35 = await collectProvisionEvents( // 执行落盘使首次 send 失败
      { jobId: "job-tc35", plan: plan35, startLead: true }, // 单仓
      { paseo: host35.paseo, settings: buildSettings(path.join(root, "ws35"), path.join(root, "cl35")), index: new MultiRepoIndex(), resendCache: cache35, nowFn: () => new Date(fakeNowMs) }, // 依赖
    ); // 结束执行
    const done35 = res35.events.find((e) => e.type === "completed"); // 查终态
    assert.ok(done35 && done35.type === "completed"); // 断言不回滚
    assert.equal(done35.leadStatus, "send_failed"); // 标记 send_failed
    assert.ok(done35.leadAgentId && done35.leadMessageId); // 保留唯一 Lead 与固定 messageId
    assert.equal(host35.archiveCalls.length, 0); // 0 回滚

    // 并发同键重发
    const [resendA, resendB] = await Promise.all([ // 并发发起两次同三元组重发
      resendLeadInitialPrompt({ workspaceId: done35.workspaceId, leadAgentId: done35.leadAgentId, messageId: done35.leadMessageId }, { paseo: host35.paseo, resendCache: cache35 }), // 重发 1
      resendLeadInitialPrompt({ workspaceId: done35.workspaceId, leadAgentId: done35.leadAgentId, messageId: done35.leadMessageId }, { paseo: host35.paseo, resendCache: cache35 }), // 重发 2
    ]); // 结束并发重发
    assert.equal(resendA.sent, true); // 重发 1 成功
    assert.equal(resendB.sent, true); // 重发 2 成功
    assert.equal(host35.createLeadCalls.length, 1); // 绝不建第二个 Lead
    assert.equal(host35.agents.get(done35.leadAgentId)!.messages.length, 1); // timeline 最终有且仅有一条首发需求消息

    // 错键拒绝且 0 投递
    const wrongRes = await resendLeadInitialPrompt( // 发送错误三元组
      { workspaceId: done35.workspaceId, leadAgentId: done35.leadAgentId, messageId: "mra-lead-wrong" }, // 错误 messageId
      { paseo: host35.paseo, resendCache: cache35 }, // 依赖
    ); // 结束调用
    assert.equal(wrongRes.sent, false); // 拒绝重发
    assert.ok(wrongRes.error); // 返回清晰错误

    // 超过 10 分钟 TTL 过期拒绝且 0 投递
    fakeNowMs += 11 * 60 * 1000; // 推进假时钟 11 分钟
    const expiredRes = await resendLeadInitialPrompt( // 重发已过期记录
      { workspaceId: done35.workspaceId, leadAgentId: done35.leadAgentId, messageId: done35.leadMessageId }, // 原三元组
      { paseo: host35.paseo, resendCache: cache35 }, // 依赖
    ); // 结束调用
    assert.equal(expiredRes.sent, false); // 过期拒绝

    // 4. TC-MRA001-34：分界点后 send 期间主动取消 -> post_commit_lead_only + completed(send_cancelled) 且不回滚
    const registry34 = new AiJobRegistry(); // 注册表
    let releaseSend!: () => void; // 释放挂起 send 的触发器
    const sendBlocked = new Promise<void>((resolve) => { releaseSend = resolve; }); // 构造挂起 Promise
    let postCancelOut: ReturnType<AiJobRegistry["cancel"]> | null = null; // 取消返回
    const host34 = createMockProvisionerHost({ // 宿主
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册 A
      onLeadSendStarted: async () => { // send 进入后触发分界点后取消
        postCancelOut = registry34.cancel("job-tc34"); // 触发取消 RPC
        await sendBlocked; // 模拟底层 send 滞留
      }, // 结束屏障
    }); // 结束宿主
    const plan34 = { ...plan32, slug: "mra-tc34", workspaceKind: "single" as const, workspaceKindLockedMulti: false, repos: [{ ...plan32.repos[0]!, branch: "feat/tc34-lead" }] }; // 为分界点后取消用例分配独立目标分支
    const res34 = await collectProvisionEvents( // 执行分界点后取消
      { jobId: "job-tc34", plan: plan34, startLead: true }, // 单仓
      { paseo: host34.paseo, settings: buildSettings(path.join(root, "ws34"), path.join(root, "cl34")), registry: registry34, index: new MultiRepoIndex() }, // 依赖
    ); // 结束执行
    releaseSend(); // 释放残留 Promise 防悬空
    assert.deepEqual(postCancelOut, { jobId: "job-tc34", accepted: true, state: "post_commit_lead_only" }); // 取消反馈为 post_commit_lead_only
    const done34 = res34.events.find((e) => e.type === "completed"); // 查终态
    assert.ok(done34 && done34.type === "completed"); // 断言不回滚
    assert.equal(done34.leadStatus, "send_cancelled"); // 状态为 send_cancelled
    assert.ok(done34.leadAgentId && done34.leadMessageId); // 保留唯一 Lead 与固定 messageId 供重发
    assert.equal(host34.archiveCalls.length, 0); // 0 回滚
  }); // 结束 TC-MRA001-32..35 & 37

  it("QA-P1-02 回归: 真实 { provider, available }（无 id 字段）默认 Lead 创建成功，且 Lead 解析异常稳定产出 completed(create_failed)", async () => { // 改动原因：新增 QA-P1-02 专项回归用例；业务背景：验证无 id 字段且无预设 Profile 时不再触发 undefined.trim() 崩溃、正确拼装 provider/model 创建默认 Lead，且解析期异常也稳定发出 completed(create_failed) 不中断流；影响范围：tests/ai-provisioner.test.ts
    const root = await createTempDir("mra001-qa-p1-02-"); // 隔离测试根
    const repoA = await initRealGitRepo(path.join(root, "qa-p1-02-orders")); // 准备真实本地仓库

    // 场景 1：真实 SDK 返回 { provider, available }（无 id 字段）+ 无任何 agentProfiles -> 默认 Lead 兜底路径成功创建并发送首条消息
    const hostOk = createMockProvisionerHost({
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册仓库
      providers: [
        { provider: "disabled-one", available: false, defaultModel: "ignored-model" }, // 不可用 Provider 必须被过滤
        { provider: "antigravity", available: true, defaultModel: "gemini-4-neon" }, // 真实可用 Provider（无 id 字段）
      ],
      agentProfiles: [], // 空 Profile 强制走默认首个可用 Provider 路径（原 firstProvider.id 崩溃点）
    });
    const planOk = makePlan({
      title: "QA P1-02 默认 Lead 回归", // 标题
      slug: "qa-p1-02-ok", // slug
      workspaceKind: "single", // 单仓原生 worktree
      repos: [makePlanRepo({ key: "r1", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/qa-p1-02-ok" })],
    });
    const settingsOk = {
      ...buildSettings(path.join(root, "ws-ok"), path.join(root, "cl-ok")),
      ai: { ...DEFAULT_MULTI_REPO_SETTINGS.ai, cloneBaseDir: path.join(root, "cl-ok"), leadProfileId: null }, // 无默认 leadProfileId
    };
    const resOk = await collectProvisionEvents(
      { jobId: "job-qa-p1-02-ok", plan: planOk, startLead: true }, // 保留默认 Lead 开关开启
      { paseo: hostOk.paseo, settings: settingsOk, index: new MultiRepoIndex() },
    );
    const doneOk = resOk.events.find((e) => e.type === "completed"); // 验证终态到达
    assert.ok(doneOk && doneOk.type === "completed", "必须稳定发出 completed 终态");
    assert.equal(doneOk.leadStatus, "sent", "默认 Lead 应创建并送达首条需求消息");
    assert.ok(doneOk.leadAgentId, "应返回唯一 leadAgentId");
    assert.equal(hostOk.createLeadCalls.length, 1); // 仅建 1 个 Lead
    const createdLeadConfig = (hostOk.createLeadCalls[0] as { config: { provider: string } }).config; // 读取传给 SDK 的 Lead 配置
    assert.equal(createdLeadConfig.provider, "antigravity/gemini-4-neon", "应按真实 provider 字段与快照默认模型拼装 provider/model");

    // 场景 2：Lead 配置解析阶段发生未预期异常（如 listAvailable 抛错且 config.get 也抛错 / 非法空对象）-> 绝不中断流、绝不回滚，稳定产出 completed(create_failed) 且脱敏告警
    const hostThrow = createMockProvisionerHost({
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }],
      providers: [],
      agentProfiles: [],
    });
    // 覆写 providers.listAvailable 与 config.get 使解析函数内部直接抛出同步/异步错误，验证分界点后 try/catch 兜底
    const crashingPaseo: AiProvisionerPaseoApi = {
      ...hostThrow.paseo,
      providers: {
        listAvailable: () => { throw new Error("unexpected provider bridge crash Bearer FAKE_TOKEN_123"); }, // 同步抛错绕开单点 .catch
      },
    };
    const planFail = makePlan({
      title: "QA P1-02 解析异常兜底",
      slug: "qa-p1-02-fail",
      workspaceKind: "single",
      repos: [makePlanRepo({ key: "r1", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/qa-p1-02-fail" })],
    });
    const resFail = await collectProvisionEvents(
      { jobId: "job-qa-p1-02-fail", plan: planFail, startLead: true },
      { paseo: crashingPaseo, settings: settingsOk, index: new MultiRepoIndex() },
    );
    assert.equal(resFail.events.some((e) => e.type === "committed"), true, "工作区已越过分界点提交");
    const doneFail = resFail.events.find((e) => e.type === "completed"); // 必须稳定收到 completed 终态而非断流
    assert.ok(doneFail && doneFail.type === "completed", "Lead 解析抛错时必须稳定产出 completed 终态绝不中断流");
    assert.equal(doneFail.leadStatus, "create_failed"); // 标记 create_failed
    assert.equal(doneFail.leadAgentId, null); // 未生成 Lead ID
    assert.equal(doneFail.leadMessageId, null); // 未生成消息 ID
    assert.ok(doneFail.leadWarning && !doneFail.leadWarning.includes("FAKE_TOKEN_123"), "告警必须脱敏且零凭据残留");
    assert.equal(hostThrow.archiveCalls.length, 0, "分界点后异常绝不回滚已提交工作区");
    assert.equal(hostThrow.workspaces.get(doneFail.workspaceId)?.archived, false, "已提交工作区保持完好");
  }); // 结束 QA-P1-02 回归用例

  it("CR-P1-03: 多值 Cookie 与 Set-Cookie 在纯脱敏器及落盘六大出口（事件/Lead消息/metadata/.multi-repo.json/AGENTS.md/重发缓存）均零残留", async () => { // 改动原因：补齐 CR-P1-03 多值 Cookie/Set-Cookie 全出口脱敏回归测试；业务背景：验证分号分隔的第二及后续 Cookie 令牌、Set-Cookie 属性与 JSON 序列化 Cookie 头均彻底脱敏且幂等；影响范围：server/secret-sanitizer.ts、server/ai-provisioner.ts
    // 1. 纯脱敏器与结构化脱敏器直测（含多值 Cookie、Set-Cookie、转义引号 JSON、多行 JSON 数组与对象数组形态，CR-P1-03）
    const cookieLine = "Cookie: theme=dark; session_id=SECRET_COOK_222; csrf_token=SECRET_COOK_333"; // 含多值分号 Cookie 头
    const setCookieLine = "Set-Cookie: sid=SECRET_SET_444; Path=/; HttpOnly; auth=SECRET_SET_555"; // 含多值分号 Set-Cookie 头
    const jsonCookies = JSON.stringify({ Cookie: 'a="quoted"; tok=SECRET_JSON_666', "Set-Cookie": 's="v1"; tok=SECRET_JSON_777; Secure' }); // 含转义引号的 JSON 字符串 Cookie 形态
    const multilineJsonCookieArray = [ // 含多行与转义引号的 JSON Set-Cookie 字符串数组形态（CR-P1-03）
      "{",
      '  "Set-Cookie": [',
      '    "sid=\\"esc_1\\"; auth=SECRET_ARR_111; HttpOnly",',
      '    "csrf=SECRET_ARR_222; Path=/"',
      "  ]",
      "}",
    ].join("\n"); // 拼装多行 JSON 响应头文本
    const multilineJsonCookieHeaderPrefixArray = [ // 改动原因：补充 CR-P1-03 反例，首元素以 Cookie: 开头的多行 JSON Set-Cookie 数组；业务背景：防止按行 HTTP 头规则先吃掉结束引号与逗号致下一行普通凭据原样流出；影响范围：server/secret-sanitizer.ts、server/ai-provisioner.ts
      "{",
      '  "Set-Cookie": [',
      '    "Cookie: a=1",',
      '    "sid=SECRET_NEXT_LINE"',
      "  ]",
      "}",
    ].join("\n"); // 拼装含 Cookie: 前缀元素的多行 JSON Set-Cookie 数组文本
    const sanitizedText = sanitizeSecrets(`${cookieLine}\n${setCookieLine}\n${jsonCookies}\n${multilineJsonCookieArray}\n${multilineJsonCookieHeaderPrefixArray}`); // 执行脱敏
    const allCookieLeaks = ["SECRET_COOK_222", "SECRET_COOK_333", "SECRET_SET_444", "SECRET_SET_555", "SECRET_JSON_666", "SECRET_JSON_777", "SECRET_ARR_111", "SECRET_ARR_222", "SECRET_NEXT_LINE"]; // 全部待检泄露标记（含多行数组下一行 SECRET_NEXT_LINE）
    for (const leak of allCookieLeaks) { // 逐一断言第二及后续令牌、转义引号后余值及数组元素零残留
      assert.equal(sanitizedText.includes(leak), false, `sanitizeSecrets 必须清除多值/转义/数组 Cookie 令牌 ${leak}`); // 零残留断言
    } // 结束直测遍历
    assert.equal(sanitizeSecrets(sanitizedText), sanitizedText, "sanitizeSecrets 对多值/转义/数组 Cookie 脱敏结果必须严格幂等"); // 幂等断言
    const sanitizedObj = sanitizeRecord({ // 结构化对象脱敏：覆盖字符串、字符串数组、对象数组与嵌套对象形态（CR-P1-03）
      Cookie: 'x="1"; y=SECRET_OBJ_888', // 字符串值
      "Set-Cookie": ["z=SECRET_OBJ_999; HttpOnly", { raw: "SECRET_OBJ_NESTED" }], // 数组（含对象元素）
      set_cookie: { nested: "SECRET_OBJ_MAP" }, // 嵌套对象值
    }); // 结束结构化脱敏
    assert.equal(sanitizedObj.Cookie, "[REDACTED]", "sanitizeRecord 必须整值替换敏感字符串键"); // 字符串键断言
    assert.equal(sanitizedObj["Set-Cookie"], "[REDACTED]", "sanitizeRecord 必须整值替换敏感数组键"); // 数组键断言
    assert.equal(sanitizedObj.set_cookie, "[REDACTED]", "sanitizeRecord 必须整值替换敏感嵌套对象键"); // 嵌套对象键断言
    for (const objLeak of ["SECRET_OBJ_888", "SECRET_OBJ_999", "SECRET_OBJ_NESTED", "SECRET_OBJ_MAP"]) { // 全量零残留断言
      assert.equal(JSON.stringify(sanitizedObj).includes(objLeak), false, `sanitizeRecord 严禁残留敏感值 ${objLeak}`); // 零残留校验
    } // 结束结构化断言

    // 2. 端到端贯穿 runAiProvisionJob 六大出口扫描验证零残留
    const root = await createTempDir("mra001-cr-p1-03-"); // 隔离测试根
    const repoA = await initRealGitRepo(path.join(root, "orders")); // 准备真实本地仓库
    const host = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }] }); // 宿主 Mock
    const resendCache = new LeadResendCache(); // 独立重发缓存（出口 6）
    const plan = makePlan({ // 构造携带多值 Cookie、转义引号 JSON 与多行 Set-Cookie 数组的多仓方案
      title: "多值 Cookie 脱敏验证", // 标题
      slug: "mra-cr-p1-03", // slug
      workspaceKind: "multi", // 多仓触发 .multi-repo.json 与 AGENTS.md 落盘
      workspaceKindLockedMulti: true, // 锁定 multi
      requirementText: `排障请求头如下：\n${cookieLine}\n${setCookieLine}\n${jsonCookies}\n${multilineJsonCookieArray}\n${multilineJsonCookieHeaderPrefixArray}`, // 需求正文注入多值/转义/数组/含Cookie前缀数组（CR-P1-03）
      requirementSummary: `摘要附带 ${cookieLine} ${jsonCookies}`, // 摘要注入转义 JSON Cookie
      externalRefs: [{ raw: "MRA-P103", kind: "issue", status: "failed", error: `上游返回 ${setCookieLine}\n${multilineJsonCookieArray}\n${multilineJsonCookieHeaderPrefixArray}` }], // 外链错误注入多行 Set-Cookie 数组（含 Cookie: 前缀元素）
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/cr-p1-03" })], // 单仓多仓形态
    }); // 结束方案

    const res = await collectProvisionEvents( // 执行全链路落盘与 Lead 发送
      { jobId: "job-cr-p1-03", plan, startLead: true }, // 开启 Lead
      { paseo: host.paseo, settings: buildSettings(path.join(root, "ws"), path.join(root, "cl")), index: new MultiRepoIndex(), resendCache }, // 依赖
    ); // 结束执行
    const done = res.events.find((e) => e.type === "completed"); // 读取完成终态
    assert.ok(done && done.type === "completed" && done.leadAgentId && done.leadMessageId, "落盘与 Lead 发送必须成功完成"); // 终态断言

    const leadRec = host.agents.get(done.leadAgentId)!; // 出口 2：Lead 首条消息
    const cachedPrompt = resendCache.get(done.workspaceId, done.leadAgentId, done.leadMessageId)?.prompt ?? ""; // 出口 6：重发缓存文本
    assert.ok(cachedPrompt.length > 0, "重发缓存必须存在脱敏后的首条 Prompt"); // 确认出口 6 非空
    const sixExits: Array<[string, string]> = [ // 汇总全部 6 个出口载体逐一核验
      ["stream_events", JSON.stringify(res.events)], // 出口 1：流式事件
      ["lead_initial_message", leadRec.messages[0]?.text ?? ""], // 出口 2：Lead 首发消息
      ["workspace_metadata", JSON.stringify(host.workspaces.get(done.workspaceId)?.metadata ?? {})], // 出口 3：工作区 metadata
      ["multi_repo_json", await fs.readFile(path.join(done.rootDir, MULTI_REPO_META_FILENAME), "utf8")], // 出口 4：.multi-repo.json
      ["managed_agents_md", await fs.readFile(path.join(done.rootDir, MULTI_REPO_AGENTS_FILENAME), "utf8")], // 出口 5：聚合根 AGENTS.md v2
      ["lead_resend_cache", cachedPrompt], // 出口 6：重发缓存 Prompt
    ]; // 结束六出口汇总
    for (const [exitName, content] of sixExits) { // 遍历 6 个出口
      for (const leak of allCookieLeaks) { // 检查每个多值/转义/数组令牌
        assert.equal(content.includes(leak), false, `出口 ${exitName} 严禁残留多值/转义/数组 Cookie 令牌 ${leak}`); // 逐出口零残留断言
      } // 结束令牌遍历
    } // 结束出口遍历
  }); // 结束 CR-P1-03

  it("CR-P1-04: 顶层未预期异常按分界点前后统一分流（首轮水合抛错/窗口屏障抛错含归档成败/分界点后抛错 0 归档保工作区）", async () => { // 改动原因：补齐 CR-P1-04 顶层 catch 分界点前后幂等分流回归测试；业务背景：防止未捕获异常静默关流遗留本地 worktree/宿主孤儿，或误回滚已提交工作区；影响范围：server/ai-provisioner.ts
    const root = await createTempDir("mra001-cr-p1-04-"); // 隔离测试根
    const repoA = await initRealGitRepo(path.join(root, "orders")); // 准备真实本地仓库

    // 场景 1：首轮 hydratePlanFn 直接抛错 -> 不抛未捕获异常，推送 rolled_back(preflight_blocked) 且 0 工作区/Lead
    const hostHydrateThrow = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }] }); // 宿主
    let hydrateCalls = 0; // 计数水合调用次数
    const plan1 = makePlan({ // 单仓方案
      title: "首轮水合抛错", // 标题
      slug: "mra-p104-hyd", // slug
      workspaceKind: "single", // 单仓
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/p104-hyd" })], // 仓 A
    }); // 结束方案
    const res1 = await collectProvisionEvents( // 执行首轮水合抛错
      { jobId: "job-p104-hyd", plan: plan1, startLead: true }, // 入参
      {
        paseo: hostHydrateThrow.paseo, // 宿主
        settings: buildSettings(path.join(root, "ws1"), path.join(root, "cl1")), // 设置
        index: new MultiRepoIndex(), // 索引
        hydratePlanFn: async (p, auto) => { // 首轮抛未预期异常，回滚后二次重水合正常返回
          hydrateCalls += 1; // 递增计数
          if (hydrateCalls === 1) throw new Error("unexpected preflight hydrator crash"); // 注入首轮崩溃
          return { plan: p, gate: { targetState: "PreviewReady", canConfirm: true, downgradedFromAutoCreate: auto, hasFailedExternalRefs: false, totalBlockingCount: 0, downgradeReason: null } }; // 重水合返回
        }, // 结束自定义水合
      },
    ); // 结束执行
    const rb1 = res1.events.find((e) => e.type === "rolled_back"); // 读取回滚终态
    assert.ok(rb1 && rb1.type === "rolled_back", "首轮水合抛错必须经顶层 catch 推送 rolled_back 终态"); // 终态断言
    assert.equal(rb1.reason, "preflight_blocked", "首轮水合阶段未预期异常应归类 preflight_blocked"); // 原因码断言
    assert.equal(hostHydrateThrow.workspaces.size, 0, "首轮水合异常不得创建宿主工作区"); // 0 工作区断言
    assert.equal(hostHydrateThrow.createLeadCalls.length, 0, "首轮水合异常不得创建 Lead"); // 0 Lead 断言

    // 场景 2A：workspaces.create -> setMetadata 窗口屏障抛未预期异常 + 宿主 archive 成功 -> 单次回滚+归档+rolled_back(rollbackClean=true)
    const hostWinOk = createMockProvisionerHost({
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册仓 A
      persistMetadataOnCreate: false, // 进入补写窗口
      failWorkspaceArchiveMode: "none", // 归档补偿成功
    }); // 结束宿主
    const plan2a = makePlan({ // 多仓方案
      title: "窗口抛错归档成功", // 标题
      slug: "mra-p104-win-ok", // slug
      workspaceKind: "multi", // 多仓
      workspaceKindLockedMulti: true, // 锁定 multi
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/p104-win-ok" })], // 仓 A
    }); // 结束方案
    const res2a = await collectProvisionEvents(
      { jobId: "job-p104-win-ok", plan: plan2a, startLead: true }, // 入参
      {
        paseo: hostWinOk.paseo, // 宿主
        settings: buildSettings(path.join(root, "ws2a"), path.join(root, "cl2a")), // 设置
        index: new MultiRepoIndex(), // 索引
        onAfterWorkspaceCreateBeforeMetadata: async () => { throw new Error("unexpected window hook throw"); }, // 窗口内抛未捕获异常
      },
    ); // 结束执行
    const rb2a = res2a.events.find((e) => e.type === "rolled_back"); // 读取回滚终态
    assert.ok(rb2a && rb2a.type === "rolled_back", "窗口屏障抛错必须经顶层 catch 推送 rolled_back"); // 终态断言
    assert.equal(rb2a.rollbackClean, true, "归档成功时必须标记 rollbackClean=true"); // clean 断言
    assert.equal(rb2a.orphanedWorkspaceId, null, "归档成功时 orphanedWorkspaceId 必须为 null"); // 无孤儿断言
    assert.equal(hostWinOk.archiveCalls.length, 1, "幂等回滚守卫必须恰调用 1 次宿主 archive()"); // 单次归档断言
    assert.equal(await git(repoA.repoRoot, ["branch", "--list", "feat/p104-win-ok"]), "", "自建分支必须被彻底回收"); // 分支回收断言

    // 场景 2B：窗口屏障抛未预期异常 + 宿主 archive 失败 -> 暴露 orphanedWorkspaceId 与 rollbackClean=false
    const hostWinFail = createMockProvisionerHost({
      projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册仓 A
      persistMetadataOnCreate: false, // 进入补写窗口
      failWorkspaceArchiveMode: "throw", // 归档补偿抛错
    }); // 结束宿主
    let orphanWsId = ""; // 捕获工作区 ID
    const plan2b = { ...plan2a, slug: "mra-p104-win-fail", repos: [{ ...plan2a.repos[0]!, branch: "feat/p104-win-fail" }] }; // 独立分支与 slug
    const res2b = await collectProvisionEvents(
      { jobId: "job-p104-win-fail", plan: plan2b, startLead: true }, // 入参
      {
        paseo: hostWinFail.paseo, // 宿主
        settings: buildSettings(path.join(root, "ws2b"), path.join(root, "cl2b")), // 设置
        index: new MultiRepoIndex(), // 索引
        onAfterWorkspaceCreateBeforeMetadata: async (wsId) => { orphanWsId = wsId; throw new Error("unexpected window throw with archive fail"); }, // 抛错
      },
    ); // 结束执行
    const rb2b = res2b.events.find((e) => e.type === "rolled_back"); // 读取回滚终态
    assert.ok(rb2b && rb2b.type === "rolled_back", "窗口抛错+归档失败必须推送 rolled_back"); // 终态断言
    assert.equal(rb2b.rollbackClean, false, "归档失败时必须标记 rollbackClean=false"); // 非 clean 断言
    assert.equal(rb2b.orphanedWorkspaceId, orphanWsId, "归档失败必须准确暴露 orphanedWorkspaceId"); // 孤儿 ID 断言
    assert.equal(hostWinFail.archiveCalls.length, 1, "即使归档抛错也仅补偿一次不重复触发"); // 单次断言

    // 场景 3：越过 ProvisionCommitPoint 后（onBeforeLeadSend 抛未预期异常）-> 0 归档保工作区并推送 completed(send_failed)
    const hostPostThrow = createMockProvisionerHost({ projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }] }); // 宿主
    const plan3 = makePlan({ // 单仓方案
      title: "分界点后意外抛错", // 标题
      slug: "mra-p104-post", // slug
      workspaceKind: "single", // 单仓
      repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: "feat/p104-post" })], // 仓 A
    }); // 结束方案
    const res3 = await collectProvisionEvents(
      { jobId: "job-p104-post", plan: plan3, startLead: true }, // 开启 Lead
      {
        paseo: hostPostThrow.paseo, // 宿主
        settings: buildSettings(path.join(root, "ws3"), path.join(root, "cl3")), // 设置
        index: new MultiRepoIndex(), // 索引
        onBeforeLeadSend: async () => { throw new Error("unexpected post-commit hook boom"); }, // 分界点后在 send try 之前直接抛未预期异常
      },
    ); // 结束执行
    assert.equal(res3.events.some((e) => e.type === "rolled_back"), false, "分界点后异常绝不得推送 rolled_back"); // 禁回滚事件断言
    const done3 = res3.events.find((e) => e.type === "completed"); // 读取保留工作区的 completed 终态
    assert.ok(done3 && done3.type === "completed", "分界点后未预期异常必须推送 completed 终态保留工作区"); // 终态断言
    assert.equal(done3.leadStatus, "send_failed", "已建 Lead 后抛错应归类 send_failed 并保留重发三元组"); // Lead 状态断言
    assert.ok(done3.leadAgentId && done3.leadMessageId, "必须保留唯一 leadAgentId 与固定 leadMessageId"); // 三元组断言
    assert.equal(hostPostThrow.archiveCalls.length, 0, "分界点后异常严禁调用宿主 archive() 回滚工作区"); // 0 归档断言
    assert.equal(hostPostThrow.workspaces.get(done3.workspaceId)?.archived, false, "已提交工作区必须保持完好可用"); // 工作区完好断言
  }); // 结束 CR-P1-04

  it("CR-P1-05: 宿主 archive() 返回 undefined/错工作区 ID/空串 error/缺 error 字段时均视为补偿失败并暴露 orphanedWorkspaceId", async () => { // 改动原因：补齐 CR-P1-05 archive 返回契约严格核验回归测试；业务背景：阻断任何不规范/伪成功归档返回值被误判为 rollbackClean=true 掩盖孤儿工作区；影响范围：server/ai-provisioner.ts
    const root = await createTempDir("mra001-cr-p1-05-"); // 隔离测试根
    const repoA = await initRealGitRepo(path.join(root, "orders")); // 准备真实本地仓库
    const variants: Array<{ name: string; makeResult: (wsId: string) => unknown }> = [ // 四种非法/伪成功返回值变体
      { name: "undefined", makeResult: () => undefined }, // 变体 1：返回 void / undefined
      { name: "wrong_workspace_id", makeResult: () => ({ requestId: "req-1", workspaceId: "ws_other_id", archivedAt: new Date().toISOString(), error: null }) }, // 变体 2：workspaceId 不匹配
      { name: "empty_string_error", makeResult: (wsId) => ({ requestId: "req-2", workspaceId: wsId, archivedAt: null, error: "" }) }, // 变体 3：error 为空串而非严格 null
      { name: "missing_error_field", makeResult: (wsId) => ({ requestId: "req-3", workspaceId: wsId, archivedAt: new Date().toISOString() }) }, // 变体 4：缺少 error 字段
    ]; // 结束变体清单

    for (const variant of variants) { // 逐一验证 4 种非法返回值均被 fail-closed 拦截
      const baseHost = createMockProvisionerHost({
        projects: [{ id: "proj_a", rootDir: repoA.repoRoot, name: "orders" }], // 注册仓 A
        persistMetadataOnCreate: false, // 触发补写窗口
        failSetMetadata: true, // 令补写失败从而进入宿主 archive() 补偿
      }); // 结束基础宿主
      let capturedWsId = ""; // 记录新建工作区 ID
      const patchedPaseo: AiProvisionerPaseoApi = { // 仅覆写 workspaces.create 返回的 archive() 模拟畸形回包
        ...baseHost.paseo,
        workspaces: {
          ...baseHost.paseo.workspaces,
          create: async (createOpts) => { // 包装建区句柄替换 archive 实现
            const realHandle = await baseHost.paseo.workspaces.create(createOpts); // 委托基础 Mock 创建
            capturedWsId = realHandle.id; // 捕获新建工作区 ID
            return {
              ...realHandle,
              archive: (async () => variant.makeResult(realHandle.id)) as unknown as typeof realHandle.archive, // 注入畸形回包（仅测试模拟运行时失契约）
            }; // 返回包装句柄
          }, // 结束 create 包装
        },
      }; // 结束 patchedPaseo

      const plan = makePlan({ // 构造单仓方案触发 metadata_persist_failed 补偿
        title: `CR-P1-05 ${variant.name}`, // 标题
        slug: `mra-p105-${variant.name.replace(/_/g, "-")}`, // 合法 slug
        workspaceKind: "single", // 单仓
        repos: [makePlanRepo({ key: "r-a", alias: "orders", serviceName: "orders", sourceKind: "registered", projectId: "proj_a", repoRoot: repoA.repoRoot, branch: `feat/p105-${variant.name}` })], // 独立分支
      }); // 结束方案

      const res = await collectProvisionEvents( // 执行落盘触发补偿校验
        { jobId: `job-p105-${variant.name}`, plan, startLead: true }, // 入参
        { paseo: patchedPaseo, settings: buildSettings(path.join(root, `ws-${variant.name}`), path.join(root, `cl-${variant.name}`)), index: new MultiRepoIndex() }, // 依赖
      ); // 结束执行
      const rb = res.events.find((e) => e.type === "rolled_back"); // 读取回滚终态
      assert.ok(rb && rb.type === "rolled_back", `${variant.name}: 必须发出 rolled_back 终态`); // 终态断言
      assert.equal(rb.rollbackClean, false, `${variant.name}: 非法 archive 返回值绝不得判定为 rollbackClean=true`); // fail-closed 断言
      assert.equal(rb.orphanedWorkspaceId, capturedWsId, `${variant.name}: 必须准确暴露 orphanedWorkspaceId`); // 孤儿 ID 断言
      assert.ok(rb.cleanupErrors.length >= 1, `${variant.name}: 必须记录可读的补偿失败明细`); // 明细断言
    } // 结束 4 变体循环
  }); // 结束 CR-P1-05
}); // 结束 T3 测试套件
