import assert from "node:assert/strict"; // 严格断言校验 P3-B2 事务对账纯逻辑与静态守卫
import fs from "node:fs"; // 读取前端源码执行接线守卫校验
import path from "node:path"; // 构造跨平台源码路径
import test from "node:test"; // Node 内置测试运行器
import {
  canConfirmTakeover,
  createInitialTakeoverModalState,
  takeoverModalReducer,
} from "../../client/shell/takeover-preview-state"; // 引入 TakeoverModal 状态机验证对账阻塞联动
import {
  classifyTxReconcileOutcome,
  createInitialTxReconcileState,
  extractUnknownTxId,
  formatRestoreBlockedNotice,
  formatShortTxId,
  isRestoreBlockedByTxReconcile,
  isSubmitBlockedByTxReconcile,
  isTxGetUnsupportedError,
  txReconcileReducer,
} from "../../client/shell/takeover-tx-reconcile"; // 引入 P3-B2 超时/未知态对账纯函数与状态机

// 改动原因：P3-B2 补充前端事务对账全分支单元测试与源码接线静态守卫；业务背景：验证 extractUnknownTxId 多种错误/返回形态、classifyTxReconcileOutcome 全终态与老服务端降级、单调 reconcileOpId 防晚回包覆盖，以及 ControlCenterScreen/TakeoverModal 完整接入 pcc.tx.get；影响范围：tests/shell/p3-tx-reconcile-ui.test.ts

const CLIENT_ROOT = path.resolve(import.meta.dirname, "../../client");

test("P3-B2/1 · extractUnknownTxId 准确识别超时/未知态/含 txId 错误并放行明确终态", () => {
  // 1) unknown_journal_persist_failed 非终态直返必须提取 opId
  assert.equal(
    extractUnknownTxId({
      status: "unknown_journal_persist_failed",
      opId: "takeover-codex-m1a2b3",
      attemptedFinalState: "committed",
      snapshotId: "snap-1",
      snapshotPath: "/tmp/snap-1",
      error: "EIO",
    }),
    "takeover-codex-m1a2b3",
  );

  // 2) 非终态 status（in_progress / pending / prepared / timeout）提取 txId 或回落 fallbackTxId
  assert.equal(extractUnknownTxId({ status: "in_progress", txId: "tx-in-flight-1" }), "tx-in-flight-1");
  assert.equal(extractUnknownTxId({ status: "pending", opId: "op-pending-2" }), "op-pending-2");
  assert.equal(extractUnknownTxId({ status: "prepared" }, "fallback-op-3"), "fallback-op-3");
  assert.equal(extractUnknownTxId({ state: "timeout" }, "fallback-op-4"), "fallback-op-4");

  // 3) 明确终态返回体一律返回 null，不得误触发对账
  for (const terminalStatus of [
    "committed",
    "restored",
    "idempotent",
    "rejected",
    "rolled_back",
    "rolled_back_to_pre_restore",
    "rollback_failed",
  ]) {
    assert.equal(
      extractUnknownTxId({ status: terminalStatus, opId: "op-done" }, "fallback-op"),
      null,
      `明确终态 ${terminalStatus} 不应被识别为未知态`,
    );
  }

  // 4) 超时/断连/网关 504 异常回落至调用方持有的 opId
  assert.equal(extractUnknownTxId(new Error("RPC request timed out after 30000ms"), "takeover-claude-t1"), "takeover-claude-t1");
  assert.equal(extractUnknownTxId(new Error("请求超时，连接已中断"), "restore-codex-t2"), "restore-codex-t2");
  assert.equal(
    extractUnknownTxId(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), "takeover-agy-t3"),
    "takeover-agy-t3",
  );
  const abortErr = new Error("The operation was aborted");
  abortErr.name = "AbortError";
  assert.equal(extractUnknownTxId(abortErr, "takeover-pi-t4"), "takeover-pi-t4");

  // 5) 含显式 txId/opId 属性（含嵌套 data/cause）或消息内嵌 txId=... 的错误直接提取
  assert.equal(
    extractUnknownTxId(Object.assign(new Error("rpc failed"), { txId: "tx-direct-9" }), "fallback-x"),
    "tx-direct-9",
  );
  assert.equal(
    extractUnknownTxId({ message: "unknown error", data: { opId: "op-nested-10" } }),
    "op-nested-10",
  );
  assert.equal(
    extractUnknownTxId(new Error("Transaction outcome unknown (txId=tx-inline-11)")),
    "tx-inline-11",
  );
  assert.equal(
    extractUnknownTxId("请求超时 opId=takeover-opencode-12"),
    "takeover-opencode-12",
  );

  // 6) 普通非超时且不含 txId 的校验错误返回 null
  assert.equal(extractUnknownTxId(new Error("Invalid input parameter: dimensions"), "takeover-codex-99"), null);
  assert.equal(extractUnknownTxId(null, "takeover-codex-99"), null);
});

test("P3-B2/2 · classifyTxReconcileOutcome 覆盖 committed / rolled_back / failed / in_progress / 老服务端降级与查无记录", () => {
  const longTxId = "takeover-codex-m9x8y7z6-abcdef";
  assert.equal(formatShortTxId(longTxId), "takeover…abcdef");
  assert.equal(formatShortTxId("short-id"), "short-id");
  assert.equal(formatShortTxId("   "), null);

  // 1) committed：绿色确认 + 刷新目标 + 允许安全关闭 + 不再重复提交
  const committed = classifyTxReconcileOutcome(
    {
      found: true,
      activeInProcess: false,
      tx: {
        opId: longTxId,
        kind: "takeover",
        targetId: "codex",
        state: "committed",
        preOpSnapshotId: "snap-1",
        preOpSnapshotPath: "/tmp/snap-1",
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:02Z",
      },
    },
    { kind: "takeover", txId: longTxId },
  );
  assert.equal(committed.category, "committed");
  assert.equal(committed.tone, "success");
  assert.equal(committed.badgeLabel, "已落盘生效");
  assert.equal(committed.shouldRefreshTargets, true);
  assert.equal(committed.allowSafeClose, true);
  assert.equal(committed.blockResubmit, true);
  assert.equal(committed.canManualReconcile, false);
  assert.equal(committed.shortTxId, "takeover…abcdef");

  // 2) rolled_back：中文原因与恢复提示，解除盲目重提交阻塞
  const rolledBack = classifyTxReconcileOutcome(
    {
      found: true,
      activeInProcess: false,
      tx: {
        opId: "takeover-claude-rb1",
        kind: "takeover",
        targetId: "claude",
        state: "rolled_back",
        preOpSnapshotId: "snap-rb1",
        preOpSnapshotPath: "/tmp/snap-rb1",
        error: "目标 JSON 写后校验不通过",
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:02Z",
      },
    },
    { kind: "takeover" },
  );
  assert.equal(rolledBack.category, "rolled_back");
  assert.equal(rolledBack.badgeLabel, "已自动回滚");
  assert.match(rolledBack.message, /目标 JSON 写后校验不通过/);
  assert.equal(rolledBack.blockResubmit, false);
  assert.equal(rolledBack.allowSafeClose, true);
  assert.equal(rolledBack.shouldRefreshTargets, true);

  // 3) failed 与 rollback_failed：清晰中文原因与快照恢复提示
  const plainFailed = classifyTxReconcileOutcome(
    { state: "failed", txId: "tx-fail-1", error: "磁盘写入权限受限" },
    { kind: "restore" },
  );
  assert.equal(plainFailed.category, "failed");
  assert.equal(plainFailed.tone, "danger");
  assert.match(plainFailed.message, /磁盘写入权限受限/);
  assert.equal(plainFailed.requiresManualRecovery, false);
  assert.equal(plainFailed.blockResubmit, false);

  const rollbackFailed = classifyTxReconcileOutcome(
    {
      found: true,
      activeInProcess: false,
      tx: {
        opId: "restore-codex-rbf1",
        kind: "restore",
        targetId: "codex",
        state: "rollback_failed",
        sourceSnapshotPath: "/tmp/source-snap",
        preOpSnapshotPath: "/tmp/pre-restore-snap",
        error: "ENOSPC",
      },
    },
    { kind: "restore" },
  );
  assert.equal(rollbackFailed.category, "failed");
  assert.equal(rollbackFailed.tone, "danger");
  assert.equal(rollbackFailed.badgeLabel, "回滚失败");
  assert.equal(rollbackFailed.requiresManualRecovery, true);
  assert.equal(rollbackFailed.blockResubmit, true);
  assert.match(rollbackFailed.message, /\/tmp\/source-snap/);
  assert.match(rollbackFailed.message, /\/tmp\/pre-restore-snap/);

  // 4) activeInProcess / in_progress / pending / prepared：黄/蓝提示 + 手动对账 + 阻止盲目重提
  const activeProc = classifyTxReconcileOutcome(
    { found: false, activeInProcess: true },
    { kind: "takeover", txId: "takeover-codex-active" },
  );
  assert.equal(activeProc.category, "in_progress");
  assert.equal(activeProc.tone, "accent");
  assert.equal(activeProc.blockResubmit, true);
  assert.equal(activeProc.canManualReconcile, true);
  assert.equal(activeProc.allowSafeClose, false);

  const inProgress = classifyTxReconcileOutcome(
    {
      found: true,
      activeInProcess: false,
      tx: { opId: "takeover-codex-ip1", kind: "takeover", state: "in_progress", preOpSnapshotPath: "/tmp/s1" },
    },
    { kind: "takeover" },
  );
  assert.equal(inProgress.category, "in_progress");
  assert.equal(inProgress.tone, "warning");
  assert.equal(inProgress.blockResubmit, true);
  assert.equal(inProgress.canManualReconcile, true);

  const pending = classifyTxReconcileOutcome({ state: "pending", txId: "tx-pending-1" }, { kind: "takeover" });
  assert.equal(pending.category, "in_progress");
  assert.equal(pending.tone, "accent");
  assert.equal(pending.badgeLabel, "排队中");
  assert.equal(pending.blockResubmit, true);
  assert.equal(pending.canManualReconcile, true);

  const prepared = classifyTxReconcileOutcome({ state: "prepared", txId: "tx-prepared-1" }, { kind: "takeover" });
  assert.equal(prepared.category, "in_progress");
  assert.equal(prepared.tone, "accent");
  assert.equal(prepared.badgeLabel, "预提交中");
  assert.equal(prepared.blockResubmit, true);

  // 5) 老服务端不支持 pcc.tx.get（method not found / -32601）：优雅降级提示手动刷新
  const methodNotFoundErr = Object.assign(new Error("Method not found: pcc.tx.get"), { code: -32601 });
  assert.equal(isTxGetUnsupportedError(methodNotFoundErr), true);
  const unsupported = classifyTxReconcileOutcome(methodNotFoundErr, { kind: "takeover", txId: "tx-old-srv" });
  assert.equal(unsupported.category, "unsupported");
  assert.equal(unsupported.tone, "warning");
  assert.equal(unsupported.badgeLabel, "服务端未支持");
  assert.equal(unsupported.canManualReconcile, false);
  assert.equal(unsupported.allowSafeClose, true);
  assert.equal(unsupported.blockResubmit, true);
  assert.match(unsupported.suggestion, /刷新/);

  const unsupportedPayload = classifyTxReconcileOutcome(
    { code: "METHOD_NOT_FOUND", message: "Unknown RPC pcc.tx.get" },
    { kind: "restore", txId: "tx-old-srv-2" },
  );
  assert.equal(unsupportedPayload.category, "unsupported");

  // 6) 查无此事务：优雅降级提示手动刷新确认目标状态
  const notFound = classifyTxReconcileOutcome(
    { found: false, activeInProcess: false },
    { kind: "takeover", txId: "tx-missing-1" },
  );
  assert.equal(notFound.category, "not_found");
  assert.equal(notFound.badgeLabel, "未找到记录");
  assert.equal(notFound.allowSafeClose, true);
  assert.equal(notFound.blockResubmit, true);
  assert.match(notFound.suggestion, /刷新/);

  // 7) 查询临时网络失败：保留手动查询按钮且继续阻止盲目重提
  const queryErr = classifyTxReconcileOutcome(new Error("ECONNREFUSED 127.0.0.1"), {
    kind: "takeover",
    txId: "tx-net-err",
  });
  assert.equal(queryErr.category, "query_error");
  assert.equal(queryErr.canManualReconcile, true);
  assert.equal(queryErr.blockResubmit, true);
});

test("P3-B2/3 · 单调 reconcileOpId 严防晚回包覆盖新状态并与 TakeoverModal 提交锁联动", () => {
  // 1) 独立 txReconcileReducer 单调 reconcileOpId 守卫
  let txState = createInitialTxReconcileState("takeover");
  assert.equal(isSubmitBlockedByTxReconcile(txState), false);

  txState = txReconcileReducer(txState, {
    type: "BEGIN_RECONCILE",
    txId: "takeover-codex-tx1",
    targetId: "codex",
    triggerReason: "RPC 超时",
  });
  const op1 = txState.reconcileOpId;
  assert.equal(op1, 1);
  assert.equal(txState.reconciling, true);
  assert.equal(isSubmitBlockedByTxReconcile(txState), true);

  // 用户手动再次点击「查询交易终态」产生 op2
  txState = txReconcileReducer(txState, {
    type: "BEGIN_RECONCILE",
    txId: "takeover-codex-tx1",
  });
  const op2 = txState.reconcileOpId;
  assert.equal(op2, 2);

  // op2 率先返回 committed
  const committedOutcome = classifyTxReconcileOutcome(
    { found: true, activeInProcess: false, tx: { opId: "takeover-codex-tx1", state: "committed", kind: "takeover" } },
    { kind: "takeover", txId: "takeover-codex-tx1" },
  );
  txState = txReconcileReducer(txState, {
    type: "RECONCILE_RESOLVED",
    reconcileOpId: op2,
    outcome: committedOutcome,
  });
  assert.equal(txState.reconciling, false);
  assert.equal(txState.outcome?.category, "committed");

  // 迟到的 op1 返回 in_progress 必须被严格丢弃，严禁覆盖 committed
  const staleInProgress = classifyTxReconcileOutcome(
    { found: true, activeInProcess: true, tx: { opId: "takeover-codex-tx1", state: "in_progress", kind: "takeover" } },
    { kind: "takeover", txId: "takeover-codex-tx1" },
  );
  const afterStale = txReconcileReducer(txState, {
    type: "RECONCILE_RESOLVED",
    reconcileOpId: op1,
    outcome: staleInProgress,
  });
  assert.equal(afterStale, txState, "迟到旧 reconcileOpId 回包必须原样返回旧引用并丢弃");
  assert.equal(afterStale.outcome?.category, "committed");

  // RESET 递增 reconcileOpId，使重置前的在途对账无法回写
  txState = txReconcileReducer(txState, { type: "BEGIN_RECONCILE", txId: "takeover-codex-tx2" });
  const op3 = txState.reconcileOpId;
  txState = txReconcileReducer(txState, { type: "RESET" });
  assert.ok(txState.reconcileOpId > op3);
  assert.equal(txState.txId, null);
  const afterResetStale = txReconcileReducer(txState, {
    type: "RECONCILE_RESOLVED",
    reconcileOpId: op3,
    outcome: committedOutcome,
  });
  assert.equal(afterResetStale.txId, null);
  assert.equal(afterResetStale.outcome, null);

  // 2) TakeoverModal 状态机联动：in_progress 阻止确认，rolled_back 解除盲目重提锁定
  let modal = createInitialTakeoverModalState("codex", ["providers"]);
  modal = takeoverModalReducer(modal, { type: "BEGIN_PREVIEW" });
  modal = takeoverModalReducer(modal, {
    type: "PREVIEW_SUCCEEDED",
    opId: modal.previewOpId,
    preview: {
      ok: true,
      allowed: true,
      targetId: "codex",
      dimensions: ["providers"],
      expectedFiles: [{ path: "/tmp/codex/config.toml", existed: true, sha256: "sha-1" }],
      files: [{ path: "/tmp/codex/config.toml", existed: true, willCreate: false, redactedDiff: "@@ -1 +1 @@" }],
      planFingerprint: "fp-1",
    },
  });
  assert.equal(canConfirmTakeover(modal), true);

  // 提交超时进入对账：确认按钮立即锁定
  modal = takeoverModalReducer(modal, { type: "BEGIN_SUBMIT" });
  modal = takeoverModalReducer(modal, {
    type: "BEGIN_TX_RECONCILE",
    txId: "takeover-codex-timeout-1",
    triggerReason: "RPC 超时",
  });
  const modalReconcileOp1 = modal.txReconcile.reconcileOpId;
  assert.equal(modal.submitting, false);
  assert.equal(canConfirmTakeover(modal), false);

  // 返回 in_progress：仍阻止盲目重复提交
  modal = takeoverModalReducer(modal, {
    type: "TX_RECONCILE_RESOLVED",
    reconcileOpId: modalReconcileOp1,
    outcome: staleInProgress,
  });
  assert.equal(modal.txReconcile.outcome?.category, "in_progress");
  assert.equal(canConfirmTakeover(modal), false);

  // 手动重查返回 rolled_back：解除盲目重提交风险
  modal = takeoverModalReducer(modal, {
    type: "BEGIN_TX_RECONCILE",
    txId: "takeover-codex-timeout-1",
  });
  const modalReconcileOp2 = modal.txReconcile.reconcileOpId;
  const rolledBackOutcome = classifyTxReconcileOutcome(
    { found: true, activeInProcess: false, tx: { opId: "takeover-codex-timeout-1", state: "rolled_back", kind: "takeover" } },
    { kind: "takeover", txId: "takeover-codex-timeout-1" },
  );
  modal = takeoverModalReducer(modal, {
    type: "TX_RECONCILE_RESOLVED",
    reconcileOpId: modalReconcileOp2,
    outcome: rolledBackOutcome,
  });
  assert.equal(modal.txReconcile.outcome?.category, "rolled_back");
  assert.equal(canConfirmTakeover(modal), true);

  // 迟到的旧对账 op1 不得重新锁回 in_progress
  const afterModalStale = takeoverModalReducer(modal, {
    type: "TX_RECONCILE_RESOLVED",
    reconcileOpId: modalReconcileOp1,
    outcome: staleInProgress,
  });
  assert.equal(afterModalStale, modal);
  assert.equal(afterModalStale.txReconcile.outcome?.category, "rolled_back");
});

test("P3-B2/4 · 源码接线守卫：ControlCenterScreen 与 TakeoverModal 完整接入 pcc.tx.get 对账且遵守视觉与安全基线", () => {
  const screenSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/ControlCenterScreen.tsx"), "utf8");
  const modalSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/TakeoverModal.tsx"), "utf8");
  const reconcileSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/takeover-tx-reconcile.ts"), "utf8");

  // 1) ControlCenterScreen 接入 txGetRpc（pcc.tx.get）并透传对账状态与手动重查回调
  for (const token of [
    "txGetRpc",
    "useRpc(txGetRpc)",
    "extractUnknownTxId",
    "classifyTxReconcileOutcome",
    "reconcileTakeoverTx",
    "reconcileRestoreTx",
    "txReconcile={modalState.txReconcile}",
    "onReconcileTx=",
    "pcc.tx.get",
  ]) {
    assert.ok(screenSrc.includes(token), `ControlCenterScreen.tsx 缺少 P3-B2 对账接线片段: ${token}`);
  }

  // 2) TakeoverModal 渲染对账状态卡片、事务短码、终态中文徽标、「查询交易终态」按钮与防盲目重提守卫
  for (const token of [
    "pcc.tx.get",
    "pcc-takeover-tx-reconcile-card",
    "pcc-tx-reconcile-badge",
    "pcc-tx-reconcile-id",
    "pcc-tx-reconcile-btn",
    "查询交易终态",
    "isSubmitBlockedByTxReconcile",
    "formatShortTxId",
    "onReconcileTx",
    "scrollable={false}",
  ]) {
    assert.ok(modalSrc.includes(token), `TakeoverModal.tsx 缺少 P3-B2 对账卡片或守卫片段: ${token}`);
  }

  // 3) 新增与修改文件零静态硬编码 hex
  for (const [label, src] of [
    ["takeover-tx-reconcile.ts", reconcileSrc],
    ["TakeoverModal.tsx", modalSrc],
    ["ControlCenterScreen.tsx", screenSrc],
  ] as const) {
    const hexMatches = src.match(/["'`]#[0-9a-fA-F]{3,8}["'`]/g) ?? [];
    assert.deepEqual(hexMatches, [], `${label} 不得包含静态硬编码 hex 颜色: ${hexMatches.join(", ")}`);
  }
});

test("P3-CR-P1-1 · 还原对账落入 committed/unsupported/not_found 不永久锁死后续还原，新接管清空旧对账态且文案按 canManualReconcile 区分", () => {
  const screenSrc = fs.readFileSync(path.join(CLIENT_ROOT, "shell/ControlCenterScreen.tsx"), "utf8");
  const takeoverTabSrc = fs.readFileSync(path.join(CLIENT_ROOT, "tabs/takeover/TakeoverTab.tsx"), "utf8");

  // 1) 正在对账 / 无 outcome / in_progress / query_error 阻塞同目标还原，但不阻塞其他目标
  let st = createInitialTxReconcileState("restore");
  st = txReconcileReducer(st, {
    type: "BEGIN_RECONCILE",
    txId: "restore-codex-1",
    kind: "restore",
    targetId: "codex",
  });
  assert.equal(isRestoreBlockedByTxReconcile(st, "codex"), true, "对账中应阻塞同目标还原");
  assert.equal(isRestoreBlockedByTxReconcile(st, "claude"), false, "不得误阻塞其他目标还原");

  const resolveWith = (payload: unknown) => {
    const began = txReconcileReducer(createInitialTxReconcileState("restore"), {
      type: "BEGIN_RECONCILE",
      txId: "restore-codex-2",
      kind: "restore",
      targetId: "codex",
    });
    const outcome = classifyTxReconcileOutcome(payload, { kind: "restore", txId: "restore-codex-2" });
    return txReconcileReducer(began, {
      type: "RECONCILE_RESOLVED",
      reconcileOpId: began.reconcileOpId,
      outcome,
    });
  };

  // in_progress 与 query_error 继续阻塞还原
  const inProgressSt = resolveWith({ found: true, activeInProcess: true });
  assert.equal(isRestoreBlockedByTxReconcile(inProgressSt, "codex"), true);
  assert.match(formatRestoreBlockedNotice("Codex CLI", inProgressSt), /查询交易终态/);

  const queryErrSt = resolveWith(new Error("ECONNREFUSED 127.0.0.1"));
  assert.equal(isRestoreBlockedByTxReconcile(queryErrSt, "codex"), true);
  assert.match(formatRestoreBlockedNotice("Codex CLI", queryErrSt), /查询交易终态/);

  // committed / unsupported / not_found / rolled_back / failed（含 rollback_failed）绝不得永久锁死同目标后续还原
  const committedSt = resolveWith({
    found: true,
    activeInProcess: false,
    tx: { opId: "restore-codex-2", kind: "restore", targetId: "codex", state: "committed" },
  });
  assert.equal(isSubmitBlockedByTxReconcile(committedSt), true, "接管弹窗语义仍保持防误重提");
  assert.equal(isRestoreBlockedByTxReconcile(committedSt, "codex"), false, "还原 committed 不得永久锁死后续还原按钮");
  assert.doesNotMatch(formatRestoreBlockedNotice("Codex CLI", committedSt), /查询交易终态/);

  const unsupportedSt = resolveWith(Object.assign(new Error("Method not found: pcc.tx.get"), { code: -32601 }));
  assert.equal(isRestoreBlockedByTxReconcile(unsupportedSt, "codex"), false, "老服务端 unsupported 不得永久锁死还原按钮");
  assert.doesNotMatch(formatRestoreBlockedNotice("Codex CLI", unsupportedSt), /查询交易终态/);

  const notFoundSt = resolveWith({ found: false, activeInProcess: false });
  assert.equal(isRestoreBlockedByTxReconcile(notFoundSt, "codex"), false, "not_found 不得永久锁死还原按钮");

  const rolledBackSt = resolveWith({
    found: true,
    activeInProcess: false,
    tx: { opId: "restore-codex-2", kind: "restore", targetId: "codex", state: "rolled_back" },
  });
  assert.equal(isRestoreBlockedByTxReconcile(rolledBackSt, "codex"), false);

  const rollbackFailedSt = resolveWith({
    found: true,
    activeInProcess: false,
    tx: { opId: "restore-codex-2", kind: "restore", targetId: "codex", state: "rollback_failed", error: "ENOSPC" },
  });
  assert.equal(isRestoreBlockedByTxReconcile(rollbackFailedSt, "codex"), false);

  // 2) CLEAR_TARGET：目标重新接管成功后清除该目标旧对账态，且不影响其他目标
  const untouched = txReconcileReducer(inProgressSt, { type: "CLEAR_TARGET", targetId: "claude" });
  assert.equal(untouched, inProgressSt, "其他目标接管成功不得误清 codex 的还原对账态");
  const cleared = txReconcileReducer(inProgressSt, { type: "CLEAR_TARGET", targetId: "codex" });
  assert.equal(cleared.txId, null);
  assert.equal(cleared.targetId, null);
  assert.equal(cleared.outcome, null);
  assert.ok(cleared.reconcileOpId > inProgressSt.reconcileOpId);
  assert.equal(isRestoreBlockedByTxReconcile(cleared, "codex"), false);

  // 3) 源码接线守卫：还原按钮与诊断抽屉入口均改用 isRestoreBlockedByTxReconcile，并支持关闭横幅与重新接管清理
  for (const token of [
    "isRestoreBlockedByTxReconcile",
    "formatRestoreBlockedNotice",
    "clearRestoreReconcileForTarget",
    "handleDismissRestoreBanner",
    "handleManualRefresh",
  ]) {
    assert.ok(screenSrc.includes(token), `ControlCenterScreen.tsx 缺少 P1-1 修复接线: ${token}`);
  }
  for (const token of ["isRestoreBlockedByTxReconcile", "onDismissRestoreBanner", "pcc-restore-banner-dismiss-btn"]) {
    assert.ok(takeoverTabSrc.includes(token), `TakeoverTab.tsx 缺少 P1-1 修复接线: ${token}`);
  }
});
