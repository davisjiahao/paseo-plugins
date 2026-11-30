import assert from "node:assert/strict";
import test from "node:test";
import {
  basenameOfPath,
  buildMultiRepoWorkspaceCreateInput,
  buildSingleRepoWorkspaceCreateInput,
  formatWorkspacePreviewPath,
  slugifyTitle,
  suggestUniqueAlias,
} from "../client/wizard/repo-utils";

test("buildSingleRepoWorkspaceCreateInput: 构造单仓库模式原生 createWorkspace 标准入参（决策 B）", () => {
  // 带 slug 时写入 worktreeSlug，并规范化首尾空白
  const withSlug = buildSingleRepoWorkspaceCreateInput({
    title: "  修复支付超时  ",
    slug: "  fix-pay-timeout ",
    repoRoot: "/repos/pay-svc",
    projectId: "proj-pay",
    baseBranch: "  main ",
    branch: "  feat/fix-pay-timeout ",
  });
  assert.deepEqual(withSlug, {
    title: "修复支付超时",
    source: {
      kind: "worktree",
      cwd: "/repos/pay-svc",
      projectId: "proj-pay",
      action: "branch-off",
      baseBranch: "main",
      branchName: "feat/fix-pay-timeout",
      worktreeSlug: "fix-pay-timeout",
    },
  });

  // slug 为空串时省略 worktreeSlug，交由宿主生成
  const withoutSlug = buildSingleRepoWorkspaceCreateInput({
    title: "Order Hotfix",
    slug: "   ",
    repoRoot: "/repos/order-svc",
    projectId: "proj-order",
    baseBranch: "develop",
    branch: "fix/order",
  });
  assert.equal("worktreeSlug" in withoutSlug.source, false);
  assert.equal(withoutSlug.source.kind, "worktree");
  assert.equal(withoutSlug.source.action, "branch-off");
});

test("buildMultiRepoWorkspaceCreateInput: 构造多仓库模式 createWorkspaceRpc 标准入参", () => {
  const repos = [
    {
      projectId: "proj-a",
      repoRoot: "/repos/a",
      alias: "svc-a",
      baseBranch: "main",
      branch: "feat/multi",
    },
    {
      projectId: "proj-b",
      repoRoot: "/repos/b",
      alias: "svc-b",
      baseBranch: "main",
      branch: "feat/multi",
    },
  ] as const;

  const withSet = buildMultiRepoWorkspaceCreateInput({
    title: "  Multi Order ",
    slug: " multi-order ",
    selectedSetId: "set-core",
    repos,
  });
  assert.deepEqual(withSet, {
    title: "Multi Order",
    slug: "multi-order",
    setId: "set-core",
    repos: [...repos],
  });
  // 返回新数组引用，避免外部变更污染入参数组
  assert.notEqual(withSet.repos, repos);

  const withoutSet = buildMultiRepoWorkspaceCreateInput({
    title: "Multi Adhoc",
    slug: "multi-adhoc",
    repos,
  });
  assert.equal("setId" in withoutSet, false);
  assert.equal(withoutSet.repos.length, 2);
});

test("repo-utils 路径与别名辅助函数：中文回退、大小写不敏感去重与路径预览", () => {
  assert.equal(basenameOfPath("/Users/dev/my-repo///"), "my-repo");
  assert.equal(basenameOfPath("C:\\work\\win-repo\\"), "win-repo");
  assert.equal(slugifyTitle("纯中文标题"), "multi-ws");
  assert.equal(slugifyTitle("Order Service V2"), "order-service-v2");
  assert.equal(suggestUniqueAlias("Api", ["api", "API-2"]), "api-3");
  assert.equal(formatWorkspacePreviewPath("/tmp/multi/", "demo"), "/tmp/multi/demo");
});
