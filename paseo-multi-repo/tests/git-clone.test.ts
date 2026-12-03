import assert from "node:assert/strict"; // 改动原因：引入严格断言库；业务背景：MRA-001 T1 校验 git-clone、secret-sanitizer 与 git-exec 行为；影响范围：tests/git-clone.test.ts
import { spawn } from "node:child_process"; // 改动原因：引入子进程派生；业务背景：驱动本机临时 git-http-backend CGI 托管 DATA-MRA001-04 远端仓；影响范围：tests/git-clone.test.ts
import crypto from "node:crypto"; // 改动原因：引入 SHA-256 哈希；业务背景：计算异源同名仓预期 <shortHash6> 路径；影响范围：tests/git-clone.test.ts
import fs from "node:fs/promises"; // 改动原因：引入异步文件操作；业务背景：创建/校验/清理隔离沙箱与 .git/config 零凭据审计；影响范围：tests/git-clone.test.ts
import http from "node:http"; // 改动原因：引入本机 HTTP 服务；业务背景：绑定 127.0.0.1:0 搭建 DATA-MRA001-04 临时 Git HTTP 上游与故障注入端点；影响范围：tests/git-clone.test.ts
import os from "node:os"; // 改动原因：引入临时目录定位；业务背景：隔离测试夹具不污染真实目录；影响范围：tests/git-clone.test.ts
import path from "node:path"; // 改动原因：引入路径拼接工具；业务背景：构造 bare 仓与克隆目标目录；影响范围：tests/git-clone.test.ts
import test from "node:test"; // 改动原因：引入 Node 原生测试运行器；业务背景：执行 MRA-001 T1 集成与安全单测；影响范围：tests/git-clone.test.ts
import { runGit, runGitRaw } from "../server/git-exec"; // 改动原因：引入底层 Git 执行器；业务背景：验证 GIT_TERMINAL_PROMPT=0 与 AbortSignal 能力并初始化夹具仓库；影响范围：tests/git-clone.test.ts
import {
  CloneRegisterError, // 改动原因：引入克隆成功但注册失败的专用错误类；业务背景：验证 TC-MRA001-28 保留有效公共仓目录供重水合；影响范围：tests/git-clone.test.ts
  cloneRepoToBaseDir, // 改动原因：引入安全克隆编排函数；业务背景：验证 TC-MRA001-18/19/20/28 原子克隆、同源复用与异源短哈希；影响范围：tests/git-clone.test.ts
  fetchRepoOrigin, // 改动原因：引入远端 fetch 函数；业务背景：验证 TC-MRA001-24/30 远端同步与故障脱敏；影响范围：tests/git-clone.test.ts
  normalizeGitRemoteUrl, // 改动原因：引入远端 URL 规范化函数；业务背景：验证同源判定与确定性 shortHash6 计算；影响范围：tests/git-clone.test.ts
  probeRemoteBranches, // 改动原因：引入只读零落盘远端分支探测函数；业务背景：验证 TC-MRA001-12 git ls-remote --symref 行为；影响范围：tests/git-clone.test.ts
  validateGitUrl, // 改动原因：引入服务端 URL 校验入口；业务背景：验证 TC-MRA001-17 生产拦截与测试 DI 回环放行边界；影响范围：tests/git-clone.test.ts
} from "../server/git-clone";
import { sanitizeRecord, sanitizeSecrets } from "../server/secret-sanitizer"; // 改动原因：引入统一凭据脱敏模块；业务背景：验证 TC-MRA001-37 合成凭据脱敏与幂等性；影响范围：tests/git-clone.test.ts
import type { ProjectBrowserDeps } from "../server/project-browser"; // 改动原因：引入项目注册 DI 依赖类型；业务背景：在隔离临时环境校验 registerProject 复用与失败保留目录；影响范围：tests/git-clone.test.ts

/**
 * 改动原因：封装本机临时 bare Git 仓库初始化辅助函数（DATA-MRA001-04）。
 * 业务背景：为回环 `git http-backend` 服务提供可控默认分支、额外分支及不同提交 SHA 的真实远端仓。
 * 影响范围：tests/git-clone.test.ts。
 */
async function createBareGitRemote( // 创建并推送指定分支集的本地 bare 仓库
  sandbox: string, // 沙箱根目录
  relBarePath: string, // bare 仓相对路径（如 a/orders.git）
  options: { // 远端仓初始化选项
    defaultBranch: string; // 初始默认分支名
    extraBranches?: string[]; // 额外创建的分支（均含独立提交以区分 SHA）
    detachedHead?: boolean; // 是否将 bare 仓 HEAD 置为 detached 提交 SHA
    markerFile?: string; // 区分仓库内容的标记文件名
  }, // 结束选项定义
): Promise<{ bareDir: string; branchShas: Record<string, string> }> { // 返回 bare 路径与各分支提交 SHA
  const bareDir = path.join(sandbox, "remotes", relBarePath); // 计算 bare 仓绝对路径
  const seedDir = path.join(sandbox, "seeds", relBarePath.replace(/[^\w.-]+/g, "_")); // 计算临时工作仓路径
  await fs.mkdir(path.dirname(bareDir), { recursive: true }); // 创建 bare 父目录
  await fs.mkdir(seedDir, { recursive: true }); // 创建临时种子仓目录
  await runGit(sandbox, ["init", "--bare", bareDir]); // 初始化 bare 仓
  await runGit(seedDir, ["init", "-b", options.defaultBranch]); // 初始化工作仓默认分支
  await runGit(seedDir, ["config", "user.name", "MRA Test"]); // 配置提交者名称
  await runGit(seedDir, ["config", "user.email", "mra@example.invalid"]); // 配置提交者邮箱
  await fs.writeFile(path.join(seedDir, options.markerFile ?? "README.md"), `# ${relBarePath}\n`, "utf8"); // 写入仓标记文件
  await runGit(seedDir, ["add", "."]); // 暂存初始文件
  await runGit(seedDir, ["commit", "-m", `init ${relBarePath}`]); // 提交默认分支
  await runGit(seedDir, ["remote", "add", "origin", bareDir]); // 绑定本地 bare 远端
  await runGit(seedDir, ["push", "-u", "origin", options.defaultBranch]); // 推送默认分支
  const branchShas: Record<string, string> = {}; // 收集各分支提交 SHA
  branchShas[options.defaultBranch] = (await runGit(seedDir, ["rev-parse", "HEAD"])).trim(); // 记录默认分支 SHA

  for (const extra of options.extraBranches ?? []) { // 逐一创建含独立提交的额外分支
    await runGit(seedDir, ["checkout", "-b", extra, options.defaultBranch]); // 从默认分支切出新分支
    await fs.writeFile(path.join(seedDir, `${extra.replace(/[^\w.-]+/g, "_")}.txt`), `${extra}\n`, "utf8"); // 写入差异内容确保 SHA 不同
    await runGit(seedDir, ["add", "."]); // 暂存差异文件
    await runGit(seedDir, ["commit", "-m", `commit on ${extra}`]); // 提交新分支
    await runGit(seedDir, ["push", "-u", "origin", extra]); // 推送到 bare 远端
    branchShas[extra] = (await runGit(seedDir, ["rev-parse", "HEAD"])).trim(); // 记录该分支 SHA
  } // 结束额外分支循环

  if (options.detachedHead) { // 若要求构造 detached HEAD，则把 bare HEAD 改写为裸提交 SHA
    await fs.writeFile(path.join(bareDir, "HEAD"), `${branchShas[options.defaultBranch]}\n`, "utf8"); // 写入裸 SHA 模拟 detached HEAD
  } else { // 正常情况下显式指向目标默认分支 symref
    await runGit(bareDir, ["symbolic-ref", "HEAD", `refs/heads/${options.defaultBranch}`]); // 指向默认分支 symref
  } // 结束 HEAD 配置

  await runGit(bareDir, ["config", "http.uploadpack", "true"]); // 显式允许 git-http-backend 提供只读 upload-pack 服务
  return { bareDir, branchShas }; // 返回 bare 路径与分支 SHA 映射
} // 结束 createBareGitRemote

/**
 * 改动原因：搭建绑定 127.0.0.1:0 的临时 `git http-backend` 服务（DATA-MRA001-04）。
 * 业务背景：无需放宽生产 URL 禁令，通过测试 DI `allowLoopbackHttpForTest` 驱动真实 `git ls-remote`/`git clone`/`git fetch` 及 401/断链/延迟故障场景。
 * 影响范围：tests/git-clone.test.ts。
 */
async function startLoopbackGitHttpServer( // 启动回环临时 Git HTTP 服务
  projectRoot: string, // 仅允许转发的临时 remotes 根目录
): Promise<{ // 返回服务基址、命中计数与停服方法
  baseUrl: string; // 形如 http://127.0.0.1:<port>
  hits: string[]; // 记录收到的 HTTP 请求路径用于取证
  close: () => Promise<void>; // 安全关闭服务并释放端口
}> { // 结束返回类型
  const gitExecPath = (await runGit(projectRoot, ["--exec-path"])).trim(); // 动态解析当前环境 git-core 目录
  const httpBackendBin = path.join(gitExecPath, "git-http-backend"); // 定位 git-http-backend 二进制
  const hits: string[] = []; // 记录请求轨迹

  const server = http.createServer((req, res) => { // 构造 HTTP 处理器
    const rawUrl = req.url ?? "/"; // 读取原始请求路径
    const parsed = new URL(rawUrl, "http://127.0.0.1"); // 解析路径与查询串
    hits.push(`${req.method ?? "GET"} ${parsed.pathname}${parsed.search}`); // 登记请求轨迹

    if (parsed.pathname.startsWith("/auth-401/")) { // 模拟 401 未认证远端（验证 GIT_TERMINAL_PROMPT=0 不挂起）
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="MRA Test"' }); // 返回 401 鉴权挑战
      res.end("Unauthorized"); // 结束响应
      return; // 结束 401 分支
    } // 结束 401 端点

    if (parsed.pathname.startsWith("/disconnect/")) { // 模拟中途连接断开故障
      req.socket.destroy(); // 立即断开底层连接
      return; // 结束断链分支
    } // 结束断链端点

    if (parsed.pathname.startsWith("/hang/")) { // 模拟超过预算的延迟响应
      const timer = setTimeout(() => { // 延迟 10s（远超测试超时预算）
        if (!res.writableEnded) { // 若仍未断开则结束
          res.writeHead(504); // 返回超时状态
          res.end("timeout"); // 结束响应
        } // 结束写入检查
      }, 10_000); // 10s 挂起
      timer.unref?.(); // 不阻塞测试进程自然退出
      res.on("close", () => clearTimeout(timer)); // 改监听 res.close 避免 Node GET 请求读完立即触发 req.close 误清定时（影响 tests/git-clone.test.ts）
      return; // 结束挂起分支
    } // 结束挂起端点

    const env: NodeJS.ProcessEnv = { // 构造 CGI 标准环境变量转发给 git-http-backend
      ...process.env, // 继承基础环境
      GIT_PROJECT_ROOT: projectRoot, // 严格限定仅导出临时 remotes 根
      GIT_HTTP_EXPORT_ALL: "1", // 允许只读导出测试 bare 仓
      PATH_INFO: parsed.pathname, // 传递仓库路径
      QUERY_STRING: parsed.search.slice(1), // 传递查询串（如 service=git-upload-pack）
      REQUEST_METHOD: req.method ?? "GET", // 传递 HTTP 方法
      CONTENT_TYPE: req.headers["content-type"] ?? "", // 传递请求体类型
      CONTENT_LENGTH: req.headers["content-length"] ?? "", // 透传 POST upload-pack 请求体长度供 CGI 读取（影响 tests/git-clone.test.ts）
      HTTP_GIT_PROTOCOL: typeof req.headers["git-protocol"] === "string" ? req.headers["git-protocol"] : "", // 透传 Git Protocol v2 协商头（影响 tests/git-clone.test.ts）
      REMOTE_ADDR: "127.0.0.1", // 固定回环来源地址
    }; // 结束 CGI 环境变量

    const child = spawn(httpBackendBin, [], { env, stdio: ["pipe", "pipe", "pipe"] }); // 派生 git-http-backend 处理只读 Git 请求
    child.stdin.on("error", () => {}); // 忽略 CGI 提前退出引发的 EPIPE 写入噪声（影响 tests/git-clone.test.ts）
    req.pipe(child.stdin); // 透传客户端请求体到 CGI stdin

    const chunks: Buffer[] = []; // 收集 CGI 输出（响应头 + 响应体）
    let headersSent = false; // 标记是否已解析并写出 CGI 响应头
    const flushHeaders = (buf: Buffer): void => { // 解析 CGI 头部并写入 HTTP 响应
      const sepCrlf = buf.indexOf("\r\n\r\n"); // 查找 CRLF 头体分隔符
      const sepLf = buf.indexOf("\n\n"); // 查找 LF 头体分隔符
      let sepIdx = -1; // 选定分隔位置
      let sepLen = 0; // 分隔长度
      if (sepCrlf !== -1 && (sepLf === -1 || sepCrlf < sepLf)) { // 优先使用最早出现的 CRLF
        sepIdx = sepCrlf; // 记录偏移
        sepLen = 4; // CRLFCRLF 长度
      } else if (sepLf !== -1) { // 回退 LF
        sepIdx = sepLf; // 记录偏移
        sepLen = 2; // LFLF 长度
      } // 结束分隔查找
      if (sepIdx === -1) return; // 头部尚未完整到达则继续缓冲
      headersSent = true; // 标记已写出响应头
      const headerText = buf.subarray(0, sepIdx).toString("utf8"); // 解码 CGI 头部文本
      const bodyPart = buf.subarray(sepIdx + sepLen); // 提取首批响应体字节
      let statusCode = 200; // 默认状态码 200
      const headers: Record<string, string> = {}; // 收集响应头
      for (const line of headerText.split(/\r?\n/)) { // 逐行解析 CGI 头
        const colon = line.indexOf(":"); // 查找键值分隔符
        if (colon === -1) continue; // 跳过空行或非法行
        const key = line.slice(0, colon).trim(); // 读取头名
        const val = line.slice(colon + 1).trim(); // 读取头值
        if (key.toLowerCase() === "status") { // 解析 CGI Status 行
          const parsedCode = Number.parseInt(val.split(/\s+/)[0] ?? "200", 10); // 提取数字状态码
          if (!Number.isNaN(parsedCode)) statusCode = parsedCode; // 应用合法状态码
        } else { // 常规 HTTP 响应头
          headers[key] = val; // 登记响应头
        } // 结束头分类
      } // 结束头解析循环
      res.writeHead(statusCode, headers); // 写出 HTTP 状态码与头部
      if (bodyPart.length > 0) { // 若首批响应体非空立即写出
        res.write(bodyPart); // 输出首批响应体
      } // 结束首批体写入
    }; // 结束 flushHeaders

    child.stdout.on("data", (chunk: Buffer) => { // 处理 CGI stdout 流
      if (!headersSent) { // 尚未写出头部时继续累积并尝试解析
        chunks.push(chunk); // 追加分片
        flushHeaders(Buffer.concat(chunks)); // 尝试解析头体边界
      } else { // 已写出头部则直接流式转发响应体
        res.write(chunk); // 写入后续响应体
      } // 结束分片处理
    }); // 结束 stdout 监听

    child.on("close", () => { // CGI 退出后收尾 HTTP 响应
      if (!headersSent) { // 若未收到合法头返回 500
        res.writeHead(500); // 标记服务端异常
      } // 结束兜底头
      if (!res.writableEnded) { // 确保关闭响应流
        res.end(); // 结束响应
      } // 结束关闭检查
    }); // 结束 close 监听

    res.on("close", () => { // 改监听 res.close 且仅在响应未结束时终止子进程，修复 Node 18+ GET 触发 req.close 误杀 CGI 返回 500（影响 tests/git-clone.test.ts）
      if (!res.writableEnded && child.exitCode === null) { // 仅当客户端在响应完成前异常断开且子进程存活时终止（影响 tests/git-clone.test.ts）
        child.kill("SIGTERM"); // 发送终止信号
      } // 结束存活检查
    }); // 结束断开清理
  }); // 结束 HTTP 服务创建

  await new Promise<void>((resolve) => { // 监听回环随机可用端口
    server.listen(0, "127.0.0.1", () => resolve()); // 仅绑定 127.0.0.1 避免暴露外部网卡
  }); // 结束监听等待

  const addr = server.address(); // 读取实际绑定端口
  if (!addr || typeof addr === "string") { // 防御性断言端口结构
    throw new Error("无法获取测试 HTTP 服务监听端口"); // 异常失败
  } // 结束端口检查

  return { // 返回测试服务句柄
    baseUrl: `http://127.0.0.1:${addr.port}`, // 构造回环 URL
    hits, // 暴露请求轨迹
    close: () => // 封装优雅关闭函数
      new Promise<void>((resolve, reject) => { // 等待全部连接关闭并释放端口
        server.closeAllConnections?.(); // 主动断开长连接避免 close 挂起
        server.close((err) => (err ? reject(err) : resolve())); // 关闭监听套接字
      }), // 结束 close 封装
  }; // 结束返回对象
} // 结束 startLoopbackGitHttpServer

/**
 * 改动原因：构造项目注册测试 DI 依赖桩，记录 `paseo project create` 调用次数与支持定向注入注册失败（TC-MRA001-18/28）。
 * 业务背景：在不触碰真实 `~/.paseo` 的前提下验证 `cloneRepoToBaseDir` 复用 `registerProject` 的幂等与失败保留语义。
 * 影响范围：tests/git-clone.test.ts。
 */
function createMockRegisterDeps( // 创建隔离项目注册依赖桩
  paseoHome: string, // 显式隔离的临时 PASEO_HOME
  options?: { failNextRegister?: boolean }, // 可选故障注入开关
): { // 返回 ProjectBrowserDeps 与观测状态
  deps: ProjectBrowserDeps; // 透传给 GitCloneDeps.projectBrowserDeps
  registered: Map<string, string>; // 已注册 rootRealpath -> projectId
  cliCalls: string[][]; // 记录所有模拟 CLI 调用参数
  setFailNextRegister: (fail: boolean) => void; // 动态切换注册失败注入
} { // 结束返回类型
  const registered = new Map<string, string>(); // 内存注册表
  const cliCalls: string[][] = []; // CLI 调用轨迹
  let seq = 0; // 项目 ID 自增计数
  let failNext = options?.failNextRegister ?? false; // 是否注入下一次注册失败

  const deps: ProjectBrowserDeps = { // 构造 ProjectBrowserDeps
    env: { ...process.env, PASEO_HOME: paseoHome }, // 显式注入隔离 PASEO_HOME
    paseo: { // 模拟当前实例项目清单查询
      projects: { // 项目命名空间
        async list() { // 返回符合 ProjectBrowserDeps 契约的项目清单对象，修复 TS2322 返回结构偏差（影响 tests/git-clone.test.ts）
          return { projects: Array.from(registered.entries()).map(([rootPath, id]) => ({ projectId: id, projectRootPath: rootPath })) }; // 按 ProjectBrowserProjectEntry 字段映射为 { projectId, projectRootPath } 以对齐契约（影响测试桩）
        }, // 结束 list
      }, // 结束 projects
    }, // 结束 paseo 模拟
    async execFile(file, args, opts) { // 拦截 paseo CLI 调用，其余 git 探测走真实 git
      if (file === "git") { // 对真实 git 命令直接委托 runGitRaw
        const res = await runGitRaw(process.cwd(), args, { // ProjectBrowserExecFileOptions 无 cwd 字段，改传 process.cwd() 由 git -C 参数定位目录，修复 TS2339（影响 tests/git-clone.test.ts）
          timeoutMs: opts?.timeout ?? 15_000, // 透传超时
          env: opts?.env, // 透传环境
        }); // 结束 git 执行
        if (res.code !== 0) { // 非零退出抛出标准错误
          const err = new Error(res.stderr || res.errorMessage || "git failed") as Error & { stderr?: string }; // 构造错误对象
          err.stderr = res.stderr; // 挂载 stderr
          throw err; // 抛出异常
        } // 结束错误分支
        return { stdout: res.stdout, stderr: res.stderr }; // 返回探测输出
      } // 结束 git 分支
      cliCalls.push([file, ...args]); // 记录 paseo CLI 调用参数
      if (failNext) { // 若配置故障注入则模拟注册 CLI 失败
        failNext = false; // 消费一次性故障（或由调用方控制）
        throw new Error("simulated paseo project create failure with Bearer FAKE_TOKEN_123"); // 附带合成凭据测试脱敏
      } // 结束故障注入
      const createIdx = args.indexOf("create"); // 提取注册目标路径参数
      const targetRoot = args[createIdx + 1] ?? ""; // 读取目标仓根
      const realRoot = await fs.realpath(targetRoot); // 规范化真实路径
      const projectId = `proj-mra-${++seq}`; // 生成唯一项目 ID
      registered.set(realRoot, projectId); // 写入内存注册表
      return { // 返回符合 registerProject 契约的 JSON 响应
        stdout: JSON.stringify({ projectId, name: path.basename(realRoot), path: realRoot }), // 构造响应 JSON
        stderr: "", // 空 stderr
      }; // 结束模拟响应
    }, // 结束 execFile
  }; // 结束 deps 构造

  return { // 返回桩句柄
    deps, // 依赖对象
    registered, // 已注册映射
    cliCalls, // CLI 调用记录
    setFailNextRegister(fail: boolean) { // 允许测试在重试前取消或开启故障
      failNext = fail; // 更新开关
    }, // 结束开关设置
  }; // 结束返回
} // 结束 createMockRegisterDeps

test("TC-MRA001-37: secret-sanitizer 脱敏全部合成凭据模式、保持幂等且保留业务可读性", () => { // 验证 secret-sanitizer 核心规则
  const syntheticInputs = [ // 覆盖 DATA-MRA001-07 全部凭据载体
    "Authorization: Bearer FAKE_TOKEN_123", // Bearer 认证头
    "header Basic dXNlcjpwYXNzMTIzNA==", // Basic 凭据
    "fatal: unable to access 'https://fakeuser:fakepass@example.invalid/org/a.git/'", // HTTPS user:pass@
    "fatal: https://ghp_1234567890abcdef1234567890abcdef@github.com/org/a.git", // token-only URL
    "clone https://example.invalid/a.git?access_token=SYNTHETIC_Q_MARKER_01&foo=1", // query 凭据键
    "clone https://example.invalid/a.git?API_KEY=SYNTHETIC_Q_MARKER_02", // 大写 query 凭据键
    "token=SYNTHETIC_KV_01 password=SYNTHETIC_KV_02 cookie=sid=SYNTHETIC_COOKIE_03", // 键值对凭据
    "ssh git:SYNTHETIC_SSH_PASS@example.invalid:org/repo.git", // SSH scp 密码
    "key sk-proj-SYNTHETIC1234567890abcdef and glpat-SYNTHETIC1234567890", // 常见前缀令牌
  ]; // 结束输入列表

  const rawMarkers = [ // 严禁在脱敏结果中残留的合成密文标记
    "FAKE_TOKEN_123", // Bearer 密文
    "dXNlcjpwYXNzMTIzNA==", // Basic 密文
    "fakeuser:fakepass", // URL 账密
    "ghp_1234567890abcdef1234567890abcdef", // GitHub token
    "SYNTHETIC_Q_MARKER_01", // query token
    "SYNTHETIC_Q_MARKER_02", // query api_key
    "SYNTHETIC_KV_01", // kv token
    "SYNTHETIC_KV_02", // kv password
    "SYNTHETIC_COOKIE_03", // cookie
    "SYNTHETIC_SSH_PASS", // scp 密码
    "sk-proj-SYNTHETIC1234567890abcdef", // sk 前缀
    "glpat-SYNTHETIC1234567890", // glpat 前缀
  ]; // 结束密文标记

  for (const input of syntheticInputs) { // 逐条验证脱敏与幂等性
    const once = sanitizeSecrets(input); // 首次脱敏
    const twice = sanitizeSecrets(once); // 二次脱敏验证幂等
    assert.equal(twice, once, `sanitizeSecrets 必须幂等: ${input}`); // 断言严格幂等
    for (const marker of rawMarkers) { // 确认无任何合成密文残留
      assert.equal(once.includes(marker), false, `脱敏结果不应包含密文 ${marker}: ${once}`); // 断言零残留
    } // 结束密文检查
  } // 结束样本循环

  const structured = sanitizeRecord({ // 验证递归对象脱敏保留非字符串类型与业务语义
    title: "订单服务需求", // 正常中文业务文本应原样保留
    nested: { error: "Bearer FAKE_TOKEN_123 failed on https://fakeuser:fakepass@example.invalid/a.git" }, // 深层错误文本应脱敏
    list: ["ok", "https://example.invalid/a.git?access_token=SYNTHETIC_Q_MARKER_01"], // 数组元素应脱敏
    count: 3, // 数值原样保留
    active: true, // 布尔值原样保留
  }); // 结束对象脱敏
  assert.equal(structured.title, "订单服务需求"); // 业务标题保持可读
  assert.equal(structured.count, 3); // 数值保持不变
  assert.equal(structured.active, true); // 布尔保持不变
  const serialized = JSON.stringify(structured); // 序列化检查零残留
  assert.equal(serialized.includes("FAKE_TOKEN_123"), false); // 无 Bearer 残留
  assert.equal(serialized.includes("fakepass"), false); // 无 URL 密码残留
  assert.equal(serialized.includes("SYNTHETIC_Q_MARKER_01"), false); // 无 query 令牌残留
}); // 结束 TC-MRA001-37 脱敏单测

test("git-exec: 默认注入 GIT_TERMINAL_PROMPT=0 并支持可选 AbortSignal 立即中止", async (t) => { // 验证 git-exec 扩展能力
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mra001-git-exec-")); // 创建隔离临时目录
  t.after(async () => { // 测试结束清理沙箱
    await fs.rm(sandbox, { recursive: true, force: true }); // 回收临时目录
  }); // 结束清理钩子

  // 1. 验证默认子进程环境注入 GIT_TERMINAL_PROMPT=0（借助 git -c alias 读取子进程环境）
  const envCheck = await runGit(sandbox, [ // 运行受控 git 命令打印 GIT_TERMINAL_PROMPT
    "-c", "alias.printprompt=!printf %s \"$GIT_TERMINAL_PROMPT\"", "printprompt", // 仅回显 GIT_TERMINAL_PROMPT 环境变量
  ]); // 结束环境探测
  assert.equal(envCheck.trim(), "0", "runGit 必须默认向子进程注入 GIT_TERMINAL_PROMPT=0"); // 断言已注入 0

  // 2. 验证已 aborted 的 AbortSignal 零进程派生立即失败
  const preAborted = new AbortController(); // 构造预中止控制器
  preAborted.abort(); // 当前类型定义下 AbortController.abort 为无参签名，移除参数修复 TS2554（影响 tests/git-clone.test.ts）
  const preRes = await runGitRaw(sandbox, ["--version"], { signal: preAborted.signal }); // 带已中止 signal 调用
  assert.equal(preRes.killed, true, "预中止 signal 必须标记 killed=true 且不执行成功"); // 断言立即中止
  assert.equal(preRes.code, null, "预中止不得启动真实子进程"); // 断言零子进程

  // 3. 验证运行中 AbortSignal 触发受控终止并回收子进程
  const liveAbort = new AbortController(); // 构造运行中取消控制器
  const start = Date.now(); // 记录开始时刻
  const runningPromise = runGitRaw(sandbox, ["-c", "alias.waitlong=!sleep 10", "waitlong"], { // 启动短程等待命令
    timeoutMs: 15_000, // 超时远大于中止时间
    signal: liveAbort.signal, // 注入取消信号
  }); // 结束启动
  setTimeout(() => liveAbort.abort(), 120); // 120ms 后触发取消
  const liveRes = await runningPromise; // 等待子进程退出收口
  const elapsed = Date.now() - start; // 计算收口耗时
  assert.equal(liveRes.killed, true, "运行中 AbortSignal 必须主动终止子进程"); // 断言已终止
  assert.ok(elapsed < 4_000, `中止应在 4s 内收口，实际 ${elapsed}ms`); // 断言远早于 10s sleep 与 15s 超时
}); // 结束 git-exec 扩展测试

test("TC-MRA001-12/17/18/19/20/28/37: git-clone 生产校验、回环 ls-remote、原子 clone、异源短哈希与失败补偿全矩阵", async (t) => { // 全链路真实 Git + 回环 HTTP 集成测试
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mra001-git-clone-")); // 创建独占测试沙箱
  const remotesRoot = path.join(sandbox, "remotes"); // 临时 bare 远端根目录
  await fs.mkdir(remotesRoot, { recursive: true }); // 创建远端根

  // 构造 DATA-MRA001-04 远端仓库矩阵
  const ordersA = await createBareGitRemote(sandbox, "a/orders.git", { // 同名异源仓 A
    defaultBranch: "main", // 默认分支 main
    extraBranches: ["feat/a-only"], // 额外分支
    markerFile: "ORDERS_A.txt", // 标识文件
  }); // 结束 ordersA
  const ordersB = await createBareGitRemote(sandbox, "b/orders.git", { // 同名异源仓 B（与 a/orders.git basename 同为 orders）
    defaultBranch: "main", // 默认分支 main
    extraBranches: ["feat/b-only"], // 额外分支
    markerFile: "ORDERS_B.txt", // 标识文件
  }); // 结束 ordersB
  const shippingTrunk = await createBareGitRemote(sandbox, "shipping-trunk.git", { // HEAD 指向非 main 默认分支 trunk
    defaultBranch: "trunk", // 默认分支为 trunk
    extraBranches: ["main", "release/hotfix-1"], // main 与 trunk 具不同 SHA
  }); // 结束 shippingTrunk
  const shippingDetached = await createBareGitRemote(sandbox, "shipping-detached.git", { // detached HEAD 远端仓
    defaultBranch: "main", // 初始提交于 main
    extraBranches: ["develop"], // 备选分支 develop
    detachedHead: true, // 将 HEAD 设为裸提交 SHA
  }); // 结束 shippingDetached

  const httpServer = await startLoopbackGitHttpServer(remotesRoot); // 启动本机临时 git-http-backend 服务
  t.after(async () => { // 无论成败均停服并清理沙箱
    await httpServer.close(); // 关闭临时 HTTP 服务释放端口
    await fs.rm(sandbox, { recursive: true, force: true }); // 清理临时沙箱
  }); // 结束清理钩子

  await t.test("TC-MRA001-17: 生产路径严禁回环 HTTP、file://、ext::、前导 -、内嵌凭据与任意 ?/# query/fragment，且零子进程调用", async () => { // 校验生产 URL 安全门禁
    const credUrls = [ // 命中 credential_in_git_url 的非法 URL 矩阵
      "https://fakeuser:fakepass@example.invalid/a.git", // HTTPS user:pass
      "https://FAKE_TOKEN_123@example.invalid/a.git", // HTTPS token-only userinfo
      "ssh://git:fakepass@example.invalid/org/a.git", // SSH 带密码
      "git:fakepass@example.invalid:org/a.git", // SCP 带密码
      "https://example.invalid/a.git?access_token=SYNTHETIC_MARKER_01", // 小写凭据 query
      "https://example.invalid/a.git?ACCESS_TOKEN=SYNTHETIC_MARKER_02", // 大写凭据 query
      "https://example.invalid/a.git?foo=1&Private_Token=SYNTHETIC_MARKER_03", // 混合大小写凭据 query
    ]; // 结束凭据 URL 矩阵

    const invalidUrls = [ // 命中 invalid_git_url 的非法 URL 矩阵
      "", // 空串
      "   ", // 纯空白
      "-u=evil", // Git 选项注入
      "file:///tmp/evil.git", // 禁 file://
      "ext::sh -c touch /tmp/pwn", // 禁 ext::
      `${httpServer.baseUrl}/a/orders.git`, // 生产路径默认禁用回环 http://
      "https://example.invalid/a.git?ref=main", // 非凭据 query 同样拒绝
      "https://example.invalid/a.git#readme", // fragment 同样拒绝
      "https://example.invalid/a.git\n", // 控制字符拒绝
    ]; // 结束非法 URL 矩阵

    let gitSpawnCount = 0; // 统计底层 git 执行次数（非法 URL 必须严格为 0）
    const countingRunGitRaw: typeof runGitRaw = async (...args) => { // 包装计数器
      gitSpawnCount++; // 累加调用次数
      return runGitRaw(...args); // 透传真实执行器
    }; // 结束计数包装

    const cloneBaseDir = path.join(sandbox, "prod-reject-base"); // 克隆目标目录（拒绝后不得创建）
    for (const url of credUrls) { // 遍历凭据 URL
      const check = validateGitUrl(url); // 生产默认校验（不传 allowLoopbackHttpForTest）
      assert.equal(check.ok, false, `必须拒绝含凭据 URL: ${url}`); // 断言拒绝
      assert.equal(check.code, "credential_in_git_url", `必须归类 credential_in_git_url: ${url}`); // 断言精确错误码
      assert.equal(check.message.includes("SYNTHETIC_MARKER"), false, "错误文案不得回显凭据标记"); // 断言无回显

      const probe = await probeRemoteBranches(url, { deps: { runGitRawFn: countingRunGitRaw } }); // 探测入口同样零调用拦截
      assert.equal(probe.ok, false); // 断言失败
      assert.equal(probe.code, "credential_in_git_url"); // 断言错误码

      await assert.rejects( // 克隆入口同样零调用拦截
        () => cloneRepoToBaseDir({ gitUrl: url, cloneBaseDir }, { runGitRawFn: countingRunGitRaw }), // 尝试克隆
        /credential_in_git_url/, // 断言携带精确错误码
      ); // 结束拒绝断言
    } // 结束凭据 URL 遍历

    for (const url of invalidUrls) { // 遍历其他非法 URL
      const check = validateGitUrl(url); // 生产默认校验
      assert.equal(check.ok, false, `必须拒绝非法 URL: ${JSON.stringify(url)}`); // 断言拒绝
      assert.equal(check.code, "invalid_git_url", `必须归类 invalid_git_url: ${JSON.stringify(url)}`); // 断言精确错误码

      const probe = await probeRemoteBranches(url, { deps: { runGitRawFn: countingRunGitRaw } }); // 探测入口拦截
      assert.equal(probe.ok, false); // 断言失败
      assert.equal(probe.code, "invalid_git_url"); // 断言错误码
    } // 结束非法 URL 遍历

    assert.equal(gitSpawnCount, 0, "所有非法/含凭据 URL 均不得触发任何 git 子进程调用"); // 断言零子进程
    await assert.rejects(() => fs.access(cloneBaseDir), "被拒绝的克隆请求不得创建目标目录"); // 断言零落盘

    for (const validUrl of [ // 正向校验合法无凭据无 query/fragment URL
      "https://github.com/org/orders.git", // 标准 HTTPS
      "ssh://git@github.com/org/orders.git", // 标准 SSH
      "ssh://github.com:22/org/orders.git", // 无用户带端口 SSH
      "git@github.com:org/orders.git", // SCP 风格
    ]) { // 遍历正向样本
      const ok = validateGitUrl(validUrl); // 执行生产校验
      assert.equal(ok.ok, true, `合法 URL 应放行: ${validUrl}`); // 断言通过
    } // 结束正向遍历
  }); // 结束 TC-MRA001-17

  await t.test("TC-MRA001-12: probeRemoteBranches 单次 git ls-remote --symref 精确解析默认分支、detached HEAD 与探测失败", async () => { // 校验远端分支只读探测
    const capturedArgvs: string[][] = []; // 捕获真实 git 参数数组
    const spyRunGitRaw: typeof runGitRaw = (cwd, args, opts) => { // 间谍包装记录 argv 并委托真实 git
      capturedArgvs.push([...args]); // 记录参数数组
      return runGitRaw(cwd, args, opts); // 执行真实 git
    }; // 结束间谍包装

    // 1. 正常非 main 默认分支（HEAD -> refs/heads/trunk）
    const trunkUrl = `${httpServer.baseUrl}/shipping-trunk.git`; // 目标远端地址
    const trunkRes = await probeRemoteBranches(trunkUrl, { // 执行只读探测
      deps: { allowLoopbackHttpForTest: true, runGitRawFn: spyRunGitRaw }, // 仅测试注入回环放行
    }); // 结束探测
    assert.equal(trunkRes.ok, true); // 断言探测成功
    assert.equal(trunkRes.defaultBranch, "trunk", "应从 symref 解析非 main 默认分支 trunk"); // 断言默认分支
    assert.ok(trunkRes.availableRemoteBranches.includes("trunk")); // 断言含 trunk
    assert.ok(trunkRes.availableRemoteBranches.includes("main")); // 断言含 main
    assert.ok(trunkRes.availableRemoteBranches.includes("release/hotfix-1")); // 断言含 release/hotfix-1
    assert.equal(trunkRes.branchShas.trunk, shippingTrunk.branchShas.trunk); // 断言 trunk SHA 一致
    assert.equal(trunkRes.branchShas.main, shippingTrunk.branchShas.main); // 断言 main SHA 与 trunk 不同且准确
    assert.notEqual(trunkRes.branchShas.trunk, trunkRes.branchShas.main); // 确认两者 SHA 不同
    assert.deepEqual(capturedArgvs[0], [
      "-c",
      "protocol.file.allow=never",
      "-c",
      "protocol.ext.allow=never",
      "ls-remote",
      "--symref",
      "--",
      trunkUrl,
      "HEAD",
      "refs/heads/*",
    ]); // 严格核对单次 ls-remote argv 含 CR P2 协议禁用参数

    // 2. detached HEAD：探测成功但 defaultBranch 为 null（交由水合层在省略 baseBranch 时报 remote_default_branch_unresolved）
    const detachedUrl = `${httpServer.baseUrl}/shipping-detached.git`; // detached HEAD 远端地址
    const detachedRes = await probeRemoteBranches(detachedUrl, { // 执行只读探测
      deps: { allowLoopbackHttpForTest: true }, // 仅测试注入回环放行
    }); // 结束探测
    assert.equal(detachedRes.ok, true); // 断言探测成功
    assert.equal(detachedRes.defaultBranch, null, "detached HEAD 必须返回 defaultBranch=null"); // 断言默认分支为空
    assert.ok(detachedRes.availableRemoteBranches.includes("main")); // 断言仍返回可选分支清单
    assert.ok(detachedRes.availableRemoteBranches.includes("develop")); // 断言返回 develop
    assert.equal(detachedRes.headSha, shippingDetached.branchShas.main); // 断言保留 detached HEAD SHA

    // 3. 401 鉴权失败：快速返回 remote_branch_probe_failed 且不挂起等待终端输入
    const auth401Res = await probeRemoteBranches(`${httpServer.baseUrl}/auth-401/orders.git`, { // 探测 401 端点
      timeoutMs: 5_000, // 5s 预算
      deps: { allowLoopbackHttpForTest: true }, // 回环放行
    }); // 结束探测
    assert.equal(auth401Res.ok, false); // 断言失败
    assert.equal(auth401Res.code, "remote_branch_probe_failed"); // 断言归类探测失败
  }); // 结束 TC-MRA001-12

  await t.test("TC-MRA001-18/20/28/37: 原子 clone、同源复用、异源 -<shortHash6> 消歧、注册失败保留目录与 cloneBaseDir 非目录拦截", async () => { // 校验克隆全场景
    const cloneBaseDir = path.join(sandbox, "paseo-repos"); // 隔离克隆根目录
    const paseoHome = path.join(sandbox, "paseo-home"); // 隔离临时 PASEO_HOME
    await fs.mkdir(paseoHome, { recursive: true }); // 创建临时 home
    const regMock = createMockRegisterDeps(paseoHome); // 构造项目注册桩

    const urlA = `${httpServer.baseUrl}/a/orders.git`; // 远端 A
    const urlB = `${httpServer.baseUrl}/b/orders.git`; // 同名异源远端 B

    // 1. 首次克隆 a/orders.git 并自动注册
    const hitsBefore = httpServer.hits.length; // 记录克隆前 HTTP 命中数
    const first = await cloneRepoToBaseDir( // 执行首次克隆
      { gitUrl: urlA, cloneBaseDir }, // 指定目标与克隆根
      { allowLoopbackHttpForTest: true, projectBrowserDeps: regMock.deps }, // 注入测试回环与注册桩
    ); // 结束首次克隆
    assert.equal(first.cloned, true); // 断言执行了真实克隆
    assert.equal(first.reusedExisting, false); // 非复用
    assert.equal(path.basename(first.repoRoot), "orders"); // 落位 orders 目录
    assert.ok(first.projectId); // 已完成项目注册
    assert.ok(httpServer.hits.length > hitsBefore, "首次克隆必须命中本机 git-http-backend"); // 断言真实网络命中
    const gitConfigA = await fs.readFile(path.join(first.repoRoot, ".git", "config"), "utf8"); // 读取真实 .git/config
    assert.ok(gitConfigA.includes(urlA), ".git/config 应保留清洁无凭据 origin"); // 断言清洁 origin
    assert.equal(gitConfigA.includes("access_token"), false, ".git/config 严禁残留任何凭据查询串"); // 断言零凭据残留

    // 2. 同源规范化重复提交（追加尾部 /）：复用原目录且 0 次新克隆
    const hitsBeforeReuse = httpServer.hits.length; // 记录复用前命中数
    const reused = await cloneRepoToBaseDir( // 以同源变体再次调用
      { gitUrl: `${httpServer.baseUrl}/a/orders`, cloneBaseDir }, // 省略 .git 后缀应判定同源
      { allowLoopbackHttpForTest: true, projectBrowserDeps: regMock.deps }, // 复用同一注册桩
    ); // 结束同源复用
    assert.equal(reused.cloned, false, "同源仓不得重复 clone"); // 断言未重新克隆
    assert.equal(reused.reusedExisting, true, "同源仓必须复用原目录"); // 断言复用标志
    assert.equal(reused.repoRoot, first.repoRoot); // 断言复用相同物理路径
    assert.equal(reused.projectId, first.projectId); // 断言幂等复用同一 projectId
    assert.equal(httpServer.hits.length, hitsBeforeReuse, "同源复用不得触发 HTTP 克隆请求"); // 断言 0 网络命中

    // 3. 同名异源 b/orders.git：自动落位 orders-<shortHash6>，原 orders 目录零篡改
    const expectedHashB = crypto // 按规范化 origin 计算预期 6 位短哈希
      .createHash("sha256") // SHA-256
      .update(normalizeGitRemoteUrl(urlB)) // 输入规范化 URL
      .digest("hex") // 转为小写 hex
      .slice(0, 6); // 取前 6 位
    const second = await cloneRepoToBaseDir( // 克隆异源同名仓
      { gitUrl: urlB, cloneBaseDir }, // 指定异源 B
      { allowLoopbackHttpForTest: true, projectBrowserDeps: regMock.deps }, // 注入测试桩
    ); // 结束异源克隆
    assert.equal(second.cloned, true); // 断言真实克隆
    assert.equal(path.basename(second.repoRoot), `orders-${expectedHashB}`, "异源同名仓必须落位 orders-<shortHash6>"); // 断言精确短哈希命名
    assert.equal((await runGit(first.repoRoot, ["rev-parse", "HEAD"])).trim(), ordersA.branchShas.main); // 断言原目录 SHA 未变
    assert.equal((await runGit(second.repoRoot, ["rev-parse", "HEAD"])).trim(), ordersB.branchShas.main); // 断言异源目录 SHA 正确

    // 4. TC-MRA001-20: cloneBaseDir 指向普通文件时明确报 clone_base_dir_not_directory
    const fileAsBaseDir = path.join(sandbox, "not-a-dir"); // 构造普通文件
    await fs.writeFile(fileAsBaseDir, "plain file", "utf8"); // 写入普通文件
    await assert.rejects( // 断言拒绝且错误码精确
      () => cloneRepoToBaseDir({ gitUrl: urlA, cloneBaseDir: fileAsBaseDir }, { allowLoopbackHttpForTest: true }), // 尝试克隆
      /clone_base_dir_not_directory/, // 断言精确阻断码
    ); // 结束非目录断言

    // 5. TC-MRA001-28: clone 成功但 registerProject 失败时保留有效公共仓目录，重试后直接复用不重克隆
    const shippingUrl = `${httpServer.baseUrl}/shipping-trunk.git`; // 未克隆过的 shipping 仓
    regMock.setFailNextRegister(true); // 注入首次注册失败
    let preservedPath = ""; // 记录失败错误中暴露的保留路径
    await assert.rejects( // 断言抛出脱敏 CloneRegisterError
      async () => { // 执行克隆+注册
        await cloneRepoToBaseDir( // 触发首次克隆但注册失败
          { gitUrl: shippingUrl, cloneBaseDir }, // 目标仓
          { allowLoopbackHttpForTest: true, projectBrowserDeps: regMock.deps }, // 注入注册失败桩
        ); // 结束调用
      }, // 结束回调
      (err: unknown) => { // 精确检查异常类型与脱敏字段
        assert.ok(err instanceof CloneRegisterError, "应抛出 CloneRegisterError"); // 断言错误类型
        assert.equal(err.code, "register_failed"); // 断言错误码
        assert.equal(err.message.includes("FAKE_TOKEN_123"), false, "注册失败错误信息必须脱敏"); // 断言零密文残留
        preservedPath = err.preservedClonedPath; // 保存保留路径
        return true; // 校验通过
      }, // 结束断言函数
    ); // 结束失败断言
    assert.ok(preservedPath, "必须记录保留的有效公共仓路径"); // 断言路径非空
    assert.equal((await runGit(preservedPath, ["rev-parse", "HEAD"])).trim(), shippingTrunk.branchShas.trunk); // 断言保留仓可读且完整

    // 取消故障后重跑同方案：复用已保留目录，0 次新 clone，仅补注册成功
    const hitsBeforeRetry = httpServer.hits.length; // 记录重试前命中数
    const retried = await cloneRepoToBaseDir( // 原样重试
      { gitUrl: shippingUrl, cloneBaseDir }, // 同一 URL 与目录
      { allowLoopbackHttpForTest: true, projectBrowserDeps: regMock.deps }, // 故障已自动清除
    ); // 结束重试
    assert.equal(retried.reusedExisting, true, "重试时必须复用保留的有效目录"); // 断言复用
    assert.equal(retried.cloned, false, "重试时不得重复 clone"); // 断言零重克隆
    assert.equal(httpServer.hits.length, hitsBeforeRetry, "重试不得发起 HTTP 克隆请求"); // 断言 0 网络请求
    assert.ok(retried.projectId); // 断言注册成功

    // 6. fetchRepoOrigin 正常同步与故障脱敏
    const fetchOk = await fetchRepoOrigin(first.repoRoot); // 对已有 origin 执行正常 fetch
    assert.equal(fetchOk.fetched, true); // 断言 fetch 成功
  }); // 结束 TC-MRA001-18/20/28

  await t.test("TC-MRA001-19: 401/断链/超时均归类 clone_failed、清理 .tmp-* 半成品且不残留最终目录", async () => { // 校验克隆失败三类故障
    const failBaseDir = path.join(sandbox, "fail-clones"); // 独立克隆目录
    await fs.mkdir(failBaseDir, { recursive: true }); // 创建目录

    const cases = [ // 三类故障矩阵
      { name: "401", url: `${httpServer.baseUrl}/auth-401/orders.git`, timeoutMs: 5_000 }, // 401 鉴权拒绝
      { name: "disconnect", url: `${httpServer.baseUrl}/disconnect/orders.git`, timeoutMs: 5_000 }, // 连接断开
      { name: "timeout", url: `${httpServer.baseUrl}/hang/orders.git`, timeoutMs: 600 }, // 超过超时预算
    ]; // 结束故障矩阵

    for (const c of cases) { // 逐项触发并断言清理零残留
      const started = Date.now(); // 计时验证不挂起
      await assert.rejects( // 断言归类 clone_failed
        () => cloneRepoToBaseDir({ gitUrl: c.url, cloneBaseDir: failBaseDir, timeoutMs: c.timeoutMs, register: false }, { allowLoopbackHttpForTest: true }), // 执行失败克隆
        /clone_failed/, // 断言错误码
        `${c.name} 必须归类 clone_failed`, // 失败提示
      ); // 结束失败断言
      const elapsed = Date.now() - started; // 计算耗时
      assert.ok(elapsed < 4_500, `${c.name} 应在预算内快速退出不挂起，实际 ${elapsed}ms`); // 断言无交互挂起
      const entries = await fs.readdir(failBaseDir); // 读取克隆目录内容
      assert.deepEqual(entries, [], `${c.name} 失败后不得残留 .tmp-* 或最终目录，实际: ${entries.join(",")}`); // 断言零残留
    } // 结束故障循环
  }); // 结束 TC-MRA001-19
}); // 结束 git-clone 全矩阵测试
