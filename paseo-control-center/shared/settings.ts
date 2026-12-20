import { defineSettings } from "@getpaseo/plugin"; // 引入 Paseo 插件设置契约构造器
import { z } from "zod"; // 引入 Zod 校验插件设置边界
import {
  DEFAULT_GATEWAY_PORT,
  DEFAULT_MAX_GATEWAY_BODY_BYTES,
  DEFAULT_SNAPSHOT_RETENTION,
  LOCALHOST_BIND_HOST,
  MAX_GATEWAY_BODY_BYTES,
  MAX_SNAPSHOT_RETENTION,
  MAX_USER_PORT,
  MIN_GATEWAY_BODY_BYTES,
  MIN_SNAPSHOT_RETENTION,
  MIN_USER_PORT,
} from "./constants"; // 引入端口、请求体门禁与快照保留范围常量

// 改动原因：冻结 CONTRACT-PCC-pcc-001 轻量 Settings 契约；业务背景：仅含 port、snapshotRetention、syncPolicy 三字段，拒绝特权/越界/小数端口与非 loopback 绑定（TC-008）；影响范围：shared/、server/、client/shell/SettingsScreen

export const SyncPolicySchema = z.enum(["manual", "auto_after_rotate"]); // 同步策略枚举（手动同步 / Token 轮换后提示同步）
export type SyncPolicy = z.infer<typeof SyncPolicySchema>; // 同步策略类型

/**
 * 端口字段强校验 Schema：仅允许 1024..65535 整数；空串/null/undefined 自动恢复默认 3460（满足 TC-008）。
 */
export const GatewayPortSchema = z.preprocess( // 预处理用户输入：空值恢复默认端口 3460，其余原样交由整数范围校验
  (raw) => { // 统一处理空值与空白字符串
    if (raw === undefined || raw === null) return DEFAULT_GATEWAY_PORT; // undefined/null 恢复默认 3460
    if (typeof raw === "string" && raw.trim() === "") return DEFAULT_GATEWAY_PORT; // 清空输入框恢复默认 3460
    if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim()); // 纯数字字符串转为整数
    return raw; // 非法字符串（如 "3460.5"、"abc"）保留给下游拒绝
  },
  z
    .number({ error: "端口必须为 1024–65535 之间的整数" }) // 拒绝 NaN 与非数字类型
    .int("端口必须为整数（禁止小数）") // 拒绝 3460.5 等非整数
    .min(MIN_USER_PORT, `端口不能小于 ${MIN_USER_PORT}`) // 拒绝 80、1023 等特权端口
    .max(MAX_USER_PORT, `端口不能大于 ${MAX_USER_PORT}`), // 拒绝 65536、70000 等越界端口
);

/**
 * 轻量插件设置 Schema（严格 .strict() 禁止注入非 loopback 地址或敏感凭据字段）。
 */
export const ControlCenterSettingsSchema = z
  .object({ // 严格仅暴露受控非敏感设置字段，新增 maxGatewayBodyBytes 可选默认 16MB 保持旧 3 字段零破坏兼容
    port: GatewayPortSchema.default(DEFAULT_GATEWAY_PORT), // 本地数据面监听端口（默认 3460）
    snapshotRetention: z // 单目标快照保留上限（默认 20）
      .number()
      .int("快照保留数必须为整数")
      .min(MIN_SNAPSHOT_RETENTION, `最少保留 ${MIN_SNAPSHOT_RETENTION} 份快照`)
      .max(MAX_SNAPSHOT_RETENTION, `最多保留 ${MAX_SNAPSHOT_RETENTION} 份快照`)
      .default(DEFAULT_SNAPSHOT_RETENTION),
    syncPolicy: SyncPolicySchema.default("manual"), // 本地 Token 轮换后的配置同步策略（默认 manual）
    maxGatewayBodyBytes: z // 网关单次请求体最大字节数（默认 16MB，合法范围 64KB..64MB）
      .number({ error: `网关最大请求体须为 ${MIN_GATEWAY_BODY_BYTES}–${MAX_GATEWAY_BODY_BYTES} 之间的整数` })
      .int("网关最大请求体必须为整数（禁止小数）")
      .min(MIN_GATEWAY_BODY_BYTES, `网关最大请求体不能小于 ${MIN_GATEWAY_BODY_BYTES} 字节 (64KB)`)
      .max(MAX_GATEWAY_BODY_BYTES, `网关最大请求体不能大于 ${MAX_GATEWAY_BODY_BYTES} 字节 (64MB)`)
      .optional()
      .default(DEFAULT_MAX_GATEWAY_BODY_BYTES),
  })
  .strict(); // 严格拒绝未知键（例如非法注入 bindHost 或敏感密钥）

export type ControlCenterSettings = z.output<typeof ControlCenterSettingsSchema>; // 导出经默认值补全后的设置类型
export const DEFAULT_CONTROL_CENTER_SETTINGS: ControlCenterSettings = ControlCenterSettingsSchema.parse({}); // 默认设置单例

/**
 * 校验绑定地址是否严格为回环 127.0.0.1（满足 TC-008 拒绝 0.0.0.0 或任意非回环地址）。
 */
export function assertLoopbackBindHost(host: string): "127.0.0.1" { // 硬编码安全守卫供 Settings 与 HTTP Server 共用
  if (host !== LOCALHOST_BIND_HOST) { // 仅允许 127.0.0.1
    throw new Error(`NON_LOOPBACK_FORBIDDEN: 仅允许绑定 ${LOCALHOST_BIND_HOST}，拒绝 ${host}`); // 明确抛错阻断非回环监听
  }
  return LOCALHOST_BIND_HOST; // 返回受信任回环地址常量
}

/**
 * 校验并解析完整设置载荷（供单元测试与设置保存前独立校验使用）。
 */
export function validateControlCenterSettings( // 返回结构化校验结果，避免异常冒泡泄漏细节
  raw: unknown,
): { ok: true; value: ControlCenterSettings } | { ok: false; message: string } {
  const parsed = ControlCenterSettingsSchema.safeParse(raw); // 执行 Zod 严格校验
  if (!parsed.success) { // 校验失败返回首条可读错误信息
    const firstIssue = parsed.error.issues[0]; // 读取首个校验问题
    return { ok: false, message: firstIssue?.message ?? "设置参数校验失败" }; // 返回结构化错误
  }
  return { ok: true, value: parsed.data }; // 校验通过返回规范化对象
}

/**
 * Paseo Host 级设置契约定义（id 遵循 `/^[a-z][a-z0-9_-]*$/`）。
 */
export const controlCenterSettings = defineSettings({ // 注册至 Paseo Host Settings 存储（CONTRACT-001）
  id: "paseo_control_center", // 合规小写下划线 ID
  scope: "host", // 宿主级作用域，与本机数据面端口一一对应
  version: 1, // Schema v1
  schema: ControlCenterSettingsSchema, // 绑定严格三字段 Schema
});
