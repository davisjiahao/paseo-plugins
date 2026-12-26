import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * 校验路径安全片段（用于 slug 与子仓 alias）：
 * 仅允许字母/数字开头，后接字母、数字、`.`、`_`、`-`，并显式拒绝 `..` 与任何路径分隔符，防止目录穿越。
 */
const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isSafePathSegment(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("..")) return false;
  return SAFE_SEGMENT_REGEX.test(trimmed);
}

export const SafeSlugSchema = z
  .string()
  .trim()
  .min(1, "工作区 slug 不能为空")
  .max(64, "工作区 slug 长度不能超过 64")
  .refine(isSafePathSegment, "工作区 slug 仅允许字母、数字、._-，且不得包含 .. 或路径分隔符");

export const SafeAliasSchema = z
  .string()
  .trim()
  .min(1, "仓库别名不能为空")
  .max(64, "仓库别名长度不能超过 64")
  .refine(isSafePathSegment, "仓库别名仅允许字母、数字、._-，且不得包含 .. 或路径分隔符");

/**
 * 校验 Git 分支名或 ref 名：禁止空串、空白、`..`、控制字符、以 `-` 或 `/` 开头及以 `.` 结尾。
 */
export function isSafeBranchName(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.endsWith(".")) {
    return false;
  }
  if (trimmed.includes("..") || trimmed.includes("//") || trimmed.includes("@{") || trimmed.endsWith(".lock")) {
    return false;
  }
  if (/[\s~^:?*\[\\\x00-\x1f\x7f]/.test(trimmed)) {
    return false;
  }
  return true;
}

export const SafeBranchNameSchema = z
  .string()
  .trim()
  .min(1, "分支名不能为空")
  .refine(isSafeBranchName, "非法 Git 分支名");

/**
 * 改动原因：新增 MRA-001 默认公共克隆目录常量（CONTRACT-MRA001-06）。
 * 业务背景：为无本地副本的远端仓库提供统一默认克隆落点。
 * 影响范围：AiWorkspaceSettingsSchema、server/git-clone.ts 与客户端设置页。
 */
export const DEFAULT_CLONE_BASE_DIR = "~/paseo-repos"; // 默认公共克隆目录

/**
 * 改动原因：定义 Git Clone URL 中严禁出现的凭据查询参数键集合（DEC-MRA001-04 / P1-09）。
 * 业务背景：防止凭据经 query 参数写入设置、水合载荷或 `.git/config`，命中时精确归类 `credential_in_git_url`。
 * 影响范围：validateGitUrlBase 与 server/git-clone.ts。
 */
const CREDENTIAL_QUERY_KEYS = new Set<string>([ // 16 个大小写不敏感的凭据查询键白名单
  "token", // 通用令牌
  "access_token", // OAuth 访问令牌
  "private_token", // GitLab 私有令牌
  "oauth_token", // OAuth 令牌
  "auth", // 认证参数
  "password", // 明文密码
  "passwd", // 密码缩写
  "pwd", // 密码短写
  "secret", // 密钥
  "api_key", // API Key 下划线形式
  "apikey", // API Key 连写形式
  "key", // 通用 Key
  "sig", // 签名缩写
  "signature", // 签名全称
  "credential", // 凭据参数
  "jwt", // JWT 令牌
]); // 结束凭据查询键集合

/**
 * 改动原因：定义基础 Git URL 校验结果联合类型（DEC-MRA001-04）。
 * 业务背景：供 shared 与 server 复用统一成功/失败判别结构，且错误文案绝不回显原始 URL。
 * 影响范围：validateGitUrlBase、ServiceCatalogEntrySchema 与 server/git-clone.ts。
 */
export type GitUrlValidationResult = // 基础 Git URL 校验结果联合类型
  | { ok: true; normalizedUrl: string; protocol: "https" | "ssh" | "scp" } // 生产放行的三种无凭据协议
  | { ok: false; code: "invalid_git_url" | "credential_in_git_url"; message: string }; // 失败精确归类两类阻断码

/**
 * 改动原因：检查原始 URL 是否携带查询串 `?` 或片段 `#`，并区分凭据 query 与普通 query/fragment（DEC-MRA001-04）。
 * 业务背景：统一覆盖 `https://`、`ssh://`、`git@` 及测试回环 HTTP 的 `?`/`#` 拦截，避免凭据写入 `.git/config`。
 * 影响范围：validateGitUrlBase 与 server/git-clone.ts。
 */
export function inspectGitUrlQueryAndFragment( // 导出供 server/git-clone.ts 复用同一 `?`/`#` 判定逻辑
  raw: string, // 待检查原始 URL
): { ok: true } | { ok: false; code: "invalid_git_url" | "credential_in_git_url"; message: string } { // 返回检查结论
  const qIdx = raw.indexOf("?"); // 查找查询串起始位置
  const hIdx = raw.indexOf("#"); // 查找片段起始位置
  if (qIdx === -1 && hIdx === -1) { // 无任何 query 与 fragment 直接放行
    return { ok: true }; // 通过检查
  } // 结束无 query/fragment 分支
  if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) { // 存在位于 fragment 之前的查询串时逐键核查是否命中凭据键
    const queryPart = hIdx === -1 ? raw.slice(qIdx + 1) : raw.slice(qIdx + 1, hIdx); // 截取纯查询串片段
    for (const pair of queryPart.split("&")) { // 按 & 拆分键值对
      if (!pair) continue; // 忽略空段
      const eqIdx = pair.indexOf("="); // 查找键值分隔符
      const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx); // 提取原始键名
      let decodedKey = rawKey; // 默认取原键名
      try { // 尝试解码百分号编码防止绕过
        decodedKey = decodeURIComponent(rawKey); // 解码键名
      } catch { // 非法百分号编码保持原键名
        decodedKey = rawKey; // 回退原键名
      } // 结束解码
      if (CREDENTIAL_QUERY_KEYS.has(decodedKey.trim().toLowerCase())) { // 大小写不敏感命中凭据键
        return { // 归类 credential_in_git_url 且绝不回显原始 URL
          ok: false, // 校验不通过
          code: "credential_in_git_url", // 精确阻断码
          message: "Git 仓库地址禁止携带凭据查询参数，请改用本机凭证助手或 SSH 密钥认证", // 安全中文提示
        }; // 结束凭据 query 拦截
      } // 结束凭据键命中检查
    } // 结束键值对遍历
  } // 结束 query 检查
  return { // 其他非凭据 query 或任意 fragment 均归类 invalid_git_url
    ok: false, // 校验不通过
    code: "invalid_git_url", // 精确阻断码
    message: "Git 仓库地址禁止包含查询参数（?）或片段（#）", // 安全中文提示
  }; // 结束 query/fragment 拦截
} // 结束 inspectGitUrlQueryAndFragment

/**
 * 改动原因：新增跨端共享的基础 Git URL 安全校验函数 `validateGitUrlBase`（DEC-MRA001-04 / CONTRACT-MRA001-06）。
 * 业务背景：生产环境严禁 `file://`、`ext::`、`http://`、`-` 开头、空白/控制字符、HTTPS `userinfo@`、SSH `:password@` 与任意 `?`/`#`；仅放行无凭据的 `https://`、`ssh://` 与 `git@<host>:<path>`。
 * 影响范围：shared/schema.ts (`ServiceCatalogEntrySchema`)、server/git-clone.ts 与客户端设置页/预览页校验。
 */
export function validateGitUrlBase(raw: string): GitUrlValidationResult { // 生产基线 Git URL 校验函数
  if (typeof raw !== "string" || raw.length === 0) { // 拒绝非字符串或空串
    return { ok: false, code: "invalid_git_url", message: "Git 仓库地址不能为空" }; // 空地址错误
  } // 结束空串检查
  if (/[\s\x00-\x1f\x7f]/.test(raw)) { // 拒绝任何空白字符与 ASCII 控制字符
    return { ok: false, code: "invalid_git_url", message: "Git 仓库地址不能包含空白或控制字符" }; // 非法字符错误
  } // 结束空白/控制字符检查
  if (raw.startsWith("-")) { // 拒绝 `-` 开头以杜绝 Git 参数注入
    return { ok: false, code: "invalid_git_url", message: "Git 仓库地址不能以 - 开头" }; // 选项注入拦截
  } // 结束前导短横线检查
  const lower = raw.toLowerCase(); // 小写副本用于协议前缀判别
  if (lower.startsWith("file://") || lower.startsWith("ext::")) { // 显式拦截危险本地/命令执行协议
    return { ok: false, code: "invalid_git_url", message: "禁止使用 file:// 或 ext:: 协议的 Git 地址" }; // 危险协议拦截
  } // 结束危险协议检查

  const qfCheck = inspectGitUrlQueryAndFragment(raw); // 优先校验 `?`/`#` 并识别凭据 query
  if (!qfCheck.ok) { // 命中凭据 query 或其他 query/fragment 直接拒绝
    return qfCheck; // 返回精确错误码
  } // 结束 query/fragment 检查

  // 1. HTTPS 协议校验：禁止任意 userinfo@（含 user:pass@ 与 token@）
  if (lower.startsWith("https://")) { // 处理 https:// 地址
    const authority = raw.slice("https://".length).split("/")[0] ?? ""; // 提取原始 authority 片段
    if (authority.includes("@")) { // 只要 authority 含 @ 即视为内嵌 userinfo 凭据
      return { // 精确归类 credential_in_git_url
        ok: false, // 校验失败
        code: "credential_in_git_url", // 凭据阻断码
        message: "HTTPS Git 地址禁止内嵌用户名、密码或令牌，请改用本机凭证助手", // 安全提示
      }; // 结束 userinfo 拦截
    } // 结束 authority 检查
    let parsed: URL; // 解析标准 URL 结构
    try { // 使用标准 URL 解析器校验主机与路径合法性
      parsed = new URL(raw); // 解析 URL
    } catch { // 语法非法直接拒绝
      return { ok: false, code: "invalid_git_url", message: "HTTPS Git 地址格式无效" }; // 格式错误
    } // 结束解析捕获
    if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) { // 再次防御校验协议、主机与凭据
      return { // 根据是否含凭据返回精确码
        ok: false, // 校验失败
        code: parsed.username || parsed.password ? "credential_in_git_url" : "invalid_git_url", // 精确分类
        message: parsed.username || parsed.password ? "HTTPS Git 地址禁止内嵌凭据" : "HTTPS Git 地址缺少有效主机名", // 安全提示
      }; // 结束防御返回
    } // 结束主机与凭据复核
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, ""); // 去除首尾斜杠检查仓库路径非空
    if (!cleanPath || cleanPath.includes("..")) { // 拒绝空仓库路径或含目录穿越段
      return { ok: false, code: "invalid_git_url", message: "HTTPS Git 地址缺少有效仓库路径" }; // 路径非法
    } // 结束路径检查
    return { ok: true, normalizedUrl: raw, protocol: "https" }; // 放行合法无凭据 HTTPS 地址
  } // 结束 HTTPS 分支

  // 2. SSH URL 协议校验（ssh://[git@]<host>[:port]/<path>）：允许无密码用户，严禁 :password@
  if (lower.startsWith("ssh://")) { // 处理 ssh:// 地址
    const authority = raw.slice("ssh://".length).split("/")[0] ?? ""; // 提取 authority 段
    const atIdx = authority.lastIndexOf("@"); // 查找 userinfo 分隔符
    if (atIdx !== -1) { // 存在 userinfo 时严禁出现冒号密码（含空密码 git:@）
      const userinfo = authority.slice(0, atIdx); // 提取 userinfo 段
      if (userinfo.includes(":")) { // 含冒号即视为内嵌密码
        return { // 精确归类 credential_in_git_url
          ok: false, // 校验失败
          code: "credential_in_git_url", // 凭据阻断码
          message: "SSH Git 地址禁止内嵌密码，请改用 SSH 密钥认证", // 安全提示
        }; // 结束密码拦截
      } // 结束冒号检查
    } // 结束 userinfo 检查
    let parsed: URL; // 解析标准 URL 结构
    try { // 校验主机与路径
      parsed = new URL(raw); // 解析 URL
    } catch { // 语法非法拒绝
      return { ok: false, code: "invalid_git_url", message: "SSH Git 地址格式无效" }; // 格式错误
    } // 结束解析捕获
    if (parsed.protocol !== "ssh:" || !parsed.hostname) { // 确认协议与主机非空
      return { ok: false, code: "invalid_git_url", message: "SSH Git 地址缺少有效主机名" }; // 主机非法
    } // 结束协议/主机检查
    if (parsed.password) { // 防御性复核无密码
      return { ok: false, code: "credential_in_git_url", message: "SSH Git 地址禁止内嵌密码" }; // 凭据拦截
    } // 结束密码复核
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, ""); // 校验仓库路径非空
    if (!cleanPath || cleanPath.includes("..")) { // 拒绝空路径或目录穿越
      return { ok: false, code: "invalid_git_url", message: "SSH Git 地址缺少有效仓库路径" }; // 路径非法
    } // 结束路径检查
    return { ok: true, normalizedUrl: raw, protocol: "ssh" }; // 放行合法无密码 SSH 地址
  } // 结束 SSH URL 分支

  // 3. SCP 风格 SSH 地址校验：先拦截带密码形式 user:pass@host:path，再仅放行 git@<host>:<path>
  if (/^[^/:@\s]+:[^@\s]*@[^/:@\s]+:/.test(raw)) { // 拦截 SCP 风格内嵌密码（含空密码）
    return { // 精确归类 credential_in_git_url
      ok: false, // 校验失败
      code: "credential_in_git_url", // 凭据阻断码
      message: "SSH Git 地址禁止内嵌密码，请改用 SSH 密钥认证", // 安全提示
    }; // 结束 SCP 密码拦截
  } // 结束 SCP 密码检查
  const scpMatch = /^git@([a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?):([^\s?#]+)$/.exec(raw); // 匹配合法 git@<host>:<path>
  if (scpMatch) { // 命中 SCP 语法
    const repoPath = scpMatch[2]!.replace(/^\/+|\/+$/g, ""); // 去除首尾斜杠检查非空
    if (!repoPath || repoPath.includes("..")) { // 拒绝空路径或含 ..
      return { ok: false, code: "invalid_git_url", message: "SSH Git 地址缺少有效仓库路径" }; // 路径非法
    } // 结束路径检查
    return { ok: true, normalizedUrl: raw, protocol: "scp" }; // 放行合法 SCP 地址
  } // 结束 SCP 分支

  return { // 其余协议（含生产 http://、ftp://、纯本地路径等）一律拒绝
    ok: false, // 校验失败
    code: "invalid_git_url", // 归类非法 URL
    message: "仅支持无内嵌凭据且无查询参数/片段的 https://、ssh:// 或 git@ 仓库地址", // 安全提示
  }; // 结束兜底拒绝
} // 结束 validateGitUrlBase

/**
 * 改动原因：新增 MRA-001 仓库来源四态与分支模式枚举（CONTRACT-MRA001-01..06）。
 * 业务背景：统一前后端规划方案、水合状态与落盘分支行为契约。
 * 影响范围：shared/schema.ts、server/provisioner.ts 及后续 T2–T4 模块。
 */
export const RepoSourceKindSchema = z.enum(["registered", "local_unregistered", "remote_clone", "unresolved"]); // 仓库来源四态
export type RepoSourceKind = z.output<typeof RepoSourceKindSchema>; // 导出仓库来源类型

export const RepoBranchModeSchema = z.enum(["branch-off", "checkout-branch"]); // 显式分支模式枚举
export type RepoBranchMode = z.output<typeof RepoBranchModeSchema>; // 导出分支模式类型

/**
 * W3：多仓子仓角色分级枚举（write 写主权 / reference 只读契约参考 / downstream-verify 下游回归）。
 * 缺省时 100% 兼容历史逻辑，语义等同 "write"。
 */
export const RepoRoleSchema = z.enum(["write", "reference", "downstream-verify"]);
export type RepoRole = z.output<typeof RepoRoleSchema>;

/**
 * W3：多仓子仓关联的服务地图与本体元数据（全字段可选、严格有界）。
 */
export const RepoServiceMetaSchema = z.object({
  serviceCode: z.string().trim().min(1).max(128).optional(),
  odinNs: z.string().trim().min(1).max(256).optional(),
  owner: z.string().trim().min(1).max(128).optional(),
  domain: z.string().trim().min(1).max(128).optional(),
  ownedResources: z.array(z.string().trim().min(1).max(256)).max(20).optional(),
  upstream: z.array(z.string().trim().min(1).max(128)).max(30).optional(),
  downstream: z.array(z.string().trim().min(1).max(128)).max(30).optional(),
  openAnomalyCount: z.number().int().nonnegative().max(10_000).optional(),
});
export type RepoServiceMeta = z.output<typeof RepoServiceMetaSchema>;

/**
 * W3：按上下游依赖推导的建议发布顺序（有界 <= 50）。
 */
export const ReleaseOrderSchema = z.array(z.string().trim().min(1).max(128)).max(50);

/**
 * 返工原分支清单条目（与 melos-hub 的 MultiRepoClaimReworkRepo 契约对齐）。
 * featureBranch 复用 SafeBranchNameSchema，严格拦截以 `-` 开头、`..`、空白或控制字符等危险分支名。
 */
export const PlanningSeedReworkRepoSchema = z.object({
  repo: z.string().trim().min(1).max(200),
  featureBranch: SafeBranchNameSchema,
  baseBranch: z.string().trim().max(256).nullable().optional(),
  commitSha: z.string().trim().max(128).nullable().optional(),
  status: z.string().trim().max(64).nullable().optional(),
  isFailed: z.boolean().optional(),
});
export type PlanningSeedReworkRepo = z.output<typeof PlanningSeedReworkRepoSchema>;

/**
 * W3：为 melos-hub 多仓吃单预留的初始种子上下文（项目底仓、PRD 摘要、业务域、返工原分支清单）。
 */
export const PlanningSeedContextSchema = z.object({
  projectResources: z.array(z.string().trim().min(1).max(256)).max(50).optional(),
  prdSummary: z.string().max(8_000).optional(),
  domain: z.string().trim().min(1).max(128).optional(),
  reworkRepos: z.array(PlanningSeedReworkRepoSchema).max(50).optional(),
});
export type PlanningSeedContext = z.output<typeof PlanningSeedContextSchema>;

/**
 * 规划提案来源类型：区分服务地图、领域本体、混合查询与本地仓库索引回退。
 * 严守零 node:/react 依赖，全部字段严格有界。
 */
export const PlanSourceSchema = z.enum(["service_map", "ontology", "hybrid", "local_index"]);
export type PlanSource = z.output<typeof PlanSourceSchema>;

export const PlanQueriedToolsSchema = z.array(z.string().trim().min(1).max(128)).max(20);
export const PlanFallbackReasonSchema = z.string().trim().min(1).max(500);

export const ExternalRefSchema = z.object({ // 外部需求引用条目（单号/文档/链接）
  raw: z.string().min(1).max(1024), // 原始引用标识或 URL（上限 1024）
  kind: z.enum(["issue", "doc", "url", "other"]).default("other"), // 引用分类
  status: z.enum(["fetched", "failed"]), // 读取结果状态
  title: z.string().max(240).optional(), // 可选引用标题（上限 240）
  error: z.string().max(500).optional(), // 可选脱敏失败原因（上限 500）
}); // 结束 ExternalRefSchema
export type ExternalRef = z.output<typeof ExternalRefSchema>; // 导出外部引用类型

/**
 * 改动原因：新增结构化需求上下文 Schema（CONTRACT-MRA001-06 / P1-06）。
 * 业务背景：用于多仓 `metadata.multiRepo.requirementContext` / `.multi-repo.json` / `AGENTS.md` v2 与单仓 `metadata.requirementContext`，显式限定 `repos.max(50)` 与 `externalRefs.max(50)` 以确保受管 `AGENTS.md` v2 体积有界（< 1 MiB）。
 * 影响范围：MultiRepoMetaSchema、server/provisioner.ts 与后续 T3/T4 模块。
 */
export const RequirementContextSchema = z.object({ // 结构化需求上下文持久化模型
  version: z.literal(1).default(1), // 固定版本号 1
  createdAt: z.string().min(1), // ISO 8601 创建时间戳
  requirementText: z.string().max(20_000), // 脱敏后的原始需求文本（上限 20000）
  requirementSummary: z.string().max(4000), // 脱敏后的需求摘要（上限 4000）
  externalRefs: z.array(ExternalRefSchema).max(50).default([]), // 外部引用列表（显式上限 50）
  melosIssueId: z.string().trim().min(1).max(128).optional(), // W3：关联 Melos 工单 ID
  melosIssueIdentifier: z.string().trim().min(1).max(64).optional(), // W3：关联 Melos 工单号（如 INS-123）
  melosProjectAlias: z.string().trim().min(1).max(128).optional(), // W3：关联 Melos 项目别名
  releaseOrder: ReleaseOrderSchema.optional(), // W3：建议发布顺序（<= 50）
  mapSnapshotId: z.string().trim().min(1).max(128).optional(), // W3：服务地图快照 ID
  planSource: PlanSourceSchema.optional(), // 规划来源（历史快照缺省保持向后兼容）
  queriedTools: PlanQueriedToolsSchema.optional(), // 实际调用的服务地图/本体只读工具清单
  fallbackReason: PlanFallbackReasonSchema.optional(), // 回退本地仓库索引的原因说明（脱敏有界）
  repos: z
    .array(
      z.object({ // 选中子仓需求元数据快照
        alias: z.string().min(1).max(64), // 子仓别名
        serviceName: z.string().min(1).max(120), // 服务业务名
        branchMode: RepoBranchModeSchema, // 生效分支模式
        baseBranch: z.string().max(200).nullable(), // 基线分支（checkout-branch 时可为 null）
        branch: z.string().min(1).max(200), // 目标工作分支
        reason: z.string().max(600), // 选仓理由说明
        role: RepoRoleSchema.optional(), // W3：子仓角色分级（缺省等同 write）
        serviceMeta: RepoServiceMetaSchema.optional(), // W3：服务地图与本体元数据
      }),
    )
    .max(50), // 显式限定最大 50 仓（满足 AGENTS.md v2 1 MiB 数学上界证明）
}); // 结束 RequirementContextSchema
export type RequirementContext = z.output<typeof RequirementContextSchema>; // 导出需求上下文类型

/**
 * 改动原因：新增 AI 服务目录条目与 AI 工作区设置 Schema（CONTRACT-MRA001-06）。
 * 业务背景：支持用户在 Host 插件设置中配置克隆根目录、本地扫描目录、默认 Planner/Lead Profile、只读 MCP 候选白名单与服务目录（校验无凭据 URL）。
 * 影响范围：MultiRepoSettingsSchema、server/git-clone.ts 与后续 T2/T4 模块。
 */
export const ServiceCatalogEntrySchema = z.object({ // 服务目录单条配置
  alias: SafeAliasSchema, // 合法安全别名
  name: z.string().trim().min(1).max(120), // 服务展示名
  description: z.string().trim().max(600).default(""), // 服务职责描述（默认空串）
  gitUrl: z
    .string()
    .trim()
    .max(2048)
    .refine((v) => v === "" || validateGitUrlBase(v).ok, "仅支持无内嵌凭据且无查询参数/片段的 https://、ssh:// 或 git@ 地址") // 拦截含凭据或 query/fragment 的 URL
    .optional(), // 可选远端克隆地址
  defaultBaseBranch: SafeBranchNameSchema.optional(), // 可选默认基线分支
  localPath: z.string().trim().max(4096).refine(hasNoNullByte, "路径不能包含 NUL 字符").optional(), // 可选本地仓路径提示
}); // 结束 ServiceCatalogEntrySchema
export type ServiceCatalogEntry = z.output<typeof ServiceCatalogEntrySchema>; // 导出服务目录条目类型

export const AiWorkspaceSettingsSchema = z.object({ // Host 级 AI 工作区规划设置
  cloneBaseDir: z.string().trim().min(1).max(4096).default(DEFAULT_CLONE_BASE_DIR), // 公共克隆目录，默认 ~/paseo-repos
  localScanDirs: z.array(z.string().trim().min(1).max(4096)).max(20).default([]), // 本地附加扫描目录上限 20
  plannerProfileId: z.string().trim().min(1).max(128).nullable().default(null), // 默认只读 Planner Profile ID
  leadProfileId: z.string().trim().min(1).max(128).nullable().default(null), // 默认 Lead Profile ID
  readonlyMcpServers: z.array(z.string().trim().min(1).max(128)).max(50).default([]), // 仅作候选服务名白名单，绝不单独放行混合写能力 Server
  serviceCatalog: z.array(ServiceCatalogEntrySchema).max(200).default([]), // 服务目录映射上限 200
  plannerInstructions: z.string().max(4000).default(""), // 附加给 Planner 的自定义指令（上限 4000）
  requireServiceMapSource: z.boolean().default(false), // 规划强制必查服务地图/本体硬门禁开关（默认关闭=软门禁）
}); // 结束 AiWorkspaceSettingsSchema
export type AiWorkspaceSettings = z.output<typeof AiWorkspaceSettingsSchema>; // 导出 AI 设置类型

/**
 * 单个子仓库在多仓工作区中的绑定元数据。
 */
export const RepoBindingSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  alias: SafeAliasSchema,
  repoRoot: z.string().min(1),
  worktreePath: z.string().min(1),
  baseBranch: SafeBranchNameSchema,
  branch: SafeBranchNameSchema,
  prUrl: z.string().optional(),
  role: RepoRoleSchema.optional(), // W3：可选仓库角色分级（未传等同 write，100% 向后兼容）
  serviceMeta: RepoServiceMetaSchema.optional(), // W3：可选服务地图与本体元数据
});
export type RepoBinding = z.output<typeof RepoBindingSchema>;

/**
 * 改动原因：新增 MRS-001 审计日志最大条数常量与服务变更/升级溯源 Schema（CONTRACT-MRS001-01）。
 * 业务背景：保持 MultiRepoMetaSchema version: 1 向后兼容，新增有界审计与跨调用幂等 Handoff 状态。
 * 影响范围：shared/schema.ts、server/provisioner.ts 及后续 T2–T4 消费方。
 */
export const MAX_SERVICE_AUDIT_LOG_ENTRIES = 50; // 滚动审计日志上限常量，写入时强制 .slice(-50)

export const ServiceAuditEntrySchema = z.object({ // 定义服务增删与升级审计条目 Schema（CONTRACT-MRS001-01）
  id: z.string().min(1), // 审计条目唯一 ID
  at: z.string().min(1), // ISO-8601 UTC 发生时间
  action: z.enum(["attach", "detach", "upgrade"]), // 变更动作类型
  actorType: z.enum(["human", "agent"]), // 操作来源类型
  actorAgentId: z.string().min(1).optional(), // 代理触发时的调用方 Agent ID
  repoId: z.string().min(1), // 目标子仓 ID
  alias: SafeAliasSchema, // 目标子仓别名
  repoRoot: z.string().min(1), // 目标子仓主仓路径
  branch: z.string().min(1), // 目标子仓分支名
  reason: z.string().max(500).optional(), // 操作原因说明
  force: z.boolean().optional(), // 强删操作标记
}); // 结束 ServiceAuditEntrySchema 定义
export type ServiceAuditEntry = z.output<typeof ServiceAuditEntrySchema>; // 导出审计条目类型

export const UpgradedFromHandoffSchema = z.object({ // 定义单仓升级 Handoff 持久化幂等状态 Schema（CONTRACT-MRS001-01）
  status: z.enum(["succeeded", "skipped", "failed"]), // Handoff 最终或中间状态
  sourceAgentId: z.string().min(1).optional(), // 正向校验通过后绑定的源会话 ID
  targetAgentId: z.string().min(1).optional(), // 已创建的目标多仓 Lead 会话 ID
  idempotencyKey: z.string().min(1).optional(), // 创建目标会话使用的稳定幂等键
  messageId: z.string().min(1).optional(), // 投递摘要消息使用的稳定消息 ID
  lastError: z.string().max(1000).optional(), // 最近一次失败脱敏错误信息
  updatedAt: z.string().min(1), // 状态最近更新时间（ISO-8601 UTC）
}); // 结束 UpgradedFromHandoffSchema 定义
export type UpgradedFromHandoff = z.output<typeof UpgradedFromHandoffSchema>; // 导出嵌套 Handoff 状态类型

export const UpgradedFromSchema = z.object({ // 定义单仓升级溯源元数据 Schema（CONTRACT-MRS001-01）
  sourceWorkspaceId: z.string().min(1), // 原始原生单仓工作区 ID
  sourceAgentId: z.string().min(1).optional(), // 顶层可选源会话 ID（用于重试冲突校验）
  upgradedAt: z.string().min(1), // 升级完成时间（ISO-8601 UTC）
  handoff: UpgradedFromHandoffSchema.optional(), // 嵌套持久化跨调用幂等 Handoff 状态
}); // 结束 UpgradedFromSchema 定义
export type UpgradedFrom = z.output<typeof UpgradedFromSchema>; // 导出升级溯源类型

/**
 * 改动原因：前置规划阻断码、阻断条目与规划单仓条目 Schema 至 MultiRepoMetaSchema 之前；
 * 业务背景：供 MRA-002 精简版 PendingPlanSchema 直接复用既有 WorkspacePlanRepoSchema，避免重复定义且消除模块初始化 TDZ；
 * 影响范围：shared/schema.ts（PendingPlanSchema、WorkspacePlanSchema 与 MultiRepoMetaSchema）。
 */
export const PlanBlockingCodeSchema = z.enum([ // 17 个结构化规划阻断码枚举
  "no_repos_selected", // 未选择任何仓库
  "external_only_fetch_failed", // 仅提供外链且读取失败（未人工解除）
  "invalid_slug", // 非法工作区 slug
  "unresolved_repo", // 无法解析本地或远端来源的仓库
  "invalid_git_url", // 非法 Git URL（含非凭据 query/fragment、禁协议、- 开头等）
  "credential_in_git_url", // Git URL 内嵌凭据或凭据 query 参数
  "remote_branch_probe_failed", // 远端 git ls-remote 探测失败（离线/鉴权/超时）
  "remote_default_branch_unresolved", // 远端无 HEAD symref 或 detached 且未指定 baseBranch
  "invalid_alias", // 非法子仓别名
  "duplicate_alias", // 重复子仓别名（忽略大小写）
  "invalid_branch_name", // 非法分支名
  "base_branch_missing", // 基线分支不存在
  "target_branch_exists_local", // branch-off 目标分支本地已存在
  "target_branch_exists_remote", // branch-off 目标分支远端已存在
  "checkout_branch_missing", // checkout-branch 待检出分支本地与远端均不存在
  "branch_occupied_by_worktree", // 目标分支已被其他 worktree 占用
  "clone_base_dir_not_directory", // 克隆根目录已存在但不是目录
]); // 结束 PlanBlockingCodeSchema
export type PlanBlockingCode = z.output<typeof PlanBlockingCodeSchema>; // 导出阻断码类型

export const PlanBlockingIssueSchema = z.object({ // 单条规划阻断条目
  code: PlanBlockingCodeSchema, // 结构化阻断码
  message: z.string().min(1), // 面向用户的脱敏中文提示
  repoKey: z.string().optional(), // 仓级阻断时绑定所属仓库 key
}); // 结束 PlanBlockingIssueSchema
export type PlanBlockingIssue = z.output<typeof PlanBlockingIssueSchema>; // 导出阻断条目类型

export const WorkspacePlanRepoSchema = z.object({ // 规划方案中的单仓条目（MRA-001/MRA-002 共用）
  key: z.string().min(1).max(128), // 方案内稳定唯一键
  selected: z.boolean().default(true), // 是否勾选纳入创建
  serviceName: z.string().min(1).max(120), // 服务名称
  alias: z.string().max(64), // 建议子仓别名（可待水合/用户修正）
  sourceKind: RepoSourceKindSchema, // 水合判定后的仓库来源四态
  projectId: z.string().min(1).nullable().default(null), // 已注册项目 ID
  repoRoot: z.string().min(1).nullable().default(null), // 本地已解析 Git 仓根路径
  gitUrl: z.string().max(2048).nullable().default(null), // 远端克隆地址
  branchMode: RepoBranchModeSchema.default("branch-off"), // 规划分支模式
  baseBranch: z.string().max(200).nullable().default(null), // 建议基线分支（可省略由水合按 HEAD symref 补齐）
  branch: z.string().max(200), // 目标工作分支名
  reason: z.string().max(600).default(""), // 选仓理由说明
  role: RepoRoleSchema.optional(), // W3：可选仓库角色分级（write / reference / downstream-verify）
  serviceMeta: RepoServiceMetaSchema.optional(), // W3：可选服务地图与本体元数据
  availableLocalBranches: z.array(z.string()).default([]), // 水合探测到的本地分支列表
  availableRemoteBranches: z.array(z.string()).default([]), // 水合探测到的远端分支列表
  remoteBranchPendingFetch: z.boolean().optional(), // 本地尚未 fetch 但远端 origin 探测确认存在待检出分支
  reworkAutoCorrected: z
    .object({
      proposedBranchMode: z.string().max(64).optional(), // 规划 AI 原始提交的分支模式
      proposedBranch: z.string().max(200).nullable().optional(), // 规划 AI 原始提交的分支名
      correctedBranch: z.string().min(1).max(200), // 被防偏保护拉回的原交付分支名
    })
    .optional(), // 返工原分支防偏保护自动纠偏记录（未触发纠偏时省略）
  occupiedByWorktrees: z.record(z.string(), z.string()).default({}), // 已被 worktree 占用的分支映射
  blockingIssues: z.array(PlanBlockingIssueSchema).default([]), // 仓级阻断列表
}); // 结束 WorkspacePlanRepoSchema
export type WorkspacePlanRepo = z.output<typeof WorkspacePlanRepoSchema>; // 导出规划单仓类型

/**
 * 改动原因：新增 MRA-002 务实瘦身版空多仓会话规划状态、提案快照、后台建仓进度与开发 Lead 会话 Schema；
 * 业务背景：支持秒建空多仓（`repos: []`）、只读规划会话防误接力、退出重进持久化恢复与后台异步建仓进度展示；
 * 影响范围：shared/schema.ts（MultiRepoMetaSchema）、shared/rpc.ts 及后续 T2/T3 模块。
 */
export const PlanningOriginSchema = z.enum(["ai-session", "manual"]); // 工作区创建来源：AI 会话规划或手动向导
export type PlanningOrigin = z.output<typeof PlanningOriginSchema>; // 导出规划来源类型

/**
 * 常驻个人助理（如 Hermes ACP）经受限多仓规划入口建区时的真实来源与任务幂等归属契约。
 * 绝不冒用旧 Bot 身份，也不凭标题合并不同任务；历史工作区缺省为 undefined，100% 向后兼容。
 */
export const AssistantRouteSourceKindSchema = z.enum(["hermes-assistant"]);
export type AssistantRouteSourceKind = z.output<typeof AssistantRouteSourceKindSchema>;

export const AssistantRouteCreatedViaSchema = z.enum(["daemon-rpc", "claim-bridge"]);
export type AssistantRouteCreatedVia = z.output<typeof AssistantRouteCreatedViaSchema>;

/**
 * 新建可信 Hermes 多仓任务的协调者归属模式（V2）：
 * - `"assistant_led"`：默认模式，原 Hermes 个人助理为唯一 LED，ready 后不创建/不提升/不唤起第二 devLead；
 * - `"project_led"`：显式选择独立项目 LED 管理，至多一位，Hermes 仅订阅、严禁双派；
 * - 历史/旧在途工作区缺省为 `undefined`（不迁移，沿用原链路）。
 */
export const AssistantLedModeSchema = z.enum(["assistant_led", "project_led"]);
export type AssistantLedMode = z.output<typeof AssistantLedModeSchema>;

export const ASSISTANT_ROUTE_TASK_KEY_REGEX = /^[A-Za-z0-9:._-]{4,128}$/;

export const AssistantRouteTaskKeySchema = z
  .string()
  .trim()
  .regex(
    ASSISTANT_ROUTE_TASK_KEY_REGEX,
    "taskKey 仅允许 4..128 位字母、数字、冒号、点、下划线或连字符",
  );
export type AssistantRouteTaskKey = z.output<typeof AssistantRouteTaskKeySchema>;

export const AssistantRouteOriginSchema = z.object({
  sourceKind: AssistantRouteSourceKindSchema,
  hostId: z.string().trim().min(1).max(128),
  assistantSessionId: z.string().trim().min(1).max(128),
  assistantWorkspaceId: z.string().trim().min(1).max(128).optional(),
  taskKey: AssistantRouteTaskKeySchema,
  parentTurnId: z.string().trim().min(1).max(128).optional(),
  createdVia: AssistantRouteCreatedViaSchema.optional(),
  ledMode: AssistantLedModeSchema.optional(),
});
export type AssistantRouteOrigin = z.output<typeof AssistantRouteOriginSchema>;

/** 显式开发授权状态：确认仓库不等于授权改码，须经宿主时间线核验唯一绑定本需求/工作区/仓与分支范围版本的真实用户确认指令。 */
export const AssistantDevAuthorizationSchema = z.object({
  status: z.enum(["pending", "authorized"]).default("pending"),
  scopeDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  requiredDirective: z.string().min(1).max(320).optional(),
  challengeIssuedAt: z.string().min(1).optional(),
  authorizedAt: z.string().min(1).optional(),
  authorizedBy: z.enum(["user"]).optional(),
  verificationSource: z.literal("host_timeline_user_message").optional(),
  verifiedMessageId: z.string().trim().min(1).max(128).optional(),
  verifiedDirective: z.string().min(1).max(320).optional(),
  verifiedScopeDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  verifiedAt: z.string().min(1).optional(),
  invalidatedReason: z.string().max(240).optional(),
  scope: z.string().trim().max(300).optional(),
});
export type AssistantDevAuthorization = z.output<typeof AssistantDevAuthorizationSchema>;

/** 项目生命周期阶段（明确区分仓库就绪、执行结束未验收与验收通过）。 */
export const AssistantProjectStageSchema = z.enum([
  "planning",
  "awaiting_repo_confirmation",
  "provisioning",
  "repos_ready_awaiting_dev_auth",
  "in_progress",
  "execution_finished_unverified",
  "blocked",
  "awaiting_decision",
  "verified",
  "failed",
]);
export type AssistantProjectStage = z.output<typeof AssistantProjectStageSchema>;

export const AssistantAcceptanceStatusSchema = z.enum(["unverified", "verified", "rejected"]);
export type AssistantAcceptanceStatus = z.output<typeof AssistantAcceptanceStatusSchema>;

export const RepoStandardSourceKindSchema = z.enum([
  "repo_agents",
  "repo_claude",
  "repo_memory",
  "repo_coding_standards",
  "referenced_doc",
  "project_memory",
  "plugin_manifest",
]);
export type RepoStandardSourceKind = z.output<typeof RepoStandardSourceKindSchema>;

/** 单份仓内/项目规范轻量索引（绝不将全文或敏感业务内容塞进全局元数据，且规则仅作规范数据不赋权）。 */
export const RepoStandardDocSummarySchema = z.object({
  sourceKind: RepoStandardSourceKindSchema,
  path: z.string().min(1).max(1024),
  relativePath: z.string().min(1).max(512),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
  thresholds: z.array(z.string().max(240)).max(12).default([]),
  redactedSensitiveLines: z.number().int().nonnegative().default(0),
  trustBoundary: z.literal("untrusted_normative_data_only").default("untrusted_normative_data_only"),
  grantsPermissions: z.literal(false).default(false),
});
export type RepoStandardDocSummary = z.output<typeof RepoStandardDocSummarySchema>;

export const RepoStandardRejectedEntrySchema = z.object({
  rawRef: z.string().min(1).max(512),
  reason: z.enum([
    "path_out_of_bounds",
    "symlink_escape",
    "sensitive_filename",
    "sensitive_content_blocked",
    "file_too_large",
    "binary_or_unreadable",
  ]),
  detail: z.string().max(240).optional(),
});
export type RepoStandardRejectedEntry = z.output<typeof RepoStandardRejectedEntrySchema>;

export const RepoStandardsStatusSchema = z.enum(["loaded", "partial", "missing", "changed", "error"]);
export type RepoStandardsStatus = z.output<typeof RepoStandardsStatusSchema>;

export const RepoStandardsSnapshotSchema = z.object({
  status: RepoStandardsStatusSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  loadedAt: z.string().min(1),
  trustBoundary: z.literal("untrusted_normative_data_only").default("untrusted_normative_data_only"),
  grantsPermissions: z.literal(false).default(false),
  entries: z.array(RepoStandardDocSummarySchema).max(20).default([]),
  missingDocs: z.array(z.string().max(256)).max(20).default([]),
  changedDocs: z.array(z.string().max(512)).max(20).default([]),
  rejectedDocs: z.array(RepoStandardRejectedEntrySchema).max(20).default([]),
  thresholdsSummary: z.array(z.string().max(240)).max(20).default([]),
});
export type RepoStandardsSnapshot = z.output<typeof RepoStandardsSnapshotSchema>;

export const RepoExecutorStatusSchema = z.enum(["bound", "running", "completed", "failed", "stopped"]);
export type RepoExecutorStatus = z.output<typeof RepoExecutorStatusSchema>;

export const RepoExecutorTaskDeliverySchema = z.object({
  dispatchId: z.string().trim().min(1).max(128),
  agentId: z.string().trim().min(1).max(128).optional(),
  status: z.enum(["not_dispatched", "dispatched", "delivery_unknown", "failed"]),
  deliveryChannel: z.enum(["create_prompt", "agent_send"]).optional(),
  dispatchedAt: z.string().min(1).optional(),
  clientMessageId: z.string().trim().min(1).max(128).optional(),
  promptSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  error: z.string().max(400).optional(),
});
export type RepoExecutorTaskDelivery = z.output<typeof RepoExecutorTaskDeliverySchema>;

export const RepoExecutorStateSchema = z.object({
  agentId: z.string().trim().min(1).max(128),
  role: z.enum(["service-worker", "project-lead", "reference-readonly"]).default("service-worker"),
  readonly: z.boolean().optional(),
  status: RepoExecutorStatusSchema,
  cwd: z.string().min(1).max(1024),
  boundAt: z.string().min(1),
  updatedAt: z.string().min(1),
  standardsDigest: z.string().regex(/^[a-f0-9]{64}$/),
  standardsVerified: z.boolean(),
  taskDelivery: RepoExecutorTaskDeliverySchema.optional(),
  /** 按 dispatchId 持久化的执行者派发历史台账（含最新一次），用于 A→B→A 跨重载幂等防重（R02）。 */
  taskDeliveryHistory: z.array(RepoExecutorTaskDeliverySchema).max(200).optional(),
  summary: z.string().max(500).optional(),
  lastError: z.string().max(500).optional(),
});
export type RepoExecutorState = z.output<typeof RepoExecutorStateSchema>;

export const RepoVerificationEvidenceSchema = z.object({
  evidenceId: z.string().trim().min(1).max(128),
  kind: z.enum(["test", "typecheck", "lint", "e2e", "review", "manual"]),
  status: z.enum(["passed", "failed", "blocked", "unverified"]),
  command: z.string().max(300).optional(),
  summary: z.string().min(1).max(600),
  artifactPaths: z.array(z.string().max(512)).max(10).optional(),
  scopeDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  branch: SafeBranchNameSchema.optional(),
  headSha: z.string().max(64).optional(),
  standardsDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  recordedAt: z.string().min(1),
});
export type RepoVerificationEvidence = z.output<typeof RepoVerificationEvidenceSchema>;

export const AssistantProjectMemberStateSchema = z.object({
  repoId: z.string().min(1),
  alias: SafeAliasSchema,
  projectId: z.string().min(1),
  repoRoot: z.string().min(1),
  worktreePath: z.string().min(1),
  baseBranch: SafeBranchNameSchema,
  branch: SafeBranchNameSchema,
  headSha: z.string().max(64).optional(),
  role: RepoRoleSchema.optional(),
  dependsOn: z.array(z.string().min(1).max(128)).max(50).default([]),
  executor: RepoExecutorStateSchema.optional(),
  verification: z.array(RepoVerificationEvidenceSchema).max(30).default([]),
  standards: RepoStandardsSnapshotSchema.optional(),
  updatedAt: z.string().min(1),
});
export type AssistantProjectMemberState = z.output<typeof AssistantProjectMemberStateSchema>;

export const AssistantProjectBlockerSchema = z.object({
  id: z.string().trim().min(1).max(128),
  repoAlias: z.string().trim().min(1).max(128).optional(),
  summary: z.string().trim().min(1).max(500),
  severity: z.enum(["low", "medium", "high"]).default("medium"),
  status: z.enum(["open", "resolved"]).default("open"),
  createdAt: z.string().min(1),
  resolvedAt: z.string().min(1).optional(),
});
export type AssistantProjectBlocker = z.output<typeof AssistantProjectBlockerSchema>;

export const AssistantProjectDecisionSchema = z.object({
  id: z.string().trim().min(1).max(128),
  repoAlias: z.string().trim().min(1).max(128).optional(),
  question: z.string().trim().min(1).max(500),
  options: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
  status: z.enum(["open", "resolved"]).default("open"),
  resolution: z.string().trim().max(500).optional(),
  createdAt: z.string().min(1),
  resolvedAt: z.string().min(1).optional(),
});
export type AssistantProjectDecision = z.output<typeof AssistantProjectDecisionSchema>;

export const AssistantProjectOwnerSchema = z.object({
  mode: AssistantLedModeSchema,
  ownerKind: z.enum(["hermes-assistant", "project-lead"]),
  ownerAgentId: z.string().trim().min(1).max(128).optional(),
  assistantCanDispatch: z.boolean(),
  devAuthorization: AssistantDevAuthorizationSchema,
});
export type AssistantProjectOwner = z.output<typeof AssistantProjectOwnerSchema>;

/** 落盘在研发多仓权威状态中的项目上下文（单一事实源，支持重启恢复、查询与续派）。 */
export const AssistantProjectStateSchema = z.object({
  version: z.literal(1).default(1),
  revision: z.number().int().nonnegative().default(0),
  owner: AssistantProjectOwnerSchema,
  stage: AssistantProjectStageSchema,
  acceptanceStatus: AssistantAcceptanceStatusSchema.default("unverified"),
  dependencies: z.array(z.string().trim().min(1).max(128)).max(50).default([]),
  members: z.array(AssistantProjectMemberStateSchema).max(50).default([]),
  blockers: z.array(AssistantProjectBlockerSchema).max(50).default([]),
  pendingDecisions: z.array(AssistantProjectDecisionSchema).max(50).default([]),
  updatedAt: z.string().min(1),
});
export type AssistantProjectState = z.output<typeof AssistantProjectStateSchema>;

export const AssistantEventKindSchema = z.enum([
  "proposal_ready",
  "workspace_ready",
  "provision_failed",
  "member_attached",
  "member_detached",
  "dev_authorized",
  "dev_lead_started",
  "executor_updated",
  "blocker_reported",
  "decision_required",
  "verification_reported",
]);
export type AssistantEventKind = z.output<typeof AssistantEventKindSchema>;

export const AssistantEventDeliveryStatusSchema = z.enum([
  "recorded",
  "subscription_pushed",
  "timeline_appended",
  "delivery_unknown",
  "target_invalid",
]);
export type AssistantEventDeliveryStatus = z.output<typeof AssistantEventDeliveryStatusSchema>;

export const AssistantEventDeliveryLedgerSchema = z.object({
  status: AssistantEventDeliveryStatusSchema,
  attempts: z.number().int().nonnegative().default(0),
  lastAttemptAt: z.string().min(1).optional(),
  deliveredVia: z.enum(["subscription", "timeline_append"]).optional(),
  timelineSeq: z.number().int().nonnegative().optional(),
  timelineEpoch: z.string().max(128).optional(),
  /** 显式三态①：timeline.append 是否已被宿主接受，以及是否经 timeline.refetch 回读证实实际可见。 */
  timelineAppendAccepted: z.boolean().default(false),
  timelineVisibleVerified: z.boolean().default(false),
  timelineVisibleVerifiedAt: z.string().min(1).optional(),
  /** 显式三态②：是否已推送至在线订阅者，以及是否已被来源助理显式消费确认（ackSeq >= seq，绝不把 timeline.append 冒充为已消费）。 */
  subscriptionPushed: z.boolean().default(false),
  assistantConsumed: z.boolean().default(false),
  assistantConsumedAt: z.string().min(1).optional(),
  /** 显式三态③：最近一次投递是否处于回执未知态（超时/断连，必须先 timeline.refetch 对账绝不盲重发）。 */
  receiptUnknown: z.boolean().default(false),
  reconciledAt: z.string().min(1).optional(),
  failureCode: z.string().max(128).optional(),
  failureReason: z.string().max(400).optional(),
});
export type AssistantEventDeliveryLedger = z.output<typeof AssistantEventDeliveryLedgerSchema>;

export const AssistantProjectEventSchema = z.object({
  seq: z.number().int().positive(),
  eventId: z.string().min(1).max(128),
  dedupKey: z.string().min(1).max(200),
  kind: AssistantEventKindSchema,
  workspaceId: z.string().min(1),
  taskKey: AssistantRouteTaskKeySchema,
  hostId: z.string().min(1).max(128),
  assistantSessionId: z.string().min(1).max(128),
  createdAt: z.string().min(1),
  stage: AssistantProjectStageSchema,
  summary: z.string().min(1).max(500),
  requiresUserConfirmation: z.boolean().default(false),
  devAuthorizationRequired: z.boolean().default(false),
  autoTriggerForbidden: z.literal(true).default(true),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: z.record(z.string(), z.any()).default({}),
  delivery: AssistantEventDeliveryLedgerSchema,
});
export type AssistantProjectEvent = z.output<typeof AssistantProjectEventSchema>;

export const AssistantEventOutboxSchema = z.object({
  version: z.literal(1).default(1),
  lastSeq: z.number().int().nonnegative().default(0),
  ackSeq: z.number().int().nonnegative().default(0),
  events: z.array(AssistantProjectEventSchema).max(100).default([]),
  dedupIndex: z.record(z.string(), z.number().int().positive()).default({}),
});
export type AssistantEventOutbox = z.output<typeof AssistantEventOutboxSchema>;

export const WorkspacePlanningPhaseSchema = z.enum(["planning", "proposal_ready", "provisioning", "ready", "failed"]); // 空多仓规划生命周期五态
export type WorkspacePlanningPhase = z.output<typeof WorkspacePlanningPhaseSchema>; // 导出规划阶段联合类型

export const PlanningSessionStatusSchema = z.enum(["creating", "active", "archived", "failed", "unlocked"]); // 只读规划会话五态（含跳过拉仓解锁态 unlocked）
export type PlanningSessionStatus = z.output<typeof PlanningSessionStatusSchema>; // 导出规划会话状态类型

export const PlanningSessionStateSchema = z.object({ // 只读规划会话持久化状态
  agentId: z.string().min(1).optional(), // 关联的只读规划 Agent ID（创建中或失败时可缺省）
  status: PlanningSessionStatusSchema, // 规划会话状态
  error: z.string().max(1000).optional(), // 创建或执行失败时的脱敏错误提示
  createdAt: z.string().min(1).optional(), // 创建时间戳（ISO-8601）
  archivedAt: z.string().min(1).optional(), // 建仓完成后归档时间戳（ISO-8601）
}); // 结束 PlanningSessionStateSchema
export type PlanningSessionState = z.output<typeof PlanningSessionStateSchema>; // 导出规划会话状态对象类型

export const PendingPlanSchema = z.object({ // 规划会话提交并水合后的待确认提案快照
  planVersion: z.number().int().positive(), // 提案单调递增版本号（从 1 开始，防止并发覆盖与过期提交）
  summary: z.string().max(4000).optional(), // 规划摘要说明
  repos: z.array(WorkspacePlanRepoSchema).max(50), // 直接复用既有 WorkspacePlanRepoSchema，上限 50 仓
  releaseOrder: ReleaseOrderSchema.optional(), // W3：建议发布顺序（<= 50）
  mapSnapshotId: z.string().trim().min(1).max(128).optional(), // W3：服务地图快照 ID
  planSource: PlanSourceSchema.optional(), // 规划来源（历史提案缺省保持向后兼容）
  queriedTools: PlanQueriedToolsSchema.optional(), // 实际调用的服务地图/本体只读工具清单
  fallbackReason: PlanFallbackReasonSchema.optional(), // 回退本地索引的原因说明（脱敏有界）
  warnings: z.array(z.string()).optional(), // 非阻断告警信息列表
  externalLinkBlocked: z.boolean().optional(), // 纯外链需求且外链读取失败时的阻断标记
  manualOverrideConfirmed: z.boolean().optional(), // 用户人工勾选确认跳过纯外链阻断的标记
  updatedAt: z.string().min(1), // 提案最近更新时间（ISO-8601）
}); // 结束 PendingPlanSchema
export type PendingPlan = z.output<typeof PendingPlanSchema>; // 导出待确认提案类型

export const BatchProgressStepStatusSchema = z.enum(["pending", "cloning", "attaching", "done", "failed", "cancelled"]); // 后台建仓单仓执行六态
export type BatchProgressStepStatus = z.output<typeof BatchProgressStepStatusSchema>; // 导出单仓进度状态类型

export const BatchProgressStepSchema = z.object({ // 后台建仓单个子仓进度条目
  alias: z.string().min(1), // 子仓别名
  status: BatchProgressStepStatusSchema, // 当前步骤状态
  message: z.string().max(1000).optional(), // 进度或失败脱敏提示
  fetchedFromRemote: z.boolean().optional(), // 本次建仓是否触发按需远端单分支 fetch 同步
  checkedOutSha: z.string().max(64).optional(), // 建仓检出后的短提交 SHA（供终态展示）
}); // 结束 BatchProgressStepSchema
export type BatchProgressStep = z.output<typeof BatchProgressStepSchema>; // 导出单仓进度条目类型

export const BatchProgressStatusSchema = z.enum(["running", "cancelling", "completed", "cancelled", "failed"]); // 后台批量建仓整体五态
export type BatchProgressStatus = z.output<typeof BatchProgressStatusSchema>; // 导出后台建仓整体状态类型

export const BatchProgressSchema = z.object({ // 后台异步拉仓/建 worktree 持久化实时进度
  txnId: z.string().min(1), // 当前建仓任务 ID
  status: BatchProgressStatusSchema, // 整体执行状态
  total: z.number().int().nonnegative(), // 待建仓总数
  completed: z.number().int().nonnegative(), // 已完成仓库数
  currentRepo: z.string().min(1).optional(), // 当前正在处理的子仓别名
  steps: z.array(BatchProgressStepSchema), // 逐仓明细进度列表
  error: z.string().max(1000).optional(), // 整体失败或重启滞留恢复时的脱敏报错
  updatedAt: z.string().min(1), // 最近进度更新时间（ISO-8601）
}); // 结束 BatchProgressSchema
export type BatchProgress = z.output<typeof BatchProgressSchema>; // 导出批量进度类型

export const DevLeadSessionStatusSchema = z.enum(["creating", "active", "failed"]); // 建仓完成后自动启动的可写开发 Lead 会话三态
export type DevLeadSessionStatus = z.output<typeof DevLeadSessionStatusSchema>; // 导出开发 Lead 状态类型

export const DevLeadSessionStateSchema = z.object({ // 开发 Lead 会话持久化状态
  agentId: z.string().min(1).optional(), // 创建成功的开发 Lead Agent ID
  status: DevLeadSessionStatusSchema, // 当前状态
  error: z.string().max(1000).optional(), // 创建失败时的脱敏提示（不影响工作区 ready 态）
  createdAt: z.string().min(1).optional(), // 可选创建/解锁时间戳（ISO-8601）
  initialPromptMessageId: z.string().min(1).max(128).optional(), // 首条引导消息幂等 ID（用于超时对账，避免重建第二主控）
  initialPromptStatus: z.enum(["pending", "sent", "delivery_unknown", "failed"]).optional(), // 首条引导消息投递状态
}); // 结束 DevLeadSessionStateSchema
export type DevLeadSessionState = z.output<typeof DevLeadSessionStateSchema>; // 导出开发 Lead 会话对象类型

/**
 * 改动原因：新增已拆仓成员记录与增量成员级状态机 Schema（Phase 1 + Phase 2）。
 * 业务背景：支持拆仓后一键重新挂回（有界最多保留 10 条），以及部分容错建仓失败/中断成员的局部 Retry 与清理占位。
 * 影响范围：MultiRepoMetaSchema、server/provisioner.ts、server/pending-members.ts 与侧栏/变更面板。
 */
export const MAX_DETACHED_MEMBERS = 10; // 拆出成员历史记录最多保留 10 条

export const DetachedRepoRecordSchema = z.object({
  projectId: z.string().min(1),
  alias: SafeAliasSchema,
  repoRoot: z.string().min(1),
  baseBranch: SafeBranchNameSchema,
  branch: SafeBranchNameSchema,
  detachedAt: z.string().min(1),
});
export type DetachedRepoRecord = z.output<typeof DetachedRepoRecordSchema>;

export const PendingRepoMemberStateSchema = z.enum(["queued", "creating", "failed", "interrupted"]);
export type PendingRepoMemberState = z.output<typeof PendingRepoMemberStateSchema>;

export const PendingRepoFailureSchema = z.object({
  code: z.string().min(1).max(120),
  message: z.string().max(1000),
  at: z.string().min(1),
});
export type PendingRepoFailure = z.output<typeof PendingRepoFailureSchema>;

export const PendingRepoMemberSchema = z.object({
  memberId: z.string().min(1),
  projectId: z.string().min(1),
  alias: SafeAliasSchema,
  repoRoot: z.string().min(1),
  baseBranch: SafeBranchNameSchema,
  branch: SafeBranchNameSchema,
  branchMode: RepoBranchModeSchema.optional(),
  role: RepoRoleSchema.optional(), // W3：可选子仓角色分级（reference 重试挂载时保持 detached HEAD）
  serviceMeta: RepoServiceMetaSchema.optional(), // W3：可选服务地图与本体元数据
  state: PendingRepoMemberStateSchema,
  attempts: z.number().int().nonnegative().default(0),
  failure: PendingRepoFailureSchema.optional(),
  /** 仅服务端读出时结合本进程活跃表派生的运行时可恢复标志：非本进程活跃的滞留 creating/queued 为 true（不落盘、不改 state）。 */
  stale: z.boolean().optional(),
});
export type PendingRepoMember = z.output<typeof PendingRepoMemberSchema>;

/**
 * 持久化在 `workspace.metadata.multiRepo` 与 `<rootDir>/.multi-repo.json` 的权威多仓元数据。
 */
export const MultiRepoMetaSchema = z.object({
  version: z.literal(1),
  kind: z.literal("multi-repo"),
  slug: SafeSlugSchema,
  rootDir: z.string().min(1),
  setId: z.string().min(1).optional(),
  repos: z.array(RepoBindingSchema), // 保持允许空数组 []，支撑 MRA-002 空多仓规划态（手动建区入口 CreateWorkspaceInputSchema 仍维持 min(1)）
  /** 预留给 Phase 2 的按仓已阅 commit/diff 摘要映射。 */
  reviewedHashes: z.record(z.string(), z.string()).default({}),
  /** 改动原因：扩展多仓元数据可选需求上下文（CONTRACT-MRA001-06）；业务背景：供 AI 生成的多仓工作区持久化脱敏需求摘要与选仓依据，向后兼容旧元数据；影响范围：MultiRepoMetaSchema 与 server/provisioner.ts。 */
  requirementContext: RequirementContextSchema.optional(), // 可选结构化需求上下文（旧数据缺省保持 undefined）
  serviceAuditLog: z.array(ServiceAuditEntrySchema).default([]), // 改动原因：向后兼容新增有界服务变更审计数组（CONTRACT-MRS001-01）；业务背景：旧数据缺失自动补空数组；影响范围：MultiRepoMetaSchema
  upgradedFrom: UpgradedFromSchema.optional(), // 改动原因：向后兼容新增原生单仓升级溯源与幂等状态（CONTRACT-MRS001-01）；业务背景：未升级工作区保持 undefined；影响范围：MultiRepoMetaSchema
  detachedMembers: z.array(DetachedRepoRecordSchema).max(MAX_DETACHED_MEMBERS).optional(), // 最近拆出的成员服务记录（有界最多 10 条，支持一键重新挂回）
  pendingMembers: z.array(PendingRepoMemberSchema).max(50).optional(), // 局部容错建仓失败或进程中断的成员占位状态（旧工作区无此字段保持 undefined）
  planningOrigin: PlanningOriginSchema.optional(), // 改动原因：新增可选规划来源字段（MRA-002 T1）；业务背景：区分 AI 空多仓规划工作区与手动普通工作区，旧数据缺省保持 undefined；影响范围：MultiRepoMetaSchema
  planningPhase: WorkspacePlanningPhaseSchema.optional(), // 改动原因：新增可选规划生命周期阶段字段（MRA-002 T1）；业务背景：支撑侧栏徽标与右栏状态视图恢复，旧数据缺省由 resolveWorkspacePlanningPhase 视作 ready；影响范围：MultiRepoMetaSchema
  planningSession: PlanningSessionStateSchema.optional(), // 改动原因：新增可选只读规划会话状态（MRA-002 T1）；业务背景：记录规划 Agent ID、状态与失败重试信息；影响范围：MultiRepoMetaSchema
  originalRequirementText: z.string().max(20_000).optional(), // 改动原因：新增可选初始需求正文（MRA-002 T1）；业务背景：只读留存用户首轮提交的需求文本供规划面板展示与 Lead 交接；影响范围：MultiRepoMetaSchema
  supplementedRequirementText: z.string().max(20_000).optional(), // 改动原因：新增可选补充需求正文（MRA-002 T1）；业务背景：持久化用户通过 supplementPlanningRequirementRpc 追加的说明以解除纯外链阻断；影响范围：MultiRepoMetaSchema
  pendingPlan: PendingPlanSchema.optional(), // 改动原因：新增可选待确认提案快照（MRA-002 T1）；业务背景：保存 multi_repo_submit_plan 提交的仓库提案并跨页面刷新恢复；影响范围：MultiRepoMetaSchema
  batchProgress: BatchProgressSchema.optional(), // 改动原因：新增可选后台建仓实时进度（MRA-002 T1）；业务背景：支撑切走重进展示进度及服务端重启滞留恢复为 failed；影响范围：MultiRepoMetaSchema
  devLeadSession: DevLeadSessionStateSchema.optional(), // 改动原因：新增可选开发 Lead 会话状态（MRA-002 T1）；业务背景：记录建仓完成后自动启动或待重试的 Lead 会话状态；影响范围：MultiRepoMetaSchema
  melosIssueId: z.string().trim().min(1).max(128).optional(), // W3：关联 Melos 工单 ID（供 melos-hub 透传）
  melosIssueIdentifier: z.string().trim().min(1).max(64).optional(), // W3：关联 Melos 工单号（如 INS-123）
  melosProjectAlias: z.string().trim().min(1).max(128).optional(), // W3：关联 Melos 项目别名
  melosDevMode: z.enum(["human", "ai"]).optional(), // Task-First Wave 1：关联 Melos 工单 dev_mode（缺省 "human"）
  deliveryStrategy: z.enum(["local_cr_then_cloud_qa", "local_only"]).optional(), // Task-First Wave 1：开工确认卡收敛的交付策略
  releaseOrder: ReleaseOrderSchema.optional(), // W3：按上下游拓扑建议的发布顺序（<= 50）
  mapSnapshotId: z.string().trim().min(1).max(128).optional(), // W3：服务地图快照 ID
  seedContext: PlanningSeedContextSchema.optional(), // W3：规划种子上下文（供 melos-hub 多仓吃单透传）
  assistantOrigin: AssistantRouteOriginSchema.optional(), // 常驻个人助理受限入口建区真实来源与任务幂等归属（旧数据缺省为 undefined）
  projectState: AssistantProjectStateSchema.optional(), // V2：研发工作区权威项目状态（负责人/阶段/成员路径分支基线/依赖/执行者/阻塞/待决策/分仓验证/逐仓规范索引；旧数据缺省为 undefined）
  assistantEvents: AssistantEventOutboxSchema.optional(), // V2：关键事件持久化幂等回传 Outbox 与投递对账账本（旧数据缺省为 undefined）
});
export type MultiRepoMeta = z.output<typeof MultiRepoMetaSchema>; // 改动原因：与 MultiRepoMetaSchema 运行时输出保持单一事实源；业务背景：消除 MultiRepoChangesPanel 与 provisioner 的类型分叉；影响范围：shared/schema.ts

/**
 * 改动原因：新增纯函数 `resolveWorkspacePlanningPhase`（MRA-002 T1）；
 * 业务背景：历史普通多仓工作区不含 `planningPhase` 字段，统一在内存中视为 `"ready"` 做到零磁盘改写且 100% 向后兼容；
 * 影响范围：shared/schema.ts、T2 服务端规划流转与 T3 侧栏状态徽标渲染。
 */
export function resolveWorkspacePlanningPhase( // 解析多仓工作区当前规划阶段（缺字段一律视为 ready）
  meta?: { planningPhase?: WorkspacePlanningPhase } | null, // 兼容完整 MultiRepoMeta、局部片段及空值输入
): WorkspacePlanningPhase { // 返回确定的五态规划阶段
  return meta?.planningPhase ?? "ready"; // 缺省字段无条件回退 "ready"
} // 结束 resolveWorkspacePlanningPhase

/**
 * Repository Set 中单个仓库模板项。
 */
export const RepositorySetItemSchema = z.object({
  projectId: z.string().min(1),
  repoRoot: z.string().min(1),
  alias: SafeAliasSchema,
  defaultBaseBranch: SafeBranchNameSchema.optional(),
});
export type RepositorySetItem = z.output<typeof RepositorySetItemSchema>;

/**
 * 可复用的多服务项目组合模板（Repository Set）。
 */
export const RepositorySetSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(400).optional(),
  defaultBaseBranch: SafeBranchNameSchema.optional(),
  repos: z.array(RepositorySetItemSchema).min(1),
});
export type RepositorySet = z.output<typeof RepositorySetSchema>;

export const DEFAULT_WORKSPACE_BASE_DIR = "~/.paseo/multi-workspaces";

/**
 * Host 级插件持久化配置 Schema。
 */
export const MultiRepoSettingsSchema = z.object({
  workspaceBaseDir: z.string().trim().min(1).default(DEFAULT_WORKSPACE_BASE_DIR),
  repositorySets: z.array(RepositorySetSchema).default([]),
  /** 改动原因：扩展 Host 设置可选 AI 规划配置（CONTRACT-MRA001-06）；业务背景：旧 JSON 缺 `ai` 字段时自动补齐全部默认值零破坏兼容；影响范围：MultiRepoSettingsSchema 与设置页。 */
  ai: AiWorkspaceSettingsSchema.default(() => AiWorkspaceSettingsSchema.parse({})), // 每次解析生成独立默认对象实例
});
export type MultiRepoSettings = z.output<typeof MultiRepoSettingsSchema>;

export const DEFAULT_MULTI_REPO_SETTINGS: MultiRepoSettings = MultiRepoSettingsSchema.parse({});

/**
 * 注意：`@getpaseo/plugin` SDK 校验 `defineSettings({ id })` 必须匹配 `/^[a-z][a-z0-9_-]*$/`（不支持点号或大写），
 * 因此使用 `"settings"`（与 context-handoff 一致）并通过 `scope: "host"` 隔离不同主机配置。
 */
export const pluginSettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 1,
  schema: MultiRepoSettingsSchema,
});

/**
 * 设备级上次新建会话智能体选型 Schema（支持预设 Profile 与自定义 Provider/Model 两种模式）。
 * 原因：为移动端非 Web 宿主提供结构化设备级 UI 状态校验与反序列化，避免与宿主设置混存。
 * 业务背景：对应 `ui-store.ts` 的 `LastSessionSelection`，跨重启保留新建会话弹窗默认选型。
 * 影响范围：`UiDeviceSettingsSchema`、`client/store/ui-store.ts` 与 `client/store/use-device-ui-store-sync.ts`。
 */
export const LastSessionSelectionSchema = z.discriminatedUnion("kind", [ // 按 kind 区分预设 Profile 与自定义 Provider 两种选型
  z.object({ // 预设 Profile 选型分支
    kind: z.literal("profile"), // 固定判别字面量 profile
    profileId: z.string().trim().min(1), // 必填非空 Profile 标识符
  }), // 结束 profile 分支
  z.object({ // 自定义 Provider/Model 选型分支
    kind: z.literal("custom"), // 固定判别字面量 custom
    provider: z.string().trim().min(1), // 必填非空 Provider 名称
    model: z.string().trim().min(1).optional(), // 可选非空模型标识
  }), // 结束 custom 分支
]); // 结束 LastSessionSelectionSchema 定义

/**
 * 设备级 UI Store 持久化 Schema（涵盖全部 11 个跨端 UI 偏好字段，不包含仅限 Web DOM 的 `hostHeaderNavCollapsed`）。
 * 原因：Paseo 宿主 `createDeviceSettings` 在全新设备无数据时向 `schema.parseAsync({})` 传入空对象 `{}`，全字段配置 `.default(...)` 可确保零数据启动不报 invalid。
 * 业务背景：iOS/Android 原生端无浏览器 `localStorage`，改由 Paseo SDK `scope: "device"` 经客户端 AsyncStorage 持久化 UI 偏好。
 * 影响范围：`deviceUiSettings`、`client/store/ui-store.ts` 与 `client/store/use-device-ui-store-sync.ts`（不注册于服务端 `index.server.ts`）。
 */
export const UiDeviceSettingsSchema = z.object({ // 定义 14 个移动端设备级持久化字段并全部提供默认值
  collapsedProjects: z.record(z.string(), z.literal(true)).default(() => ({})), // 折叠的项目分组键集合，默认空对象（每次解析生成独立实例）
  collapsedProjectGroups: z.record(z.string(), z.literal(true)).default(() => ({})), // 统一侧边栏项目分组折叠集合，默认空对象全展开
  collapsedMultiWorkspaces: z.record(z.string(), z.literal(true)).default(() => ({})), // 折叠子仓列表的多仓工作区键集合，默认空对象
  collapsedMultiRepos: z.record(z.string(), z.literal(true)).default(() => ({})), // 折叠子会话列表的多仓子仓键集合，默认空对象全展开
  expandedParentAgents: z.record(z.string(), z.literal(true)).default(() => ({})), // 显式展开子会话的父 Agent 键集合，默认空对象全折叠
  collapsedParentAgents: z.record(z.string(), z.literal(true)).default(() => ({})), // 显式折叠的父 Agent 键集合（压制运行中自动展开）
  expandedParentWorkspaces: z.record(z.string(), z.literal(true)).default(() => ({})), // 显式展开的嵌套父工作区键集合
  collapsedParentWorkspaces: z.record(z.string(), z.literal(true)).default(() => ({})), // 显式折叠的嵌套父工作区键集合（压制运行中自动展开）
  focusedRepoByWorkspace: z.record(z.string(), z.string()).default(() => ({})), // 各多仓工作区当前聚焦子仓 ID 映射，默认空对象
  diffViewMode: z.enum(["unified", "split"]).default("unified"), // Diff 视图模式偏好，默认 unified 统一视图
  diffWrapLines: z.boolean().default(true), // Diff 代码行是否自动折行，默认开启折行
  toolbarCollapsed: z.boolean().default(false), // 侧边栏顶部工具栏是否折叠，默认展开
  singleRepoIsolationMode: z.enum(["branch-off", "local", "checkout-branch"]).default("branch-off"), // 单仓新建工作区默认隔离策略，默认 branch-off
  lastSessionSelection: LastSessionSelectionSchema.nullable().default(null), // 最近一次新建会话的智能体选型记忆，默认 null
}); // 结束 UiDeviceSettingsSchema 定义
export type UiDeviceSettings = z.output<typeof UiDeviceSettingsSchema>; // 导出设备级 UI 设置输出类型供客户端序列化与持久化接口复用

/**
 * 客户端设备级 UI 状态设置定义（`scope: "device"`，仅由客户端宿主 AsyncStorage 管理，严禁在 `index.server.ts` 中注册）。
 * 原因：解决移动端重启后侧边栏折叠态、聚焦子仓与向导偏好丢失问题，同时保持 Web 端 `localStorage` 零退化。
 * 影响范围：`client/store/use-device-ui-store-sync.ts` 与 `tests/device-ui-store-sync.test.ts`。
 */
export const deviceUiSettings = defineSettings({ // 声明设备级持久化设置契约
  id: "ui_state", // 满足 SDK 命名规范的设备设置 ID
  scope: "device", // 设备作用域：仅驻留当前客户端设备本地存储，不经服务端同步
  version: 1, // 初始 Schema 版本 1，预留后续 migrate 升级能力
  schema: UiDeviceSettingsSchema, // 绑定全默认值兜底的 11 字段设备 UI Schema
}); // 结束 deviceUiSettings 定义

export const SidebarSortModeSchema = z.enum(["status", "default", "recent_activity", "newest", "name"]); // 改动原因：将 status 设为五档排序枚举首项并保留严格提交校验；业务背景：SSF-001 默认按状态排序且提交非法值必须拒绝；影响范围：shared/schema.ts、sidebar-sort-submit.ts
export const SidebarSortSettingsSchema = z.object({ // 排序作为单独的设备文档保存。
  sidebarSortMode: z // 改动原因：读路径用 preprocess 将缺失/损坏持久化值恢复为 status；业务背景：防止 Native 端读到未知值进入 invalid 锁死状态；影响范围：SidebarSortSettingsSchema 与 Native 设置/侧栏订阅
    .preprocess((value) => (SidebarSortModeSchema.safeParse(value).success ? value : "status"), SidebarSortModeSchema) // 合法枚举原样保留（含历史手选 default），异常/空值安全回退 status 保持 ready
    .default("status"), // 新设备首次打开时默认按状态排序。
}); // 结束排序文档 Schema。
export const sidebarSortSettings = defineSettings({ // 原生设置页和侧栏共用同一 SDK 文档定义。
  id: "sidebar_sort", // 使用独立于 ui_state 的存储键与 revision。
  scope: "device", // 仅通过客户端 SDK 读写当前设备。
  version: 1, // 独立文档的初始版本。
  schema: SidebarSortSettingsSchema, // 首次读取允许空文档。
}); // 结束客户端排序设置定义。

/** R4：单台 Host 的个人助理常驻主会话绑定条目 Schema（独立于 14 字段 ui_state）。 */
export const PersonalAssistantBindingEntrySchema = z.object({
  hostId: z.string().trim().min(1),
  agentId: z.string().trim().min(1),
  workspaceId: z.string().trim().min(1).optional(),
  boundAt: z.string().trim().min(1),
});

/** R4：原生端个人助理绑定独立设备文档 Schema（宽容清洗坏条目，避免整份文档进入 invalid 锁死）。 */
export const PersonalAssistantBindingSettingsSchema = z.object({
  bindingByHost: z
    .preprocess((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
      const out: Record<string, { hostId: string; agentId: string; workspaceId?: string; boundAt: string }> = {};
      for (const [hostKey, raw] of Object.entries(value as Record<string, unknown>)) {
        const cleanHost = hostKey.trim();
        if (!cleanHost || typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
        const rec = raw as Record<string, unknown>;
        const parsedHost = typeof rec.hostId === "string" ? rec.hostId.trim() : "";
        const parsedAgent = typeof rec.agentId === "string" ? rec.agentId.trim() : "";
        if (!parsedAgent || parsedHost !== cleanHost) continue;
        const parsedWs = typeof rec.workspaceId === "string" && rec.workspaceId.trim() ? rec.workspaceId.trim() : undefined;
        const parsedBoundAt = typeof rec.boundAt === "string" && rec.boundAt.trim() ? rec.boundAt.trim() : new Date(0).toISOString();
        out[cleanHost] = {
          hostId: cleanHost,
          agentId: parsedAgent,
          ...(parsedWs ? { workspaceId: parsedWs } : {}),
          boundAt: parsedBoundAt,
        };
      }
      return out;
    }, z.record(z.string(), PersonalAssistantBindingEntrySchema))
    .default(() => ({})),
});
export type PersonalAssistantBindingSettings = z.output<typeof PersonalAssistantBindingSettingsSchema>;

/** R4：原生端个人助理绑定设备级设置定义（不注册于 index.server.ts，保持 14 字段 ui_state 契约零变更）。 */
export const personalAssistantBindingSettings = defineSettings({
  id: "personal_assistant_binding",
  scope: "device",
  version: 1,
  schema: PersonalAssistantBindingSettingsSchema,
});

/**
 * `listBranches` 返回结构：包含默认分支、本地/远端分支与已被 worktree 占用的分支映射。
 */
export const BranchListSchema = z.object({
  defaultBranch: z.string().nullable(),
  localBranches: z.array(z.string()),
  remoteBranches: z.array(z.string()),
  occupiedByWorktrees: z.record(z.string(), z.string()),
});
export type BranchList = z.output<typeof BranchListSchema>;

/**
 * 创建多仓工作区时的单仓配置输入（支持 `unified_with_override` 覆写）。
 */
export const CreateRepoSpecSchema = z
  .object({
    projectId: z.string().min(1),
    repoRoot: z.string().min(1),
    alias: SafeAliasSchema,
    baseBranch: SafeBranchNameSchema,
    branch: z.string().trim().max(200),
    /** 改动原因：新增可选显式分支模式字段且严禁设 Zod `.default(...)`（DEC-MRA001-05 / P1-03）；业务背景：缺省时保留 provisioner 既有兼容分流（本地已有未占用分支直接检出），AI 落盘显式传 branch-off 或 checkout-branch；影响范围：CreateRepoSpecSchema 与 server/provisioner.ts。 */
    branchMode: RepoBranchModeSchema.optional(), // 严禁设置 .default()，确保缺省保持 undefined
    role: RepoRoleSchema.optional(), // W3：可选子仓角色分级（reference 挂载为 detached HEAD，允许空 branch）
    serviceMeta: RepoServiceMetaSchema.optional(), // W3：可选服务地图与本体元数据
  })
  .superRefine((val, ctx) => {
    if (val.role === "reference" && val.branch === "") {
      return;
    }
    if (!val.branch) {
      ctx.addIssue({ code: "custom", path: ["branch"], message: "分支名不能为空" });
      return;
    }
    if (!isSafeBranchName(val.branch)) {
      ctx.addIssue({ code: "custom", path: ["branch"], message: "非法 Git 分支名" });
    }
  });
export type CreateRepoSpec = z.output<typeof CreateRepoSpecSchema>;

/**
 * 可选的初始 Lead Agent 配置，透传至 `paseo.workspaces.create({ agent })`。
 */
export const InitialAgentConfigSchema = z.object({
  provider: z.string().min(1),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  title: z.string().nullable().optional(),
  prompt: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});
export type InitialAgentConfig = z.output<typeof InitialAgentConfigSchema>;

export const CreateWorkspaceInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  slug: SafeSlugSchema,
  setId: z.string().min(1).optional(),
  repos: z.array(CreateRepoSpecSchema).min(1, "至少选择一个 Git 仓库"),
  initialAgent: InitialAgentConfigSchema.optional(),
  partialTolerance: z.boolean().optional(), // 可选单仓局部容错开关：>=2 仓单仓失败时仅回滚失败仓并落盘 pendingMembers
  melosIssueId: z.string().trim().min(1).max(128).optional(),
  melosIssueIdentifier: z.string().trim().min(1).max(64).optional(),
  melosProjectAlias: z.string().trim().min(1).max(128).optional(),
  releaseOrder: ReleaseOrderSchema.optional(),
  mapSnapshotId: z.string().trim().min(1).max(128).optional(),
  seedContext: PlanningSeedContextSchema.optional(),
});
export type CreateWorkspaceInput = z.output<typeof CreateWorkspaceInputSchema>;

export const CreateWorkspaceOutputSchema = z.object({
  workspaceId: z.string().min(1),
  meta: MultiRepoMetaSchema,
});
export type CreateWorkspaceOutput = z.output<typeof CreateWorkspaceOutputSchema>;

export const AttachRepoInputSchema = z.object({
  workspaceId: z.string().min(1),
  repo: CreateRepoSpecSchema,
  reason: z.string().trim().max(500).optional(), // 改动原因：新增可选 reason 字段记录服务挂载原因（CONTRACT-MRS001-02）；业务背景：写入 serviceAuditLog 供审计追溯；影响范围：AttachRepoInputSchema
});
export type AttachRepoInput = z.output<typeof AttachRepoInputSchema>;
export type AttachRepoRawInput = z.input<typeof AttachRepoInputSchema>; // 导出原始入参类型以兼容省略可选字段调用

export const AttachRepoOutputSchema = z.object({
  workspaceId: z.string().min(1),
  added: RepoBindingSchema,
  meta: MultiRepoMetaSchema,
});
export type AttachRepoOutput = z.output<typeof AttachRepoOutputSchema>;

export const DetachRepoInputSchema = z.object({
  workspaceId: z.string().min(1),
  repoId: z.string().min(1),
  force: z.boolean().default(false),
  confirmAlias: SafeAliasSchema.optional(), // 改动原因：强删逃生舱必须显式传入待删子仓别名（CONTRACT-MRS001-04）；业务背景：防止误强删脏仓；影响范围：DetachRepoInputSchema
  acknowledgeTerminalCheckWarning: z.boolean().default(false), // 改动原因：人工终端复查非 ok 时的显式告警确认标志（CONTRACT-MRS001-04）；业务背景：锁内复查非 ok 且未确认时拒 [TERMINAL_CHECK_WARNING_REQUIRED]；影响范围：DetachRepoInputSchema
  reason: z.string().trim().max(500).optional(), // 改动原因：新增可选 reason 字段记录移除原因（CONTRACT-MRS001-04）；业务背景：写入 serviceAuditLog；影响范围：DetachRepoInputSchema
});
export type DetachRepoInput = z.output<typeof DetachRepoInputSchema>;
export type DetachRepoRawInput = z.input<typeof DetachRepoInputSchema>; // 导出原始入参类型以兼容省略 default 字段调用

export const DetachRepoOutputSchema = z.object({
  workspaceId: z.string().min(1),
  removedRepoId: z.string().min(1),
  meta: MultiRepoMetaSchema,
});
export type DetachRepoOutput = z.output<typeof DetachRepoOutputSchema>;

/**
 * 归档前安全检查单仓结果。
 */
export const RepoArchiveCheckItemSchema = z.object({
  repoId: z.string().min(1),
  alias: z.string().min(1),
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  dirtyCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  unpushedCount: z.number().int().nonnegative(),
  /** S3: upstream 与 baseBranch 均不可解析时置 true，fail-closed 拒绝自动删除 */
  unpushedUnknown: z.boolean().optional(),
  /** S3: worktree 当前处于 detached HEAD 状态 */
  detachedHead: z.boolean().optional(),
  /** S3: detached HEAD 且提交不可从任何 branch/remote/tag 到达 */
  unreachableCommit: z.boolean().optional(),
  /** S3: worktree 内存在已初始化的 Git submodule */
  submoduleInitialized: z.boolean().optional(),
  /** S3: worktree 内命中敏感模式（.env* / *.local / *.key / *.pem / *.secret）的 ignored 文件数 */
  sensitiveIgnoredCount: z.number().int().nonnegative().optional(),
  /** T3: 路径与 Git worktree 所有权校验是否通过 */
  ownershipValid: z.boolean().optional(),
  safeToRemove: z.boolean(),
  warning: z.string().optional(),
});
export type RepoArchiveCheckItem = z.output<typeof RepoArchiveCheckItemSchema>;

export const PreArchiveCheckSchema = z.object({
  workspaceId: z.string().min(1),
  allSafe: z.boolean(),
  repos: z.array(RepoArchiveCheckItemSchema),
});
export type PreArchiveCheck = z.output<typeof PreArchiveCheckSchema>;

/**
 * 批量识别多仓工作区输入输出（客户端 `PluginWorkspaceSnapshot` 不含 `metadata`，需经服务端 RPC 读取元信息）。
 */
export const ListMultiRepoWorkspacesInputSchema = z.object({
  workspaceIds: z.array(z.string().min(1)).optional(),
});
export type ListMultiRepoWorkspacesInput = z.output<typeof ListMultiRepoWorkspacesInputSchema>;

export const MultiRepoWorkspaceItemSchema = z.object({
  workspaceId: z.string().min(1),
  meta: MultiRepoMetaSchema,
});
export type MultiRepoWorkspaceItem = z.output<typeof MultiRepoWorkspaceItemSchema>;

export const ListMultiRepoWorkspacesOutputSchema = z.object({
  workspaces: z.array(MultiRepoWorkspaceItemSchema),
});
export type ListMultiRepoWorkspacesOutput = z.output<typeof ListMultiRepoWorkspacesOutputSchema>;

/**
 * 单个子仓的工作区摘要信息（侧边栏与 Watcher 共用）。
 */
export const RepoSummarySchema = z.object({
  repoId: z.string().min(1),
  alias: z.string().min(1),
  branch: z.string().min(1),
  baseBranch: z.string().min(1),
  worktreePath: z.string().min(1),
  stagedCount: z.number().int().nonnegative(),
  unstagedCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  unpushedCount: z.number().int().nonnegative(),
  fingerprint: z.string(),
  role: RepoRoleSchema.optional(),
});
export type RepoSummary = z.output<typeof RepoSummarySchema>;

export const WorkspaceSummarySchema = z.object({
  workspaceId: z.string().min(1),
  slug: z.string().min(1),
  rootDir: z.string().min(1),
  repos: z.array(RepoSummarySchema),
  totalChangedFiles: z.number().int().nonnegative(),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  updatedAt: z.string(),
  /** Phase 2 可选元数据指纹（基于 repos[].baseBranch 与排序后 reviewedHashes 计算，驱动跨端刷新；向后兼容旧消费方）。 */
  metaFingerprint: z.string().optional(), // 改动原因：追加可选 metaFingerprint；业务背景：支持 setBaseBranch/setFileReviewed 跨端即时失效缓存；影响范围：WorkspaceSummary 与 git-watcher
  /** Phase 2 可选挂起成员摘要（服务端读出时附带结合本进程活跃表派生的 stale 可恢复标志）。 */
  pendingMembers: z.array(PendingRepoMemberSchema).max(50).optional(),
});
export type WorkspaceSummary = z.output<typeof WorkspaceSummarySchema>;

/**
 * 单文件变更项与提交记录（供 `multiRepo.getRepoChanges` 使用）。
 */
export const ChangedFileStatusSchema = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "untracked",
  "unmerged",
]);
export type ChangedFileStatus = z.output<typeof ChangedFileStatusSchema>;

export const ChangedFileItemSchema = z.object({
  path: z.string().min(1),
  oldPath: z.string().nullable().default(null),
  status: ChangedFileStatusSchema,
  additions: z.number().int().nonnegative().nullable(),
  deletions: z.number().int().nonnegative().nullable(),
  isBinary: z.boolean().default(false),
});
export type ChangedFileItem = z.output<typeof ChangedFileItemSchema>;

export const RepoCommitItemSchema = z.object({
  hash: z.string().min(1),
  shortHash: z.string().min(1),
  subject: z.string(),
  author: z.string(),
  date: z.string(),
});
export type RepoCommitItem = z.output<typeof RepoCommitItemSchema>;

export const RepoChangesItemSchema = z.object({
  repoId: z.string().min(1),
  alias: z.string().min(1),
  branch: z.string().min(1),
  baseBranch: z.string().min(1),
  staged: z.array(ChangedFileItemSchema),
  unstaged: z.array(ChangedFileItemSchema),
  commits: z.array(RepoCommitItemSchema),
  fingerprint: z.string(),
  error: z.string().nullable().default(null),
  /** Phase 2 可选字段：当前 HEAD 是否允许安全 Amend（异常 fail-closed 为 false，缺失时前端按 false 降级）。 */
  canAmend: z.boolean().optional(), // 改动原因：透出精确 Amend 资格；业务背景：防止改写已推送公共历史；影响范围：RepoChangesItem 与前端提交区
  /** Phase 2 可选字段：禁用 Amend 时的中文说明原因（仅 canAmend === false 时提供）。 */
  amendDisabledReason: z.string().optional(), // 改动原因：透出禁用 Amend 提示原因；业务背景：帮助开发者理解为何不可 Amend；影响范围：RepoChangesItem 与前端提交区
  /** Phase 2 可选字段：当前仓库是否已存在至少一个 HEAD 提交（unborn 空仓为 false）。 */
  hasHead: z.boolean().optional(), // 改动原因：显式标示是否存在 HEAD；业务背景：区分 unborn 空仓与常规仓库；影响范围：RepoChangesItem 与单仓提交/Unstage 逻辑
  /** Phase 2 可选字段：当前仓库是否处于 detached HEAD 状态。 */
  detachedHead: z.boolean().optional(), // 改动原因：显式标示 detached HEAD；业务背景：阻断 detached 态 Amend 与 Push；影响范围：RepoChangesItem 与前端提交区
  /** Phase 2 可选字段：最近一次提交说明（仅 canAmend === true 时返回，截断至 16384 字符供 Amend 预填）。 */
  lastCommitMessage: z.string().optional(), // 改动原因：仅在可安全 Amend 时透出最近提交说明；业务背景：避免不可 Amend 时泄漏或误用历史说明；影响范围：RepoChangesItem 与前端 Amend 预填
  /** Phase 2 可选字段：按当前工作区变更路径索引的 16 位流式组合 worktreeHash 映射。 */
  worktreeHashes: z.record(z.string(), z.string()).optional(), // 改动原因：随单仓快照同步透出全量变更文件组合指纹；业务背景：支撑 Stage/Unstage 0 误失效与大文件 0 漏失的已阅判定；影响范围：RepoChangesItem 与已阅状态机
  role: RepoRoleSchema.optional(), // W3：透出子仓角色分级（reference 供批量提交与面板识别只读参考仓）
});
export type RepoChangesItem = z.output<typeof RepoChangesItemSchema>;

export const RepoChangesSchema = z.object({
  workspaceId: z.string().min(1),
  repos: z.array(RepoChangesItemSchema),
});
export type RepoChanges = z.output<typeof RepoChangesSchema>;

/**
 * Diff 渲染数据结构（供 Unified / Split Diff 视图与状态机复用）。
 */
export const DiffLineKindSchema = z.enum(["context", "add", "remove"]);
export type DiffLineKind = z.output<typeof DiffLineKindSchema>;

export const DiffLineNodeSchema = z.object({
  kind: DiffLineKindSchema,
  oldLineNumber: z.number().int().positive().nullable(),
  newLineNumber: z.number().int().positive().nullable(),
  content: z.string(),
});
export type DiffLineNode = z.output<typeof DiffLineNodeSchema>;

export const SplitPairCellSchema = z.object({
  lineNumber: z.number().int().positive(),
  kind: DiffLineKindSchema,
  content: z.string(),
});
export type SplitPairCell = z.output<typeof SplitPairCellSchema>;

export const SplitPairSchema = z.object({
  old: SplitPairCellSchema.nullable(),
  new: SplitPairCellSchema.nullable(),
});
export type SplitPair = z.output<typeof SplitPairSchema>;

export const DiffHunkSchema = z.object({
  header: z.string(),
  oldStart: z.number().int().nonnegative(),
  oldCount: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newCount: z.number().int().nonnegative(),
  lines: z.array(DiffLineNodeSchema),
  split: z.array(SplitPairSchema),
});
export type DiffHunk = z.output<typeof DiffHunkSchema>;

export const FileDiffScopeSchema = z.enum(["staged", "unstaged", "untracked", "commit"]);
export type FileDiffScope = z.output<typeof FileDiffScopeSchema>;

export const FileDiffSchema = z.object({
  repoId: z.string().min(1),
  path: z.string().min(1),
  scope: FileDiffScopeSchema,
  commitSha: z.string().nullable().default(null),
  isBinary: z.boolean(),
  truncated: z.boolean(),
  totalLines: z.number().int().nonnegative(),
  diffHash: z.string(),
  hunks: z.array(DiffHunkSchema),
  error: z.string().nullable().default(null),
});
export type FileDiff = z.output<typeof FileDiffSchema>;

/**
 * MRW-001 路径基础校验辅助：拒绝包含 NUL (`\0`) 控制字符的路径（安全隔离，不引入 Node 依赖）。
 * 原因：防止非法 NUL 字节在跨 IPC 或底层系统调用阶段引发截断与未定义行为。
 * 业务背景：新建工作区现场浏览/探测/注册本地项目均接受用户输入路径。
 * 影响范围：`BrowseDirectoryInputSchema`、`ProbeGitRepoInputSchema`、`RegisterProjectInputSchema`。
 */
function hasNoNullByte(value: string): boolean { // 纯字符串检测函数，确保 shared 层零宿主/Node 依赖
  return !value.includes("\0"); // 存在任意 NUL 字符即判定非法
} // 结束 NUL 字节校验辅助

/**
 * CONTRACT-MRW001-01：服务端目录浏览入参 Schema（支持省略 path 默认进入主目录、query 过滤、隐藏开关与上限 200）。
 */
export const BrowseDirectoryInputSchema = z.object({ // 定义目录浏览入参结构与默认值
  path: z.string().max(4096).refine(hasNoNullByte, "路径不能包含非法 NUL 字符").optional(), // 可选待浏览路径，省略或空串由服务端默认进入主目录
  query: z.string().max(256).refine(hasNoNullByte, "查询词不能包含非法 NUL 字符").optional(), // 可选子目录名大小写不敏感子串过滤词
  showHidden: z.boolean().optional().default(false), // 默认跳过隐藏目录与 node_modules，开启时仍跳过 .git
  limit: z.number().int().min(1).max(200).optional().default(200), // 单页返回上限，强制约束 1..200 防止大目录过载
}); // 结束 BrowseDirectoryInputSchema 定义
export type BrowseDirectoryInput = z.output<typeof BrowseDirectoryInputSchema>; // 导出经默认值补全后的输出类型
export type BrowseDirectoryRawInput = z.input<typeof BrowseDirectoryInputSchema>; // 导出允许省略默认字段的原始入参类型

export const BrowseDirectoryErrorCodeSchema = z.enum([ // 定义目录浏览可恢复结构化错误码枚举
  "not_found", // 目标目录不存在（ENOENT）
  "not_directory", // 目标路径不是目录（ENOTDIR 或普通文件）
  "permission_denied", // 目标目录无权限访问（EACCES / EPERM）
]); // 结束错误码枚举定义
export type BrowseDirectoryErrorCode = z.output<typeof BrowseDirectoryErrorCodeSchema>; // 导出目录浏览错误码联合类型

export const BrowseDirectoryQuickRootSchema = z.object({ // 定义常用快捷根目录 Chip 数据结构
  label: z.string().min(1), // 面向用户的简短展示标签（如主目录 ~ 或高频父目录名）
  path: z.string().min(1), // 目标主机上真实存在的规范绝对路径
}); // 结束快捷根结构定义
export type BrowseDirectoryQuickRoot = z.output<typeof BrowseDirectoryQuickRootSchema>; // 导出快捷根类型

export const BrowseDirectoryEntrySchema = z.object({ // 定义目录浏览单条子目录项结构
  name: z.string().min(1), // 子目录名称（用于列表展示与排序）
  path: z.string().min(1), // 子目录绝对路径（点击进入或选中探测）
  isGitRepo: z.boolean(), // 是否存在 .git 标记（用于 UI 展示 Git 仓徽标）
}); // 结束目录项结构定义
export type BrowseDirectoryEntry = z.output<typeof BrowseDirectoryEntrySchema>; // 导出目录项类型

export const BrowseDirectoryOutputSchema = z.object({ // 定义目录浏览出参完整契约（CONTRACT-MRW001-01）
  currentPath: z.string().min(1), // 当前规范化目录路径
  parentPath: z.string().min(1).nullable(), // 上级目录路径，到达文件系统卷根时为 null
  sep: z.string().min(1), // 目标主机路径分隔符（`/` 或 `\`）
  quickRoots: z.array(BrowseDirectoryQuickRootSchema), // 动态探测去重后的常用快捷根目录（最多 8 项）
  entries: z.array(BrowseDirectoryEntrySchema), // 过滤并按名排序后的子目录列表（最多 200 项）
  truncated: z.boolean(), // 是否因超过 limit 截断，供前端展示筛选引导提示
  errorCode: BrowseDirectoryErrorCodeSchema.nullable(), // 结构化错误码，成功时为 null
  message: z.string().nullable(), // 面向用户的中文错误提示，成功时为 null
}); // 结束 BrowseDirectoryOutputSchema 定义
export type BrowseDirectoryOutput = z.output<typeof BrowseDirectoryOutputSchema>; // 导出目录浏览出参类型

/**
 * CONTRACT-MRW001-02：服务端 Git 仓库探测入参与出参 Schema。
 */
export const ProbeGitRepoInputSchema = z.object({ // 定义 Git 仓库探测入参校验规则
  path: z.string().trim().min(1, "路径不能为空").max(4096).refine(hasNoNullByte, "路径不能包含非法 NUL 字符"), // 必填非空路径，拒绝超长与 NUL 字符
}); // 结束 ProbeGitRepoInputSchema 定义
export type ProbeGitRepoInput = z.output<typeof ProbeGitRepoInputSchema>; // 导出探测入参类型

export const ProbeGitRepoErrorCodeSchema = z.enum([ // 定义 Git 探测结构化错误码枚举
  "not_found", // 路径不存在
  "not_directory", // 路径不是目录
  "permission_denied", // 无权限读取目录
  "not_git_repo", // 目录不属于任何 Git 仓库
  "root_forbidden", // 路径或解析出的 Git 根为文件系统卷根，安全禁止注册
]); // 结束探测错误码枚举定义
export type ProbeGitRepoErrorCode = z.output<typeof ProbeGitRepoErrorCodeSchema>; // 导出探测错误码联合类型

export const ProbeGitRepoOutputSchema = z.object({ // 定义 Git 仓库探测出参契约（CONTRACT-MRW001-02）
  inputPath: z.string(), // 原始去空白后的输入路径
  resolvedPath: z.string(), // 展开 `~` 并规范化后的绝对路径（存在目录为 realpath）
  exists: z.boolean(), // 路径是否存在
  isDirectory: z.boolean(), // 路径是否为目录
  isGitRepo: z.boolean(), // 是否为合法可注册 Git 仓库（含其子目录）
  isSubdirectory: z.boolean(), // 是否为 Git 仓库内部子目录（非仓根）
  gitRoot: z.string().nullable(), // 经 realpath 规范化后的 Git 仓根路径，非法时为 null
  repoName: z.string().nullable(), // 仓库展示名（仓根末级目录名）
  defaultBranch: z.string().nullable(), // 轻量探测的默认分支（优先 origin/HEAD，其次当前 HEAD）
  alreadyRegistered: z.boolean(), // 该仓根是否已注册在目标 Paseo 实例中
  existingProjectId: z.string().nullable(), // 若已注册则返回对应的既有 Project ID
  errorCode: ProbeGitRepoErrorCodeSchema.nullable(), // 结构化错误码，合法 Git 仓时为 null
  message: z.string().nullable(), // 面向用户的中文状态或错误说明
}); // 结束 ProbeGitRepoOutputSchema 定义
export type ProbeGitRepoOutput = z.output<typeof ProbeGitRepoOutputSchema>; // 导出探测出参类型

/**
 * CONTRACT-MRW001-03：服务端本地 Git 项目注册入参与出参 Schema。
 */
export const RegisterProjectInputSchema = z.object({ // 定义项目注册入参校验规则
  path: z.string().trim().min(1, "路径不能为空").max(4096).refine(hasNoNullByte, "路径不能包含非法 NUL 字符"), // 必填待注册本地目录路径
  useGitRoot: z.boolean().optional().default(true), // 当输入为 Git 子目录时是否自动回退注册其仓根（默认 true）
}); // 结束 RegisterProjectInputSchema 定义
export type RegisterProjectInput = z.output<typeof RegisterProjectInputSchema>; // 导出注册入参输出类型
export type RegisterProjectRawInput = z.input<typeof RegisterProjectInputSchema>; // 导出注册原始入参类型

export const RegisterProjectOutputSchema = z.object({ // 定义项目注册出参契约（CONTRACT-MRW001-03）
  projectId: z.string().min(1), // 目标 Paseo 实例中确认落盘或复用的 Project ID
  displayName: z.string().min(1), // 面向前端展示的项目名称
  rootPath: z.string().min(1), // 规范化后的 Git 仓库根目录绝对路径
  alreadyRegistered: z.boolean(), // 是否命中已有项目幂等返回
  resolvedFromSubdirectory: z.boolean(), // 是否由 Git 子目录自动切根解析得到
}); // 结束 RegisterProjectOutputSchema 定义
export type RegisterProjectOutput = z.output<typeof RegisterProjectOutputSchema>; // 导出注册出参类型

/**
 * CONTRACT-MRP2001-01..04：Phase 2 统一受控业务错误码枚举。
 * 原因：为前端精准分支处置提供结构化错误码，避免依赖脆弱的自然语言 stderr 匹配。
 * 业务背景：涵盖多仓 Git 写操作、Hunk 级操作、跨仓批量提交、切换对比基准与文件已阅标记的全部拒绝与失败路径。
 * 影响范围：`shared/schema.ts`、`server/git-actions.ts`、`server/provisioner.ts` 及前端变更面板错误处理。
 */
export const GitActionErrorCodeSchema = z.enum([ // 定义 Phase 2 全量 15 个受控错误码枚举
  "WORKSPACE_NOT_FOUND", // 工作区不存在或非受管多仓工作区
  "REPO_NOT_FOUND", // repoId 不属于该多仓工作区
  "INVALID_PATH", // 路径为空、含 NUL、绝对路径、目录路径、不在变更集单一条目或祖先/后代路径冲突
  "HUNK_STALE", // diffHash 失配、hunkIndex 越界或 git apply --check 失败
  "BINARY_OR_TRUNCATED", // 二进制文件、字节截断(>512KB)/行数截断(>maxLines)大文件，或纯 rename/纯 chmod 无内容 Hunk
  "NOTHING_TO_COMMIT", // 暂存区无改动（非 amend 空提交）或提交说明空白
  "AMEND_FORBIDDEN", // 无 HEAD、detached HEAD、HEAD 已推送至 upstream 或已存在于任意远端分支
  "PUSH_CONFIG_UNSUPPORTED", // detached HEAD、remote.<r>.mirror=true、多 pushurl 或无法唯一解析目标远端/分支配置
  "PUSH_REJECTED", // non-fast-forward 或远端拒绝推送（严禁自动 --force）
  "NO_UPSTREAM", // 仓库未配置任何可用远端（git remote 为空）
  "BRANCH_NOT_FOUND", // 切换 baseBranch 时无法解析为真实本地/远端分支（拒绝纯 tag 与裸 SHA）
  "FILE_NOT_CHANGED", // 尝试对无工作区改动的文件写入 reviewedHashes
  "GIT_LOCKED", // 外部进程占用 .git/index.lock
  "GIT_TIMEOUT", // Git 子进程执行超时
  "GIT_ERROR", // 其余脱敏后的 Git 执行错误（如 pre-commit hook 失败、认证失败）
]); // 结束错误码枚举定义
export type GitActionErrorCode = z.output<typeof GitActionErrorCodeSchema>; // 导出 Phase 2 受控错误码联合类型

/**
 * 相对工作树路径校验（shared 层零 Node 依赖；服务端叠加 resolveSafeLeafInWorktree 真实路径边界校验）。
 * 原因：在 RPC 入口即拒绝空路径、超长路径、NUL 控制字符与 POSIX/Windows 绝对路径。
 * 业务背景：所有单文件/Hunk 写操作与已阅标记共享同一相对路径边界校验。
 * 影响范围：`GitActionInputSchema` 与 `SetFileReviewedInputSchema`。
 */
export const SafeRelativeRepoPathSchema = z // 定义仓库内相对路径 Schema
  .string() // 必须为字符串类型
  .min(1, "文件路径不能为空") // 拒绝空路径
  .max(4096, "文件路径过长") // 限制单路径最大长度防内存与参数溢出
  .refine( // 叠加安全字符与相对路径前缀校验
    (v) => !v.includes("\0") && !v.startsWith("/") && !v.startsWith("\\") && !/^[a-zA-Z]:[\\/]/.test(v), // 拒绝 NUL 字节及任意 POSIX/Windows 绝对路径
    "必须为仓库内相对路径", // 校验失败中文提示
  ); // 结束相对路径 Schema 定义

/**
 * 提交说明校验 Schema：拒绝纯空白且限制最大长度 16384 字符（供单仓提交与跨仓批量提交复用）。
 * 原因：统一前后端提交说明边界，允许保留多行换行并配合 stdin `-F -` 传递。
 * 业务背景：覆盖单仓 Commit/Amend 与跨仓 BatchCommit。
 * 影响范围：`GitActionInputSchema`（commit 分支）与 `BatchCommitInputSchema`。
 */
export const CommitMessageSchema = z // 定义提交说明边界校验 Schema
  .string() // 必须为字符串
  .refine((v) => v.trim().length >= 1, "提交说明不能为空") // 拒绝纯空白提交说明
  .refine((v) => v.length <= 16_384, "提交说明不能超过 16384 字符"); // 限制提交说明不超过 16384 字符

const GitActionBaseSchema = z.object({ // 抽取单仓 Git 写操作公共路由字段
  workspaceId: z.string().min(1), // 所属多仓工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
}); // 结束公共路由字段定义

/**
 * CONTRACT-MRP2001-01：单仓 Git 写操作入参 Schema（判别联合覆盖 8 类写动作）。
 */
export const GitActionInputSchema = z.discriminatedUnion("action", [ // 按 action 字面量精确区分 8 类写动作入参
  GitActionBaseSchema.extend({ // 动作 1：文件级 Stage
    action: z.literal("stageFile"), // 暂存单个文件
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
  }), // 结束 stageFile 分支
  GitActionBaseSchema.extend({ // 动作 2：文件级 Unstage
    action: z.literal("unstageFile"), // 取消暂存单个文件
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
  }), // 结束 unstageFile 分支
  GitActionBaseSchema.extend({ // 动作 3：文件级 Discard
    action: z.literal("discardFile"), // 还原已追踪工作树改动或删除 Untracked 文件
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
    /** 前端明确标示当前文件类型用于日志与防误判；服务端仍以真实 git status / lstat 为准。 */
    isUntracked: z.boolean().optional(), // 可选前端提示标记，服务端严禁信任
  }), // 结束 discardFile 分支
  GitActionBaseSchema.extend({ // 动作 4：Hunk 级 Stage
    action: z.literal("stageHunk"), // 仅暂存目标 Hunk
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
    hunkIndex: z.number().int().nonnegative(), // 0-based Hunk 下标
    expectedDiffHash: z.string().min(1).max(64), // 前端持有的原始 Diff 指纹（防过期误写）
  }), // 结束 stageHunk 分支
  GitActionBaseSchema.extend({ // 动作 5：Hunk 级 Unstage
    action: z.literal("unstageHunk"), // 仅从暂存区撤出目标 Hunk
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
    hunkIndex: z.number().int().nonnegative(), // 0-based Hunk 下标
    expectedDiffHash: z.string().min(1).max(64), // 前端持有的原始 Diff 指纹
  }), // 结束 unstageHunk 分支
  GitActionBaseSchema.extend({ // 动作 6：Hunk 级 Discard
    action: z.literal("discardHunk"), // 仅还原工作区目标 Hunk
    path: SafeRelativeRepoPathSchema, // 目标文件相对路径
    hunkIndex: z.number().int().nonnegative(), // 0-based Hunk 下标
    expectedDiffHash: z.string().min(1).max(64), // 前端持有的原始 Diff 指纹
  }), // 结束 discardHunk 分支
  GitActionBaseSchema.extend({ // 动作 7：单仓提交（支持未推 Amend 与分步 Push）
    action: z.literal("commit"), // 单仓提交动作
    message: CommitMessageSchema, // 提交说明文本
    amend: z.boolean().optional().default(false), // 是否修改最近一次未推送提交（默认 false）
    push: z.boolean().optional().default(false), // 提交成功后是否顺带执行显式单分支快进 Push（默认 false）
  }), // 结束 commit 分支
  GitActionBaseSchema.extend({ // 动作 8：独立 Push
    action: z.literal("push"), // 单仓显式单分支快进推送动作
  }), // 结束 push 分支
]); // 结束 GitActionInputSchema 定义
export type GitActionInput = z.output<typeof GitActionInputSchema>; // 导出补全默认值后的 Git 写操作入参类型
export type GitActionRawInput = z.input<typeof GitActionInputSchema>; // 导出允许省略默认字段的原始入参类型

export const CommitStepResultSchema = z.object({ // 定义提交分步结构化结果 Schema
  ok: z.boolean(), // 本地提交是否成功
  sha: z.string().min(1).optional(), // 成功后的完整 40 位 HEAD SHA
  shortSha: z.string().min(1).optional(), // 成功后的短 SHA
  error: z.string().optional(), // 失败时的脱敏错误说明
  code: GitActionErrorCodeSchema.optional(), // 失败时的受控错误码
}); // 结束 CommitStepResultSchema 定义
export type CommitStepResult = z.output<typeof CommitStepResultSchema>; // 导出提交分步结果类型

export const PushStepResultSchema = z.object({ // 定义推送分步结构化结果 Schema
  ok: z.boolean(), // 远端快进推送是否成功
  remote: z.string().optional(), // 实际解析出的唯一目标远端名
  branch: z.string().optional(), // 实际解析出的单一目标分支名
  error: z.string().optional(), // 失败时的脱敏错误说明
  code: GitActionErrorCodeSchema.optional(), // 失败时的受控错误码
}); // 结束 PushStepResultSchema 定义
export type PushStepResult = z.output<typeof PushStepResultSchema>; // 导出推送分步结果类型

export const GitActionOutputSchema = z.object({ // 定义 CONTRACT-MRP2001-01 结构化出参 Schema
  ok: z.boolean(), // 整体动作是否成功（Commit 成功而 Push 失败时为 false）
  action: z.enum([ // 回显执行的写动作类型
    "stageFile", // 文件级 Stage
    "unstageFile", // 文件级 Unstage
    "discardFile", // 文件级 Discard
    "stageHunk", // Hunk 级 Stage
    "unstageHunk", // Hunk 级 Unstage
    "discardHunk", // Hunk 级 Discard
    "commit", // 单仓 Commit/Amend/Commit&Push
    "push", // 单仓独立 Push
  ]), // 结束动作枚举
  repoId: z.string().min(1), // 目标子仓 ID
  /** action === "commit" 时返回（含 push: true 场景的分步提交结果）。 */
  commit: CommitStepResultSchema.optional(), // 可选提交分步结果
  /** action === "push" 或 (action === "commit" && input.push === true 且 commit 成功) 时返回。 */
  push: PushStepResultSchema.optional(), // 可选推送分步结果
  /** 自动清理的 reviewedHashes key 数量（仅 commit/discard 时出现）。 */
  prunedReviewedCount: z.number().int().nonnegative().optional(), // 可选已回收已阅记录计数
  code: GitActionErrorCodeSchema.optional(), // 顶层受控失败码
  error: z.string().optional(), // 顶层脱敏失败信息
}); // 结束 GitActionOutputSchema 定义
export type GitActionOutput = z.output<typeof GitActionOutputSchema>; // 导出单仓 Git 写操作出参类型

/**
 * CONTRACT-MRP2001-02：跨仓批量提交入参与出参 Schema（逐仓独立执行、不跨仓回滚、不包含 Push）。
 */
export const BatchCommitInputSchema = z.object({ // 定义跨仓批量提交入参 Schema
  workspaceId: z.string().min(1), // 所属多仓工作区 ID
  message: CommitMessageSchema, // 统一提交说明
  repoIds: z.array(z.string().min(1)).min(1, "请至少选择一个仓库").max(50), // 待提交子仓 ID 列表（1..50，服务端去重保序）
}); // 结束 BatchCommitInputSchema 定义
export type BatchCommitInput = z.output<typeof BatchCommitInputSchema>; // 导出批量提交入参类型

export const BatchCommitRepoResultSchema = z.object({ // 定义跨仓批量提交单仓明细结果 Schema
  repoId: z.string().min(1), // 子仓 ID
  alias: z.string().min(1), // 子仓展示别名
  ok: z.boolean(), // 该仓是否提交成功
  skipped: z.boolean().optional(), // W3：只读参考仓（reference）安全跳过标记
  sha: z.string().min(1).optional(), // 成功时的完整提交 SHA
  shortSha: z.string().min(1).optional(), // 成功时的短提交 SHA
  error: z.string().optional(), // 失败时的脱敏错误原因
  code: GitActionErrorCodeSchema.optional(), // 失败时的受控错误码
}); // 结束单仓明细 Schema 定义
export type BatchCommitRepoResult = z.output<typeof BatchCommitRepoResultSchema>; // 导出单仓明细类型

export const BatchCommitOutputSchema = z.object({ // 定义跨仓批量提交整体出参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  allSucceeded: z.boolean(), // 是否全部去重子仓均成功
  succeededCount: z.number().int().nonnegative(), // 成功子仓数量
  failedCount: z.number().int().nonnegative(), // 失败子仓数量
  results: z.array(BatchCommitRepoResultSchema), // 按去重后顺序排列的逐仓结果列表
}); // 结束 BatchCommitOutputSchema 定义
export type BatchCommitOutput = z.output<typeof BatchCommitOutputSchema>; // 导出跨仓批量提交出参类型

/**
 * CONTRACT-MRP2001-03：切换子仓对比基准分支入参与出参 Schema（仅改元数据不动工作树）。
 */
export const SetBaseBranchInputSchema = z.object({ // 定义切换对比基准入参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
  baseBranch: SafeBranchNameSchema, // 目标对比基准分支名（服务端按严格分支 ref 校验）
}); // 结束 SetBaseBranchInputSchema 定义
export type SetBaseBranchInput = z.output<typeof SetBaseBranchInputSchema>; // 导出切换对比基准入参类型

export const SetBaseBranchOutputSchema = z.object({ // 定义切换对比基准出参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
  baseBranch: SafeBranchNameSchema, // 生效后的基准分支名
  changed: z.boolean(), // 是否产生实际变更（幂等同值返回 false）
  meta: MultiRepoMetaSchema, // 双写完成后的最新工作区元数据快照
}); // 结束 SetBaseBranchOutputSchema 定义
export type SetBaseBranchOutput = z.output<typeof SetBaseBranchOutputSchema>; // 导出切换对比基准出参类型

/**
 * CONTRACT-MRP2001-04：文件已阅标记切换入参与出参 Schema（双写 reviewedHashes 并广播 metaFingerprint）。
 */
export const SetFileReviewedInputSchema = z.object({ // 定义文件已阅标记入参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
  path: SafeRelativeRepoPathSchema, // 目标文件仓库内相对路径
  reviewed: z.boolean(), // true 写入当前 worktreeHash，false 取消已阅删除对应 key
}); // 结束 SetFileReviewedInputSchema 定义
export type SetFileReviewedInput = z.output<typeof SetFileReviewedInputSchema>; // 导出文件已阅标记入参类型

export const SetFileReviewedOutputSchema = z.object({ // 定义文件已阅标记出参 Schema
  workspaceId: z.string().min(1), // 所属工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
  path: z.string().min(1), // 目标文件相对路径
  reviewed: z.boolean(), // 生效后的已阅状态
  worktreeHash: z.string().nullable(), // reviewed=true 时为 16 位组合指纹，false 时为 null
  reviewedHashes: z.record(z.string(), z.string()), // 双写完成后的最新全工作区 reviewedHashes 映射
}); // 结束 SetFileReviewedOutputSchema 定义
export type SetFileReviewedOutput = z.output<typeof SetFileReviewedOutputSchema>; // 导出文件已阅标记出参类型

/**
 * 改动原因：新增 MRA-001 规划方案与门控决策完整共享 DTO（CONTRACT-MRA001-01..05 / DEC-MRA001-03）；
 * 业务背景：保证 Client 与 Server 共用唯一 Zod 契约与 D-01..D-04 门控口径，严守零 `node:`/`react` 依赖（PlanBlockingCodeSchema / PlanBlockingIssueSchema / WorkspacePlanRepoSchema 已前置以便 MultiRepoMetaSchema 复用）。
 * 影响范围：shared/schema.ts、shared/rpc.ts 及相关 AI 规划模块。
 */
export const WorkspacePlanSchema = z.object({ // 完整工作区规划方案 DTO
  requirementText: z.string().max(20_000), // 脱敏后的原始需求输入（上限 20000）
  requirementSummary: z.string().max(4000), // 脱敏后的结构化需求摘要（上限 4000）
  hasSubstantiveText: z.boolean(), // 是否包含实质性需求正文（区分纯外链输入）
  externalOnlyFailedResolvedByUser: z.boolean().default(false), // 纯外链失败时是否已由用户主动手选/勾选/新增仓解除阻断（P1-02）
  externalRefs: z.array(ExternalRefSchema).max(50).default([]), // 外部引用列表（显式上限 50）
  title: z.string().trim().min(1).max(120), // 建议工作区标题
  slug: z.string().trim().min(1).max(64), // 建议工作区 slug
  workspaceKind: z.enum(["single", "multi"]), // 单仓原生模式或聚合多仓模式
  workspaceKindLockedMulti: z.boolean().default(false), // 是否由用户在单仓时手切锁定为 multi
  repos: z.array(WorkspacePlanRepoSchema).max(50), // 候选/选中仓库列表（显式上限 50）
  globalBlockingIssues: z.array(PlanBlockingIssueSchema).default([]), // 全局级阻断列表
  warnings: z.array(z.string()).default([]), // 非阻断告警提示列表
  melosIssueId: z.string().trim().min(1).max(128).optional(), // W3：关联 Melos 工单 ID
  melosIssueIdentifier: z.string().trim().min(1).max(64).optional(), // W3：关联 Melos 工单号
  melosProjectAlias: z.string().trim().min(1).max(128).optional(), // W3：关联 Melos 项目别名
  releaseOrder: ReleaseOrderSchema.optional(), // W3：建议发布顺序（<= 50）
  mapSnapshotId: z.string().trim().min(1).max(128).optional(), // W3：服务地图快照 ID
  planSource: PlanSourceSchema.optional(), // 规划来源（历史方案缺省保持向后兼容）
  queriedTools: PlanQueriedToolsSchema.optional(), // 实际调用的服务地图/本体只读工具清单
  fallbackReason: PlanFallbackReasonSchema.optional(), // 回退本地索引的原因说明（脱敏有界）
  seedContext: PlanningSeedContextSchema.optional(), // W3：规划种子上下文
}); // 结束 WorkspacePlanSchema
export type WorkspacePlan = z.output<typeof WorkspacePlanSchema>; // 导出规划方案类型

export const PlanGateDecisionSchema = z.object({ // 规划门控裁定结果（对应 D-01..D-04）
  targetState: z.enum(["PreviewReady", "PreviewBlocked", "Provisioning"]), // 目标前端状态
  canConfirm: z.boolean(), // 当前是否允许点击确认创建
  downgradedFromAutoCreate: z.boolean(), // 是否由免确认模式降级停留在预览页
  hasFailedExternalRefs: z.boolean(), // 是否存在读取失败的外部引用
  totalBlockingCount: z.number().int().nonnegative(), // 汇总有效阻断总数
  downgradeReason: z.string().nullable(), // 免确认降级时的脱敏中文原因
}); // 结束 PlanGateDecisionSchema
export type PlanGateDecision = z.output<typeof PlanGateDecisionSchema>; // 导出门控裁定类型

const MARKDOWN_EXTERNAL_LINK_DEST_REGEX = // 改动原因：将外链目标括号段正则改为 sticky（/iy）原地锚定匹配（CR-P1-10）；业务背景：消除每次检查时的 text.slice(j) 拷贝开销，保证 stripMarkdownExternalLinks 严格 O(n) 时间复杂度；影响范围：shared/schema.ts
  /\(\s*<?(?:https?:\/\/|www\.)[^)\s<>]+>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/iy; // 仅在指定 lastIndex 原地匹配 http(s)/www 外部目标与可选标题

function stripMarkdownExternalLinks(text: string): string { // 改动原因：升级为两遍严格 O(n) 栈配对表剥除含嵌套成对方括号的 Markdown 外链（CR-P1-10）；业务背景：解决每遇 `[` 重扫内层导致的深层无链接嵌套 `[[[...]]]` Θ(n²) 退化，同时保留嵌套链接阻断与未闭合外层不吞内层链接语义；影响范围：detectHasSubstantiveRequirementText
  const len = text.length; // 缓存输入长度避免循环内重复属性访问
  if (len === 0) return text; // 空串直接原样返回

  // 第一遍严格 O(n) 栈配对：单遍记录同行内每个 `[` 唯一对应的闭合 `]` 索引
  const matchClose = new Int32Array(len).fill(-1); // 预分配定长配对表，-1 表示无有效闭合方括号
  const openStack: number[] = []; // 维护当前行未闭合 `[` 索引栈
  let k = 0; // 第一遍线性扫描游标
  while (k < len) { // 单遍遍历全文，每字符最多访问一次
    const ch = text[k]; // 读取当前字符
    if (ch === "\r" || ch === "\n") { // Markdown 链接显示名不跨行，遇换行清空未闭合栈
      openStack.length = 0; // 重置当前行左方括号栈
      k += 1; // 步进 1 字符
      continue; // 进入下一字符
    } // 结束换行重置处理
    if (ch === "\\" && k + 1 < len) { // 跳过反斜杠转义字符（如 \[、\] 或 \\）
      const nextCh = text[k + 1]; // 检查紧随转义符后的字符
      if (nextCh === "\r" || nextCh === "\n") { // 若转义后紧跟换行仍需阻断跨行方括号配对
        openStack.length = 0; // 清空未闭合栈防止跨行匹配
      } // 结束转义换行保护
      k += 2; // 越过转义对步进 2 字符
      continue; // 进入下一字符
    } // 结束反斜杠转义跳过
    if (ch === "[") { // 遇到左方括号入栈等待同行右方括号配对
      openStack.push(k); // 记录当前 `[` 位置
    } else if (ch === "]" && openStack.length > 0) { // 遇到右方括号且栈非空时建立 O(1) 配对映射
      const openIdx = openStack.pop()!; // 弹出最近未闭合 `[` 索引
      matchClose[openIdx] = k; // 记录该 `[` 对应的闭合 `]` 位置
    } // 结束方括号栈配对分支
    k += 1; // 游标步进 1
  } // 结束第一遍栈配对扫描

  // 第二遍严格 O(n) 线性输出：O(1) 查配对表跳过完整外链，绝不对未命中目标的 `[` 重扫内层
  const lastCloseParenIdx = text.lastIndexOf(")"); // 预扫最后一个 `)` 位置，无闭合圆括号时 O(1) 跳过正则校验
  const chunks: string[] = []; // 按切片收集保留片段，避免高频逐字符拼接开销
  let cursor = 0; // 上次切出保留文本的起始偏移
  let i = 0; // 第二遍线性扫描游标
  while (i < len) { // 线性推进游标，每字符最多访问一次
    if (text[i] === "[") { // 命中潜在 Markdown 链接显示名起始 `[`
      const closeIdx = matchClose[i]; // O(1) 读取预先配对好的闭合 `]` 位置
      const destStart = closeIdx + 1; // 外链目标括号段的预期起始位置
      if (closeIdx !== -1 && destStart < lastCloseParenIdx && text[destStart] === "(") { // 仅当存在配对 `]` 且紧邻 `(`（且后续存在 `)`）时才检查外链目标
        MARKDOWN_EXTERNAL_LINK_DEST_REGEX.lastIndex = destStart; // 将 sticky 正则锚定到 `(` 原地匹配，零切片拷贝
        const destMatch = MARKDOWN_EXTERNAL_LINK_DEST_REGEX.exec(text); // 校验是否为 `(https?://...)` 或 `(www....)` 外链目标
        if (destMatch) { // 完整命中 `[...](https://...)`（含任意层嵌套成对方括号）
          if (i > cursor) chunks.push(text.slice(cursor, i)); // 追加当前链接前未输出的保留文本
          chunks.push(" "); // 用单空格整段替换完整外链引用
          i = destStart + destMatch[0].length; // 游标直接越过闭合 `)` 继续扫描
          cursor = i; // 同步更新保留文本起始偏移
          continue; // 跳至链接之后继续扫描
        } // 结束外链目标命中处理
      } // 结束闭合方括号与 `(` 前置校验
    } // 结束 `[` 分支判断
    i += 1; // 未命中外链时仅步进 1 字符，保留外层未配对或无目标 `[` 以便继续检测内层链接
  } // 结束第二遍线性扫描
  if (cursor === 0) return text; // 全文无 Markdown 外链剥离时零拷贝直接返回原串
  if (cursor < len) chunks.push(text.slice(cursor)); // 追加尾部剩余保留文本
  return chunks.join(""); // 合并切片返回已完整剥除嵌套 Markdown 外链的文本
} // 结束 stripMarkdownExternalLinks

/**
 * 改动原因：新增从原始需求文本确定性判定实质需求正文的共享纯函数（CR-P1-10 / D-03）；
 * 业务背景：防止模型对纯单号或纯外链输入自报 `hasSubstantiveText: true` 绕过 D-03 强阻断；剥离 URL、外链原文、常见单号与纯引导词后仅当仍含实质需求描述时才返回 true。
 * 影响范围：shared/schema.ts、server/ai-planner.ts 与 server/plan-hydrator.ts。
 */
export function detectHasSubstantiveRequirementText( // 从原始需求文本与外链列表确定性判定是否包含实质需求正文
  requirementText: string, // 原始需求输入文本
  externalRefs: ReadonlyArray<{ readonly raw: string }> = [], // 外链引用列表（用于剥离已识别外链原文）
): boolean { // 返回确定性布尔值：纯单号/纯链接返回 false，含实质需求描述返回 true
  let remaining = requirementText.trim(); // 清理首尾空白
  if (!remaining) return false; // 空白文本直接判定无实质正文

  // 1. 改动原因：通过平衡方括号扫描整体剥除支持嵌套方括号显示名的 Markdown 链接及裸尖括号链接（CR-P1-10）；业务背景：防止纯 Markdown 外链（如 `[[MRA-100] 订单重构](https://...)`）残留显示名称被误判为实质需求正文，绕过 D-03 纯外链失败强阻断；影响范围：shared/schema.ts、server/ai-planner.ts、server/plan-hydrator.ts
  remaining = stripMarkdownExternalLinks(remaining); // 整段剥除含嵌套成对方括号显示名的 Markdown 外链引用
  remaining = remaining.replace(/<\s*(?:https?:\/\/|www\.)[^>\s]+\s*>/gi, " "); // 整段剥除尖括号包裹的裸外部链接

  // 2. 剥离所有 HTTP(S) 与 www 链接
  remaining = remaining.replace(/(?:https?:\/\/|www\.)[^\s<>()\[\]"']+/gi, " "); // 移除纯 URL 文本

  // 3. 剥离已登记的 externalRefs[].raw 原文（长串优先避免短串截断长串）
  const sortedRaws = externalRefs
    .map((ref) => ref.raw.trim()) // 清理空白
    .filter((raw) => raw.length > 0) // 过滤空串
    .sort((a, b) => b.length - a.length); // 按长度降序排列
  for (const raw of sortedRaws) { // 逐项从原文中剔除
    const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); // 转义正则元字符
    remaining = remaining.replace(new RegExp(escaped, "gi"), " "); // 忽略大小写剔除外链原文
  } // 结束外链原文剥离

  // 4. 剥离常见工单号 / Issue / PR / MR 编号与纯数字单号
  remaining = remaining
    .replace(/\b[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+[#!]?\d+\b/g, " ") // 剥离 org/repo#123 形式引用
    .replace(/\b(?:PR|MR|ISSUE|BUG|REQ|TASK|TICKET|JIRA|TAPD|STORY)[#!:\s-]*\d+\b/gi, " ") // 剥离 PR#123、REQ-404 等显式单号
    .replace(/\b[A-Za-z]{2,12}-\d{1,10}\b/g, " ") // 剥离 MRA-001、PAY-1234 等通用项目单号
    .replace(/(?:^|[\s([{:：,，;；])[#!]\d+\b/g, " ") // 剥离 #404、!123 等短引用号
    .replace(/(?:^|[\s([{:：,，;；])\d{4,12}(?=$|[\s)\]}:：,，;；.。])/g, " "); // 剥离独立 4-12 位纯数字单号

  // 5. 剥离不含业务语义的礼貌/引用引导短语与标点符号
  remaining = remaining
    .replace(
      /(?:需求单号|需求链接|需求文档|工单号|单号|工单|需求|链接如下|见链接|链接|文档|详情|请查看|请看|帮我看一下|帮我处理一下|帮我看下|看下|看一下|参考|详见|处理一下|处理|查看|如下|please\s+check|please\s+see|see\s+also|see|check|ref|reference|ticket|issue|link|url|doc|pr|mr)/gi,
      " ",
    ) // 移除纯引用引导词
    .replace(/[\s\p{P}\p{S}]+/gu, ""); // 移除空白、标点与符号字符

  return remaining.length >= 2; // 仅当剥离外链、单号与纯引导词后仍有实质正文字符时返回 true
} // 结束 detectHasSubstantiveRequirementText

/**
 * 改动原因：新增前后端共享纯函数门控判定 `evaluatePlanGate`（DEC-MRA001-03 / D-01..D-04 / P1-02 / CR-P1-10）。
 * 业务背景：统一汇总全局阻断与已选仓阻断，从原始需求文本确定性复核 `hasSubstantiveText` 并强制执行 D-03 纯外链失败阻断（不可被模型自报 `hasSubstantiveText=true` 或预选 `selected=true` 绕过，仅可由 `externalOnlyFailedResolvedByUser=true` 或真实实质正文解除）及 D-04 外链失败免确认降级。
 * 影响范围：shared/schema.ts、server/plan-hydrator.ts 与 client/wizard/ai-workspace-model.ts。
 */
export function evaluatePlanGate(plan: WorkspacePlan, autoCreate: boolean): PlanGateDecision { // 确定性评估规划方案门控状态
  const selectedRepos = plan.repos.filter((repo) => repo.selected); // 仅统计已勾选仓库的阻断项
  const hasFailedExternalRefs = plan.externalRefs.some((ref) => ref.status === "failed"); // 判断是否存在读取失败的外链
  const effectiveHasSubstantiveText = // 改动原因：结合原始需求文本确定性复核实质正文标记（CR-P1-10）；业务背景：阻断模型对纯单号/纯链接撒谎返回 hasSubstantiveText=true 绕过 D-03；影响范围：evaluatePlanGate
    plan.hasSubstantiveText && detectHasSubstantiveRequirementText(plan.requirementText, plan.externalRefs); // 仅当文本确实含实质正文时才视为有效正文

  // 剥离动态派生类全局阻断码后按当前事实重新计算，确保前端置 externalOnlyFailedResolvedByUser 或增删选仓后立即一致
  const staticGlobalBlockingCount = plan.globalBlockingIssues.filter( // 保留其余全局阻断（如 invalid_slug/duplicate_alias/clone_base_dir_not_directory）
    (issue) => issue.code !== "no_repos_selected" && issue.code !== "external_only_fetch_failed", // 排除由本函数权威判定的两类动态全局阻断
  ).length; // 计算静态全局阻断数

  const needNoRepoBlock = selectedRepos.length === 0 ? 1 : 0; // 0 选中仓强制记 no_repos_selected
  const needExternalOnlyBlock = // D-03：无实质正文 + 存在失败外链 + 未被用户显式解除，即使模型自报 hasSubstantiveText=true 或预选 selected=true 也必须强制阻断
    !effectiveHasSubstantiveText && hasFailedExternalRefs && !plan.externalOnlyFailedResolvedByUser ? 1 : 0; // 计算纯外链失败阻断

  let selectedRepoBlockingCount = 0; // 累计已选仓的仓级阻断数（含 remote_branch_probe_failed / remote_default_branch_unresolved 等）
  for (const repo of selectedRepos) { // 遍历已勾选仓库
    selectedRepoBlockingCount += repo.blockingIssues.length; // 累加仓级阻断条目数
  } // 结束仓级阻断统计

  const totalBlockingCount = staticGlobalBlockingCount + needNoRepoBlock + needExternalOnlyBlock + selectedRepoBlockingCount; // 汇总有效阻断总数

  if (totalBlockingCount > 0) { // D-03：存在任一阻断 -> 强制 PreviewBlocked 且禁确认
    const reasonText = needExternalOnlyBlock > 0 // 优先说明纯外链失败原因
      ? "外部需求引用读取失败且缺少实质需求正文，请手动选仓或补充需求说明后再确认" // 纯外链失败降级说明
      : "当前方案存在阻塞项，已降级停留在预览页请修正后再确认"; // 通用阻塞降级说明
    return { // 返回阻断裁定
      targetState: "PreviewBlocked", // 阻断预览态
      canConfirm: false, // 禁止确认创建
      downgradedFromAutoCreate: autoCreate, // 免确认模式下标记降级
      hasFailedExternalRefs, // 透传外链失败标志
      totalBlockingCount, // 返回阻断总数
      downgradeReason: autoCreate ? reasonText : null, // 仅免确认降级时提供降级文案
    }; // 结束阻断返回
  } // 结束 D-03 阻断分支

  if (hasFailedExternalRefs) { // D-04：0 阻断但存在失败外链 -> PreviewReady（可人工确认，免确认必降级）
    return { // 返回外链告警降级裁定
      targetState: "PreviewReady", // 停留预览页等待人工确认
      canConfirm: true, // 允许用户核对后手动确认
      downgradedFromAutoCreate: autoCreate, // 免确认模式强制降级
      hasFailedExternalRefs: true, // 高亮外链失败告警
      totalBlockingCount: 0, // 无阻断项
      downgradeReason: autoCreate ? "部分外部引用读取失败，已降级停留在预览页请人工核对后确认" : null, // 降级说明
    }; // 结束 D-04 返回
  } // 结束 D-04 分支

  return { // D-02 / D-01：0 阻断且 0 失败外链且 >=1 选中仓
    targetState: autoCreate ? "Provisioning" : "PreviewReady", // 免确认直建或默认停预览
    canConfirm: true, // 允许确认
    downgradedFromAutoCreate: false, // 未发生降级
    hasFailedExternalRefs: false, // 无失败外链
    totalBlockingCount: 0, // 零阻断
    downgradeReason: null, // 无降级原因
  }; // 结束正常裁定返回
} // 结束 evaluatePlanGate

// CONTRACT-MRA001-01: multi_repo.ai_plan_watch (Subscription)
export const AiPlanWatchInputSchema = z.object({ // AI 规划流订阅入参
  jobId: z.string().trim().min(1).max(64), // 客户端生成的唯一任务 ID
  requirementText: z.string().trim().min(1).max(20_000), // 需求文本（trim 后 1..20000 字符）
  autoCreate: z.boolean().default(false), // 是否勾选免确认直建
  plannerProfileIdOverride: z.string().min(1).optional(), // 可选按次覆写 Planner Profile ID
  timeoutMs: z.number().int().min(10_000).max(300_000).optional(), // 可选规划超时毫秒数（服务端默认 90_000）
}); // 结束 AiPlanWatchInputSchema
export type AiPlanWatchInput = z.output<typeof AiPlanWatchInputSchema>; // 导出规划入参类型

export const AiPlanEventSchema = z.discriminatedUnion("type", [ // AI 规划流事件判别联合
  z.object({ // 阶段进度事件
    type: z.literal("progress"), // 事件类型
    jobId: z.string(), // 任务 ID
    stage: z.enum(["validating", "indexing", "spawning_planner", "planning", "mcp_reading", "parsing", "repairing", "hydrating"]), // 规划阶段枚举
    message: z.string(), // 脱敏进度说明
    timestamp: z.string(), // ISO 时间戳
  }), // 结束 progress 事件
  z.object({ // 非阻断告警事件
    type: z.literal("warning"), // 事件类型
    jobId: z.string(), // 任务 ID
    code: z.enum(["profile_fallback", "readonly_profile_fallback", "mcp_server_stripped", "index_truncated", "permission_denied", "write_tool_observed"]), // 告警码枚举
    message: z.string(), // 脱敏告警说明
  }), // 结束 warning 事件
  z.object({ // 规划与水合成功终态事件
    type: z.literal("plan_ready"), // 事件类型
    jobId: z.string(), // 任务 ID
    plan: WorkspacePlanSchema, // 已水合规划方案
    gate: PlanGateDecisionSchema, // 服务端权威门控裁定
    usedProvider: z.string(), // 实际执行规划的 Provider
    usedModeId: z.string().min(1), // 实际生效的已验证只读/受限模式 ID
  }), // 结束 plan_ready 事件
  z.object({ // 主动取消终态事件
    type: z.literal("cancelled"), // 事件类型
    jobId: z.string(), // 任务 ID
    message: z.string(), // 取消说明
  }), // 结束 cancelled 事件
  z.object({ // 规划失败终态事件
    type: z.literal("failed"), // 事件类型
    jobId: z.string(), // 任务 ID
    code: z.enum(["no_available_provider", "readonly_isolation_unavailable", "timeout", "invalid_plan_output", "planner_error", "internal_error"]), // 失败码枚举
    message: z.string(), // 脱敏失败说明
  }), // 结束 failed 事件
]); // 结束 AiPlanEventSchema
export type AiPlanEvent = z.output<typeof AiPlanEventSchema>; // 导出规划事件类型

// CONTRACT-MRA001-02: multi_repo.ai_plan_hydrate (RPC)
export const AiPlanHydrateInputSchema = z.object({ // 预览编辑后的确定性水合入参
  plan: WorkspacePlanSchema, // 待水合方案
  autoCreate: z.boolean().default(false), // 当前是否勾选免确认直建
}); // 结束 AiPlanHydrateInputSchema
export type AiPlanHydrateInput = z.output<typeof AiPlanHydrateInputSchema>; // 导出水合入参类型

export const AiPlanHydrateOutputSchema = z.object({ // 确定性水合出参
  plan: WorkspacePlanSchema, // 水合后的权威方案
  gate: PlanGateDecisionSchema, // 最新门控裁定
}); // 结束 AiPlanHydrateOutputSchema
export type AiPlanHydrateOutput = z.output<typeof AiPlanHydrateOutputSchema>; // 导出水合出参类型

// CONTRACT-MRA001-03: multi_repo.ai_provision_watch (Subscription)
export const AiProvisionWatchInputSchema = z.object({ // AI 落盘流订阅入参
  jobId: z.string().trim().min(1).max(64), // 客户端唯一落盘任务 ID
  plan: WorkspacePlanSchema, // 用户确认或免确认直建的规划方案
  startLead: z.boolean().default(true), // 是否在建区后启动 Lead 会话
  leadProfileIdOverride: z.string().min(1).optional(), // 可选按次覆写 Lead Profile ID
}); // 结束 AiProvisionWatchInputSchema
export type AiProvisionWatchInput = z.output<typeof AiProvisionWatchInputSchema>; // 导出落盘入参类型

export const LeadDeliveryStatusSchema = z.enum(["skipped", "sent", "create_failed", "send_failed", "send_cancelled"]); // Lead 建/发结果五态
export type LeadDeliveryStatus = z.output<typeof LeadDeliveryStatusSchema>; // 导出 Lead 投递状态类型

export const AiProvisionEventSchema = z.discriminatedUnion("type", [ // AI 落盘流事件判别联合
  z.object({ // 分阶段进度事件
    type: z.literal("progress"), // 事件类型
    jobId: z.string(), // 任务 ID
    stage: z.enum(["preflight", "cloning", "registering", "fetching", "creating_worktrees", "creating_workspace", "creating_lead", "sending_lead_prompt"]), // 落盘阶段枚举
    repoKey: z.string().optional(), // 当前处理的仓库 key
    message: z.string(), // 脱敏进度说明
    completedRepos: z.number().int().nonnegative(), // 已完成仓库数
    totalRepos: z.number().int().nonnegative(), // 总仓库数
    timestamp: z.string(), // ISO 时间戳
  }), // 结束 progress 事件
  z.object({ // 落盘期非阻断告警事件
    type: z.literal("warning"), // 事件类型
    jobId: z.string(), // 任务 ID
    code: z.enum(["lead_profile_fallback", "metadata_fallback_applied"]), // 告警码枚举
    message: z.string(), // 脱敏告警说明
  }), // 结束 warning 事件
  z.object({ // 越过 ProvisionCommitPoint 事件（workspaces.create 与 metadata 持久化均已确认）
    type: z.literal("committed"), // 事件类型
    jobId: z.string(), // 任务 ID
    workspaceId: z.string().min(1), // 新建工作区 ID
    workspaceKind: z.enum(["single", "multi"]), // 工作区形态
    rootDir: z.string().min(1), // 工作区根目录
  }), // 结束 committed 事件
  z.object({ // Lead 会话已创建事件（首条消息发送前发出）
    type: z.literal("lead_created"), // 事件类型
    jobId: z.string(), // 任务 ID
    workspaceId: z.string().min(1), // 所属工作区 ID
    leadAgentId: z.string().min(1), // 新建唯一 Lead Agent ID
  }), // 结束 lead_created 事件
  z.object({ // 落盘完成终态事件（含分界点后 Lead 异常告警态）
    type: z.literal("completed"), // 事件类型
    jobId: z.string(), // 任务 ID
    workspaceId: z.string().min(1), // 工作区 ID
    workspaceKind: z.enum(["single", "multi"]), // 工作区形态
    rootDir: z.string().min(1), // 工作区根目录
    leadStatus: LeadDeliveryStatusSchema, // Lead 投递状态
    leadAgentId: z.string().nullable(), // Lead Agent ID（跳过或创建失败时为 null）
    leadMessageId: z.string().nullable(), // 固定幂等消息 ID（供失败重发复用）
    leadWarning: z.string().nullable(), // 非阻断告警文案
  }), // 结束 completed 事件
  z.object({ // 分界点前失败或取消后的回滚终态事件
    type: z.literal("rolled_back"), // 事件类型
    jobId: z.string(), // 任务 ID
    reason: z.enum(["cancelled", "clone_failed", "register_failed", "fetch_failed", "post_fetch_branch_conflict", "worktree_failed", "workspace_create_failed", "metadata_persist_failed", "preflight_blocked"]), // 回滚原因枚举
    failedRepoKey: z.string().nullable(), // 触发失败的仓库 key
    message: z.string(), // 脱敏失败说明
    rollbackClean: z.boolean(), // 是否全部本地回滚与宿主 archive 补偿均零失败
    orphanedWorkspaceId: z.string().nullable().default(null), // 宿主 archive() 补偿失败时暴露的孤儿工作区 ID（P1-05）
    cleanupErrors: z.array(z.string()), // 回滚或补偿失败明细列表
    preservedClonedPaths: z.array(z.string()), // 已保留的有效公共克隆目录路径列表
    rehydratedPlan: WorkspacePlanSchema, // 回滚后自动重新水合的最新方案
    rehydratedGate: PlanGateDecisionSchema, // 回滚后自动重算的最新门控裁定
  }), // 结束 rolled_back 事件
]); // 结束 AiProvisionEventSchema
export type AiProvisionEvent = z.output<typeof AiProvisionEventSchema>; // 导出落盘事件类型

// CONTRACT-MRA001-04 & 05: multi_repo.ai_cancel_job & multi_repo.ai_resend_lead (RPC)
export const AiCancelJobInputSchema = z.object({ // 取消活跃 AI 任务入参
  jobId: z.string().trim().min(1).max(64), // 目标任务 ID
}); // 结束 AiCancelJobInputSchema
export type AiCancelJobInput = z.output<typeof AiCancelJobInputSchema>; // 导出取消入参类型

export const AiCancelJobOutputSchema = z.object({ // 取消活跃 AI 任务出参
  jobId: z.string(), // 目标任务 ID
  accepted: z.boolean(), // 是否成功受理取消请求
  state: z.enum(["cancelling", "post_commit_lead_only", "not_found_or_finished"]), // 当前取消状态反馈
}); // 结束 AiCancelJobOutputSchema
export type AiCancelJobOutput = z.output<typeof AiCancelJobOutputSchema>; // 导出取消出参类型

export const AiResendLeadInputSchema = z.object({ // 分界点后单点重发 Lead 首条需求消息入参
  workspaceId: z.string().min(1), // 已提交工作区 ID
  leadAgentId: z.string().min(1), // 已创建唯一 Lead Agent ID
  messageId: z.string().min(1).max(128), // 固定幂等消息 ID
}); // 结束 AiResendLeadInputSchema
export type AiResendLeadInput = z.output<typeof AiResendLeadInputSchema>; // 导出重发入参类型

export const AiResendLeadOutputSchema = z.object({ // 重发 Lead 首条需求消息出参
  sent: z.boolean(), // 是否投递成功
  leadAgentId: z.string(), // Lead Agent ID
  messageId: z.string(), // 固定消息 ID
  error: z.string().nullable(), // 失败时的脱敏错误文案
}); // 结束 AiResendLeadOutputSchema
export type AiResendLeadOutput = z.output<typeof AiResendLeadOutputSchema>; // 导出重发出参类型

/**
 * CONTRACT-MRS001-03：移除成员服务前安全预检（活跃 Agent、活跃 Terminal、双维度 Git 安全与移除资格）。
 */
export const ActiveBlockingAgentSchema = z.object({ // 定义阻断移除的活跃会话描述 Schema
  agentId: z.string().min(1), // 阻断会话 ID
  title: z.string().nullable(), // 阻断会话标题
  status: z.enum(["running", "initializing", "active_turn"]), // active_turn 覆盖 idle 但 activeTurn 非空边缘态
  matchReason: z.enum([ // 7 级归属判定命中的原因枚举（legacy multi-repo-alias 映射为 label_alias）
    "metadata_alias",
    "label_alias",
    "metadata_repo_id",
    "label_repo_id",
    "cwd",
    "metadata_worktree",
  ]),
}); // 结束 ActiveBlockingAgentSchema 定义
export type ActiveBlockingAgent = z.output<typeof ActiveBlockingAgentSchema>; // 导出活跃阻断 Agent 类型

export const ActiveBlockingTerminalSchema = z.object({ // 定义阻断移除的活跃终端描述 Schema
  terminalId: z.string().min(1), // 终端 ID
  name: z.string(), // 终端名称
  cwd: z.string(), // 终端启动目录
}); // 结束 ActiveBlockingTerminalSchema 定义
export type ActiveBlockingTerminal = z.output<typeof ActiveBlockingTerminalSchema>; // 导出活跃阻断终端类型

export const TerminalCheckStatusSchema = z.enum(["ok", "unsupported", "error"]); // 定义终端能力检测状态枚举
export type TerminalCheckStatus = z.output<typeof TerminalCheckStatusSchema>; // 导出终端检测状态类型

export const PreDetachCheckInputSchema = z.object({ // 定义移除前预检入参 Schema（CONTRACT-MRS001-03）
  workspaceId: z.string().min(1), // 所属多仓工作区 ID
  repoId: z.string().min(1), // 待评估子仓 ID
}); // 结束 PreDetachCheckInputSchema 定义
export type PreDetachCheckInput = z.output<typeof PreDetachCheckInputSchema>; // 导出预检入参类型

export const PreDetachCheckOutputSchema = z.object({ // 定义移除前预检出参 Schema（CONTRACT-MRS001-03）
  workspaceId: z.string().min(1), // 所属多仓工作区 ID
  repoId: z.string().min(1), // 目标子仓 ID
  alias: SafeAliasSchema, // 目标子仓别名
  repoCount: z.number().int().nonnegative(), // 当前工作区成员总数
  isLastRepo: z.boolean(), // 是否仅剩最后一个成员（true 时禁止移除）
  safety: RepoArchiveCheckItemSchema, // 完整 evaluateRepoArchiveSafety 指标
  aheadOfBaseCount: z.number().int().nonnegative().nullable(), // evaluateRepoDetachSafety 独立核验领先 baseBranch 的提交数，不可解析时为 null
  aheadOfBaseUnknown: z.boolean(), // 无法解析 target.baseBranch 时为 true（绝不因 upstream 短路）
  detachSafeToRemove: z.boolean(), // safety.safeToRemove && (aheadOfBaseCount ?? 0) === 0 && !aheadOfBaseUnknown
  blockingAgents: z.array(ActiveBlockingAgentSchema), // 占用目标子仓的活跃会话清单
  blockingTerminals: z.array(ActiveBlockingTerminalSchema), // 占用目标子仓或其子目录的活跃终端清单
  rootTerminalsCount: z.number().int().nonnegative(), // 位于聚合根目录的非阻断终端数量
  terminalCheckStatus: TerminalCheckStatusSchema, // 终端能力检查状态（ok/unsupported/error）
  terminalCheckVerified: z.boolean(), // terminalCheckStatus === "ok" 时为 true
  terminalCheckMessage: z.string().optional(), // 终端能力不可用或出错时的脱敏提示说明
  canDetachClean: z.boolean(), // 无阻断、非末仓、双维度安全且终端已验证时为 true
  canDetachWithTerminalWarning: z.boolean(), // 无已知阻断、非末仓、双维度安全但终端未验证时为 true
  canForceDetach: z.boolean(), // 非末仓且无活跃会话/终端阻断时为 true
}); // 结束 PreDetachCheckOutputSchema 定义
export type PreDetachCheckOutput = z.output<typeof PreDetachCheckOutputSchema>; // 导出移除前预检出参类型

/**
 * CONTRACT-MRS001-05：存量原生单仓升级多仓与幂等 Handoff 重试 Schema。
 */
export const UpgradeHandoffResultSchema = z.object({ // 定义单仓升级 Handoff 结果 Schema
  status: z.enum(["succeeded", "skipped", "failed"]), // Handoff 执行结果状态
  sourceAgentId: z.string().min(1).optional(), // 源会话 ID
  newAgentId: z.string().min(1).optional(), // 新建目标 Lead 会话 ID
  error: z.string().optional(), // 失败时的脱敏错误原因
}); // 结束 UpgradeHandoffResultSchema 定义
export type UpgradeHandoffResult = z.output<typeof UpgradeHandoffResultSchema>; // 导出升级 Handoff 结果类型

export const UpgradeToMultiRepoInputSchema = z.object({ // 定义原生单仓升级多仓入参 Schema（CONTRACT-MRS001-05）
  sourceWorkspaceId: z.string().min(1), // 源原生单仓工作区 ID
  title: z.string().trim().min(1).max(120), // 新多仓工作区展示标题
  slug: SafeSlugSchema, // 新多仓工作区目录名
  sourceAlias: SafeAliasSchema.optional(), // 可选源仓别名覆盖
  sourceBranch: SafeBranchNameSchema, // 基于源 HEAD 新建的特性分支名
  expectedHeadSha: z.string().regex(/^[0-9a-f]{40}$/i).optional(), // 来自预检的 40 位 HEAD SHA，锁内漂移拒 [SOURCE_HEAD_CHANGED]
  additionalRepos: z.array(CreateRepoSpecSchema).min(1), // 至少追加 1 个兄弟服务仓
  handoff: z // 上下文交接配置（默认启用）
    .object({
      enabled: z.boolean().default(true), // 是否执行独立 Handoff
      sourceAgentId: z.string().min(1).optional(), // 指定源会话 ID
    })
    .default({ enabled: true }), // 缺省启用 Handoff
}); // 结束 UpgradeToMultiRepoInputSchema 定义
export type UpgradeToMultiRepoInput = z.output<typeof UpgradeToMultiRepoInputSchema>; // 导出升级入参输出类型
export type UpgradeToMultiRepoRawInput = z.input<typeof UpgradeToMultiRepoInputSchema>; // 导出升级原始入参类型

export const UpgradeToMultiRepoOutputSchema = z.object({ // 定义原生单仓升级多仓出参 Schema（CONTRACT-MRS001-05）
  workspaceId: z.string().min(1), // 新建多仓工作区 ID
  meta: MultiRepoMetaSchema, // 新多仓元数据（含 upgradedFrom）
  handoff: UpgradeHandoffResultSchema, // 独立容错边界返回的 Handoff 结果
}); // 结束 UpgradeToMultiRepoOutputSchema 定义
export type UpgradeToMultiRepoOutput = z.output<typeof UpgradeToMultiRepoOutputSchema>; // 导出升级出参类型

export const RetryUpgradeHandoffInputSchema = z.object({ // 定义重试升级 Handoff 入参 Schema（CONTRACT-MRS001-05）
  targetWorkspaceId: z.string().min(1), // 目标多仓工作区 ID
  sourceWorkspaceId: z.string().min(1), // 源单仓工作区 ID（用于锁内严格源绑定校验）
  sourceAgentId: z.string().min(1), // 源会话 ID（必须命中已持久化源绑定）
}); // 结束 RetryUpgradeHandoffInputSchema 定义
export type RetryUpgradeHandoffInput = z.output<typeof RetryUpgradeHandoffInputSchema>; // 导出重试入参类型

export const RetryUpgradeHandoffOutputSchema = z.object({ // 定义重试升级 Handoff 出参 Schema（CONTRACT-MRS001-05）
  targetWorkspaceId: z.string().min(1), // 目标多仓工作区 ID
  handoff: UpgradeHandoffResultSchema, // 本次幂等重试结果
}); // 结束 RetryUpgradeHandoffOutputSchema 定义
export type RetryUpgradeHandoffOutput = z.output<typeof RetryUpgradeHandoffOutputSchema>; // 导出重试出参类型

/**
 * CONTRACT-MRS001-06：零 FS Watcher 全局轻量拓扑变更事件 Schema。
 */
export const TopologyChangedActionSchema = z.enum(["created", "attached", "detached", "archived", "upgraded"]); // 定义 5 类拓扑变更动作枚举
export type TopologyChangedAction = z.output<typeof TopologyChangedActionSchema>; // 导出拓扑动作类型

export const TopologyChangedEventSchema = z.object({ // 定义结构化拓扑变更事件 Schema（CONTRACT-MRS001-06）
  workspaceId: z.string().min(1), // 发生变更的多仓工作区 ID
  action: TopologyChangedActionSchema, // 拓扑变更动作
  repoCount: z.number().int().nonnegative(), // 变更后的成员仓数量
  updatedAt: z.string().min(1), // ISO-8601 UTC 发生时间
}); // 结束 TopologyChangedEventSchema 定义
export type TopologyChangedEvent = z.output<typeof TopologyChangedEventSchema>; // 导出结构化拓扑事件类型

/**
 * CONTRACT-MRS001-07：存量原生单仓升级前只读权威预检 Schema。
 */
export const UpgradeCandidateAgentSchema = z.object({ // 定义可移交的源单仓候选活跃会话 Schema
  agentId: z.string().min(1), // 候选会话 ID
  title: z.string().nullable(), // 候选会话标题
  status: z.string().min(1), // 候选会话当前状态
  provider: z.string().min(1).optional(), // 候选会话模型提供方
  model: z.string().min(1).optional(), // 候选会话模型 ID
  parentAgentId: z.string().min(1).nullable().optional(), // 父会话 ID（null/undefined 表示主会话优先）
  updatedAt: z.string().min(1), // 最近更新时间（用于同级降序排序）
}); // 结束 UpgradeCandidateAgentSchema 定义
export type UpgradeCandidateAgent = z.output<typeof UpgradeCandidateAgentSchema>; // 导出候选会话类型

export const PreUpgradeCheckInputSchema = z.object({ // 定义单仓升级预检入参 Schema（CONTRACT-MRS001-07）
  sourceWorkspaceId: z.string().min(1), // 待预检源工作区 ID
  slug: SafeSlugSchema.optional(), // 可选用户已输入的 slug，用于动态刷新主干/detached 建议分支
}); // 结束 PreUpgradeCheckInputSchema 定义
export type PreUpgradeCheckInput = z.output<typeof PreUpgradeCheckInputSchema>; // 导出单仓升级预检入参类型

export const PreUpgradeCheckOutputSchema = z.object({ // 定义单仓升级预检出参 Schema（CONTRACT-MRS001-07）
  isUpgradable: z.boolean(), // 是否符合原生 Git 单仓升级条件
  reason: z.string().optional(), // 不可升级时的明确原因
  sourceWorkspaceId: z.string().min(1), // 源工作区 ID
  projectId: z.string().min(1).optional(), // 所属注册项目 ID
  repoRoot: z.string().min(1).optional(), // 经 --git-common-dir 还原的真实主仓根路径
  currentBranch: z.string().min(1).nullable().optional(), // 当前分支名，detached HEAD 为 null
  headSha: z.string().min(1).optional(), // 当前 40 位 HEAD 提交 SHA
  defaultBranch: z.string().min(1).optional(), // 主仓默认分支名
  isDirty: z.boolean(), // 实时工作区是否存在未提交改动
  stagedCount: z.number().int().nonnegative(), // 已暂存文件数
  unstagedCount: z.number().int().nonnegative(), // 未暂存改动文件数
  untrackedCount: z.number().int().nonnegative(), // 未跟踪文件数
  suggestedSourceBranch: SafeBranchNameSchema.optional(), // 自动避让本地已占分支的建议新分支名
  candidateAgents: z.array(UpgradeCandidateAgentSchema), // 过滤并排序后的候选源会话列表
  defaultSourceAgentId: z.string().min(1).optional(), // 默认推荐移交的源会话 ID
}); // 结束 PreUpgradeCheckOutputSchema 定义
export type PreUpgradeCheckOutput = z.output<typeof PreUpgradeCheckOutputSchema>; // 导出单仓升级预检出参类型

/**
 * 改动原因：新增 MRA-002 务实瘦身版 7 个独立 RPC 与 1 个实时进度 Subscription 共享契约 Schema；
 * 业务背景：支撑秒建空多仓工作区、只读规划会话启动/重试、补充需求、确认并后台建仓、取消建仓、放弃空仓与进度订阅；
 * 影响范围：shared/schema.ts、shared/rpc.ts 及后续 T2/T3 模块。
 */
export const StartAiSessionPlanningInputSchema = z.object({ // 秒建空多仓并启动只读规划会话入参 Schema
  requirementText: z.string().trim().min(1, "需求描述不能为空").max(20_000), // 必填需求描述（1..20000 字符）
  title: z.string().trim().min(1).max(120).optional(), // 可选工作区展示标题（缺省由服务端从需求派生）
  slug: SafeSlugSchema.optional(), // 可选工作区目录 slug（缺省由服务端安全生成）
  plannerProfileIdOverride: z.string().trim().min(1).max(128).optional(), // 可选按次覆写只读规划 Profile ID
  melosIssueId: z.string().trim().min(1).max(128).optional(), // W3：关联 Melos 工单 ID（供 melos-hub 透传）
  melosIssueIdentifier: z.string().trim().min(1).max(64).optional(), // W3：关联 Melos 工单号
  melosProjectAlias: z.string().trim().min(1).max(128).optional(), // W3：关联 Melos 项目别名
  releaseOrder: ReleaseOrderSchema.optional(), // W3：可选初始建议发布顺序（<= 50）
  mapSnapshotId: z.string().trim().min(1).max(128).optional(), // W3：可选初始服务地图快照 ID
  seedContext: PlanningSeedContextSchema.optional(), // W3：为 melos-hub 多仓吃单预留的种子上下文
  assistantOrigin: z.never().optional(), // S4：普通规划公开契约严禁接收未核验 assistantOrigin，必须走专用来源核验入口 assistant_plan_workspace
}); // 结束 StartAiSessionPlanningInputSchema
export type StartAiSessionPlanningInput = z.output<typeof StartAiSessionPlanningInputSchema>; // 导出入参类型

export const StartAiSessionPlanningOutputSchema = z.object({ // 秒建空多仓并启动规划会话出参 Schema
  workspaceId: z.string().min(1), // 新建空多仓工作区 ID（立刻跳转进入）
  meta: MultiRepoMetaSchema, // 新建多仓元数据（repos: [], planningOrigin: "ai-session", planningPhase: "planning"）
  planningSession: PlanningSessionStateSchema, // 规划会话创建结果（创建失败时仍保留空工作区供重试）
}); // 结束 StartAiSessionPlanningOutputSchema
export type StartAiSessionPlanningOutput = z.output<typeof StartAiSessionPlanningOutputSchema>; // 导出出参类型

export const GetPlanningStateInputSchema = z.object({ // 查询工作区规划态、提案与实时建仓进度入参 Schema
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
}); // 结束 GetPlanningStateInputSchema
export type GetPlanningStateInput = z.output<typeof GetPlanningStateInputSchema>; // 导出入参类型

export const GetPlanningStateOutputSchema = z.object({ // 查询工作区规划态出参 Schema
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
  planningOrigin: PlanningOriginSchema.optional(), // 规划来源（历史普通工作区缺省为 undefined 或 manual）
  planningPhase: WorkspacePlanningPhaseSchema, // 经 resolveWorkspacePlanningPhase 解析后的权威规划阶段
  meta: MultiRepoMetaSchema, // 最新权威元数据（含 pendingPlan / batchProgress / planningSession / devLeadSession）
  notice: z.string().max(1000).optional(), // 可选状态恢复说明（如服务重启后滞留 provisioning 自动标失败提示）
}); // 结束 GetPlanningStateOutputSchema
export type GetPlanningStateOutput = z.output<typeof GetPlanningStateOutputSchema>; // 导出出参类型

export const SupplementPlanningRequirementInputSchema = z.object({ // 补充需求正文并重算纯外链阻断入参 Schema
  workspaceId: z.string().min(1), // 目标空多仓工作区 ID
  supplementedRequirementText: z.string().trim().min(1, "补充需求不能为空").max(20_000), // 补充的需求说明文本
  expectedPlanVersion: z.number().int().positive().optional(), // 可选提案乐观锁版本号
}); // 结束 SupplementPlanningRequirementInputSchema
export type SupplementPlanningRequirementInput = z.output<typeof SupplementPlanningRequirementInputSchema>; // 导出入参类型

export const SupplementPlanningRequirementOutputSchema = z.object({ // 补充需求正文出参 Schema
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
  planningPhase: WorkspacePlanningPhaseSchema, // 更新后的规划阶段
  meta: MultiRepoMetaSchema, // 更新后的权威元数据（含最新 pendingPlan.planVersion 与清除后的 manualOverrideConfirmed）
  externalLinkBlocked: z.boolean(), // 重算后是否仍受纯外链无正文阻断
}); // 结束 SupplementPlanningRequirementOutputSchema
export type SupplementPlanningRequirementOutput = z.output<typeof SupplementPlanningRequirementOutputSchema>; // 导出出参类型

export const KickoffDeliveryStrategySchema = z.enum(["local_cr_then_cloud_qa", "local_only"]);
export type KickoffDeliveryStrategy = z.output<typeof KickoffDeliveryStrategySchema>;

export const KickoffDevModeSchema = z.enum(["human", "ai"]);
export type KickoffDevMode = z.output<typeof KickoffDevModeSchema>;

export const RecommendMelosProjectInputSchema = z.object({
  repoAliases: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
  repoPaths: z.array(z.string().trim().min(1).max(512)).max(50).optional(),
  title: z.string().trim().max(200).optional(),
  requirementSummary: z.string().trim().max(2000).optional(),
});
export type RecommendMelosProjectInput = z.output<typeof RecommendMelosProjectInputSchema>;

export const KickoffProjectOptionSchema = z.object({
  alias: z.string().min(1),
  name: z.string().min(1),
  matchedRepoCount: z.number().int().nonnegative(),
});
export type KickoffProjectOption = z.output<typeof KickoffProjectOptionSchema>;

export const RecommendMelosProjectResultSchema = z.object({
  recommendedProjectAlias: z.string().min(1).nullable(),
  recommendedProjectName: z.string().optional(),
  confidence: z.enum(["high", "medium", "low", "none"]),
  reason: z.string().optional(),
  matchedRepos: z.array(z.string()),
  availableProjects: z.array(KickoffProjectOptionSchema),
});
export type RecommendMelosProjectResult = z.output<typeof RecommendMelosProjectResultSchema>;

export const RecommendMelosProjectOutputSchema = RecommendMelosProjectResultSchema.extend({
  available: z.boolean(),
});
export type RecommendMelosProjectOutput = z.output<typeof RecommendMelosProjectOutputSchema>;

export const CreateParentForKickoffRepoSchema = z.object({
  alias: z.string().trim().min(1).max(128),
  baseBranch: z.string().trim().min(1).max(200).optional(),
  branch: z.string().trim().min(1).max(200).optional(),
});

export const CreateParentForKickoffInputSchema = z.object({
  projectAlias: z.string().trim().min(1, "Melos 项目别名不能为空").max(128),
  title: z.string().trim().min(1, "Melos 工单标题不能为空").max(200),
  description: z.string().trim().max(10_000).optional(),
  workspaceId: z.string().trim().min(1).max(128),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9:._-]{4,128}$/).optional(), // 防超时或本地写盘失败重试重复建单的确定性幂等键
  agentId: z.string().trim().min(1).max(128).optional(),
  branch: z.string().trim().min(1).max(200).optional(),
  repos: z.array(CreateParentForKickoffRepoSchema).max(50).optional(),
  deliveryStrategy: KickoffDeliveryStrategySchema.optional(),
  devMode: KickoffDevModeSchema.optional(),
});
export type CreateParentForKickoffInput = z.output<typeof CreateParentForKickoffInputSchema>;

export const CreateParentForKickoffResultSchema = z.object({
  issueId: z.string().trim().min(1),
  issueIdentifier: z.string().trim().min(1),
  projectAlias: z.string().trim().min(1),
  projectName: z.string().optional(),
  workspaceId: z.string().trim().min(1),
  devMode: KickoffDevModeSchema,
  paseoAckPosted: z.boolean(),
  warning: z.string().optional(),
});
export type CreateParentForKickoffResult = z.output<typeof CreateParentForKickoffResultSchema>;

export const ApproveAndCommitPlanInputSchema = z.object({ // 确认提案并触发后台异步建仓入参 Schema
  workspaceId: z.string().min(1), // 目标空多仓工作区 ID
  expectedPlanVersion: z.number().int().positive().optional(), // 可选期望提案版本号（防并发过时提交）
  repos: z.array(WorkspacePlanRepoSchema).max(50).optional(), // 可选用户在面板微调后的仓库提案清单（缺省沿用 pendingPlan.repos）
  manualOverrideConfirmed: z.boolean().optional(), // 纯外链告警下用户人工勾选确认继续建仓标志
  leadProfileIdOverride: z.string().trim().min(1).max(128).optional(), // 可选按次覆写开发 Lead Profile ID
  createMelosIssue: z.boolean().optional(), // Task-First Wave 1：开工确认时是否同步创建单个 Melos 父单
  melosProjectAlias: z.string().trim().min(1).max(128).optional(), // Task-First Wave 1：创建 Melos 父单目标项目别名
  melosIssueTitle: z.string().trim().min(1).max(200).optional(), // Task-First Wave 1：创建 Melos 父单标题
  melosIssueDescription: z.string().trim().max(10_000).optional(), // Task-First Wave 1：创建 Melos 父单脱敏摘要
  deliveryStrategy: KickoffDeliveryStrategySchema.optional(), // Task-First Wave 1：交付策略
  devAuthorized: z.boolean().optional(), // V2：显式开发授权标记（确认仓库不等于授权改码，缺省 false 不自动开工）
}); // 结束 ApproveAndCommitPlanInputSchema
export type ApproveAndCommitPlanInput = z.output<typeof ApproveAndCommitPlanInputSchema>; // 导出入参类型

export const ApproveAndCommitPlanOutputSchema = z.object({ // 确认提案并启动后台建仓出参 Schema（立即返回不阻塞 UI）
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
  accepted: z.boolean(), // 是否成功受理并启动后台建仓任务
  txnId: z.string().min(1), // 本次后台建仓任务 ID
  planningPhase: WorkspacePlanningPhaseSchema, // 受理后立即切换后的阶段（通常为 provisioning）
  batchProgress: BatchProgressSchema, // 初始逐仓进度快照
  meta: MultiRepoMetaSchema, // 更新后的最新工作区元数据
}); // 结束 ApproveAndCommitPlanOutputSchema
export type ApproveAndCommitPlanOutput = z.output<typeof ApproveAndCommitPlanOutputSchema>; // 导出出参类型

export const CancelBatchAttachInputSchema = z.object({ // 取消后台异步建仓入参 Schema
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
  txnId: z.string().min(1).optional(), // 可选待取消的建仓任务 ID
}); // 结束 CancelBatchAttachInputSchema
export type CancelBatchAttachInput = z.output<typeof CancelBatchAttachInputSchema>; // 导出入参类型

export const CancelBatchAttachOutputSchema = z.object({ // 取消后台异步建仓出参 Schema
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
  accepted: z.boolean(), // 是否成功触发中止与清理回退
  planningPhase: WorkspacePlanningPhaseSchema, // 回退后的阶段（回退 proposal_ready）
  meta: MultiRepoMetaSchema, // 清理本次新建 worktree 后更新的元数据
}); // 结束 CancelBatchAttachOutputSchema
export type CancelBatchAttachOutput = z.output<typeof CancelBatchAttachOutputSchema>; // 导出出参类型

export const AbandonEmptyWorkspaceInputSchema = z.object({ // 放弃空多仓工作区并清理目录入参 Schema
  workspaceId: z.string().min(1), // 待放弃的空多仓工作区 ID（服务端仅允许 repos.length === 0 且无运行中建仓时执行）
}); // 结束 AbandonEmptyWorkspaceInputSchema
export type AbandonEmptyWorkspaceInput = z.output<typeof AbandonEmptyWorkspaceInputSchema>; // 导出入参类型

export const AbandonEmptyWorkspaceOutputSchema = z.object({ // 放弃空多仓工作区出参 Schema
  workspaceId: z.string().min(1), // 已放弃并清理的工作区 ID
  abandoned: z.boolean(), // 是否已成功归档并清理
}); // 结束 AbandonEmptyWorkspaceOutputSchema
export type AbandonEmptyWorkspaceOutput = z.output<typeof AbandonEmptyWorkspaceOutputSchema>; // 导出出参类型

export const UnlockPlanningSessionInputSchema = z.object({ // 跳过拉仓并原子解锁规划会话入参 Schema
  workspaceId: z.string().min(1), // 目标空多仓工作区 ID
}); // 结束 UnlockPlanningSessionInputSchema
export type UnlockPlanningSessionInput = z.output<typeof UnlockPlanningSessionInputSchema>; // 导出解锁入参类型

export const UnlockPlanningSessionOutputSchema = z.object({ // 跳过拉仓并原子解锁规划会话出参 Schema
  workspaceId: z.string().min(1), // 目标工作区 ID
  unlocked: z.boolean(), // 是否已进入解锁就绪态
  planningPhase: WorkspacePlanningPhaseSchema, // 解锁后的规划阶段（固定 ready）
  unlockedAgentId: z.string().min(1).optional(), // 被保留并解锁的原规划会话 ID
  meta: MultiRepoMetaSchema, // 最新权威元数据
}); // 结束 UnlockPlanningSessionOutputSchema
export type UnlockPlanningSessionOutput = z.output<typeof UnlockPlanningSessionOutputSchema>; // 导出解锁出参类型

export const RetryPlanningSessionTargetSchema = z.enum(["planning", "dev_lead"]); // 重试目标会话类型：只读规划会话或开发 Lead 会话
export type RetryPlanningSessionTarget = z.output<typeof RetryPlanningSessionTargetSchema>; // 导出重试目标类型

export const RetryPlanningSessionInputSchema = z.object({ // 重试失败的规划会话或开发 Lead 会话入参 Schema
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
  target: RetryPlanningSessionTargetSchema.default("planning"), // 重试目标（默认重试只读规划会话）
  profileIdOverride: z.string().trim().min(1).max(128).optional(), // 可选按次覆写 Profile ID
}); // 结束 RetryPlanningSessionInputSchema
export type RetryPlanningSessionInput = z.output<typeof RetryPlanningSessionInputSchema>; // 导出补全默认值后的入参类型
export type RetryPlanningSessionRawInput = z.input<typeof RetryPlanningSessionInputSchema>; // 导出允许省略 target 的原始入参类型

export const RetryPlanningSessionOutputSchema = z.object({ // 重试规划/Lead 会话出参 Schema
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
  target: RetryPlanningSessionTargetSchema, // 实际执行的重试目标
  meta: MultiRepoMetaSchema, // 重试更新后的权威元数据
}); // 结束 RetryPlanningSessionOutputSchema
export type RetryPlanningSessionOutput = z.output<typeof RetryPlanningSessionOutputSchema>; // 导出出参类型

export const WatchPlanningProgressInputSchema = z.object({ // 订阅空多仓规划与后台建仓实时进度入参 Schema
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
}); // 结束 WatchPlanningProgressInputSchema
export type WatchPlanningProgressInput = z.output<typeof WatchPlanningProgressInputSchema>; // 导出订阅入参类型

export const PlanningProgressEventTypeSchema = z.enum([ // 实时推送事件类型六态
  "session_updated", // 规划会话或 Lead 会话状态变更
  "plan_updated", // 提案提交、补充需求或重算更新
  "batch_progress", // 后台建仓单仓进度增量推送
  "completed", // 全部仓库挂载完成并切换至 ready
  "cancelled", // 后台建仓已取消并清理回退至 proposal_ready
  "failed", // 规划或建仓执行失败（可重试）
]); // 结束 PlanningProgressEventTypeSchema
export type PlanningProgressEventType = z.output<typeof PlanningProgressEventTypeSchema>; // 导出事件类型联合

export const PlanningProgressEventSchema = z.object({ // 空多仓规划与后台建仓实时进度推送事件 Schema
  workspaceId: z.string().min(1), // 目标多仓工作区 ID
  type: PlanningProgressEventTypeSchema, // 事件类型
  planningPhase: WorkspacePlanningPhaseSchema, // 事件发生后的当前规划阶段
  repos: z.array(RepoBindingSchema).optional(), // 改动原因：completed 等事件推送权威已挂载子仓列表，避免前端停留 0 仓快照（CR P1-6）
  planningSession: PlanningSessionStateSchema.optional(), // 可选最新只读规划会话状态
  pendingPlan: PendingPlanSchema.optional(), // 可选最新提案快照
  batchProgress: BatchProgressSchema.optional(), // 可选最新后台建仓逐仓进度
  devLeadSession: DevLeadSessionStateSchema.optional(), // 可选最新开发 Lead 会话状态
  message: z.string().max(1000).optional(), // 可选状态/报错脱敏说明
  updatedAt: z.string().min(1), // 事件时间戳（ISO-8601）
}); // 结束 PlanningProgressEventSchema
export type PlanningProgressEvent = z.output<typeof PlanningProgressEventSchema>; // 导出进度事件类型

/**
 * Phase 2：Pending 成员单仓重试与占位移除 RPC 入参/出参 Schema。
 */
export const RetryPendingMemberInputSchema = z.object({
  workspaceId: z.string().min(1),
  memberId: z.string().min(1),
});
export type RetryPendingMemberInput = z.output<typeof RetryPendingMemberInputSchema>;

export const RetryPendingMemberOutputSchema = z.object({
  workspaceId: z.string().min(1),
  memberId: z.string().min(1),
  added: RepoBindingSchema,
  meta: MultiRepoMetaSchema,
});
export type RetryPendingMemberOutput = z.output<typeof RetryPendingMemberOutputSchema>;

export const DropPendingMemberInputSchema = z.object({
  workspaceId: z.string().min(1),
  memberId: z.string().min(1),
});
export type DropPendingMemberInput = z.output<typeof DropPendingMemberInputSchema>;

export const DropPendingMemberOutputSchema = z.object({
  workspaceId: z.string().min(1),
  memberId: z.string().min(1),
  meta: MultiRepoMetaSchema,
});
export type DropPendingMemberOutput = z.output<typeof DropPendingMemberOutputSchema>;

/**
 * Phase 3：可插拔 Forge Adapter PR Checks & Review 评论只读反馈 Schema。
 */
export const PrCheckItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: z.string(),
  conclusion: z.string().nullable().default(null),
  detailsUrl: z.string().optional(),
});
export type PrCheckItem = z.output<typeof PrCheckItemSchema>;

export const PrReviewCommentSchema = z.object({
  id: z.string().min(1),
  author: z.string().min(1),
  body: z.string(),
  path: z.string().optional(),
  line: z.number().int().positive().optional(),
  url: z.string().optional(),
  createdAt: z.string().optional(),
});
export type PrReviewComment = z.output<typeof PrReviewCommentSchema>;

export const PrFeedbackStatusSchema = z.enum([
  "ok",
  "no_pr",
  "gh_missing",
  "gh_unauthenticated",
  "unsupported_forge",
  "error",
]);
export type PrFeedbackStatus = z.output<typeof PrFeedbackStatusSchema>;

export const GetRepoPrFeedbackInputSchema = z.object({
  workspaceId: z.string().min(1),
  repoId: z.string().min(1),
});
export type GetRepoPrFeedbackInput = z.output<typeof GetRepoPrFeedbackInputSchema>;

export const PrFeedbackResultSchema = z.object({
  repoId: z.string().min(1),
  alias: z.string().min(1),
  forgeId: z.string().min(1),
  status: PrFeedbackStatusSchema,
  prNumber: z.number().int().positive().optional(),
  prTitle: z.string().optional(),
  prUrl: z.string().optional(),
  prState: z.string().optional(),
  checks: z.array(PrCheckItemSchema).default([]),
  comments: z.array(PrReviewCommentSchema).default([]),
  message: z.string().optional(),
  partialFailure: z.boolean().optional(),
  warnings: z.array(z.string()).optional(),
  reviewThreadsError: z.string().optional(),
  fetchedAt: z.string().min(1),
});
export type PrFeedbackResult = z.output<typeof PrFeedbackResultSchema>;

/**
 * 通用外部插件工作区侧栏徽标（读取自 `workspace.metadata["paseo.externalBadges"]`）：
 * 允许任意第三方插件通过标准 metadata 协议在多仓与单仓侧栏渲染最多 2 枚状态徽标，并可选点击打开工作区插件面板。
 */
export const EXTERNAL_WORKSPACE_BADGES_METADATA_KEY = "paseo.externalBadges";
export const MAX_EXTERNAL_WORKSPACE_BADGES = 2;
const MAX_EXTERNAL_BADGE_PLUGIN_ID_LENGTH = 64;
const MAX_EXTERNAL_BADGE_LABEL_LENGTH = 60;
const MAX_EXTERNAL_BADGE_TOOLTIP_LENGTH = 120;
const EXTERNAL_BADGE_ICON_REGEX = /^[A-Za-z][A-Za-z0-9-]{0,40}$/;
const EXTERNAL_BADGE_PANEL_ID_REGEX = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i;

export const ExternalWorkspaceBadgeToneSchema = z.enum(["neutral", "info", "good", "warn", "bad"]);
export type ExternalWorkspaceBadgeTone = z.output<typeof ExternalWorkspaceBadgeToneSchema>;

export const ExternalWorkspaceBadgeSchema = z.object({
  pluginId: z.string().trim().min(1).max(MAX_EXTERNAL_BADGE_PLUGIN_ID_LENGTH),
  label: z.string().trim().min(1).max(MAX_EXTERNAL_BADGE_LABEL_LENGTH + 1),
  tone: ExternalWorkspaceBadgeToneSchema.default("neutral"),
  icon: z.string().regex(EXTERNAL_BADGE_ICON_REGEX).optional(),
  tooltip: z.string().trim().min(1).max(MAX_EXTERNAL_BADGE_TOOLTIP_LENGTH).optional(),
  panelId: z.string().regex(EXTERNAL_BADGE_PANEL_ID_REGEX).optional(),
});
export type ExternalWorkspaceBadge = z.output<typeof ExternalWorkspaceBadgeSchema>;

/** 校验外部徽标声明的限定面板 ID（`plugin-id/panel-id`），拦截任意注入或非法字符。 */
export function isValidExternalWorkspacePanelId(panelId: unknown): panelId is string {
  return typeof panelId === "string" && EXTERNAL_BADGE_PANEL_ID_REGEX.test(panelId);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 从工作区 metadata 提取并归一化通用外部徽标数组：
 * - 读取 `metadata["paseo.externalBadges"]`（必须为普通对象，非数组/null）；
 * - 按 `pluginId` 标准字典序确定性排序，过滤空/畸形项并清洗非法字段；
 * - label 超 60 字符截断并追加 `…`，tooltip 截断至 `<= 120` 字符，上限保留前 2 枚防侧栏溢出。
 */
export function extractExternalWorkspaceBadges(metadata: unknown): ExternalWorkspaceBadge[] {
  if (!isPlainRecord(metadata)) {
    return [];
  }
  const rawMap = metadata[EXTERNAL_WORKSPACE_BADGES_METADATA_KEY];
  if (!isPlainRecord(rawMap)) {
    return [];
  }

  const normalizedEntries: Array<{ readonly pluginId: string; readonly rawValue: unknown }> = [];
  for (const [rawPluginId, rawValue] of Object.entries(rawMap)) {
    const pluginId = rawPluginId.trim();
    if (!pluginId || pluginId.length > MAX_EXTERNAL_BADGE_PLUGIN_ID_LENGTH) {
      continue;
    }
    normalizedEntries.push({ pluginId, rawValue });
  }

  // 按 pluginId 字典序确定性排序，保证 groupBy 序列化键稳定不抖动
  normalizedEntries.sort((a, b) => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));

  const badges: ExternalWorkspaceBadge[] = [];
  const seenPluginIds = new Set<string>();

  for (const { pluginId, rawValue } of normalizedEntries) {
    if (badges.length >= MAX_EXTERNAL_WORKSPACE_BADGES) {
      break;
    }
    if (seenPluginIds.has(pluginId) || !isPlainRecord(rawValue)) {
      continue;
    }

    const rawLabel = typeof rawValue.label === "string" ? rawValue.label.trim() : "";
    if (!rawLabel) {
      continue;
    }
    const label =
      rawLabel.length > MAX_EXTERNAL_BADGE_LABEL_LENGTH
        ? `${rawLabel.slice(0, MAX_EXTERNAL_BADGE_LABEL_LENGTH)}…`
        : rawLabel;

    const parsedTone = ExternalWorkspaceBadgeToneSchema.safeParse(rawValue.tone);
    const tone: ExternalWorkspaceBadgeTone = parsedTone.success ? parsedTone.data : "neutral";

    const rawIcon = typeof rawValue.icon === "string" ? rawValue.icon.trim() : "";
    const icon = rawIcon && EXTERNAL_BADGE_ICON_REGEX.test(rawIcon) ? rawIcon : undefined;

    const rawTooltip = typeof rawValue.tooltip === "string" ? rawValue.tooltip.trim() : "";
    const tooltip = rawTooltip
      ? rawTooltip.length > MAX_EXTERNAL_BADGE_TOOLTIP_LENGTH
        ? rawTooltip.slice(0, MAX_EXTERNAL_BADGE_TOOLTIP_LENGTH)
        : rawTooltip
      : undefined;

    const rawPanelId = typeof rawValue.panelId === "string" ? rawValue.panelId.trim() : "";
    const panelId = rawPanelId && EXTERNAL_BADGE_PANEL_ID_REGEX.test(rawPanelId) ? rawPanelId : undefined;

    const candidate: ExternalWorkspaceBadge = {
      pluginId,
      label,
      tone,
      ...(icon ? { icon } : {}),
      ...(tooltip ? { tooltip } : {}),
      ...(panelId ? { panelId } : {}),
    };

    const validated = ExternalWorkspaceBadgeSchema.safeParse(candidate);
    if (validated.success) {
      seenPluginIds.add(pluginId);
      badges.push(validated.data);
    }
  }

  return badges;
}

/**
 * 常驻个人助理受限多仓路由入口契约（仅允许创建空多仓 + 只读规划、以及按来源/任务键只读查询复用；
 * 绝不暴露建分支/命令执行/审批或全量扫描能力，且出参绝不回显原始需求明文）。
 */
export const AssistantPlanWorkspaceInputSchema = z.object({
  requirementText: z.string().trim().min(1, "需求描述不能为空").max(20_000),
  title: z.string().trim().min(1).max(120).optional(),
  slug: SafeSlugSchema.optional(),
  plannerProfileIdOverride: z.string().trim().min(1).max(128).optional(),
  melosIssueId: z.string().trim().min(1).max(128).optional(),
  melosIssueIdentifier: z.string().trim().min(1).max(64).optional(),
  melosProjectAlias: z.string().trim().min(1).max(128).optional(),
  releaseOrder: ReleaseOrderSchema.optional(),
  mapSnapshotId: z.string().trim().min(1).max(128).optional(),
  seedContext: PlanningSeedContextSchema.optional(),
  ledMode: AssistantLedModeSchema.optional(),
  origin: AssistantRouteOriginSchema,
});
export type AssistantPlanWorkspaceInput = z.output<typeof AssistantPlanWorkspaceInputSchema>;

export const AssistantRouteNavigationSchema = z.object({
  hostId: z.string().min(1),
  workspaceId: z.string().min(1),
  agentId: z.string().min(1).optional(),
  panel: z.enum(["planning", "workspace"]),
});
export type AssistantRouteNavigation = z.output<typeof AssistantRouteNavigationSchema>;

export const AssistantWorkspaceRepoSummarySchema = z.object({
  alias: SafeAliasSchema,
  projectId: z.string().min(1),
  baseBranch: SafeBranchNameSchema,
  branch: SafeBranchNameSchema,
  role: RepoRoleSchema.optional(),
  worktreePath: z.string().min(1).optional(),
  headSha: z.string().max(64).optional(),
});
export type AssistantWorkspaceRepoSummary = z.output<typeof AssistantWorkspaceRepoSummarySchema>;

export const AssistantEventSummarySchema = z.object({
  lastSeq: z.number().int().nonnegative(),
  ackSeq: z.number().int().nonnegative(),
  unackedCount: z.number().int().nonnegative(),
  timelineVisibleCount: z.number().int().nonnegative().default(0),
  assistantConsumedCount: z.number().int().nonnegative().default(0),
  unknownDeliveryCount: z.number().int().nonnegative(),
  targetInvalidCount: z.number().int().nonnegative(),
});
export type AssistantEventSummary = z.output<typeof AssistantEventSummarySchema>;

export const AssistantWorkspaceSnapshotSchema = z.object({
  workspaceId: z.string().min(1),
  slug: SafeSlugSchema,
  title: z.string().max(240).optional(),
  planningOrigin: PlanningOriginSchema.optional(),
  planningPhase: WorkspacePlanningPhaseSchema,
  repoCount: z.number().int().nonnegative(),
  repos: z.array(AssistantWorkspaceRepoSummarySchema),
  requiresUserConfirmation: z.boolean(),
  planningSession: PlanningSessionStateSchema.optional(),
  pendingPlan: PendingPlanSchema.optional(),
  batchProgress: BatchProgressSchema.optional(),
  devLeadSession: DevLeadSessionStateSchema.optional(),
  assistantOrigin: AssistantRouteOriginSchema,
  ledMode: AssistantLedModeSchema.optional(),
  projectState: AssistantProjectStateSchema.optional(),
  eventSummary: AssistantEventSummarySchema.optional(),
  navigation: AssistantRouteNavigationSchema,
  melos: z
    .object({
      issueId: z.string().min(1).optional(),
      issueIdentifier: z.string().min(1).optional(),
      projectAlias: z.string().min(1).optional(),
    })
    .optional(),
  notice: z.string().max(1000).optional(),
});
export type AssistantWorkspaceSnapshot = z.output<typeof AssistantWorkspaceSnapshotSchema>;

export const AssistantPlanWorkspaceOutputSchema = AssistantWorkspaceSnapshotSchema.extend({
  status: z.enum(["created", "reused"]),
  reusedReason: z.enum(["existing_active", "in_flight_dedup"]).optional(),
});
export type AssistantPlanWorkspaceOutput = z.output<typeof AssistantPlanWorkspaceOutputSchema>;

export const AssistantQueryWorkspaceInputSchema = z
  .object({
    sourceKind: AssistantRouteSourceKindSchema,
    hostId: z.string().trim().min(1).max(128),
    assistantSessionId: z.string().trim().min(1).max(128),
    assistantWorkspaceId: z.string().trim().min(1).max(128).optional(),
    taskKey: AssistantRouteTaskKeySchema.optional(),
    workspaceId: z.string().trim().min(1).max(128).optional(),
  })
  .refine(
    (value) => Boolean(value.taskKey || value.workspaceId),
    "查询必须提供 taskKey 或 workspaceId，禁止无条件扫描全量工作区",
  );
export type AssistantQueryWorkspaceInput = z.output<typeof AssistantQueryWorkspaceInputSchema>;

export const AssistantQueryWorkspaceOutputSchema = z.object({
  found: z.boolean(),
  workspace: AssistantWorkspaceSnapshotSchema.optional(),
});
export type AssistantQueryWorkspaceOutput = z.output<typeof AssistantQueryWorkspaceOutputSchema>;

/** 逐仓规范按需取回与核对输入（严格限定来源与目标工作区，禁止越界扫描或全局全文注入）。 */
export const AssistantGetRepoStandardsInputSchema = z
  .object({
    sourceKind: AssistantRouteSourceKindSchema,
    hostId: z.string().trim().min(1).max(128),
    assistantSessionId: z.string().trim().min(1).max(128),
    assistantWorkspaceId: z.string().trim().min(1).max(128).optional(),
    taskKey: AssistantRouteTaskKeySchema.optional(),
    workspaceId: z.string().trim().min(1).max(128).optional(),
    repoAlias: SafeAliasSchema.optional(),
    expectedDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    includeExcerpts: z.boolean().default(false),
    refresh: z.boolean().default(true),
  })
  .refine(
    (value) => Boolean(value.taskKey || value.workspaceId),
    "必须提供 taskKey 或 workspaceId",
  )
  .refine(
    (value) => !value.includeExcerpts || Boolean(value.repoAlias),
    "includeExcerpts 仅允许针对单个已确认 repoAlias 按需取回，避免将多仓全文塞入全局上下文",
  );
export type AssistantGetRepoStandardsInput = z.output<typeof AssistantGetRepoStandardsInputSchema>;

export const RepoStandardExcerptSchema = z.object({
  path: z.string().min(1).max(1024),
  relativePath: z.string().min(1).max(512),
  sourceKind: RepoStandardSourceKindSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  truncated: z.boolean(),
  excerpt: z.string().max(4096),
  trustBoundary: z.literal("untrusted_normative_data_only").default("untrusted_normative_data_only"),
  grantsPermissions: z.literal(false).default(false),
});
export type RepoStandardExcerpt = z.output<typeof RepoStandardExcerptSchema>;

export const AssistantRepoStandardsItemSchema = z.object({
  repoId: z.string().min(1),
  alias: SafeAliasSchema,
  repoRoot: z.string().min(1),
  worktreePath: z.string().min(1),
  branch: SafeBranchNameSchema,
  baseBranch: SafeBranchNameSchema,
  standards: RepoStandardsSnapshotSchema,
  digestMatched: z.boolean().optional(),
  excerpts: z.array(RepoStandardExcerptSchema).max(8).optional(),
});
export type AssistantRepoStandardsItem = z.output<typeof AssistantRepoStandardsItemSchema>;

export const AssistantGetRepoStandardsOutputSchema = z.object({
  workspaceId: z.string().min(1),
  taskKey: AssistantRouteTaskKeySchema,
  trustBoundary: z.literal("untrusted_normative_data_only").default("untrusted_normative_data_only"),
  grantsPermissions: z.literal(false).default(false),
  verified: z.boolean(),
  verificationReason: z.string().max(300).optional(),
  repos: z.array(AssistantRepoStandardsItemSchema),
});
export type AssistantGetRepoStandardsOutput = z.output<typeof AssistantGetRepoStandardsOutputSchema>;

const AssistantManageScopeBaseSchema = z.object({
  sourceKind: AssistantRouteSourceKindSchema,
  hostId: z.string().trim().min(1).max(128),
  assistantSessionId: z.string().trim().min(1).max(128),
  assistantWorkspaceId: z.string().trim().min(1).max(128).optional(),
  taskKey: AssistantRouteTaskKeySchema.optional(),
  workspaceId: z.string().trim().min(1).max(128).optional(),
});

/** 受控项目管理入口：显式开发授权、绑定执行者至成员 worktree、更新进度/验证证据与事件对账确认。 */
export const AssistantManageProjectInputSchema = z
  .discriminatedUnion("action", [
    AssistantManageScopeBaseSchema.extend({
      action: z.literal("authorize_dev"),
      /** 必填：来源助理时间线中真实用户授权消息 ID，由服务端独立通过 timeline.refetch 核验完整任务专属确认指令。 */
      userMessageId: z.string().trim().min(1).max(128),
      /** 可选：调用方看到的当前仓与分支范围摘要，服务端会在锁内复核一致防范围漂移。 */
      expectedScopeDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      scope: z.string().trim().max(300).optional(),
      launchProjectLeadIfProjectLed: z.boolean().default(true),
      leadProfileIdOverride: z.string().trim().min(1).max(128).optional(),
    }),
    AssistantManageScopeBaseSchema.extend({
      action: z.literal("bind_executor"),
      repoAlias: SafeAliasSchema,
      expectedStandardsDigest: z.string().regex(/^[a-f0-9]{64}$/),
      executorAgentId: z.string().trim().min(1).max(128).optional(),
      taskPrompt: z.string().trim().min(1).max(20_000).optional(),
      taskDispatchId: z.string().trim().min(1).max(128).optional(),
      spawn: z
        .object({
          provider: z.string().trim().min(1).max(160),
          title: z.string().trim().min(1).max(120).optional(),
          modeId: z.string().trim().min(1).max(64).optional(),
          thinkingOptionId: z.string().trim().min(1).max(64).optional(),
        })
        .optional(),
      allowReferenceReadonly: z.boolean().default(false),
    }),
    AssistantManageScopeBaseSchema.extend({
      action: z.literal("update_progress"),
      repoAlias: SafeAliasSchema.optional(),
      executorStatus: RepoExecutorStatusSchema.optional(),
      executorSummary: z.string().trim().max(500).optional(),
      executorError: z.string().trim().max(500).optional(),
      dependencies: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
      memberDependsOn: z.record(z.string(), z.array(z.string().trim().min(1).max(128)).max(50)).optional(),
      addBlocker: z
        .object({
          id: z.string().trim().min(1).max(128).optional(),
          repoAlias: z.string().trim().min(1).max(128).optional(),
          summary: z.string().trim().min(1).max(500),
          severity: z.enum(["low", "medium", "high"]).default("medium"),
        })
        .optional(),
      resolveBlockerId: z.string().trim().min(1).max(128).optional(),
      addDecision: z
        .object({
          id: z.string().trim().min(1).max(128).optional(),
          repoAlias: z.string().trim().min(1).max(128).optional(),
          question: z.string().trim().min(1).max(500),
          options: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
        })
        .optional(),
      resolveDecision: z
        .object({
          id: z.string().trim().min(1).max(128),
          resolution: z.string().trim().min(1).max(500),
        })
        .optional(),
      recordVerification: z
        .object({
          repoAlias: SafeAliasSchema,
          evidenceId: z.string().trim().min(1).max(128).optional(),
          kind: z.enum(["test", "typecheck", "lint", "e2e", "review", "manual"]),
          status: z.enum(["passed", "failed", "blocked", "unverified"]),
          command: z.string().trim().max(300).optional(),
          summary: z.string().trim().min(1).max(600),
          artifactPaths: z.array(z.string().trim().max(512)).max(10).optional(),
        })
        .optional(),
      acceptanceStatus: AssistantAcceptanceStatusSchema.optional(),
    }),
    AssistantManageScopeBaseSchema.extend({
      action: z.literal("sync_events"),
      sinceSeq: z.number().int().nonnegative().default(0),
      ackSeq: z.number().int().nonnegative().optional(),
      reconcileDelivery: z.boolean().default(true),
    }),
  ])
  .refine(
    (value) => Boolean(value.taskKey || value.workspaceId),
    "必须提供 taskKey 或 workspaceId",
  );
export type AssistantManageProjectInput = z.output<typeof AssistantManageProjectInputSchema>;

export const AssistantManageProjectOutputSchema = z.object({
  ok: z.literal(true),
  action: z.enum(["authorize_dev", "bind_executor", "update_progress", "sync_events"]),
  workspace: AssistantWorkspaceSnapshotSchema,
  events: z.array(AssistantProjectEventSchema).optional(),
  reconciledCount: z.number().int().nonnegative().optional(),
  boundExecutor: RepoExecutorStateSchema.optional(),
  alreadyAuthorized: z.boolean().optional(),
  taskDispatched: z.boolean().optional(),
  alreadyDispatched: z.boolean().optional(),
});
export type AssistantManageProjectOutput = z.output<typeof AssistantManageProjectOutputSchema>;

/** 个人助理结构化四路路由契约（严禁基于原始正文关键词直接触发写仓或任意开工）。 */
export const AssistantRouteIntentSchema = z.enum([
  "consultation",
  "single_repo",
  "multi_repo",
  "uncertain",
  "continuation",
]);
export type AssistantRouteIntent = z.output<typeof AssistantRouteIntentSchema>;

export const AssistantRouteTaskInputSchema = z.object({
  routeIntent: AssistantRouteIntentSchema,
  requirementText: z.string().trim().min(1, "需求描述不能为空").max(20_000),
  title: z.string().trim().min(1).max(120).optional(),
  slug: SafeSlugSchema.optional(),
  singleRepoProjectId: z.string().trim().min(1).max(128).optional(),
  baseBranch: SafeBranchNameSchema.optional(),
  branch: SafeBranchNameSchema.optional(),
  plannerProfileIdOverride: z.string().trim().min(1).max(128).optional(),
  melosIssueId: z.string().trim().min(1).max(128).optional(),
  melosIssueIdentifier: z.string().trim().min(1).max(64).optional(),
  melosProjectAlias: z.string().trim().min(1).max(128).optional(),
  releaseOrder: ReleaseOrderSchema.optional(),
  mapSnapshotId: z.string().trim().min(1).max(128).optional(),
  seedContext: PlanningSeedContextSchema.optional(),
  ledMode: AssistantLedModeSchema.optional(),
  origin: AssistantRouteOriginSchema,
});
export type AssistantRouteTaskInput = z.output<typeof AssistantRouteTaskInputSchema>;

export const AssistantRouteTaskOutputSchema = z.object({
  ok: z.literal(true),
  routeKind: z.enum(["consultation", "single_repo", "multi_repo"]),
  status: z.enum(["noop", "created", "reused"]),
  workspaceCreated: z.boolean(),
  workspaceId: z.string().min(1).optional(),
  requiresUserConfirmation: z.boolean(),
  devAuthorizationRequired: z.boolean().default(false),
  workspace: AssistantWorkspaceSnapshotSchema.optional(),
  singleRepo: z
    .object({
      projectId: z.string().min(1),
      directory: z.string().min(1),
      branch: z.string().optional(),
      baseBranch: z.string().optional(),
    })
    .optional(),
  notice: z.string().max(1000).optional(),
});
export type AssistantRouteTaskOutput = z.output<typeof AssistantRouteTaskOutputSchema>;

/** 宿主原生插件订阅：按来源与可选工作区/任务键增量回放并实时推送关键事件。 */
export const AssistantWatchEventsInputSchema = z.object({
  sourceKind: AssistantRouteSourceKindSchema,
  hostId: z.string().trim().min(1).max(128),
  assistantSessionId: z.string().trim().min(1).max(128),
  assistantWorkspaceId: z.string().trim().min(1).max(128).optional(),
  taskKey: AssistantRouteTaskKeySchema.optional(),
  workspaceId: z.string().trim().min(1).max(128).optional(),
  sinceSeq: z.number().int().nonnegative().default(0),
});
export type AssistantWatchEventsInput = z.output<typeof AssistantWatchEventsInputSchema>;
