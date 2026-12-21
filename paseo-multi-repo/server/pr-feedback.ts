import { execFile as nodeExecFile } from "node:child_process";
import {
  type GetRepoPrFeedbackInput,
  GetRepoPrFeedbackInputSchema,
  type PrCheckItem,
  type PrFeedbackResult,
  PrFeedbackResultSchema,
  type PrFeedbackStatus,
  type PrReviewComment,
  type RepoBinding,
} from "../shared/schema";
import { type ProvisionerPaseoApi, readWorkspaceMultiRepoMeta } from "./provisioner";
import { sanitizeRecord, sanitizeSecrets } from "./secret-sanitizer";

export const DEFAULT_PR_FEEDBACK_TIMEOUT_MS = 10_000;

export interface PrFeedbackExecFileOptions {
  readonly cwd: string;
  readonly timeout?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly windowsHide?: boolean;
}

export type PrFeedbackExecFileFn = (
  file: string,
  args: readonly string[],
  options: PrFeedbackExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface PrFeedbackAdapterContext {
  readonly workspaceId: string;
  readonly repo: RepoBinding;
  readonly remoteUrl: string | null;
  readonly execFile: PrFeedbackExecFileFn;
  readonly timeoutMs: number;
}

/**
 * Phase 3：可插拔 Forge PR Checks & Review 评论读取适配器接口。
 */
export interface PrFeedbackAdapter {
  readonly id: string;
  supports(remoteUrl: string | null): boolean;
  fetchFeedback(ctx: PrFeedbackAdapterContext): Promise<PrFeedbackResult>;
}

const defaultExecFile: PrFeedbackExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeout ?? DEFAULT_PR_FEEDBACK_TIMEOUT_MS,
        windowsHide: options.windowsHide ?? true,
        maxBuffer: 4 * 1024 * 1024,
        ...(options.env ? { env: options.env } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          const enriched = err as Error & { stderr?: string; stdout?: string };
          enriched.stderr = typeof stderr === "string" ? stderr : String(stderr ?? "");
          enriched.stdout = typeof stdout === "string" ? stdout : String(stdout ?? "");
          reject(enriched);
          return;
        }
        resolve({
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
        });
      },
    );
  });

/**
 * 判断 remote URL 是否指向 GitHub（含 github.com HTTPS / SSH / SCP 格式）。
 */
export function isGitHubRemoteUrl(remoteUrl: string | null): boolean {
  if (!remoteUrl) return false;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return false;
  if (/^git@github\.com:/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === "github.com" || host.endsWith(".github.com");
  } catch {
    return /(?:^|[/@])github\.com[:/]/i.test(trimmed);
  }
}

function normalizeNonEmpty(raw: unknown, fallback: string): string {
  const sanitized = typeof raw === "string" ? sanitizeSecrets(raw).trim() : "";
  return sanitized.length > 0 ? sanitized : fallback;
}

function classifyGhCliError(err: unknown): { status: PrFeedbackStatus; message: string } {
  const errObj = err as {
    code?: string | number;
    killed?: boolean;
    signal?: string | null;
    stderr?: string;
    message?: string;
  };
  const combined = sanitizeSecrets(
    [errObj?.stderr ?? "", errObj?.message ?? String(err ?? "")].filter(Boolean).join(" | "),
  ).trim();

  if (errObj?.code === "ENOENT" || /\bgh\b.*not found|enoent/i.test(combined)) {
    return {
      status: "gh_missing",
      message: "未检测到 GitHub CLI (`gh`)，请先安装 `gh` 后重试",
    };
  }

  if (
    /gh auth login|not logged into any github|authentication|no oauth token|could not authenticate|gh_token/i.test(
      combined,
    )
  ) {
    return {
      status: "gh_unauthenticated",
      message: "GitHub CLI (`gh`) 尚未登录或认证失效，请先执行 `gh auth login`",
    };
  }

  if (
    /no pull requests found|no open pull requests|could not resolve to a pullrequest/i.test(combined)
  ) {
    return {
      status: "no_pr",
      message: "当前分支暂无关联的 GitHub Pull Request",
    };
  }

  if (errObj?.killed || errObj?.code === "ETIMEDOUT" || /timed?\s*out/i.test(combined)) {
    return {
      status: "error",
      message: `拉取 GitHub PR 反馈超时（>${DEFAULT_PR_FEEDBACK_TIMEOUT_MS / 1000}s）`,
    };
  }

  return {
    status: "error",
    message: combined || "执行 `gh pr view` 失败",
  };
}

interface RawGhCheckNode {
  readonly __typename?: unknown;
  readonly id?: unknown;
  readonly name?: unknown;
  readonly context?: unknown;
  readonly status?: unknown;
  readonly state?: unknown;
  readonly conclusion?: unknown;
  readonly detailsUrl?: unknown;
  readonly targetUrl?: unknown;
}

interface RawGhAuthor {
  readonly login?: unknown;
  readonly name?: unknown;
}

interface RawGhCommentNode {
  readonly id?: unknown;
  readonly databaseId?: unknown;
  readonly author?: RawGhAuthor | null;
  readonly body?: unknown;
  readonly path?: unknown;
  readonly line?: unknown;
  readonly originalLine?: unknown;
  readonly url?: unknown;
  readonly createdAt?: unknown;
  readonly submittedAt?: unknown;
  readonly state?: unknown;
}

interface RawGhReviewThreadNode {
  readonly id?: unknown;
  readonly isResolved?: unknown;
  readonly isOutdated?: unknown;
  readonly path?: unknown;
  readonly line?: unknown;
  readonly originalLine?: unknown;
  readonly comments?: {
    readonly nodes?: readonly RawGhCommentNode[] | null;
  } | readonly RawGhCommentNode[] | null;
}

interface RawGhReviewThreadsGraphqlPayload {
  readonly data?: {
    readonly repository?: {
      readonly pullRequest?: {
        readonly reviewThreads?: {
          readonly nodes?: readonly RawGhReviewThreadNode[] | null;
        } | null;
      } | null;
    } | null;
  } | null;
  readonly errors?: ReadonlyArray<{ readonly message?: unknown }> | null;
}

interface RawGhPrPayload {
  readonly number?: unknown;
  readonly title?: unknown;
  readonly url?: unknown;
  readonly state?: unknown;
  readonly statusCheckRollup?: readonly RawGhCheckNode[] | null;
  readonly reviews?: readonly RawGhCommentNode[] | null;
  readonly comments?: readonly RawGhCommentNode[] | null;
}

const REVIEW_THREADS_GRAPHQL_QUERY = [
  "query($owner: String!, $repo: String!, $number: Int!) {",
  "  repository(owner: $owner, name: $repo) {",
  "    pullRequest(number: $number) {",
  "      reviewThreads(first: 100) {",
  "        nodes {",
  "          id",
  "          isResolved",
  "          isOutdated",
  "          path",
  "          line",
  "          originalLine",
  "          comments(first: 20) {",
  "            nodes {",
  "              id",
  "              databaseId",
  "              body",
  "              url",
  "              createdAt",
  "              path",
  "              line",
  "              originalLine",
  "              author {",
  "                login",
  "                ... on User { name }",
  "              }",
  "            }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

export function parseGitHubOwnerRepo(
  prUrl: string | undefined,
  remoteUrl: string | null,
): { owner: string; repo: string; host?: string } | null {
  if (prUrl) {
    try {
      const parsed = new URL(prUrl);
      const match = /^\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(parsed.pathname);
      if (match?.[1] && match[2]) {
        const host = parsed.hostname.toLowerCase();
        return {
          owner: match[1],
          repo: match[2],
          ...(host && host !== "github.com" ? { host } : {}),
        };
      }
    } catch {
      // 忽略无效 prUrl，回退解析 remoteUrl
    }
  }
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim();
  const scpMatch = /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (scpMatch?.[1] && scpMatch[2] && scpMatch[3]) {
    const host = scpMatch[1].toLowerCase();
    return {
      owner: scpMatch[2],
      repo: scpMatch[3],
      ...(host !== "github.com" ? { host } : {}),
    };
  }
  try {
    const parsed = new URL(trimmed);
    const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(parsed.pathname);
    if (match?.[1] && match[2]) {
      const host = parsed.hostname.toLowerCase();
      return {
        owner: match[1],
        repo: match[2],
        ...(host && host !== "github.com" ? { host } : {}),
      };
    }
  } catch {
    // 忽略不可解析 URL
  }
  return null;
}

function resolvePositiveInt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

export function extractGhReviewThreadComments(
  threads: readonly RawGhReviewThreadNode[] | null | undefined,
): PrReviewComment[] {
  if (!Array.isArray(threads)) return [];
  const result: PrReviewComment[] = [];

  for (let tIdx = 0; tIdx < threads.length; tIdx++) {
    const thread = threads[tIdx];
    if (!thread || typeof thread !== "object") continue;
    // 过滤已解决（isResolved === true）的 Review Thread
    if (thread.isResolved === true) continue;

    const threadPath =
      typeof thread.path === "string" && thread.path.trim().length > 0
        ? sanitizeSecrets(thread.path.trim())
        : undefined;
    const threadLine = resolvePositiveInt(thread.line) ?? resolvePositiveInt(thread.originalLine);
    const threadId = normalizeNonEmpty(thread.id, `thread-${tIdx + 1}`);

    const rawComments = Array.isArray(thread.comments)
      ? thread.comments
      : Array.isArray(thread.comments?.nodes)
        ? thread.comments.nodes
        : [];

    for (let cIdx = 0; cIdx < rawComments.length; cIdx++) {
      const raw = rawComments[cIdx];
      if (!raw || typeof raw !== "object") continue;
      const bodyText = typeof raw.body === "string" ? sanitizeSecrets(raw.body).trim() : "";
      if (!bodyText) continue;

      const id = normalizeNonEmpty(
        raw.id ?? (typeof raw.databaseId === "number" ? String(raw.databaseId) : undefined),
        `${threadId}-comment-${cIdx + 1}`,
      );
      const author = normalizeNonEmpty(raw.author?.login ?? raw.author?.name, "unknown");
      const commentPath =
        typeof raw.path === "string" && raw.path.trim().length > 0
          ? sanitizeSecrets(raw.path.trim())
          : threadPath;
      const commentLine =
        resolvePositiveInt(raw.line) ?? resolvePositiveInt(raw.originalLine) ?? threadLine;
      const url =
        typeof raw.url === "string" && raw.url.trim().length > 0
          ? sanitizeSecrets(raw.url.trim())
          : undefined;
      const createdAt =
        typeof raw.createdAt === "string" && raw.createdAt.trim().length > 0
          ? sanitizeSecrets(raw.createdAt.trim())
          : undefined;

      result.push({
        id,
        author,
        body: bodyText,
        ...(commentPath ? { path: commentPath } : {}),
        ...(commentLine ? { line: commentLine } : {}),
        ...(url ? { url } : {}),
        ...(createdAt ? { createdAt } : {}),
      });
    }
  }

  return result;
}

function extractGhChecks(rollup: readonly RawGhCheckNode[] | null | undefined): PrCheckItem[] {
  if (!Array.isArray(rollup)) return [];
  const items: PrCheckItem[] = [];
  for (let i = 0; i < rollup.length; i++) {
    const raw = rollup[i];
    if (!raw || typeof raw !== "object") continue;
    const name = normalizeNonEmpty(raw.name ?? raw.context, `check-${i + 1}`);
    const id = normalizeNonEmpty(raw.id, `${name}-${i + 1}`);
    const status = normalizeNonEmpty(raw.status ?? raw.state, "UNKNOWN");
    const conclusionRaw = raw.conclusion ?? (raw.status ? null : raw.state);
    const conclusion =
      typeof conclusionRaw === "string" && conclusionRaw.trim().length > 0
        ? sanitizeSecrets(conclusionRaw.trim())
        : null;
    const detailsRaw = raw.detailsUrl ?? raw.targetUrl;
    const detailsUrl =
      typeof detailsRaw === "string" && detailsRaw.trim().length > 0
        ? sanitizeSecrets(detailsRaw.trim())
        : undefined;

    items.push({
      id,
      name,
      status,
      conclusion,
      ...(detailsUrl ? { detailsUrl } : {}),
    });
  }
  return items;
}

function extractGhReviewComments(
  reviews: readonly RawGhCommentNode[] | null | undefined,
  comments: readonly RawGhCommentNode[] | null | undefined,
  threadComments: readonly PrReviewComment[] = [],
): PrReviewComment[] {
  const result: PrReviewComment[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();

  const pushUnique = (item: PrReviewComment): void => {
    if (seenIds.has(item.id)) return;
    if (item.url && seenUrls.has(item.url)) return;
    seenIds.add(item.id);
    if (item.url) seenUrls.add(item.url);
    result.push(item);
  };

  for (const item of threadComments) {
    pushUnique(item);
  }

  const appendNode = (raw: RawGhCommentNode, prefix: string, index: number): void => {
    if (!raw || typeof raw !== "object") return;
    const bodyText = typeof raw.body === "string" ? sanitizeSecrets(raw.body).trim() : "";
    if (!bodyText) return;
    const id = normalizeNonEmpty(raw.id, `${prefix}-${index + 1}`);
    const author = normalizeNonEmpty(raw.author?.login ?? raw.author?.name, "unknown");
    const path =
      typeof raw.path === "string" && raw.path.trim().length > 0
        ? sanitizeSecrets(raw.path.trim())
        : undefined;
    const line =
      typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line > 0
        ? raw.line
        : undefined;
    const url =
      typeof raw.url === "string" && raw.url.trim().length > 0
        ? sanitizeSecrets(raw.url.trim())
        : undefined;
    const createdRaw = raw.createdAt ?? raw.submittedAt;
    const createdAt =
      typeof createdRaw === "string" && createdRaw.trim().length > 0
        ? sanitizeSecrets(createdRaw.trim())
        : undefined;

    pushUnique({
      id,
      author,
      body: bodyText,
      ...(path ? { path } : {}),
      ...(line ? { line } : {}),
      ...(url ? { url } : {}),
      ...(createdAt ? { createdAt } : {}),
    });
  };

  if (Array.isArray(reviews)) {
    for (let i = 0; i < reviews.length; i++) {
      appendNode(reviews[i]!, "review", i);
    }
  }
  if (Array.isArray(comments)) {
    for (let i = 0; i < comments.length; i++) {
      appendNode(comments[i]!, "comment", i);
    }
  }

  return result;
}

/**
 * 内置 GitHub CLI 适配器：按需执行 `gh pr view --json ...` 并对全部输出经 `secret-sanitizer` 脱敏。
 */
export class GitHubCliPrFeedbackAdapter implements PrFeedbackAdapter {
  readonly id = "github-cli";

  supports(remoteUrl: string | null): boolean {
    return isGitHubRemoteUrl(remoteUrl);
  }

  async fetchFeedback(ctx: PrFeedbackAdapterContext): Promise<PrFeedbackResult> {
    const fetchedAt = new Date().toISOString();
    try {
      const { stdout } = await ctx.execFile(
        "gh",
        [
          "pr",
          "view",
          "--json",
          "number,title,url,state,statusCheckRollup,reviews,comments",
        ],
        {
          cwd: ctx.repo.worktreePath,
          timeout: ctx.timeoutMs,
        },
      );

      let parsed: RawGhPrPayload;
      try {
        parsed = JSON.parse(stdout) as RawGhPrPayload;
      } catch {
        return PrFeedbackResultSchema.parse({
          repoId: ctx.repo.id,
          alias: ctx.repo.alias,
          forgeId: this.id,
          status: "error",
          checks: [],
          comments: [],
          message: "解析 `gh pr view` JSON 输出失败",
          fetchedAt,
        });
      }

      const prNumber =
        typeof parsed.number === "number" && Number.isInteger(parsed.number) && parsed.number > 0
          ? parsed.number
          : undefined;
      const prTitle =
        typeof parsed.title === "string" && parsed.title.trim().length > 0
          ? sanitizeSecrets(parsed.title.trim())
          : undefined;
      const prUrl =
        typeof parsed.url === "string" && parsed.url.trim().length > 0
          ? sanitizeSecrets(parsed.url.trim())
          : undefined;
      const prState =
        typeof parsed.state === "string" && parsed.state.trim().length > 0
          ? sanitizeSecrets(parsed.state.trim())
          : undefined;

      let threadComments: PrReviewComment[] = [];
      let reviewThreadsError: string | undefined;
      const ownerRepo = prNumber ? parseGitHubOwnerRepo(prUrl, ctx.remoteUrl) : null;
      if (prNumber && ownerRepo) {
        try {
          const gqlArgs = [
            "api",
            "graphql",
            ...(ownerRepo.host ? ["--hostname", ownerRepo.host] : []),
            "-f",
            `query=${REVIEW_THREADS_GRAPHQL_QUERY}`,
            "-f",
            `owner=${ownerRepo.owner}`,
            "-f",
            `repo=${ownerRepo.repo}`,
            "-F",
            `number=${prNumber}`,
          ];
          const { stdout: gqlStdout } = await ctx.execFile("gh", gqlArgs, {
            cwd: ctx.repo.worktreePath,
            timeout: ctx.timeoutMs,
          });
          const gqlParsed = JSON.parse(gqlStdout) as RawGhReviewThreadsGraphqlPayload;
          const nodes = gqlParsed?.data?.repository?.pullRequest?.reviewThreads?.nodes;
          if (Array.isArray(gqlParsed?.errors) && gqlParsed.errors.length > 0 && !Array.isArray(nodes)) {
            const firstErrMsg = gqlParsed.errors
              .map((item) => (typeof item?.message === "string" ? item.message.trim() : ""))
              .find(Boolean);
            reviewThreadsError = sanitizeSecrets(firstErrMsg || "GraphQL 查询 reviewThreads 返回错误");
          } else {
            threadComments = extractGhReviewThreadComments(nodes);
          }
        } catch (threadErr) {
          const errObj = threadErr as { code?: string | number; killed?: boolean; message?: string };
          const rawMessage = threadErr instanceof Error ? threadErr.message : String(threadErr);
          const isTimeout = Boolean(
            errObj?.killed ||
              errObj?.code === "ETIMEDOUT" ||
              /timed?\s*out/i.test(rawMessage),
          );
          const classified = classifyGhCliError(threadErr);
          reviewThreadsError = sanitizeSecrets(
            isTimeout
              ? `拉取行级 Review 评论超时（>${Math.max(1, Math.round(ctx.timeoutMs / 1000))}s）`
              : classified.message || rawMessage || "拉取行级 Review 评论失败",
          ).trim();
          console.warn(
            `[paseo-multi-repo] 拉取 PR #${prNumber} 行级 Review Threads 失败，已降级保留顶层反馈:`,
            reviewThreadsError,
          );
        }
      }

      const checks = extractGhChecks(parsed.statusCheckRollup);
      const comments = extractGhReviewComments(parsed.reviews, parsed.comments, threadComments);

      return PrFeedbackResultSchema.parse(
        sanitizeRecord({
          repoId: ctx.repo.id,
          alias: ctx.repo.alias,
          forgeId: this.id,
          status: "ok",
          ...(prNumber ? { prNumber } : {}),
          ...(prTitle ? { prTitle } : {}),
          ...(prUrl ? { prUrl } : {}),
          ...(prState ? { prState } : {}),
          checks,
          comments,
          ...(reviewThreadsError
            ? {
                partialFailure: true,
                warnings: [`行级 Review 评论拉取失败：${reviewThreadsError}`],
                reviewThreadsError,
              }
            : {}),
          fetchedAt,
        }),
      );
    } catch (err) {
      const classified = classifyGhCliError(err);
      return PrFeedbackResultSchema.parse({
        repoId: ctx.repo.id,
        alias: ctx.repo.alias,
        forgeId: this.id,
        status: classified.status,
        checks: [],
        comments: [],
        message: classified.message,
        fetchedAt,
      });
    }
  }
}

/**
 * 内置内网 Forge 占位适配器：为滴滴内网 GitLab / OE MR 等非 GitHub 仓库返回优雅 `unsupported_forge` 提示。
 */
export class InternalForgePlaceholderAdapter implements PrFeedbackAdapter {
  readonly id = "internal-forge";

  supports(remoteUrl: string | null): boolean {
    return !isGitHubRemoteUrl(remoteUrl);
  }

  async fetchFeedback(ctx: PrFeedbackAdapterContext): Promise<PrFeedbackResult> {
    const hint = ctx.remoteUrl
      ? "当前仓库为非 GitHub 托管（已预留内网 GitLab / OE MR 适配器扩展契约），暂不支持直接拉取 PR Checks 与 Review 评论"
      : "当前仓库未配置远端 origin 地址，无法拉取 PR Checks 与 Review 评论";

    return PrFeedbackResultSchema.parse({
      repoId: ctx.repo.id,
      alias: ctx.repo.alias,
      forgeId: this.id,
      status: "unsupported_forge",
      checks: [],
      comments: [],
      message: hint,
      fetchedAt: new Date().toISOString(),
    });
  }
}

const builtInGitHubAdapter = new GitHubCliPrFeedbackAdapter();
const builtInInternalFallbackAdapter = new InternalForgePlaceholderAdapter();
const customPrFeedbackAdapters: PrFeedbackAdapter[] = [];

/**
 * Phase 3：注册自定义 Forge PR Feedback 适配器（优先于内置适配器匹配，返回幂等注销函数）。
 */
export function registerPrFeedbackAdapter(adapter: PrFeedbackAdapter): () => void {
  const existingIdx = customPrFeedbackAdapters.findIndex((item) => item.id === adapter.id);
  if (existingIdx >= 0) {
    customPrFeedbackAdapters.splice(existingIdx, 1, adapter);
  } else {
    customPrFeedbackAdapters.unshift(adapter);
  }
  return () => {
    const idx = customPrFeedbackAdapters.indexOf(adapter);
    if (idx >= 0) {
      customPrFeedbackAdapters.splice(idx, 1);
    }
  };
}

export function listPrFeedbackAdapters(): readonly PrFeedbackAdapter[] {
  return [...customPrFeedbackAdapters, builtInGitHubAdapter, builtInInternalFallbackAdapter];
}

async function resolveRepoRemoteUrl(
  worktreePath: string,
  execFileFn: PrFeedbackExecFileFn,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const { stdout } = await execFileFn("git", ["remote", "get-url", "origin"], {
      cwd: worktreePath,
      timeout: timeoutMs,
    });
    const url = stdout.trim();
    if (url) return url;
  } catch {
    // origin 缺失时回退查询首个配置远端
  }

  try {
    const { stdout: remotesOut } = await execFileFn("git", ["remote"], {
      cwd: worktreePath,
      timeout: timeoutMs,
    });
    const firstRemote = remotesOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (!firstRemote) return null;
    const { stdout } = await execFileFn("git", ["remote", "get-url", firstRemote], {
      cwd: worktreePath,
      timeout: timeoutMs,
    });
    const url = stdout.trim();
    return url || null;
  } catch {
    return null;
  }
}

export interface GetRepoPrFeedbackOptions {
  readonly execFile?: PrFeedbackExecFileFn;
  readonly timeoutMs?: number;
  readonly adapters?: readonly PrFeedbackAdapter[];
  readonly getRemoteUrl?: (repo: RepoBinding) => Promise<string | null>;
}

/**
 * Phase 3：按需拉取单个子仓的 PR Checks & Review 评论反馈（零后台轮询、异常绝不外泄）。
 */
export async function getRepoPrFeedback(
  paseo: ProvisionerPaseoApi,
  rawInput: GetRepoPrFeedbackInput,
  opts: GetRepoPrFeedbackOptions = {},
): Promise<PrFeedbackResult> {
  const fetchedAt = new Date().toISOString();
  const parsedInput = GetRepoPrFeedbackInputSchema.safeParse(rawInput);
  if (!parsedInput.success) {
    return PrFeedbackResultSchema.parse({
      repoId: typeof rawInput?.repoId === "string" && rawInput.repoId.trim() ? rawInput.repoId : "unknown",
      alias: typeof rawInput?.repoId === "string" && rawInput.repoId.trim() ? rawInput.repoId : "unknown",
      forgeId: "unknown",
      status: "error",
      checks: [],
      comments: [],
      message: "请求参数无效：缺少有效的 workspaceId 或 repoId",
      fetchedAt,
    });
  }

  const input = parsedInput.data;
  const execFileFn = opts.execFile ?? defaultExecFile;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PR_FEEDBACK_TIMEOUT_MS;

  try {
    const { meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId);
    const repo = meta.repos.find((item) => item.id === input.repoId);
    if (!repo) {
      return PrFeedbackResultSchema.parse({
        repoId: input.repoId,
        alias: input.repoId,
        forgeId: "unknown",
        status: "error",
        checks: [],
        comments: [],
        message: `未在工作区 (${input.workspaceId}) 中找到目标子仓 ${input.repoId}`,
        fetchedAt,
      });
    }

    const remoteUrl = opts.getRemoteUrl
      ? await opts.getRemoteUrl(repo).catch(() => null)
      : await resolveRepoRemoteUrl(repo.worktreePath, execFileFn, timeoutMs);

    const adapters = opts.adapters ?? listPrFeedbackAdapters();
    const matched = adapters.find((adapter) => {
      try {
        return adapter.supports(remoteUrl);
      } catch {
        return false;
      }
    });

    if (!matched) {
      return PrFeedbackResultSchema.parse({
        repoId: repo.id,
        alias: repo.alias,
        forgeId: "unknown",
        status: "unsupported_forge",
        checks: [],
        comments: [],
        message: "未匹配到可用的代码托管平台适配器",
        fetchedAt,
      });
    }

    const result = await matched.fetchFeedback({
      workspaceId: input.workspaceId,
      repo,
      remoteUrl,
      execFile: execFileFn,
      timeoutMs,
    });

    return PrFeedbackResultSchema.parse(sanitizeRecord(result));
  } catch (err) {
    return PrFeedbackResultSchema.parse({
      repoId: input.repoId,
      alias: input.repoId,
      forgeId: "unknown",
      status: "error",
      checks: [],
      comments: [],
      message: sanitizeSecrets(err instanceof Error ? err.message : String(err ?? "拉取 PR 反馈失败")),
      fetchedAt,
    });
  }
}
