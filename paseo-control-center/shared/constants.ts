// 改动原因：冻结 T0 共享常量；业务背景：统一默认端口、Magpie 避让端口、Meta-Tool 预算与路径标识；影响范围：全插件 shared/server/client
export const PCC_PLUGIN_ID = "paseo-control-center" as const; // 插件唯一 ID（对应 paseo-plugin.json）
export const PCC_SCREEN_ID = "paseo-control-center-main" as const; // 主控全屏 Screen ID（单侧边栏入口打开目标）
export const PCC_SETTINGS_SCREEN_ID = "paseo-control-center-settings" as const; // Settings 页路由 ID
export const PCC_SIDEBAR_ITEM_ID = "paseo-control-center-entry" as const; // 侧边栏单行入口 ID

export const DEFAULT_GATEWAY_PORT = 3460; // 默认本地数据面监听端口（避让 Magpie 3425）
export const DEFAULT_MAGPIE_PORT = 3425; // 并存外部 Magpie 默认监听端口（只读扫描与退场检测基线）
export const MIN_USER_PORT = 1024; // 允许配置的非特权端口下界（拒绝 <=1023）
export const MAX_USER_PORT = 65535; // 允许配置的 TCP 端口上界（拒绝 >=65536）
export const LOCALHOST_BIND_HOST = "127.0.0.1" as const; // 强制仅绑定回环地址（REQ-012）

export const DEFAULT_SNAPSHOT_RETENTION = 20; // 默认单目标最大快照保留数
export const MIN_SNAPSHOT_RETENTION = 1; // 快照保留数下界
export const MAX_SNAPSHOT_RETENTION = 200; // 快照保留数上界

export const MIN_GATEWAY_BODY_BYTES = 64 * 1024; // 网关请求体上限可配下界（64KB）
export const MAX_GATEWAY_BODY_BYTES = 64 * 1024 * 1024; // 网关请求体上限可配上界（64MB）
export const DEFAULT_MAX_GATEWAY_BODY_BYTES = 16 * 1024 * 1024; // 默认 LLM 网关请求体上限（16MB，照顾多模态 base64）
export const DEFAULT_MAX_MCP_BODY_BYTES = 4 * 1024 * 1024; // 默认 MCP HTTP 请求体上限（4MB）

export const TX_JOURNAL_MAX_TERMINAL_ENTRIES = 100; // tx-journal.json 保留最近 100 条终态记录（§3.1）
export const GATEWAY_TOKEN_ENV_VAR = "PASEO_CC_GATEWAY_TOKEN" as const; // 原生 CLI 优先引用的本地网关 Token 环境变量名
export const GATEWAY_TOKEN_SECRET_REF = "gateway:local_bearer" as const; // 本地网关 Bearer Token 在 SecretsVault 中的固定键

export const META_TOOL_MAX_COUNT = 5; // Meta-Tool Mode 暴露工具数量硬上限（NFR-02/AC-011）
export const META_TOOL_MAX_UTF8_BYTES = 6144; // Meta-Tool Mode tools/list UTF-8 字节预算硬上限（留足 >13KB 余量给 AGY 宿主）
export const TRANSPARENT_WARN_UTF8_BYTES = 16384; // Transparent Proxy Mode 预算提醒阈值（16KB）

export const MANAGED_TARGET_IDS = ["agy", "codex", "claude", "pi", "opencode", "hermes", "paseo"] as const; // 7 个受管目标固定顺序
export const TAKEOVER_DIMENSIONS = ["providers", "mcp"] as const; // 支持的接管维度枚举
export const TAB_IDS = ["providers", "mcp", "skills", "hooks"] as const; // 4 个固定主控 Tab ID
export const PCC_CONFIG_SECTIONS = ["providers", "mcp", "skills", "hooks", "runtime"] as const; // ConfigStore 5 个受管分区
