// 隔离 daemon 只回收本轮 spawn 且当前仍带有启动凭据和隔离 home 的进程。
import { execFileSync } from "node:child_process"; // 用只读进程信息复核 PID 归属
import net from "node:net"; // 以真实回环绑定检查释放结果

export function isolatedPortListenerPids(port) { // 占用端口的 PID 仅用于诊断
  try { // lsof 缺失或端口无进程时报告空列表
    const output = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }); // 有界查询 PID，不读取环境内容
    return [...new Set([...output.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1])))]; // 只保留 PID 供报告
  } catch { // lsof 非零不能生成任何可停止目标
    return []; // 清理根据 spawn 记录继续独立判定
  } // 结束端口诊断
} // 完成监听者查询

export function isOwnedDaemonListening(port, spawnedPid) { // Paseo 的前台启动器由其子进程提供回环监听
  if (!spawnedPid) return false; // 没有本轮 spawn 就没有可归属的监听
  const listeners = isolatedPortListenerPids(port); // 地址占用只用于就绪取证，绝不作为信号目标
  if (!listeners.length) return false; // 端口尚未就绪
  try { // 核对监听者是否在自己启动的进程树内
    const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 2000 }).trim().split("\n"); // 一次采样父子进程关系
    const parents = new Map(rows.map((row) => row.trim().split(/\s+/).map(Number))); // 只解析数字，不存命令或环境
    return listeners.every((pid) => { // 任一外部监听者都会阻断探活
      const seen = new Set(); // 保护异常进程树数据不形成循环
      for (let current = pid; current && !seen.has(current); current = parents.get(current)) { // 从监听进程沿父 PID 查找启动器
        if (current === spawnedPid) return true; // 证明实际监听来自本轮宿主
        seen.add(current); // 向上查询前记账
      } // 完成进程树核验
      return false; // 外部占用不可用于 readiness
    }); // 完成所有监听者检查
  } catch { // 无法读取进程树时等待后续探活或报告环境阻塞
    return false; // 缺少证据不能启动业务用例
  } // 结束归属取证
} // 完成隔离 daemon 就绪核验

export function canBindIsolatedPort(port) { // 验证回环端口可由本轮使用或确已释放
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false); // 配置异常只记阻塞，不能中断清理结算
  return new Promise((resolve) => { // 完成 bind 探针后立即关闭测试 server
    const server = net.createServer(); // 仅绑定回环，不启动真实应用服务
    server.once("error", () => resolve(false)); // 占用或权限失败都保留环境诊断
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true))); // 关闭后才报告可用
  }); // 完成端口复验
} // 结束回环探针

function daemonExited(pid) { // 仅对记录的启动 PID 检查退出
  if (!Number.isInteger(pid) || pid <= 0) return true; // 无自建进程即无进程可停止
  try { // 以只读进程状态观察退出，避免无归属时调用任何信号 API
    const state = execFileSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 2000 }).trim(); // 无需探活信号
    return state.startsWith("Z"); // 已退出的僵尸进程不需要发送停止信号
  } catch (error) { // 只有明确没有匹配 PID 才记为退出
    return error.status === 1 && !error.stdout?.trim() && !error.stderr?.trim(); // 无法采样时保留进程未核销状态
  } // 完成只读退出探测
} // 完成存活判定

export async function stopOwnedIsolatedDaemon({ pid, home, owner }) { // 主 runner 与中断恢复使用同一信号门禁
  for (const [signal, deadlineMs] of [["SIGTERM", 4000], ["SIGKILL", 1500]]) { // 优先优雅退出，并限制等待
    if (daemonExited(pid)) return { exited: true, error: null }; // 启动失败无 PID 或已退出均不发停止信号
    let command; // ps 输出仅留在内存，不写入取证文件
    try { // 每次发信号前都重新检查 PID 归属
      command = execFileSync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }); // 读取命令行与进程环境
    } catch { // 进程可能在取证过程中退出
      const exited = daemonExited(pid); // 再次确认 PID 状态
      return { exited, error: exited ? null : "无法核验隔离 daemon 进程归属" }; // 无归属证据时不发信号
    } // 完成身份采样
    const fields = command.trim().split(/\s+/); // 隔离 home 位于无空格的专属临时目录
    if (!owner || !fields.includes(`PASEO_E2E_DAEMON_OWNER=${owner}`) || !fields.includes(`PASEO_HOME=${home}`) || !command.includes(` daemon run --home ${home} `)) { // PID、启动令牌以及命令行和环境中的 home 必须全部对应
      return { exited: false, error: "隔离 daemon 进程归属不匹配，保留现场" }; // 不对未知或已重用 PID 执行停止
    } // 完成信号归属判定
    try { process.kill(pid, signal); } catch (error) { // 仅向已证实归属的目标发送当前信号
      if (error.code === "ESRCH") return { exited: true, error: null }; // 进程已退出则无需升级
      return { exited: false, error: `停止隔离 daemon 失败 (${error.code ?? "unknown"})` }; // 诊断只包含错误码
    } // 结束信号执行
    const deadline = Date.now() + deadlineMs; // 限定每次退出确认预算
    while (!daemonExited(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100)); // 等待操作系统确认当前目标退出
  } // 如需升级信号，循环会重新核对进程归属
  const exited = daemonExited(pid); // 返回操作系统的最终反馈
  return { exited, error: exited ? null : "隔离 daemon 未确认退出" }; // 清理调用方据此判断是否保留目录
} // 完成隔离退出门禁
