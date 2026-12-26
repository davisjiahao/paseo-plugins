import assert from "node:assert/strict";
import test from "node:test";
import { resolvePrFeedbackDisplayState } from "../client/changes/diff-model";
import { MultiRepoMetaSchema, PrFeedbackResultSchema } from "../shared/schema";
import {
  GitHubCliPrFeedbackAdapter,
  InternalForgePlaceholderAdapter,
  type PrFeedbackAdapter,
  type PrFeedbackExecFileFn,
  getRepoPrFeedback,
  isGitHubRemoteUrl,
  registerPrFeedbackAdapter,
} from "../server/pr-feedback";
import type { ProvisionerPaseoApi, ProvisionerWorkspaceHandle } from "../server/provisioner";

function createSingleWorkspaceMockPaseo(
  workspaceId: string,
  meta: ReturnType<typeof MultiRepoMetaSchema.parse>,
): ProvisionerPaseoApi {
  const handle: ProvisionerWorkspaceHandle = {
    id: workspaceId,
    directory: meta.rootDir,
    metadata: { multiRepo: meta },
    async refresh() {
      return { directory: meta.rootDir, metadata: { multiRepo: meta } };
    },
    async setMetadata() {},
  };

  return {
    workspaces: {
      async create() {
        return handle;
      },
      ref() {
        return handle;
      },
    },
  };
}

test("Phase 3: pr-feedback 可插拔 Forge Adapter 与脱敏/降级契约", async (t) => {
  const meta = MultiRepoMetaSchema.parse({
    version: 1,
    kind: "multi-repo",
    slug: "pr-feedback-ws",
    rootDir: "/tmp/pr-feedback-ws",
    repos: [
      {
        id: "repo-1",
        projectId: "proj-1",
        alias: "svc-api",
        repoRoot: "/tmp/repos/svc-api",
        worktreePath: "/tmp/pr-feedback-ws/svc-api",
        baseBranch: "main",
        branch: "feat/pr-check",
      },
    ],
  });
  const paseo = createSingleWorkspaceMockPaseo("ws-pr-1", meta);

  await t.test("1. isGitHubRemoteUrl 正确识别多种 GitHub 与非 GitHub remote", () => {
    assert.equal(isGitHubRemoteUrl("https://github.com/org/repo.git"), true);
    assert.equal(isGitHubRemoteUrl("git@github.com:org/repo.git"), true);
    assert.equal(isGitHubRemoteUrl("ssh://git@github.com/org/repo.git"), true);
    assert.equal(isGitHubRemoteUrl("git@git.internal.example:team/service.git"), false);
    assert.equal(isGitHubRemoteUrl("https://gitlab.example.com/team/service.git"), false);
    assert.equal(isGitHubRemoteUrl(null), false);
  });

  await t.test("2. GitHubCliPrFeedbackAdapter 成功解析 Checks 与 Review 评论并执行凭据脱敏", async () => {
    const calls: Array<{ file: string; args: readonly string[]; cwd: string; timeout?: number }> = [];
    const mockExec: PrFeedbackExecFileFn = async (file, args, options) => {
      calls.push({ file, args, cwd: options.cwd, timeout: options.timeout });
      if (file === "git" && args[0] === "remote") {
        return { stdout: "git@github.com:acme/svc-api.git\n", stderr: "" };
      }
      if (file === "gh") {
        return {
          stdout: JSON.stringify({
            number: 42,
            title: "Fix token ghp_1234567890abcdef123456 leak",
            url: "https://github.com/acme/svc-api/pull/42",
            state: "OPEN",
            statusCheckRollup: [
              {
                __typename: "CheckRun",
                id: "chk-1",
                name: "unit-tests",
                status: "COMPLETED",
                conclusion: "FAILURE",
                detailsUrl: "https://github.com/acme/svc-api/actions/runs/1",
              },
              {
                __typename: "StatusContext",
                context: "ci/lint",
                state: "SUCCESS",
                targetUrl: "https://ci.example.com/1?token=secret123",
              },
            ],
            reviews: [
              {
                id: "rev-1",
                author: { login: "alice" },
                body: "Authorization: Bearer super_secret_token_value please fix line 10",
                submittedAt: "2026-12-01T10:00:00Z",
              },
              {
                id: "rev-empty",
                author: { login: "bob" },
                body: "   ",
              },
            ],
            comments: [
              {
                id: "cmt-1",
                author: { login: "carol" },
                body: "Top-level discussion https://user:mypassword@example.com/docs",
                url: "https://github.com/acme/svc-api/pull/42#issuecomment-1",
                createdAt: "2026-12-01T11:00:00Z",
              },
            ],
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected command: ${file}`);
    };

    const mockExecWithThreads: PrFeedbackExecFileFn = async (file, args, options) => {
      if (file === "gh" && args[0] === "api" && args[1] === "graphql") {
        calls.push({ file, args, cwd: options.cwd, timeout: options.timeout });
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [
                      {
                        id: "PRRT_unresolved",
                        isResolved: false,
                        path: "src/app.ts",
                        line: 25,
                        comments: {
                          nodes: [
                            {
                              id: "PRRC_1",
                              author: { login: "dave" },
                              body: "Fix inline Bearer inline_secret_tok",
                              url: "https://github.com/acme/svc-api/pull/42#discussion_r1",
                              createdAt: "2026-12-01T11:30:00Z",
                            },
                          ],
                        },
                      },
                      {
                        id: "PRRT_resolved",
                        isResolved: true,
                        path: "src/ignored.ts",
                        line: 99,
                        comments: {
                          nodes: [
                            {
                              id: "PRRC_resolved",
                              author: { login: "eve" },
                              body: "Already resolved",
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          stderr: "",
        };
      }
      return mockExec(file, args, options);
    };

    const res = await getRepoPrFeedback(
      paseo,
      { workspaceId: "ws-pr-1", repoId: "repo-1" },
      { execFile: mockExecWithThreads },
    );

    assert.equal(res.status, "ok");
    assert.equal(res.forgeId, "github-cli");
    assert.equal(res.prNumber, 42);
    assert.equal(res.prState, "OPEN");
    assert.equal(res.checks.length, 2);
    assert.equal(res.checks[0]!.conclusion, "FAILURE");
    assert.equal(res.checks[1]!.name, "ci/lint");
    assert.equal(res.comments.length, 3);
    assert.equal(res.comments[0]!.id, "PRRC_1");
    assert.equal(res.comments[0]!.path, "src/app.ts");
    assert.equal(res.comments[0]!.line, 25);
    assert.equal(res.comments.some((c) => c.id === "PRRC_resolved"), false);
    assert.equal(res.comments[1]!.author, "alice");
    assert.equal(res.comments[2]!.author, "carol");

    // 验证全字段经 secret-sanitizer 脱敏
    assert.equal(res.prTitle?.includes("ghp_1234567890abcdef123456"), false);
    assert.equal(res.checks[1]!.detailsUrl?.includes("secret123"), false);
    assert.equal(res.comments[0]!.body.includes("inline_secret_tok"), false);
    assert.equal(res.comments[1]!.body.includes("super_secret_token_value"), false);
    assert.equal(res.comments[2]!.body.includes("mypassword"), false);

    // 确认传递了精确 gh 参数与 10s 超时
    const ghViewCall = calls.find((c) => c.file === "gh" && c.args[0] === "pr");
    const ghGqlCall = calls.find((c) => c.file === "gh" && c.args[0] === "api");
    assert.ok(ghViewCall);
    assert.ok(ghGqlCall);
    assert.deepEqual(ghViewCall.args, [
      "pr",
      "view",
      "--json",
      "number,title,url,state,statusCheckRollup,reviews,comments",
    ]);
    assert.equal(ghViewCall.cwd, "/tmp/pr-feedback-ws/svc-api");
    assert.equal(ghViewCall.timeout, 10_000);
    assert.equal(ghGqlCall.args.includes("owner=acme"), true);
    assert.equal(ghGqlCall.args.includes("repo=svc-api"), true);
    assert.equal(ghGqlCall.args.includes("number=42"), true);
  });

  await t.test("3. gh 缺失 / 未登录 / 无 PR / 超时 均返回结构化降级结果，绝不抛出未捕获异常", async () => {
    const adapter = new GitHubCliPrFeedbackAdapter();
    assert.equal(adapter.supports("https://github.com/org/repo.git"), true);

    const scenarios: Array<{ err: Error & { code?: string; killed?: boolean; stderr?: string }; expected: string }> = [
      {
        err: Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }),
        expected: "gh_missing",
      },
      {
        err: Object.assign(new Error("exit 4"), {
          stderr: "To get started with GitHub CLI, please run: gh auth login",
        }),
        expected: "gh_unauthenticated",
      },
      {
        err: Object.assign(new Error("exit 1"), {
          stderr: "no pull requests found for branch \"feat/pr-check\"",
        }),
        expected: "no_pr",
      },
      {
        err: Object.assign(new Error("Command timed out"), { killed: true }),
        expected: "error",
      },
    ];

    for (const s of scenarios) {
      const execStub: PrFeedbackExecFileFn = async (file) => {
        if (file === "git") return { stdout: "https://github.com/acme/svc-api.git\n", stderr: "" };
        throw s.err;
      };
      const res = await getRepoPrFeedback(
        paseo,
        { workspaceId: "ws-pr-1", repoId: "repo-1" },
        { execFile: execStub },
      );
      assert.equal(res.status, s.expected);
      assert.equal(res.checks.length, 0);
      assert.equal(res.comments.length, 0);
      assert.ok(res.message && res.message.length > 0);
    }

    // 目标 repoId 不存在也返回结构化 error
    const missingRepo = await getRepoPrFeedback(paseo, {
      workspaceId: "ws-pr-1",
      repoId: "repo-missing",
    });
    assert.equal(missingRepo.status, "error");
  });

  await t.test("4. InternalForgePlaceholderAdapter 对私有非 GitHub 仓库返回 unsupported_forge，且支持 registerPrFeedbackAdapter 扩展", async () => {
    const placeholder = new InternalForgePlaceholderAdapter();
    assert.equal(placeholder.supports("git@git.internal.example:ins/policy-core.git"), true);

    const internalExec: PrFeedbackExecFileFn = async () => ({
      stdout: "git@git.internal.example:ins/policy-core.git\n",
      stderr: "",
    });
    const unsupported = await getRepoPrFeedback(
      paseo,
      { workspaceId: "ws-pr-1", repoId: "repo-1" },
      { execFile: internalExec },
    );
    assert.equal(unsupported.status, "unsupported_forge");
    assert.equal(unsupported.forgeId, "internal-forge");
    assert.ok(unsupported.message?.includes("GitLab"));

    // 注册自定义私有 GitLab/Enterprise MR 适配器后应优先命中
    const customAdapter: PrFeedbackAdapter = {
      id: "enterprise-mr",
      supports: (url) => Boolean(url && url.includes("git.internal.example")),
      fetchFeedback: async (ctx) =>
        PrFeedbackResultSchema.parse({
          repoId: ctx.repo.id,
          alias: ctx.repo.alias,
          forgeId: "enterprise-mr",
          status: "ok",
          prNumber: 108,
          prTitle: "feat: 私有 MR 测试",
          checks: [{ id: "ci-1", name: "enterprise-pipeline", status: "COMPLETED", conclusion: "SUCCESS" }],
          comments: [],
          fetchedAt: new Date().toISOString(),
        }),
    };
    const unregister = registerPrFeedbackAdapter(customAdapter);
    try {
      const customRes = await getRepoPrFeedback(
        paseo,
        { workspaceId: "ws-pr-1", repoId: "repo-1" },
        { execFile: internalExec },
      );
      assert.equal(customRes.status, "ok");
      assert.equal(customRes.forgeId, "enterprise-mr");
      assert.equal(customRes.prNumber, 108);
    } finally {
      unregister();
    }

    // 注销后恢复默认占位适配器
    const afterUnregister = await getRepoPrFeedback(
      paseo,
      { workspaceId: "ws-pr-1", repoId: "repo-1" },
      { execFile: internalExec },
    );
    assert.equal(afterUnregister.status, "unsupported_forge");
  });

  await t.test("5. P1 #8 回归: 仅含行级 inline reviewThread 时正确拉取、过滤已解决、脱敏并去重", async () => {
    const inlineOnlyExec: PrFeedbackExecFileFn = async (file, args) => {
      if (file === "git") return { stdout: "https://github.com/acme/svc-api.git\n", stderr: "" };
      if (file === "gh" && args[0] === "pr") {
        return {
          stdout: JSON.stringify({
            number: 88,
            title: "Inline only PR",
            url: "https://github.com/acme/svc-api/pull/88",
            state: "OPEN",
            statusCheckRollup: [],
            reviews: [{ id: "rev-empty", author: { login: "reviewer" }, body: "" }],
            comments: [
              {
                id: "PRRC_dup",
                author: { login: "reviewer" },
                body: "Duplicate summary copy",
                url: "https://github.com/acme/svc-api/pull/88#discussion_r1",
              },
            ],
          }),
          stderr: "",
        };
      }
      if (file === "gh" && args[0] === "api") {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [
                      {
                        id: "T-open",
                        isResolved: false,
                        path: "src/handler.ts",
                        originalLine: 42,
                        comments: {
                          nodes: [
                            {
                              id: "PRRC_dup",
                              author: { login: "reviewer" },
                              body: "Null check missing with token=ghp_abcdef1234567890abcdef",
                              url: "https://github.com/acme/svc-api/pull/88#discussion_r1",
                              createdAt: "2026-12-05T00:00:00Z",
                            },
                          ],
                        },
                      },
                      {
                        id: "T-done",
                        isResolved: true,
                        path: "src/done.ts",
                        line: 10,
                        comments: {
                          nodes: [{ id: "PRRC_done", author: { login: "reviewer" }, body: "Done" }],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected: ${file}`);
    };

    const res = await getRepoPrFeedback(
      paseo,
      { workspaceId: "ws-pr-1", repoId: "repo-1" },
      { execFile: inlineOnlyExec },
    );
    assert.equal(res.status, "ok");
    assert.equal(res.comments.length, 1);
    assert.equal(res.comments[0]!.id, "PRRC_dup");
    assert.equal(res.comments[0]!.path, "src/handler.ts");
    assert.equal(res.comments[0]!.line, 42);
    assert.equal(res.comments[0]!.body.includes("ghp_abcdef1234567890abcdef"), false);
  });

  await t.test("6. P1 #8 增量回归: GraphQL 超时透传部分失败告警，且前端状态模型绝不判定为「无待处理 Review 评论」", async () => {
    const gqlTimeoutExec: PrFeedbackExecFileFn = async (file, args) => {
      if (file === "git") return { stdout: "https://github.com/acme/svc-api.git\n", stderr: "" };
      if (file === "gh" && args[0] === "pr") {
        return {
          stdout: JSON.stringify({
            number: 99,
            title: "Inline only PR timeout",
            url: "https://github.com/acme/svc-api/pull/99",
            state: "OPEN",
            statusCheckRollup: [],
            reviews: [],
            comments: [],
          }),
          stderr: "",
        };
      }
      if (file === "gh" && args[0] === "api") {
        const timeoutErr = Object.assign(new Error("Command timed out"), {
          code: "ETIMEDOUT",
          killed: true,
        });
        throw timeoutErr;
      }
      throw new Error(`Unexpected: ${file}`);
    };

    const res = await getRepoPrFeedback(
      paseo,
      { workspaceId: "ws-pr-1", repoId: "repo-1" },
      { execFile: gqlTimeoutExec },
    );
    assert.equal(res.status, "ok");
    assert.equal(res.partialFailure, true);
    assert.ok(res.reviewThreadsError?.includes("超时"));
    assert.ok((res.warnings ?? []).some((w) => w.includes("行级 Review 评论拉取失败")));

    const displayState = resolvePrFeedbackDisplayState(res, 0);
    assert.equal(displayState.hasPartialFailure, true);
    assert.equal(displayState.showCleanEmptyBanner, false);
    assert.ok(displayState.partialFailureMessage?.includes("行级 Review 评论拉取失败/超时"));
    assert.equal(
      displayState.emptyChecksWithoutFullReviewMessage?.includes("无待处理 Review 评论") ?? false,
      false,
    );
  });
});
