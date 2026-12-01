import type { ChildProcess } from "node:child_process"; // 引入子进程类型用于统一回收
import type { Server as HttpServer } from "node:http"; // 引入 HTTP Server 类型支持 closeAllConnections

// 改动原因：实现 DisposableRegistry 统一资源释放表；业务背景：确保 PluginCleanup 100% 释放 HTTP Server（含 keep-alive）、定时器与托管子进程（REQ-001/NFR-05/AC-016）；影响范围：index.server.ts、http-server.ts、M1–M4

export type Disposer = () => void | Promise<void>; // 标准同步/异步资源释放函数

export class DisposableRegistry { // LIFO 资源注册与幂等回收管理器
  private readonly disposers: Array<{ label: string; dispose: Disposer }> = []; // 待释放条目栈
  private disposed = false; // 幂等防重入标记

  register(label: string, dispose: Disposer): () => void { // 注册自定义释放回调并返回提前注销句柄
    if (this.disposed) { // 若注册表已销毁则立刻执行释放避免泄漏
      void Promise.resolve(dispose()).catch(() => undefined); // 兜底异步释放
      return () => undefined; // 返回空注销函数
    }
    const entry = { label, dispose }; // 封装标签与回调
    this.disposers.push(entry); // 压入释放栈
    return () => { // 允许调用方提前移除已完成释放的句柄
      const idx = this.disposers.indexOf(entry); // 定位条目
      if (idx >= 0) this.disposers.splice(idx, 1); // 从栈中移除
    };
  }

  trackInterval(label: string, timer: ReturnType<typeof setInterval>): () => void { // 托管周期定时器
    timer.unref?.(); // 避免测试退出被定时器挂住
    return this.register(label, () => clearInterval(timer)); // 销毁时清除定时器
  }

  trackTimeout(label: string, timer: ReturnType<typeof setTimeout>): () => void { // 托管单次定时器
    timer.unref?.(); // 避免进程退出挂起
    return this.register(label, () => clearTimeout(timer)); // 销毁时清除定时器
  }

  trackHttpServer(label: string, server: HttpServer): () => void { // 托管本地 HTTP Server，强制 closeAllConnections 防端口残留
    return this.register(label, async () => { // 异步关闭监听套接字与全部连接
      await new Promise<void>((resolve) => { // 等待底层 server.close 回调完成
        if (!server.listening) { // 若未监听直接结束
          resolve();
          return;
        }
        server.close(() => resolve()); // 停止接受新连接
        server.closeIdleConnections?.(); // 关闭全部空闲 keep-alive 连接
        server.closeAllConnections?.(); // 强断所有活跃连接确保端口瞬时释放
      });
    });
  }

  trackChildProcess(label: string, child: ChildProcess): () => void { // 托管子进程（供 M2 stdio MCP 等复用）
    return this.register(label, async () => { // 销毁时先 SIGTERM 再超时 SIGKILL
      if (child.exitCode !== null || child.killed) return; // 已退出无需处理
      child.kill("SIGTERM"); // 发送优雅终止信号
      await new Promise<void>((resolve) => { // 最多等待 1.5s 优雅退出
        const forceTimer = setTimeout(() => { // 超时后强制强杀
          if (child.exitCode === null) { // 仍存活则升级 SIGKILL
            try {
              child.kill("SIGKILL"); // 强制终止防孤儿进程
            } catch {
              // 进程已消失则忽略
            }
          }
          resolve(); // 结束等待
        }, 1500);
        forceTimer.unref?.(); // 不阻塞事件循环退出
        child.once("exit", () => { // 提前退出立即清定时器
          clearTimeout(forceTimer);
          resolve();
        });
      });
    });
  }

  get activeCount(): number { // 返回当前仍登记的活跃资源数（供测试观测）
    return this.disposers.length;
  }

  async disposeAll(): Promise<void> { // 按后进先出顺序释放全部资源（幂等且隔离单条异常）
    if (this.disposed) return; // 幂等守卫
    this.disposed = true; // 置位防重入
    const pending = this.disposers.splice(0, this.disposers.length).reverse(); // 逆序取出全部待释放项
    for (const item of pending) { // 逐项执行释放确保前项异常不阻断后续释放
      try {
        await item.dispose(); // 执行清理
      } catch {
        // 清理期异常静默吞并，确保剩余端口/子进程继续释放
      }
    }
  }
}
