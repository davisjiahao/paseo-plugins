import fs from "node:fs/promises"; // 引入异步文件系统 API 用于 realpath 校验
import path from "node:path"; // 引入路径解析与相对路径判定工具
import {
  createSandboxWritableRootGuard as createCoreSandboxWritableRootGuard,
  type WritableRootGuard,
} from "../../../server/core/atomic-fs"; // 复用核心原子写层的 realpath 防逃逸守卫实现

// 改动原因：交付 T0 共享测试底座 SandboxPathGuard 封装（04 §1.1/§2.1/§3.2）；业务背景：保证所有测试写操作被严格限制在唯一 SANDBOX_ROOT 内，并通过环境变量白名单隔绝宿主真实 HOME 与凭据；影响范围：tests/core/helpers/、M1–M5 共享复用

export type { WritableRootGuard }; // 向 M1–M5 测试套件重导出守卫签名

/**
 * 创建测试沙箱唯一可写根守卫：解析 realpath 并拦截所有越界写入、符号链接逃逸与父目录穿越（抛 SANDBOX_ESCAPE_BLOCKED）。
 */
export function createSandboxWritableRootGuard(sandboxRoot: string): WritableRootGuard { // 封装核心守卫确保签名与 04 方案一致
  return createCoreSandboxWritableRootGuard(sandboxRoot); // 直接委托经核心验证的 realpath 守卫
}

/**
 * 断言给定路径的真实路径严格位于 sandboxRoot 内，越界时抛出带 SANDBOX_ESCAPE_BLOCKED 前缀的异常。
 */
export async function assertPathInsideSandbox(sandboxRoot: string, targetPath: string): Promise<string> { // 供夹具初始化与清理阶段独立复核路径归属
  const realRoot = await fs.realpath(path.resolve(sandboxRoot)); // 解析沙箱根真实路径（兼容 /var -> /private/var）
  const resolved = await fs.realpath(path.resolve(targetPath)).catch(() => path.resolve(targetPath)); // 尽量解析目标真实路径
  const rel = path.relative(realRoot, resolved); // 计算相对路径
  if (rel.startsWith("..") || path.isAbsolute(rel)) { // 任何越界均立即阻断
    throw new Error(`SANDBOX_ESCAPE_BLOCKED: path ${targetPath} resolves outside ${realRoot}`); // 抛统一逃逸错误码
  }
  return resolved; // 返回受信任的真实绝对路径
}

export interface WhitelistedEnvInput { // 构造白名单环境变量所需沙箱目录配置
  homeDir: string; // 隔离沙箱 HOME 目录
  paseoHome: string; // 隔离沙箱 PASEO_HOME 目录
  xdgConfigHome: string; // 隔离沙箱 XDG_CONFIG_HOME 目录
  tmpDir: string; // 隔离沙箱临时目录 TMPDIR
  extra?: Record<string, string | undefined>; // 可选显式注入的受控环境变量（如 PASEO_CC_GATEWAY_TOKEN）
}

const SAFE_PASSTHROUGH_ENV_KEYS = ["PATH", "LANG", "LC_ALL", "TERM", "USER", "SHELL", "NODE_OPTIONS"] as const; // 仅透传必要基础运行环境变量，剔除宿主代理与敏感凭据

/**
 * 构造严格白名单化的隔离环境变量字典，彻底阻断对宿主 ~/.codex、~/.claude、~/.gemini、~/.paseo、~/.config/magpie 的任何访问。
 */
export function buildWhitelistedEnv(input: WhitelistedEnvInput): NodeJS.ProcessEnv { // 生成最小白名单 env 对象
  const env: NodeJS.ProcessEnv = {}; // 初始化空白环境变量字典
  for (const key of SAFE_PASSTHROUGH_ENV_KEYS) { // 仅复制允许的基础运行键
    const val = process.env[key]; // 读取当前宿主基础运行值
    if (val !== undefined) { // 仅在存在时透传
      env[key] = val; // 写入白名单字典
    }
  }
  env.HOME = path.resolve(input.homeDir); // 强制重定向 HOME 至沙箱内
  env.PASEO_HOME = path.resolve(input.paseoHome); // 强制重定向 PASEO_HOME 至沙箱内
  env.XDG_CONFIG_HOME = path.resolve(input.xdgConfigHome); // 强制重定向 XDG_CONFIG_HOME 至沙箱内
  env.TMPDIR = path.resolve(input.tmpDir); // 强制重定向 TMPDIR 至沙箱内
  env.TZ = "UTC"; // 统一测试时区为 UTC（对齐 04 §2.1）
  env.NO_PROXY = "127.0.0.1,localhost,::1"; // 确保本地回环流量绝不走外部代理
  if (input.extra) { // 合并测试显式指定的受控扩展变量
    for (const [key, value] of Object.entries(input.extra)) { // 逐项写入或删除
      if (value === undefined) { // undefined 表示显式移除该变量
        delete env[key]; // 从白名单中清除
      } else {
        env[key] = value; // 写入受控测试值
      }
    }
  }
  return env; // 返回完整隔离环境变量对象
}
