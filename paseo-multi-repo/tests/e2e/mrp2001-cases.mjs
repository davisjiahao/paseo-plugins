/**
 * MRP2-001（Phase 2）双视口真实 Chrome E2E 完整用例集（TC-MRP2001-31..42）与独占隔离运行器。
 * 原因：按 04-test-plan.md §5.3/§6/§7 覆盖全部 12 条真实浏览器用例、双视口（1280x800 / 390x844）、WS 观察与请求屏障及清理控制面。
 * 业务背景：严格验证 Stage/Unstage、Hunk 级写操作与 HUNK_STALE、Discard 二次确认、Commit/Amend/Push、批量提交重试、Base 分支切换、已阅追踪与自动回收、行级批注与真实会话 Fix comments、双端同步与冷启动 F0/F1、回归与异常清理。
 * 影响范围：仅被 tests/e2e/paseo-multi-repo.e2e.mjs 在 --mrp2001 模式下调用，产出落 tests/e2e/artifacts/mrp2001/<runId>/。
 */

import assert from "node:assert/strict"; // 引入严格断言库确保每条检查精确可判定
import crypto from "node:crypto"; // 生成唯一 runId 与测试锚点
import fs from "node:fs"; // 构造真实 Git 文件改动与写入 report.json / manifest.json
import path from "node:path"; // 路径拼接与文件定位
import { // 引入隔离底座与可观测性工具
  DETERMINISTIC_GIT_ENV, // 确定性 Git 环境变量
  UI_STORAGE_KEY, // 前端 UI 持久化键
  VIEWPORT_PRESETS, // 支持的双视口预设
  clickFirstVisible, // 多候选可见点击辅助
  collectEnvironmentSummary, // 脱敏环境版本摘要
  createGitRepoWithBareOrigin, // 带本地 bare 远端的 Git 仓构造器
  createIsolatedMrpSession, // 隔离临时 daemon + U4 硬门槛会话构造器
  execSafe, // 无 shell 同步命令执行器
  measureTouchTarget, // 窄屏 >=44 CSS px 触控热区测量器
  openConnectedBrowser, // 真实 Chrome 登录后上下文构造器
  openMultiRepoChangesPanel, // 跨视口打开 Multi-Repo Changes 面板辅助
  readDualPersistedMeta, // 读取 daemon metadata + 本地镜像双份持久化
  sanitizeEvidenceText, // 报告与错误文本二次凭据脱敏
  seedThreeRepoWorkspace, // 创建三仓（api / web / shared）多仓工作区
  summarizeTimings, // 计算 min / median / max 时序统计
} from "./mrp2001-harness.mjs"; // 引入底座模块

/** MRP2-001 全部 12 条真实浏览器 E2E 用例编号清单（对照 04-test-plan.md §5.3）。 */
export const MRP2001_CASE_IDS = [ // 导出全量用例列表供参数校验与顺序调度
  "TC-MRP2001-31", // 文件级 Stage/Unstage 与 pending 响应窗口防连点
  "TC-MRP2001-32", // Hunk 级 Stage/Unstage、WS 屏障 HUNK_STALE 与二进制只读
  "TC-MRP2001-33", // Hunk/Tracked/Untracked Discard 二次确认与零整仓 Discard
  "TC-MRP2001-34", // 已推禁用 Amend、空消息禁提交、Commit 留 unstaged 与 Amend
  "TC-MRP2001-35", // 快进 Commit&Push、分叉半成功与独立 Push 仅增 push 调用
  "TC-MRP2001-36", // 批量提交仅列 staged 仓、hook 失败重试不重复提已成仓及独立 Push
  "TC-MRP2001-37", // Base 胶囊切换、两份元数据一致、工作区不变与外部删 ref 报错
  "TC-MRP2001-38", // 已阅标记刷新保留、Stage/Unstage 保持、已变更重标与 Commit/Discard 回收
  "TC-MRP2001-39", // Unified/Split 行批注、取消零发送、idle/steer/interrupt 与新建 Worker/Lead 回执
  "TC-MRP2001-40", // A/B 双端同步 5 样本、冷启动 F0/F1、时延、无旧文案、窄屏热区及 QA-07 阻塞项
  "TC-MRP2001-41", // 单仓/多仓既有入口回归（只读视图、历史 Commit、侧栏切换、MSG/MRW 核心路径）
  "TC-MRP2001-42", // 共用 runner 控制面：正常/半途 seed/窄屏断言失败/异常中断全清理验证
]; // 结束用例列表

/** 构造标记为环境/接缝阻塞的受控异常（退出码 2，不伪造 PASS）。 */
function blockedError(message, extra = {}) { // 构造 BLOCKED 专用错误对象
  return Object.assign(new Error(message), { mrpBlocked: true, ...extra }); // 附加阻塞标志与替代证据
} // 结束 blockedError

/** 读取目标子仓真实 git status --porcelain=v1 输出。 */
function gitPorcelain(wt) { // 读取工作区权威 porcelain 状态
  return execSafe("git", ["status", "--porcelain=v1", "-uall"], { cwd: wt, env: DETERMINISTIC_GIT_ENV }); // 返回原始状态文本
} // 结束 gitPorcelain

/** 读取目标子仓当前 HEAD 完整 SHA 与提交总数。 */
function gitHeadInfo(wt) { // 读取 HEAD SHA、短 SHA、提交说明与提交数
  const sha = execSafe("git", ["rev-parse", "HEAD"], { cwd: wt, env: DETERMINISTIC_GIT_ENV }).trim(); // 完整 SHA
  const shortSha = execSafe("git", ["rev-parse", "--short", "HEAD"], { cwd: wt, env: DETERMINISTIC_GIT_ENV }).trim(); // 短 SHA
  const subject = execSafe("git", ["log", "-1", "--format=%s", "HEAD"], { cwd: wt, env: DETERMINISTIC_GIT_ENV }).trim(); // 提交标题
  const count = Number.parseInt(execSafe("git", ["rev-list", "--count", "HEAD"], { cwd: wt, env: DETERMINISTIC_GIT_ENV }).trim(), 10); // 提交总数
  return { sha, shortSha, subject, count }; // 返回结构化提交摘要
} // 结束 gitHeadInfo

/** 生成含两处独立改动（首行与末行，中间间隔 19 行）的双 Hunk 文本。 */
function makeTwoHunkFooContent(tag = "mod1") { // 生成确定性双 Hunk 变更内容
  const lines = [ // 组装 21 行文本
    `export const HEADER = '${tag}-top';`, // Hunk 1 目标改动行
    ...Array.from({ length: 19 }, (_, i) => `export const line${String(i + 2).padStart(2, "0")} = ${i + 2};`), // 19 行未改上下文确保拆分为两个独立 Hunk
    `export const FOOTER = '${tag}-bottom';`, // Hunk 2 目标改动行
    "", // 尾换行
  ]; // 结束行数组
  return lines.join("\n"); // 拼接为完整文本
} // 结束 makeTwoHunkFooContent

/** 点击文件行打开对应 Diff 视图（同时支持宽屏直接点与窄屏展开内联 Diff）。 */
async function selectFileInPanel(page, fileName) { // 定位并点击面板内的目标变更文件
  const loc = page.locator(`[aria-label$=" ${fileName}"], [aria-label*="${fileName}"]`).filter({ hasText: fileName }).first(); // 优先精确匹配文件行按钮
  if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) { // 命中可见行直接点击
    await loc.scrollIntoViewIfNeeded().catch(() => {}); // 滚入可视区
    await loc.click({ timeout: 5000 }); // 点击选中文件
    await page.waitForTimeout(350); // 等待 Diff 渲染
    return; // 选中完成
  } // 结束精确点击
  const byText = page.getByText(fileName, { exact: false }).first(); // 兜底文本匹配
  await byText.scrollIntoViewIfNeeded().catch(() => {}); // 滚入可视区
  await byText.click({ timeout: 5000 }); // 点击文本项
  await page.waitForTimeout(350); // 等待 Diff 渲染
} // 结束 selectFileInPanel

/** 点击面板刷新按钮或等待目标元素出现，防止慢渲染抖动。 */
async function waitVisible(locator, timeout = 10_000) { // 统一可见性等待封装
  await locator.first().waitFor({ state: "visible", timeout }); // 等待首个匹配元素可见
  return locator.first(); // 返回已就绪定位器
} // 结束 waitVisible

/**
 * 仅当目标 Diff 内的预期元素尚未可见时才点击文件行（避免窄屏重复点击已选中文件把内联 Diff 折叠回列表）。
 * 原因：修复 QA-D02 窄屏 TC-32 在 Unstage Hunk 1 后自动选中 Unstaged foo.ts 时再次点击导致内联 Diff 收起超时。
 * 业务背景：MultiRepoChangesPanel 窄屏重复点击同一选中文件会切换 narrowPreviewOpen=false。
 * 影响范围：runTc32、runTc39 与 runTc40 等跨双视口打开 Diff 的步骤。
 */
async function ensureFileDiffControlVisible(page, fileName, expectedLocator, timeout = 10_000, expectedDiffText = null) { // 改动原因：支持可选 Diff 特征文本校验并兼容窄屏刷新在途与防误折叠；业务背景：根治 TC-33 宽屏默认选中 bar.ts 误判与 TC-32 窄屏在途重选折叠；影响范围：TC-32/33/39/40
  const isTargetDiffReady = async () => { // 校验当前可见 Diff 既含目标控件又确属目标文件
    const ctrlOk = await expectedLocator.first().isVisible().catch(() => false); // 确认目标按钮/提示可见
    if (!ctrlOk) return false; // 控件不可见则未就绪
    if (!expectedDiffText) return true; // 未指定特征文本时控件可见即视为就绪
    return await page.getByText(expectedDiffText, { exact: false }).first().isVisible().catch(() => false); // 确认当前 Diff 确属目标文件而非默认选中的其他文件
  }; // 结束就绪判定
  if (await isTargetDiffReady()) { // 已就绪直接返回避免重复点击
    return expectedLocator.first(); // 返回目标控件
  } // 结束即时短路
  const quickDeadline = Date.now() + 1500; // 改动原因：短等 1.5s 避开刚执行 Unstage/切换后 get_file_diff 仍在途瞬态；业务背景：防止 TC-32 窄屏把已自动选中的内联 Diff 误点折起；影响范围：窄屏 Diff 展开
  while (Date.now() < quickDeadline) { // 在途短轮询窗口
    if (await isTargetDiffReady()) return expectedLocator.first(); // 若在途 Diff 已渲染完成直接返回
    await page.waitForTimeout(150); // 短暂让出渲染帧
  } // 结束短等
  await selectFileInPanel(page, fileName); // 控件仍未出现时点击目标文件行展开 Diff
  const afterClickDeadline = Date.now() + 2500; // 点击后等待最多 2.5s 确认展开生效
  while (Date.now() < afterClickDeadline) { // 监测首次点击结果
    if (await isTargetDiffReady()) return expectedLocator.first(); // 首次点击即展开成功
    await page.waitForTimeout(150); // 让出渲染帧
  } // 结束首次点击等待
  await selectFileInPanel(page, fileName); // 改动原因：若窄屏首次点击恰逢同文件已选中导致 narrowPreviewOpen 翻为 false，则补点一次重新展开；业务背景：QA-D02 窄屏稳态兜底；影响范围：TC-32/33/39/40
  if (expectedDiffText) { // 若指定了文件专属特征文本则同时等待该文本出现
    await waitVisible(page.getByText(expectedDiffText, { exact: false }), timeout); // 确认切换至目标文件 Diff
  } // 结束特征文本等待
  return await waitVisible(expectedLocator, timeout); // 等待目标控件渲染就绪
} // 结束 ensureFileDiffControlVisible

/**
 * 关闭 Fix comments 结果/确认弹窗并等待 `#overlay-root` 内的 dialog 彻底卸载。
 * 原因：修复 QA-D04 在首次投递完成后未关闭「完成」弹窗导致 `#overlay-root` 拦截后续点击。
 * 业务背景：FixCommentsModal 投递成功后保留结果态并把左下角按钮文案切为「完成」（aria-label="取消 Fix comments"）。
 * 影响范围：runTc39 步骤 3/4/5 双视口全流程。
 */
async function closeFixCommentsModal(page) { // 改动原因：封装关闭 FixCommentsModal 并确认遮罩消失的辅助函数；业务背景：修复 QA-D04；影响范围：TC-MRP2001-39
  const closeBtn = page.locator('[aria-label="取消 Fix comments"]').first(); // 定位取消/完成关闭按钮
  if (await closeBtn.isVisible().catch(() => false)) { // 弹窗处于打开态时点击关闭
    await page.waitForFunction(() => { // 等待提交中禁用态解除再点击关闭
      const btn = document.querySelector('[aria-label="取消 Fix comments"]'); // 查询按钮节点
      return !btn || (btn.getAttribute("aria-disabled") !== "true" && !btn.hasAttribute("disabled")); // 确认可点击或已关闭
    }, null, { timeout: 10_000 }).catch(() => {}); // 容错等待
    if (await closeBtn.isVisible().catch(() => false)) { // 二次确认仍可见后点击
      await closeBtn.click({ timeout: 6000 }); // 点击关闭弹窗
    } // 结束二次点击确认
  } // 结束按钮点击
  await page.waitForFunction(() => !document.querySelector('[aria-label="取消 Fix comments"]') && !document.querySelector('[role="dialog"]'), null, { timeout: 8000 }); // 改动原因：同时兼容宽屏 dialog 与窄屏无 role=dialog 的抽屉弹层卸载判定；业务背景：修复 TC-39 窄屏弹窗等待与遮罩释放；影响范围：TC-MRP2001-39
  await page.waitForTimeout(200); // 留出退场动画收尾
} // 结束 closeFixCommentsModal

/**
 * 校验 ConfirmDiscardModal 打开后初始焦点是否稳妥落在「取消」按钮（等待宿主 Modal 帧与短定时器补焦完成）。
 * 原因：配合 QA-D03 产品修复，在真 Chrome 双视口对 `cancelFocused` 执行严格硬断言。
 * 影响范围：runTc33 三类 Discard 确认弹窗。
 */
async function assertDiscardCancelInitiallyFocused(page, cancelBtn, contextLabel) { // 改动原因：封装 Discard 弹窗取消按钮初始焦点硬断言辅助；业务背景：修复 QA-D03 缺硬断言缺口；影响范围：TC-MRP2001-33
  await page.waitForFunction(() => { // 等待 ConfirmDiscardModal 的 rAF / 短宏任务补焦完成（上限 1s）
    const el = document.querySelector('[aria-label="取消放弃改动"]'); // 定位取消按钮节点
    return Boolean(el && document.activeElement && (document.activeElement === el || el.contains(document.activeElement))); // 确认 activeElement 精确命中取消按钮
  }, null, { timeout: 1000 }).catch(() => {}); // 超时后由下方硬断言记录真实状态
  const cancelFocused = await cancelBtn.evaluate((el) => document.activeElement === el || el.contains(document.activeElement)).catch(() => false); // 读取最终焦点布尔态
  assert.equal(cancelFocused, true, `${contextLabel}：Discard 二次确认弹窗打开后初始焦点必须落在「取消」按钮（cancelFocused=true）`); // QA-D03 硬断言：严禁 false 放行
  return cancelFocused; // 返回通过布尔值供报告留证
} // 结束 assertDiscardCancelInitiallyFocused

/**
 * TC-MRP2001-31: 文件级 Stage/Unstage + porcelain/字节校验 + WS 受控 pending 响应窗口防连点。
 */
async function runTc31({ state, page, wsObserver, viewportKey }) { // 执行 TC-MRP2001-31
  const api = state.fixtures.repos.api; // 取三仓中的 api 子仓
  const fooPath = path.join(api.worktreePath, "foo.ts"); // tracked 文件路径
  const newPath = path.join(api.worktreePath, "new-tc31.ts"); // untracked 文件路径
  const origBar = fs.readFileSync(path.join(api.worktreePath, "bar.ts"), "utf8"); // 基线未改文件字节
  fs.writeFileSync(fooPath, makeTwoHunkFooContent("tc31"), "utf8"); // 写入 tracked 修改
  fs.writeFileSync(newPath, "export const added31 = 'ok';\n", "utf8"); // 写入 untracked 新文件

  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开多仓 Changes 面板
  await waitVisible(page.locator('[aria-label="暂存 foo.ts"]'), 12_000); // 等待 watcher 推送出 foo.ts
  await waitVisible(page.locator('[aria-label="暂存 new-tc31.ts"]'), 12_000); // 等待推出 new-tc31.ts

  // 1) 在受控 WS pending 窗口内验证暂存 foo.ts：发起后按钮禁用，连续点击不多出写 RPC
  const outBefore = wsObserver.outgoing.length; // 记录点击前出站帧游标
  const barrier = wsObserver.armOutgoingBarrier("multi_repo.git_action", { // 持住本次 stageFile 请求
    predicate: (e) => e.input?.action === "stageFile" && e.input?.path === "foo.ts", // 精准匹配 stageFile foo.ts（对齐 GitActionInputSchema）
  }); // 结束屏障装载
  const stageFooBtn = page.locator('[aria-label="暂存 foo.ts"]').first(); // 定位暂存按钮
  await stageFooBtn.click(); // 第一次点击发起暂存
  await barrier.heldPromise; // 等待真实 RPC 已进入 WS 屏障
  const disabledWhilePending = await stageFooBtn.evaluate((el) => { // 核查忙碌期间按钮是否禁用
    return el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled") || el.style.opacity === "0.5"; // 检查 RN Web 禁用态
  }).catch(() => true); // 按钮切换中同样视为不可再点
  await stageFooBtn.click({ force: true, timeout: 1000 }).catch(() => {}); // 尝试强制连点验证不会多发写 RPC
  await page.waitForTimeout(80); // 留出事件队列窗口
  const stageCallsDuringPending = wsObserver.outgoing // 统计期间针对 foo.ts 的 stageFile RPC 次数
    .slice(outBefore)
    .filter((e) => e.method === "multi_repo.git_action" && e.input?.action === "stageFile" && e.input?.path === "foo.ts").length; // 统计重复写请求
  barrier.release(); // 原样放行持住的 WS 请求
  assert.equal(stageCallsDuringPending, 1, `pending 窗口连点仅允许 1 次 stage RPC，实测 ${stageCallsDuringPending}`); // 断言零重复写 RPC

  await waitVisible(page.locator('[aria-label="取消暂存 foo.ts"]'), 12_000); // 等待 UI 移动至 Staged 分组
  assert.match(gitPorcelain(api.worktreePath), /^M\s+foo\.ts/m, "真实 git status 应显示 foo.ts 已暂存"); // 核实真实 porcelain

  // 2) 暂存 untracked 文件 new-tc31.ts 并验证真实索引与未改文件字节
  await page.locator('[aria-label="暂存 new-tc31.ts"]').first().click(); // 点击暂存未跟踪文件
  await waitVisible(page.locator('[aria-label="取消暂存 new-tc31.ts"]'), 12_000); // 等待移入 Staged
  assert.match(gitPorcelain(api.worktreePath), /^A\s+new-tc31\.ts/m, "真实 git status 应显示 new-tc31.ts 为 A"); // 校验新文件已入索引
  assert.equal(fs.readFileSync(path.join(api.worktreePath, "bar.ts"), "utf8"), origBar, "未修改文件字节必须保持原样"); // 校验无关文件无污染

  // 3) 取消暂存 foo.ts 并核实回到 Unstaged 与真实 porcelain
  await page.locator('[aria-label="取消暂存 foo.ts"]').first().click(); // 点击取消暂存
  await waitVisible(page.locator('[aria-label="暂存 foo.ts"]'), 12_000); // 等待回到 Unstaged
  assert.match(gitPorcelain(api.worktreePath), /^ M\s+foo\.ts/m, "取消暂存后 foo.ts 应回到工作区未暂存"); // 核实 porcelain
  return { disabledWhilePending, stageCallsDuringPending, porcelainAfter: gitPorcelain(api.worktreePath).trim() }; // 返回结构化证据
} // 结束 runTc31

/**
 * TC-MRP2001-32: 两 Hunk Stage/Unstage + WS 请求屏障构造真实 HUNK_STALE 拒绝/刷新 + 二进制与超限截断文件无 Hunk 写入口。
 */
async function runTc32({ state, page, wsObserver, viewportKey }) { // 执行 TC-MRP2001-32
  const api = state.fixtures.repos.api; // 取 api 子仓
  const fooPath = path.join(api.worktreePath, "foo.ts"); // 两 Hunk 文件
  const binPath = path.join(api.worktreePath, "blob-tc32.bin"); // 二进制文件
  const largePath = path.join(api.worktreePath, "large-tc32.ts"); // 改动原因：新增超限截断大文本文件夹具；业务背景：补齐 QA-D02 规格要求的超限截断文件无 Hunk 写入口 UI 校验；影响范围：TC-MRP2001-32
  fs.writeFileSync(largePath, "export const largeBase = 0;\n", "utf8"); // 写入 1 行已追踪基线文件
  fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x01])); // 改动原因：先提交二进制文件基线再修改，确保走 tracked unstaged 二进制 Diff 路径而非 untracked 短路；业务背景：命中 evaluateHunkWriteEligibility 二进制禁用提示；影响范围：TC-MRP2001-32
  execSafe("git", ["add", "large-tc32.ts", "blob-tc32.bin"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 暂存基线大文件与二进制文件
  execSafe("git", ["commit", "-m", "chore: add large-tc32 and binary baselines"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 提交基线，确保后续改动均走 tracked unstaged Diff
  const largeLines = Array.from({ length: 1650 }, (_, i) => `export const largeLine${i + 1} = ${i + 1};`); // 改动原因：构造 1650 行改动超过服务端默认 maxLines=1500 上限触发 truncated=true；业务背景：QA-D02 超限截断 UI 验证；影响范围：TC-MRP2001-32
  fs.writeFileSync(largePath, `${largeLines.join("\n")}\n`, "utf8"); // 写入超限修改内容
  fs.writeFileSync(fooPath, makeTwoHunkFooContent("tc32"), "utf8"); // 写入两个独立 Hunk 改动
  fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03])); // 写入含 NUL 的二进制改动

  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开面板
  await waitVisible(page.locator('[aria-label="暂存 foo.ts"]'), 12_000); // 等待文件出现
  await ensureFileDiffControlVisible(page, "foo.ts", page.locator('[aria-label="暂存 Hunk 1"]'), 10_000, "tc32-top"); // 改动原因：带 foo.ts 专属特征文本校验防宽屏默认选中其他文件误判；业务背景：QA-D02；影响范围：TC-32 步骤 1

  // 1) 暂存 Hunk 1，验证索引仅含 Hunk 1 而 Hunk 2 留在工作区
  await page.locator('[aria-label="暂存 Hunk 1"]').first().click(); // 点击暂存 Hunk 1
  await waitVisible(page.locator('[aria-label="取消暂存 foo.ts"]'), 12_000); // 等待 foo.ts 出现在 Staged 区
  const cachedAfterHunk1 = execSafe("git", ["diff", "--cached", "--", "foo.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 读取已暂存 Diff
  const worktreeAfterHunk1 = execSafe("git", ["diff", "--", "foo.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 读取未暂存 Diff
  assert.ok(cachedAfterHunk1.includes("tc32-top") && !cachedAfterHunk1.includes("tc32-bottom"), "Staged 仅应含 Hunk 1"); // 验证 Hunk 1 入索引
  assert.ok(worktreeAfterHunk1.includes("tc32-bottom"), "Hunk 2 必须仍留在工作区未暂存"); // 验证 Hunk 2 未受影响

  // 2) 从 Staged Diff 取消暂存 Hunk 1，恢复空索引
  const stagedRow = page.locator('[aria-label="取消暂存 foo.ts"]').first().locator("xpath=ancestor::*[@tabindex or @role][1]"); // 定位 Staged 中 foo.ts 所在行
  await stagedRow.click({ force: true }).catch(() => selectFileInPanel(page, "foo.ts")); // 切到 Staged Diff 视图
  const unstageHunkBtn = page.locator('[aria-label="取消暂存 Hunk 1"]').first(); // 定位取消暂存 Hunk 1
  if (await unstageHunkBtn.isVisible().catch(() => false)) { // 若已切到 Staged Diff 直接点 Hunk 取消暂存
    await unstageHunkBtn.click(); // 执行 Hunk 级 Unstage
  } else { // 窄屏或文本点击兜底重新点首个 foo.ts（位于 Staged 分组最顶部）
    await page.getByText("foo.ts", { exact: false }).first().click(); // 点 Staged 组内 foo.ts
    await waitVisible(unstageHunkBtn, 8000); // 等待取消暂存 Hunk 1 按钮
    await unstageHunkBtn.click(); // 点击取消暂存 Hunk 1
  } // 结束 Staged 切换
  await page.waitForFunction(() => !document.querySelector('[aria-label="取消暂存 foo.ts"]'), null, { timeout: 10_000 }); // 等待索引归空
  assert.equal(execSafe("git", ["diff", "--cached", "--", "foo.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }).trim(), "", "Unstage Hunk 1 后索引应清空"); // 断言索引清空

  // 3) WS 测试侧请求屏障：持住 stage_hunk -> 外部编辑目标行致过期 -> 原样放行 -> 观察 HUNK_STALE 拒绝与索引保持空
  await ensureFileDiffControlVisible(page, "foo.ts", page.locator('[aria-label="暂存 Hunk 1"]'), 10_000, "tc32-top"); // 改动原因：带 foo.ts 特征文本与在途等待防窄屏折回列表；业务背景：保证双视口稳定执行 HUNK_STALE 屏障；影响范围：TC-32 步骤 3
  const inBefore = wsObserver.incoming.length; // 记录入站帧游标
  const outBeforeStale = wsObserver.outgoing.length; // 改动原因：记录发起前出站游标以验证 HUNK_STALE 后自动重拉 Diff；业务背景：验证自动刷新判据；影响范围：TC-32 步骤 3
  const barrier = wsObserver.armOutgoingBarrier("multi_repo.git_action", { // 持住 stageHunk 请求
    predicate: (e) => e.input?.action === "stageHunk", // 精准匹配 Hunk 暂存动作（对齐 GitActionInputSchema）
  }); // 结束屏障装载
  await page.locator('[aria-label="暂存 Hunk 1"]').first().click(); // 点击触发 stage_hunk
  await barrier.heldPromise; // 等待请求进入测试侧屏障
  fs.writeFileSync(fooPath, makeTwoHunkFooContent("tc32-stale-external"), "utf8"); // 在请求到达 daemon 前外部改写目标行
  barrier.release(); // 一字不改原样放行请求

  const resp = await wsObserver.waitForResponse("multi_repo.git_action", 10_000, inBefore); // 等待服务端真实响应
  const respText = JSON.stringify(resp); // 序列化检查错误码
  assert.ok(respText.includes("HUNK_STALE") || resp.ok === false, `外部改动后应返回 HUNK_STALE 拒绝，实测: ${respText.slice(0, 260)}`); // 断言拒绝
  await wsObserver.waitForOutgoing((e) => e.method === "multi_repo.get_file_diff", 8000, outBeforeStale); // 改动原因：验证 HUNK_STALE 后客户端自动重新拉取最新 Diff；业务背景：AC-MRP2001-02；影响范围：TC-32 步骤 3
  assert.equal(execSafe("git", ["diff", "--cached", "--", "foo.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }).trim(), "", "HUNK_STALE 拒绝后真实 Git 索引必须保持空"); // 断言索引未污染

  // 4) 打开二进制文件 blob-tc32.bin 验证无可用 Hunk 写入口且展示明确禁用提示
  await ensureFileDiffControlVisible(page, "blob-tc32.bin", page.getByText("二进制文件不支持 Hunk 级操作", { exact: false }), 10_000); // 改动原因：使用防误折叠辅助切换至 blob-tc32.bin 并断言二进制禁用提示；业务背景：QA-D02；影响范围：TC-32 步骤 4
  const binHunkBtns = await page.locator('[aria-label^="暂存 Hunk"], [aria-label^="取消暂存 Hunk"], [aria-label^="丢弃 Hunk"]').count(); // 统计全部 Hunk 写按钮数
  assert.equal(binHunkBtns, 0, "二进制文件 Diff 绝不允许暴露 Hunk 写操作按钮"); // 断言 0 写入口

  // 5) 打开超限截断大文件 large-tc32.ts 验证无可用 Hunk 写入口且展示截断禁用提示（QA-D02 补齐）
  await ensureFileDiffControlVisible(page, "large-tc32.ts", page.getByText("大文件 Diff 已截断，已禁用 Hunk 级操作", { exact: false }), 10_000); // 改动原因：使用防误折叠辅助切换至超限截断文件并断言截断禁用横幅；业务背景：QA-D02；影响范围：TC-32 步骤 5
  const truncatedHunkBtns = await page.locator('[aria-label^="暂存 Hunk"], [aria-label^="取消暂存 Hunk"], [aria-label^="丢弃 Hunk"]').count(); // 统计截断 Diff 下的 Hunk 写按钮数
  assert.equal(truncatedHunkBtns, 0, "超限截断文件 Diff 绝不允许暴露 Hunk 写操作按钮"); // 断言 0 写入口
  return { staleRejected: true, binHunkBtns, truncatedHunkBtns, truncatedHintVisible: true }; // 返回完整双视口证据摘要
} // 结束 runTc32

/**
 * TC-MRP2001-33: Hunk / tracked / untracked 三类 Discard 二次确认（先取消不动、再确认消失、初焦点在取消、零整仓 Discard）。
 */
async function runTc33({ state, page, wsObserver, viewportKey }) { // 改动原因：接收 wsObserver 句柄以在三类 Discard 确认后显式等待服务端 multi_repo.git_action RPC 返回 ok:true；业务背景：修复 R2-E1 磁盘断言抢跑；影响范围：TC-MRP2001-33
  const api = state.fixtures.repos.api; // 取 api 子仓
  const fooPath = path.join(api.worktreePath, "foo.ts"); // tracked 双 Hunk 文件
  const barPath = path.join(api.worktreePath, "bar.ts"); // 另一个 tracked 文件
  const untrackedPath = path.join(api.worktreePath, "temp-untracked-33.ts"); // untracked 文件
  fs.writeFileSync(fooPath, makeTwoHunkFooContent("tc33"), "utf8"); // 双 Hunk 改动
  fs.writeFileSync(barPath, "export const bar = 'dirty-33';\n", "utf8"); // 单文件改动
  fs.writeFileSync(untrackedPath, "export const ephemeral = true;\n", "utf8"); // 未跟踪文件

  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开面板
  await waitVisible(page.locator('[aria-label="放弃改动 foo.ts"]'), 12_000); // 等待文件加载

  // 全局可访问树断言：零整仓 Discard 按钮
  const wholeRepoDiscardCount = await page.locator('[aria-label*="整仓丢弃"], [aria-label*="放弃全部"], [aria-label*="Discard All" i]').count(); // 检索整仓丢弃入口
  assert.equal(wholeRepoDiscardCount, 0, "可访问树中严禁存在整仓 Discard 入口"); // 断言 0 整仓丢弃

  // 1) Hunk Discard：先取消（内容不变），再确认（仅 Hunk 1 消失，Hunk 2 保留）
  await ensureFileDiffControlVisible(page, "foo.ts", page.locator('[aria-label="丢弃 Hunk 1"]'), 10_000, "tc33-top"); // 改动原因：带 foo.ts 专属特征文本 tc33-top，防止宽屏默认选中 bar.ts 时误点 bar.ts 的丢弃 Hunk 1；业务背景：修复 TC-33 宽屏弹窗显示 bar.ts；影响范围：TC-33 步骤 1
  await page.locator('[aria-label="丢弃 Hunk 1"]').first().click(); // 打开 Discard 确认弹窗
  const cancelBtn = await waitVisible(page.locator('[aria-label="取消放弃改动"]'), 6000); // 等待取消按钮
  const modalTextHunk = await page.locator('[role="dialog"]').first().innerText().catch(() => page.evaluate(() => document.body?.innerText || "")); // 读取弹窗文本（经 page.evaluate 兜底，避免 Node 侧误引用 document）
  assert.ok(modalTextHunk.includes("api") && modalTextHunk.includes("foo.ts"), "Discard 弹窗必须展示仓别名与文件路径"); // 断言上下文清晰
  const cancelFocused = await assertDiscardCancelInitiallyFocused(page, cancelBtn, "Hunk Discard"); // 改动原因：将 cancelFocused 改为硬断言 cancelFocused===true；业务背景：修复 QA-D03；影响范围：TC-MRP2001-33
  await cancelBtn.click(); // 点取消
  assert.ok(fs.readFileSync(fooPath, "utf8").includes("tc33-top"), "取消 Hunk Discard 后文件字节不得改变"); // 确认取消无副作用

  await page.locator('[aria-label="丢弃 Hunk 1"]').first().click(); // 再次打开确认弹窗
  const inBeforeHunk = wsObserver.incoming.length; // 改动原因：记录点击确认还原前的 WS 入站响应游标；业务背景：修复 R2-E1 消除固定 waitForTimeout 竞态；影响范围：TC-33 Hunk Discard
  await (await waitVisible(page.locator('[aria-label="确认还原改动"]'), 6000)).click(); // 点击确认还原
  const hunkResp = await wsObserver.waitForResponse("multi_repo.git_action", 12_000, inBeforeHunk, (item) => item.input?.action === "discardHunk" && item.input?.repoId === api.repoId && item.input?.path === "foo.ts"); // 改动原因：显式等待匹配的 discardHunk RPC 响应落盘后再查磁盘；业务背景：修复 R2-E1；影响范围：TC-33 Hunk Discard
  assert.equal(hunkResp.ok && hunkResp.output?.ok, true, "确认丢弃 Hunk 1 时服务端 multi_repo.git_action(discardHunk) 必须返回 ok=true"); // 改动原因：硬断言服务端 Hunk Discard RPC 返回成功；业务背景：R2-E1；影响范围：TC-33 Hunk Discard
  await page.waitForFunction(() => !document.querySelector('[aria-label="确认还原改动"]'), null, { timeout: 8000 }); // 改动原因：确认 Discard 确认弹窗已在 UI 侧关闭；业务背景：验证 UI 与服务端状态同步；影响范围：TC-33 Hunk Discard
  const fooAfterHunk = fs.readFileSync(fooPath, "utf8"); // 读取磁盘文件
  assert.ok(!fooAfterHunk.includes("tc33-top") && fooAfterHunk.includes("tc33-bottom"), "确认丢弃 Hunk 1 后应仅 Hunk 1 还原且 Hunk 2 保留"); // 断言精准还原

  // 2) Tracked 文件 Discard：取消不变 -> 确认还原，且 untracked 不受影响
  await page.locator('[aria-label="放弃改动 bar.ts"]').first().click(); // 点 bar.ts 放弃改动
  const cancelBtnTracked = await waitVisible(page.locator('[aria-label="取消放弃改动"]'), 6000); // 等待取消按钮
  const trackedCancelFocused = await assertDiscardCancelInitiallyFocused(page, cancelBtnTracked, "Tracked File Discard"); // 改动原因：同步硬断言已追踪文件 Discard 弹窗取消按钮获初始焦点；业务背景：QA-D03 全场景覆盖；影响范围：TC-MRP2001-33
  await cancelBtnTracked.click(); // 先取消
  assert.ok(fs.readFileSync(barPath, "utf8").includes("dirty-33"), "取消文件 Discard 后 bar.ts 不应还原"); // 确认不变
  await page.locator('[aria-label="放弃改动 bar.ts"]').first().click(); // 再次点击
  const inBeforeTracked = wsObserver.incoming.length; // 改动原因：记录确认还原 bar.ts 前的 WS 入站响应游标；业务背景：修复 R2-E1 避免 UI 消失早于服务端 git checkout 完成；影响范围：TC-33 Tracked Discard
  await (await waitVisible(page.locator('[aria-label="确认还原改动"]'), 6000)).click(); // 确认还原
  const trackedResp = await wsObserver.waitForResponse("multi_repo.git_action", 12_000, inBeforeTracked, (item) => item.input?.action === "discardFile" && item.input?.repoId === api.repoId && item.input?.path === "bar.ts" && item.input?.isUntracked === false); // 改动原因：先等待服务端 discardFile(bar.ts) RPC 响应返回；业务背景：修复 R2-E1 竞态；影响范围：TC-33 Tracked Discard
  assert.equal(trackedResp.ok && trackedResp.output?.ok, true, "确认还原 bar.ts 时服务端 multi_repo.git_action(discardFile) 必须返回 ok=true"); // 改动原因：硬断言 Tracked Discard RPC 返回成功；业务背景：R2-E1；影响范围：TC-33 Tracked Discard
  await page.waitForFunction(() => !document.querySelector('[aria-label="放弃改动 bar.ts"]'), null, { timeout: 10_000 }); // 等待 bar.ts 消失
  assert.equal(fs.readFileSync(barPath, "utf8"), "export const bar = 'init';\n", "bar.ts 应已还原回 HEAD 内容"); // 断言真实还原

  // 3) Untracked 文件 Discard：明示永久删除，先取消文件仍在，再确认永久删除
  await page.locator('[aria-label="删除未跟踪文件 temp-untracked-33.ts"]').first().click(); // 点删除未跟踪文件
  await waitVisible(page.locator('[aria-label="确认永久删除文件"]'), 6000); // 确认按钮明示永久删除
  const cancelBtnUntracked = await waitVisible(page.locator('[aria-label="取消放弃改动"]'), 6000); // 等待取消按钮
  const untrackedCancelFocused = await assertDiscardCancelInitiallyFocused(page, cancelBtnUntracked, "Untracked File Discard"); // 改动原因：同步硬断言未跟踪文件永久删除弹窗取消按钮获初始焦点；业务背景：QA-D03 高危防误删校验；影响范围：TC-MRP2001-33
  const untrackedDialogText = await page.locator('[role="dialog"]').first().innerText().catch(() => page.evaluate(() => document.body?.innerText || "")); // 读取弹窗文本（经 page.evaluate 兜底）
  assert.ok(untrackedDialogText.includes("永久删除") || untrackedDialogText.includes("无法恢复"), "Untracked 删除弹窗必须明示永久删除不可恢复"); // 断言高危提示
  await cancelBtnUntracked.click(); // 先点取消
  assert.ok(fs.existsSync(untrackedPath), "取消 Untracked 删除后文件必须仍存在"); // 断言未删
  await page.locator('[aria-label="删除未跟踪文件 temp-untracked-33.ts"]').first().click(); // 再次点击
  const inBeforeUntracked = wsObserver.incoming.length; // 改动原因：记录确认永久删除前的 WS 入站响应游标；业务背景：修复 R2-E1（QA R2 trace 实测 UI 按钮在 RPC 回复前 41.2ms 消失致 fs.existsSync 抢跑）；影响范围：TC-33 Untracked Discard
  await (await waitVisible(page.locator('[aria-label="确认永久删除文件"]'), 6000)).click(); // 确认永久删除
  const untrackedResp = await wsObserver.waitForResponse("multi_repo.git_action", 12_000, inBeforeUntracked, (item) => item.input?.action === "discardFile" && item.input?.repoId === api.repoId && item.input?.path === "temp-untracked-33.ts" && item.input?.isUntracked === true); // 改动原因：先等待服务端 discardFile(isUntracked=true) RPC 返回 ok:true 后再核验磁盘；业务背景：根治 R2-E1 41.2ms 抢跑；影响范围：TC-33 Untracked Discard
  assert.equal(untrackedResp.ok && untrackedResp.output?.ok, true, "确认删除 untracked 文件时服务端 multi_repo.git_action(discardFile) 必须返回 ok=true"); // 改动原因：硬断言 Untracked Discard RPC 返回成功；业务背景：R2-E1；影响范围：TC-33 Untracked Discard
  await page.waitForFunction(() => !document.querySelector('[aria-label="删除未跟踪文件 temp-untracked-33.ts"]'), null, { timeout: 10_000 }); // 等待消失
  assert.ok(!fs.existsSync(untrackedPath), "确认后 untracked 文件必须已被删除"); // 断言真实删除
  return { cancelFocused, trackedCancelFocused, untrackedCancelFocused, wholeRepoDiscardCount }; // 返回三类弹窗全量焦点证据
} // 结束 runTc33

/**
 * TC-MRP2001-34: 已推 HEAD 禁 Amend + 空消息禁提交 + Commit 保留 unstaged + 未推态 Amend 改写 SHA 不增提交数。
 */
async function runTc34({ state, page, viewportKey }) { // 执行 TC-MRP2001-34
  const api = state.fixtures.repos.api; // 取 api 子仓（初始 HEAD 已推 origin）
  fs.writeFileSync(path.join(api.worktreePath, "staged-34.ts"), "export const s34 = 1;\n", "utf8"); // 准备 staged 文件
  fs.writeFileSync(path.join(api.worktreePath, "unstaged-34.ts"), "export const u34 = 1;\n", "utf8"); // 准备 unstaged 文件
  execSafe("git", ["add", "staged-34.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 仅暂存 staged-34.ts

  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开面板
  const amendToggle = await waitVisible(page.locator('[aria-label="api Amend 上一次提交"]'), 12_000); // 等待提交区出现
  const amendDisabledWhenPushed = await amendToggle.evaluate((el) => el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled")); // 检查已推时 Amend 禁用
  assert.equal(amendDisabledWhenPushed, true, "已推送 HEAD 时 Amend 开关必须禁用"); // 断言安全禁用

  const commitBtn = page.locator('[aria-label="api Commit"]').first(); // 定位提交按钮
  const commitDisabledWhenEmpty = await commitBtn.evaluate((el) => el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled")); // 空说明禁用
  assert.equal(commitDisabledWhenEmpty, true, "提交说明为空时 Commit 按钮必须禁用"); // 断言禁空提交

  // 正常 Commit：填说明 -> 提交 -> 验证 SHA、输入框清空、unstaged 保留
  const headBefore = gitHeadInfo(api.worktreePath); // 记录提交前 HEAD
  const msgInput = page.locator('[aria-label="api 提交说明输入框"]').first(); // 定位提交说明框
  await msgInput.fill("feat(api): tc34 first commit"); // 填入提交说明
  await commitBtn.click(); // 点击 Commit
  await page.waitForFunction(() => { // 等待提交成功反馈并清空输入框
    const input = document.querySelector('[aria-label="api 提交说明输入框"]');
    return input && input.value === "";
  }, null, { timeout: 12_000 }); // 等待完成

  const headAfterCommit = gitHeadInfo(api.worktreePath); // 读取真实新 HEAD
  assert.equal(headAfterCommit.count, headBefore.count + 1, "正常 Commit 应新增 1 条提交"); // 断言提交数 +1
  assert.equal(headAfterCommit.subject, "feat(api): tc34 first commit", "Git 提交说明必须与输入一致"); // 断言说明一致
  assert.ok(fs.existsSync(path.join(api.worktreePath, "unstaged-34.ts")), "unstaged 文件必须保留在工作区"); // 断言未暂存保留
  assert.match(gitPorcelain(api.worktreePath), /\?\?\s+unstaged-34\.ts/, "unstaged-34.ts 应仍处于未跟踪态"); // 断言未被误提交

  // Amend：此时 HEAD 未推，应自动解锁 Amend；暂存 unstaged-34.ts 并修改说明执行 Amend
  await page.locator('[aria-label="暂存 unstaged-34.ts"]').first().click(); // 暂存第二个文件
  await waitVisible(page.locator('[aria-label="取消暂存 unstaged-34.ts"]'), 10_000); // 等待暂存完成
  await page.waitForFunction(() => { // 等待 Amend 开关解除禁用
    const el = document.querySelector('[aria-label="api Amend 上一次提交"]');
    return el && el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled");
  }, null, { timeout: 10_000 }); // 等待刷新
  await amendToggle.click(); // 启用 Amend 模式
  await msgInput.fill("feat(api): tc34 amended commit"); // 改写提交说明
  await (await waitVisible(page.locator('[aria-label="api Amend 提交"]'), 6000)).click(); // 点击 Amend 提交
  await page.waitForFunction(() => { // 等待提交完成清空输入
    const input = document.querySelector('[aria-label="api 提交说明输入框"]');
    return input && input.value === "";
  }, null, { timeout: 12_000 }); // 等待完成

  const headAfterAmend = gitHeadInfo(api.worktreePath); // 读取 Amend 后 HEAD
  assert.notEqual(headAfterAmend.sha, headAfterCommit.sha, "Amend 后 HEAD SHA 必须变化"); // 断言 SHA 变更
  assert.equal(headAfterAmend.count, headAfterCommit.count, "Amend 不得增加总提交数"); // 断言提交数不增
  assert.equal(headAfterAmend.subject, "feat(api): tc34 amended commit", "Amend 后提交说明应更新"); // 断言新说明
  const amendedFiles = execSafe("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 查最新提交包含文件
  assert.ok(amendedFiles.includes("staged-34.ts") && amendedFiles.includes("unstaged-34.ts"), "Amend 后提交应同时包含两文件"); // 断言内容正确
  return { firstSha: headAfterCommit.shortSha, amendedSha: headAfterAmend.shortSha, commitCount: headAfterAmend.count }; // 返回证据
} // 结束 runTc34

/**
 * TC-MRP2001-35: 快进 Commit&Push + 分叉“Commit 已成功/Push 失败” + 同步后独立 Push 仅增 push RPC + 零凭据泄露。
 */
async function runTc35({ state, page, wsObserver, consoleErrors, viewportKey }) { // 执行 TC-MRP2001-35
  const api = state.fixtures.repos.api; // 取 api 子仓
  const msgInput = page.locator('[aria-label="api 提交说明输入框"]').first(); // 提交输入框

  // 1) 快进场景：Commit & Push 两步成功，未推归零，bare 远端收到 SHA
  fs.writeFileSync(path.join(api.worktreePath, "ff-35.ts"), "export const ff = 1;\n", "utf8"); // 新建文件
  execSafe("git", ["add", "ff-35.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 暂存
  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开面板
  await waitVisible(msgInput, 12_000); // 等待提交区
  await msgInput.fill("feat(api): tc35 fast-forward"); // 填说明
  await page.locator('[aria-label="api Commit 并推送"]').first().click(); // 点击 Commit 并推送
  await page.waitForFunction(() => document.querySelector('[aria-label="api 提交说明输入框"]')?.value === "", null, { timeout: 15_000 }); // 等待清空
  const ffLocalSha = gitHeadInfo(api.worktreePath).sha; // 本地 SHA
  const ffRemoteSha = execSafe("git", ["rev-parse", `refs/heads/${api.branch}`], { cwd: api.bareDir, env: DETERMINISTIC_GIT_ENV }).trim(); // bare 远端 SHA
  assert.equal(ffLocalSha, ffRemoteSha, "快进 Commit & Push 后 bare 远端必须同步到新 SHA"); // 断言同步成功

  // 2) 分叉场景：在独立克隆中向 bare 推一个竞争提交，触发 non-fast-forward Push 失败
  const divergedClone = path.join(state.tmpRepos, `diverged-${Date.now()}`); // 构造临时克隆推进远端
  execSafe("git", ["clone", "-b", api.branch, api.bareDir, divergedClone], { env: DETERMINISTIC_GIT_ENV }); // 克隆目标分支
  fs.writeFileSync(path.join(divergedClone, "remote-conflict.ts"), "export const r = 1;\n", "utf8"); // 写入远端独立提交
  execSafe("git", ["add", "remote-conflict.ts"], { cwd: divergedClone, env: DETERMINISTIC_GIT_ENV }); // 暂存
  execSafe("git", ["commit", "-m", "chore: remote ahead"], { cwd: divergedClone, env: DETERMINISTIC_GIT_ENV }); // 提交
  execSafe("git", ["push", "origin", api.branch], { cwd: divergedClone, env: DETERMINISTIC_GIT_ENV }); // 推送制造远端分叉
  const remoteAheadSha = execSafe("git", ["rev-parse", `refs/heads/${api.branch}`], { cwd: api.bareDir, env: DETERMINISTIC_GIT_ENV }).trim(); // 记录远端分叉 SHA

  fs.writeFileSync(path.join(api.worktreePath, "local-35.ts"), "export const l = 1;\n", "utf8"); // 本地新增改动
  execSafe("git", ["add", "local-35.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 暂存
  await waitVisible(page.locator('[aria-label="取消暂存 local-35.ts"]'), 12_000); // 等待 UI 感知暂存
  await msgInput.fill("feat(api): tc35 diverged commit"); // 填入提交说明
  await page.locator('[aria-label="api Commit 并推送"]').first().click(); // 触发 Commit & Push
  await waitVisible(page.getByText("Commit 已成功", { exact: false }), 15_000); // 等待半成功提示出现

  const localAfterDiverged = gitHeadInfo(api.worktreePath); // 本地应已成功落盘 Commit
  const remoteAfterDiverged = execSafe("git", ["rev-parse", `refs/heads/${api.branch}`], { cwd: api.bareDir, env: DETERMINISTIC_GIT_ENV }).trim(); // 远端应保持原样
  assert.equal(localAfterDiverged.subject, "feat(api): tc35 diverged commit", "分叉时本地 Commit 必须成功"); // 断言 Commit 成功
  assert.equal(remoteAfterDiverged, remoteAheadSha, "Push 失败时 bare 远端不得改变"); // 断言远端未动
  assert.equal(await msgInput.inputValue(), "", "Commit 成功后即使 Push 失败也必须清空输入框防重复提交"); // 断言清空输入

  // 3) 隔离夹具先同步分叉（rebase），再点独立 Push / 仅重试 Push，断言仅发 push RPC 无新 commit
  execSafe("git", ["pull", "--rebase", "origin", api.branch], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 同步分叉基线
  const rebasedHeadSha = gitHeadInfo(api.worktreePath).sha; // 记录 rebase 后本地 SHA
  const outCursor = wsObserver.outgoing.length; // 记录点击独立 Push 前的出站游标
  const retryPushBtn = page.locator('[aria-label="api 仅重试 Push"], [aria-label="api 独立 Push"]').first(); // 定位独立/重试 Push 按钮
  await retryPushBtn.click(); // 执行独立 Push
  await wsObserver.waitForResponse("multi_repo.git_action", 12_000); // 等待推送响应完成
  await page.waitForTimeout(400); // 等待状态稳定

  const actionsDuringRetry = wsObserver.outgoing // 汇总重试期间发出的 git_action 列表
    .slice(outCursor)
    .filter((e) => e.method === "multi_repo.git_action")
    .map((e) => e.input?.action); // 提取动作名
  assert.ok(actionsDuringRetry.includes("push") && !actionsDuringRetry.includes("commit") && !actionsDuringRetry.includes("commit_and_push"), `独立 Push 仅允许 push 动作，实测: ${actionsDuringRetry.join(",")}`); // 断言无重复 commit
  const remoteFinalSha = execSafe("git", ["rev-parse", `refs/heads/${api.branch}`], { cwd: api.bareDir, env: DETERMINISTIC_GIT_ENV }).trim(); // 核查远端终态
  assert.equal(remoteFinalSha, rebasedHeadSha, "独立 Push 后 bare 远端必须同步到新 SHA"); // 断言推送成功

  const uiBodyText = await page.evaluate(() => document.body?.innerText || ""); // 读取可见 UI 文本核查无凭据泄露
  assert.ok(!/Bearer\s+\S+|ghp_[A-Za-z0-9]+/i.test(uiBodyText + consoleErrors.join("\n")), "UI 与日志绝不得暴露合成凭据"); // 断言脱敏安全
  return { ffSha: ffLocalSha.slice(0, 7), finalRemoteSha: remoteFinalSha.slice(0, 7), actionsDuringRetry }; // 返回证据
} // 结束 runTc35

/**
 * TC-MRP2001-36: 批量提交仅列 staged 仓 + B hook 失败重试不重复提交 A + 仅 Commit 后独立 Push 验证 bare。
 */
async function runTc36({ state, page, viewportKey }) { // 执行 TC-MRP2001-36
  const api = state.fixtures.repos.api; // 仓 A
  const web = state.fixtures.repos.web; // 仓 B
  fs.writeFileSync(path.join(api.worktreePath, "batch-a.ts"), "export const ba = 1;\n", "utf8"); // A 改动
  fs.writeFileSync(path.join(web.worktreePath, "batch-b.ts"), "export const bb = 1;\n", "utf8"); // B 改动
  execSafe("git", ["add", "batch-a.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // A 暂存
  execSafe("git", ["add", "batch-b.ts"], { cwd: web.worktreePath, env: DETERMINISTIC_GIT_ENV }); // B 暂存（shared 不暂存）

  // 为 B 仓安装临时失败 pre-commit hook（仅在测试隔离临时仓内，随后移除）
  const hooksDir = path.join(state.tmpRepos, `hooks-fail-b-${Date.now()}`); // 独立 hooks 目录
  fs.mkdirSync(hooksDir, { recursive: true }); // 创建目录
  const hookFile = path.join(hooksDir, "pre-commit"); // pre-commit 脚本路径
  fs.writeFileSync(hookFile, "#!/bin/sh\necho 'TC36_HOOK_REJECTED' >&2\nexit 1\n", { mode: 0o755 }); // 写入必然失败钩子
  execSafe("git", ["config", "core.hooksPath", hooksDir], { cwd: web.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 仅对隔离 B 仓启用失败钩子

  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开面板
  const batchOpenBtn = await waitVisible(page.locator('[aria-label="批量提交（2 个含已暂存变更的仓库）"]'), 12_000); // 确认仅统计 2 个有 staged 仓
  await batchOpenBtn.click(); // 打开批量提交弹窗

  await waitVisible(page.locator('[aria-label="选择批量提交子仓 api"]'), 8000); // 断言列出 api
  await waitVisible(page.locator('[aria-label="选择批量提交子仓 web"]'), 8000); // 断言列出 web
  assert.equal(await page.locator('[aria-label="选择批量提交子仓 shared"]').count(), 0, "无 staged 变更的 shared 不得出现在批量提交列表"); // 断言不列无暂存仓

  const batchInput = page.locator('[aria-label="批量提交说明输入框"]').first(); // 定位批量说明输入框
  const confirmBatchBtn = page.locator('[aria-label*="确认批量提交"], [aria-label*="批量提交"]').filter({ hasText: /提交|Commit/ }).last(); // 定位确认按钮
  const disabledEmpty = await confirmBatchBtn.evaluate((el) => el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled")); // 校验空消息禁用
  assert.equal(disabledEmpty, true, "批量提交说明为空时确认按钮必须禁用"); // 断言禁空提交

  // 确认仅 Commit 模式并执行首次批量提交：A 成功，B 因 hook 失败
  const commitOnlyTab = page.locator('[aria-label="批量仅 Commit 模式"]').first(); // 确保处于仅 Commit 模式
  if (await commitOnlyTab.isVisible().catch(() => false)) await commitOnlyTab.click(); // 选仅 Commit
  await batchInput.fill("feat: tc36 batch commit"); // 填入共享提交说明
  await confirmBatchBtn.click(); // 发起批量提交

  const retryFailedBtn = await waitVisible(page.locator('[aria-label="重试失败仓"]'), 15_000); // 等待摘要出现「重试失败仓」
  const shaAAfterFirst = gitHeadInfo(api.worktreePath).sha; // 记录 A 首次提交 SHA
  const webCountAfterFirst = gitHeadInfo(web.worktreePath).count; // 记录 B 失败时的提交数
  assert.equal(gitHeadInfo(api.worktreePath).subject, "feat: tc36 batch commit", "A 仓应已提交成功"); // 断言 A 成功
  assert.equal(await batchInput.inputValue(), "feat: tc36 batch commit", "存在失败仓时提交说明必须保留以便重试"); // 断言消息保留

  // 撤销 B 仓 hook 后点「重试失败仓」：A SHA 绝不变化，B 提交成功
  execSafe("git", ["config", "--unset", "core.hooksPath"], { cwd: web.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 移除失败 hook
  await retryFailedBtn.click(); // 点击仅重试失败仓
  await page.waitForTimeout(1500); // 等待重试落盘
  assert.equal(gitHeadInfo(api.worktreePath).sha, shaAAfterFirst, "重试失败仓绝不得重复提交已成功的 A 仓"); // 断言 A SHA 原样
  assert.equal(gitHeadInfo(web.worktreePath).count, webCountAfterFirst + 1, "重试后 B 仓应成功新增 1 条提交"); // 断言 B 成功

  // 确认批量动作只做 Commit（远端尚未收到），关闭弹窗后由各仓独立 Push 验证 bare 远端
  const bareABeforePush = execSafe("git", ["rev-parse", `refs/heads/${api.branch}`], { cwd: api.bareDir, env: DETERMINISTIC_GIT_ENV }).trim(); // 读取 A bare
  assert.notEqual(bareABeforePush, shaAAfterFirst, "批量仅 Commit 模式绝不自动 Push"); // 断言未推
  await page.locator('[aria-label="关闭批量提交弹窗"]').first().click(); // 关闭批量提交弹窗

  for (const r of [api, web]) { // 逐仓通过独立 Push 推送并核查 bare 远端
    await (await waitVisible(page.locator(`[aria-label="${r.alias} 独立 Push"]`), 10_000)).click(); // 点击独立 Push
    await page.waitForTimeout(1200); // 等待推送完成
    const localSha = gitHeadInfo(r.worktreePath).sha; // 本地 HEAD
    const remoteSha = execSafe("git", ["rev-parse", `refs/heads/${r.branch}`], { cwd: r.bareDir, env: DETERMINISTIC_GIT_ENV }).trim(); // 远端 HEAD
    assert.equal(remoteSha, localSha, `${r.alias} 独立 Push 后 bare 远端必须同步`); // 断言推送生效
  } // 结束逐仓 Push
  return { shaA: shaAAfterFirst.slice(0, 7), shaB: gitHeadInfo(web.worktreePath).shortSha }; // 返回证据
} // 结束 runTc36

/**
 * TC-MRP2001-37: Base 胶囊切换 develop -> 检查提交口径与两份元数据一致、工作区不变 + 展开后外部删 ref 选择报错且原 Base 保留。
 */
async function runTc37({ state, page, viewportKey }) { // 执行 TC-MRP2001-37
  const api = state.fixtures.repos.api; // 取 api 子仓
  // 构造 develop（带 1 个独立基线提交）与待删分支 temp-vanish-37，并在当前特性分支新增 1 个提交以区分 main/develop 口径
  execSafe("git", ["branch", "develop", "main"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 从 main 创建 develop
  execSafe("git", ["branch", "temp-vanish-37", "main"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 创建待删分支
  fs.writeFileSync(path.join(api.worktreePath, "c1-37.ts"), "export const c37 = 1;\n", "utf8"); // 提交 1 个新文件
  execSafe("git", ["add", "c1-37.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 暂存
  execSafe("git", ["commit", "-m", "feat(api): tc37 commit on feature"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 提交
  const headBefore = gitHeadInfo(api.worktreePath); // 记录切换前 HEAD
  const branchBefore = execSafe("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }).trim(); // 记录当前工作分支
  const porcelainBefore = gitPorcelain(api.worktreePath); // 记录工作区状态

  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开面板
  await (await waitVisible(page.locator('[aria-label="切换 api 对比基准分支，当前 main"]'), 12_000)).click(); // 点击 Base 胶囊
  const searchInput = await waitVisible(page.locator('[aria-label="搜索目标基准分支"]'), 6000); // 等待分支搜索框
  await searchInput.fill("develop"); // 搜索 develop
  await (await waitVisible(page.getByText("develop", { exact: true }), 6000)).click(); // 选中 develop
  await (await waitVisible(page.locator('[aria-label="确认切换对比基准"]'), 6000)).click(); // 确认切换

  await waitVisible(page.locator('[aria-label="切换 api 对比基准分支，当前 develop"]'), 12_000); // 等待 UI 更新为 develop
  await page.waitForTimeout(800); // 改动原因：等待潜在迟到 get_repo_changes 响应落地并验证 Base 胶囊绝不回跳至旧 main；业务背景：QA-D01 回归防护；影响范围：TC-MRP2001-37
  await waitVisible(page.locator('[aria-label="切换 api 对比基准分支，当前 develop"]'), 4000); // 再次断言 Base 胶囊稳定保持 develop 无回跳
  const dualAfter = await readDualPersistedMeta(state, state.fixtures.workspaceId); // 核对双份持久化元数据
  assert.equal(dualAfter.serverMeta?.repos?.find((r) => r.id === api.repoId)?.baseBranch, "develop", "服务端元数据 baseBranch 必须更新为 develop"); // 核对服务端
  assert.ok(dualAfter.mirrorMeta, `聚合根目录镜像文件必须存在（${dualAfter.mirrorPath}）`); // 改动原因：取消 mirrorMeta 缺失跳过分支，严格校验聚合根 .multi-repo.json 双写；业务背景：修复 QA-D05；影响范围：TC-MRP2001-37
  assert.equal(dualAfter.mirrorMeta.repos?.find((r) => r.id === api.repoId)?.baseBranch, "develop", "本地镜像 .multi-repo.json baseBranch 必须与服务端一致"); // 核对镜像一致
  assert.equal(gitHeadInfo(api.worktreePath).sha, headBefore.sha, "切换 Base 不得改变 HEAD"); // 断言 HEAD 不变
  assert.equal(execSafe("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }).trim(), branchBefore, "切换 Base 不得切换工作分支"); // 断言分支不变
  assert.equal(gitPorcelain(api.worktreePath), porcelainBefore, "切换 Base 不得改动工作树"); // 断言工作树不变

  // 展开列表后外部删除 temp-vanish-37 再点选确认 -> 预期明确错误且原 Base (develop) 保留
  await page.locator('[aria-label="切换 api 对比基准分支，当前 develop"]').first().click(); // 重新展开弹窗
  await (await waitVisible(page.locator('[aria-label="搜索目标基准分支"]'), 6000)).fill("temp-vanish-37"); // 搜索待删分支
  const vanishOption = await waitVisible(page.getByText("temp-vanish-37", { exact: true }), 6000); // 确认选项已加载进列表
  execSafe("git", ["branch", "-D", "temp-vanish-37"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 外部删除真实 Git ref
  await vanishOption.click(); // 点选已删除的分支
  await page.locator('[aria-label="确认切换对比基准"]').first().click(); // 提交切换预期被服务端拒绝
  await page.waitForTimeout(800); // 等待错误反馈渲染
  const stillDevelopMeta = await readDualPersistedMeta(state, state.fixtures.workspaceId); // 重读双份元数据
  assert.equal(stillDevelopMeta.serverMeta?.repos?.find((r) => r.id === api.repoId)?.baseBranch, "develop", "外部删 ref 报错后原 Base develop 必须保留"); // 断言服务端保留原 Base
  assert.ok(stillDevelopMeta.mirrorMeta, `报错后本地镜像必须仍存在（${stillDevelopMeta.mirrorPath}）`); // 改动原因：同步断言 .multi-repo.json 镜像未损坏且保持 develop；业务背景：QA-D05；影响范围：TC-MRP2001-37
  assert.equal(stillDevelopMeta.mirrorMeta.repos?.find((r) => r.id === api.repoId)?.baseBranch, "develop", "外部删 ref 报错后本地镜像 .multi-repo.json 原 Base develop 必须保留"); // 断言镜像保留原 Base
  await page.locator('[aria-label="取消切换对比基准"]').first().click().catch(() => {}); // 关闭弹窗
  return { baseAfter: "develop", dualMirrorVerified: true, vanishRejectedAndPreserved: true }; // 返回证据
} // 结束 runTc37

/**
 * TC-MRP2001-38: 已阅标记刷新持久化 + Stage/Unstage 保持 + 外部改写标“已变更”重标 + Commit/Discard 自动回收且兄弟仓保留。
 */
async function runTc38({ state, page, wsObserver, viewportKey }) { // 改动原因：接收 wsObserver 句柄以在 Discard 与 Commit 动作后显式等待服务端 RPC 响应；业务背景：修复 R2-E2 窄屏 Commit/Discard 回收断言抢跑；影响范围：TC-MRP2001-38
  const api = state.fixtures.repos.api; // 仓 A
  const web = state.fixtures.repos.web; // 仓 B（兄弟仓）
  const fooPath = path.join(api.worktreePath, "foo.ts"); // A 仓测试文件
  const webBarPath = path.join(web.worktreePath, "bar.ts"); // B 仓测试文件
  fs.writeFileSync(fooPath, "export const HEADER = 'tc38-v1';\n", "utf8"); // 写入 A 变更
  fs.writeFileSync(webBarPath, "export const bar = 'tc38-brother';\n", "utf8"); // 写入 B 变更

  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开面板
  await (await waitVisible(page.locator('[aria-label="标为已阅 foo.ts"]'), 12_000)).click(); // 标 A/foo.ts 已阅
  await waitVisible(page.locator('[aria-label="取消已阅 foo.ts"]'), 10_000); // 等待变为已阅态
  await (await waitVisible(page.locator('[aria-label="标为已阅 bar.ts"]'), 10_000)).click(); // 标 B/bar.ts 已阅
  await waitVisible(page.locator('[aria-label="取消已阅 bar.ts"]'), 10_000); // 等待 B 变为已阅态

  // 刷新页面后仍为已阅，且双份元数据一致
  await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }); // 刷新整页验证持久化
  await page.waitForTimeout(900); // 等待重连与面板恢复
  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 确认面板可见
  await waitVisible(page.locator('[aria-label="取消已阅 foo.ts"]'), 12_000); // 断言刷新后仍为已阅
  const dual1 = await readDualPersistedMeta(state, state.fixtures.workspaceId); // 读双份元数据
  const fooKey = `${api.repoId}:foo.ts`; // A 仓已阅键
  const barKey = `${web.repoId}:bar.ts`; // B 仓已阅键
  assert.ok(Boolean(dual1.serverMeta?.reviewedHashes?.[fooKey]), "服务端元数据必须保存 foo.ts 已阅哈希"); // 断言服务端存在
  assert.ok(dual1.mirrorMeta, `聚合根目录 .multi-repo.json 镜像文件必须存在（${dual1.mirrorPath}）`); // 改动原因：强制校验双写镜像文件存在不静默跳过；业务背景：修复 QA-D05；影响范围：TC-MRP2001-38
  assert.equal(dual1.mirrorMeta.reviewedHashes?.[fooKey], dual1.serverMeta.reviewedHashes?.[fooKey], "本地镜像 .multi-repo.json 已阅哈希必须与服务端一致"); // 断言镜像 foo.ts 一致
  assert.equal(dual1.mirrorMeta.reviewedHashes?.[barKey], dual1.serverMeta.reviewedHashes?.[barKey], "本地镜像 .multi-repo.json 兄弟仓已阅哈希必须一致"); // 断言镜像 bar.ts 一致

  // Stage / Unstage 后仍保持已阅态
  await page.locator('[aria-label="暂存 foo.ts"]').first().click(); // Stage foo.ts
  await waitVisible(page.locator('[aria-label="取消暂存 foo.ts"]'), 10_000); // 等待 Staged
  await waitVisible(page.locator('[aria-label="取消已阅 foo.ts"]'), 6000); // Stage 后仍已阅
  await page.locator('[aria-label="取消暂存 foo.ts"]').first().click(); // Unstage foo.ts
  await waitVisible(page.locator('[aria-label="暂存 foo.ts"]'), 10_000); // 等待 Unstaged
  await waitVisible(page.locator('[aria-label="取消已阅 foo.ts"]'), 6000); // Unstage 后仍已阅

  // 外部追加字节 -> 等待订阅触发「已变更」 -> 重新标为已阅
  fs.appendFileSync(fooPath, "export const extra38 = 2;\n", "utf8"); // 外部修改文件
  const staleReviewBtn = await waitVisible(page.locator('[aria-label="重新标为已阅 foo.ts（已变更）"]'), 12_000); // 等待已变更状态
  await staleReviewBtn.click(); // 重新标为已阅
  await waitVisible(page.locator('[aria-label="取消已阅 foo.ts"]'), 10_000); // 确认更新为新哈希已阅态

  // Discard 清掉 foo.ts 改动 -> 对应已阅 key 自动回收，兄弟仓 bar.ts 记录保留（双份持久化均校验）
  await page.locator('[aria-label="放弃改动 foo.ts"]').first().click(); // 点 Discard foo.ts
  const inBeforeDiscard = wsObserver.incoming.length; // 改动原因：记录确认 Discard 前的 WS 入站响应游标；业务背景：修复 R2-E2 避免在服务端回收元数据前提前读盘；影响范围：TC-38 Discard 回收断言
  await (await waitVisible(page.locator('[aria-label="确认还原改动"]'), 6000)).click(); // 确认还原
  const discardResp = await wsObserver.waitForResponse("multi_repo.git_action", 12_000, inBeforeDiscard, (item) => item.input?.action === "discardFile" && item.input?.repoId === api.repoId && item.input?.path === "foo.ts"); // 改动原因：先显式等待服务端 discardFile RPC 返回 ok:true（服务端在响应前完成已阅回收与双写）；业务背景：修复 R2-E2；影响范围：TC-38 Discard 回收
  assert.equal(discardResp.ok && discardResp.output?.ok, true, "TC-38 Discard 时服务端 multi_repo.git_action(discardFile) 必须返回 ok=true"); // 改动原因：硬断言 Discard RPC 返回成功；业务背景：R2-E2；影响范围：TC-38 Discard 回收
  await page.waitForFunction(() => !document.querySelector('[aria-label="放弃改动 foo.ts"]'), null, { timeout: 10_000 }); // 等待还原完成
  const dualAfterDiscard = await readDualPersistedMeta(state, state.fixtures.workspaceId); // 重读双份元数据
  assert.equal(dualAfterDiscard.serverMeta?.reviewedHashes?.[fooKey], undefined, "Discard 清空改动后服务端已阅 key 必须自动回收"); // 断言服务端回收
  assert.ok(Boolean(dualAfterDiscard.serverMeta?.reviewedHashes?.[barKey]), "兄弟仓 web/bar.ts 的服务端已阅记录必须不受影响继续保留"); // 断言服务端兄弟仓保留
  assert.ok(dualAfterDiscard.mirrorMeta, "Discard 后本地镜像 .multi-repo.json 必须存在"); // 改动原因：断言 Discard GC 同步落盘至 .multi-repo.json；业务背景：QA-D05；影响范围：TC-MRP2001-38
  assert.equal(dualAfterDiscard.mirrorMeta.reviewedHashes?.[fooKey], undefined, "Discard 清空改动后本地镜像已阅 key 必须同步回收"); // 断言镜像回收
  assert.ok(Boolean(dualAfterDiscard.mirrorMeta.reviewedHashes?.[barKey]), "Discard 回收后本地镜像兄弟仓记录必须保留"); // 断言镜像兄弟仓保留

  // Commit 路径同样验证自动回收（双份持久化均校验）
  fs.writeFileSync(path.join(api.worktreePath, "commit-rev38.ts"), "export const cr38 = 1;\n", "utf8"); // 新文件
  await waitVisible(page.locator('[aria-label="标为已阅 commit-rev38.ts"]'), 12_000); // 等待出现
  await page.locator('[aria-label="标为已阅 commit-rev38.ts"]').first().click(); // 标已阅
  await waitVisible(page.locator('[aria-label="取消已阅 commit-rev38.ts"]'), 10_000); // 确认已阅
  await page.locator('[aria-label="暂存 commit-rev38.ts"]').first().click(); // 暂存
  await waitVisible(page.locator('[aria-label="取消暂存 commit-rev38.ts"]'), 10_000); // 确认暂存
  await page.locator('[aria-label="api 提交说明输入框"]').first().fill("feat(api): tc38 gc reviewed"); // 填说明
  const inBeforeCommit = wsObserver.incoming.length; // 改动原因：记录点击 Commit 前的 WS 入站响应游标；业务背景：修复 R2-E2（QA R2 窄屏实测按钮消失早于 commit RPC 回复致元数据读取抢跑）；影响范围：TC-38 Commit 回收断言
  await page.locator('[aria-label="api Commit"]').first().click(); // 提交清空改动
  const commitResp = await wsObserver.waitForResponse("multi_repo.git_action", 15_000, inBeforeCommit, (item) => item.input?.action === "commit" && item.input?.repoId === api.repoId); // 改动原因：先显式等待服务端 commit RPC 返回 ok:true 确保服务端控制面与 .multi-repo.json 回收完成；业务背景：根治 R2-E2；影响范围：TC-38 Commit 回收
  assert.equal(commitResp.ok && commitResp.output?.ok, true, "TC-38 Commit 时服务端 multi_repo.git_action(commit) 必须返回 ok=true"); // 改动原因：硬断言 Commit RPC 返回成功；业务背景：R2-E2；影响范围：TC-38 Commit 回收
  await page.waitForFunction(() => !document.querySelector('[aria-label="取消暂存 commit-rev38.ts"]'), null, { timeout: 12_000 }); // 等待提交完成
  const dualAfterCommit = await readDualPersistedMeta(state, state.fixtures.workspaceId); // 核查双份元数据
  assert.equal(dualAfterCommit.serverMeta?.reviewedHashes?.[`${api.repoId}:commit-rev38.ts`], undefined, "Commit 清空改动后服务端已阅 key 必须自动回收"); // 断言服务端回收
  assert.ok(Boolean(dualAfterCommit.serverMeta?.reviewedHashes?.[barKey]), "Commit 回收后服务端兄弟仓记录仍须保留"); // 断言服务端兄弟仓保留
  assert.ok(dualAfterCommit.mirrorMeta, "Commit 后本地镜像 .multi-repo.json 必须存在"); // 改动原因：断言 Commit GC 同步落盘至 .multi-repo.json；业务背景：QA-D05；影响范围：TC-MRP2001-38
  assert.equal(dualAfterCommit.mirrorMeta.reviewedHashes?.[`${api.repoId}:commit-rev38.ts`], undefined, "Commit 清空改动后本地镜像已阅 key 必须同步回收"); // 断言镜像回收
  assert.ok(Boolean(dualAfterCommit.mirrorMeta.reviewedHashes?.[barKey]), "Commit 回收后本地镜像兄弟仓记录仍须保留"); // 断言镜像兄弟仓保留
  return { discardGcOk: true, commitGcOk: true, brotherPreserved: true, dualMirrorVerified: true }; // 返回证据
} // 结束 runTc38

/**
 * TC-MRP2001-39: Unified/Split 行批注 + 取消零发送 + idle/steer/interrupt 真实送达 + 新建 Worker/Lead 回执与首条消息精确核对。
 */
async function runTc39({ state, page, viewportKey }) { // 执行 TC-MRP2001-39
  const api = state.fixtures.repos.api; // 仓 A
  const web = state.fixtures.repos.web; // 仓 B
  fs.writeFileSync(path.join(api.worktreePath, "foo.ts"), makeTwoHunkFooContent("tc39"), "utf8"); // A 仓产生增删行 Diff
  fs.writeFileSync(path.join(web.worktreePath, "bar.ts"), "export const bar = 'tc39-web';\n", "utf8"); // B 仓产生 Diff

  // 预先创建真实 codex 会话：A 仓专属 Worker 与聚合 Lead（QA-07 接缝 1 已实证 codex 支持 running/steer/interrupt/timeline）
  const createCodex = async (opts) => { // 创建隔离 codex 会话辅助
    const res = await state.client.createAgent({ workspaceId: state.fixtures.workspaceId, provider: "codex", ...opts }); // 调用真实 SDK
    return res.id ?? res.agentId ?? res.agent?.id; // 兼容返回字段提取 agentId
  }; // 结束创建辅助
  const workerAId = await createCodex({ // 创建 A 仓专属 Worker
    cwd: api.worktreePath, // 指向 A worktree
    title: `[api] Worker ${state.sessionId}`, // 清晰标题
    labels: { "paseo.multi-repo.repo-alias": "api", "paseo.multi-repo.repo-id": api.repoId, "paseo.multi-repo.role": "service-worker" }, // 挂接子仓标签
    metadata: { multiRepoWorkspaceId: state.fixtures.workspaceId, multiRepoRepoId: api.repoId, multiRepoRepoAlias: "api", multiRepoWorktreePath: api.worktreePath, multiRepoRole: "service-worker" }, // 挂接子仓 metadata
  }); // 结束 Worker 创建
  const leadId = await createCodex({ // 创建聚合根 Lead 会话
    cwd: state.fixtures.rootDir, // 指向聚合根
    title: `Lead ${state.sessionId}`, // Lead 标题
  }); // 结束 Lead 创建
  const readUserMsgs = async (agentId) => { // 拉取真实会话 timeline 中所有 user_message 原文
    const tl = await state.client.fetchAgentTimeline(agentId); // 调用真实 timeline API
    const items = tl?.items ?? tl?.entries ?? []; // 兼容条目字段
    return items.filter((it) => (it.item?.type ?? it.type) === "user_message").map((it) => it.item?.text ?? it.text ?? ""); // 提取消息正文列表
  }; // 结束消息读取辅助
  const waitUserMsgMatch = async (agentId, matcher, timeoutMs = 45_000) => { // 改动原因：抽取确定性 timeline 消息等待器，兼容 Paseo 0.18.1 + Codex 冷启动新会话首条 user_message 约 18s 异步落盘窗口，并在 agent 进入 error 态时快速失败；业务背景：根治 R2-E3（QA R2 双视口 trace 实测 lastUserMessageAt 于 +17.8s/+18.0s 才落盘，原 10s 串行超时必拿空串）；影响范围：TC-MRP2001-39 步骤 3/4/5
    const dl = Date.now() + timeoutMs; // 计算截止时间戳
    let lastStatus = null; // 记录最近一次观测到的会话运行态供超时诊断
    let lastUserAt = null; // 记录最近一次观测到的 lastUserMessageAt 供超时诊断
    while (Date.now() < dl) { // 在超时窗口内轮询真实 timeline
      const msgs = await readUserMsgs(agentId); // 拉取最新 timeline 中的 user_message 列表
      const hit = matcher(msgs); // 按调用方条件匹配目标消息
      if (hit) return hit; // 命中即刻返回，不额外空等
      const snap = await state.client.fetchAgent(agentId).catch(() => null); // 检查会话状态与 lastUserMessageAt 防止异常态死等
      lastStatus = snap?.agent?.status ?? null; // 更新运行态快照
      lastUserAt = snap?.agent?.lastUserMessageAt ?? null; // 更新首条用户消息落盘时间戳快照
      if (lastStatus === "error") { // 若会话自身启动报错则立即退出轮询暴露根因
        throw new Error(`Agent ${agentId} entered error state before user_message arrived (lastUserMessageAt=${String(lastUserAt)})`); // 快速失败并附带状态诊断
      } // 结束异常态快速失败
      await new Promise((r) => setTimeout(r, 250)); // 250ms 轻量轮询间隔
    } // 结束轮询循环
    const finalMsgs = await readUserMsgs(agentId); // 超时前做最后一次兜底拉取
    const finalHit = matcher(finalMsgs); // 校验最后一次拉取是否命中
    if (finalHit) return finalHit; // 兜底命中直接返回
    return { __timeout: true, count: finalMsgs.length, status: lastStatus, lastUserAt }; // 超时返回结构化诊断对象而非静默空串
  }; // 结束确定性 timeline 等待辅助

  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开面板
  await waitVisible(page.locator('[aria-label="暂存 foo.ts"]'), 12_000); // 等待文件出现
  await selectFileInPanel(page, "foo.ts"); // 打开 A/foo.ts Diff

  // 1) Unified 模式对旧行与新行各加批注，并测试编辑、删除与刷新持久化
  const addOldBtn = await waitVisible(page.locator('[aria-label^="在旧行 L"][aria-label$="添加批注"]'), 10_000); // 定位旧行批注按钮
  await addOldBtn.click(); // 打开旧行批注框
  await (await waitVisible(page.locator('[aria-label*="新增批注输入框"]'), 6000)).fill("TC39 old line review note"); // 填写批注
  await page.locator('[aria-label="保存新增批注"]').first().click(); // 保存旧行批注

  const addNewBtn = await waitVisible(page.locator('[aria-label^="在新行 L"][aria-label$="添加批注"]'), 8000); // 定位新行批注按钮
  await addNewBtn.click(); // 打开新行批注框
  await (await waitVisible(page.locator('[aria-label*="新增批注输入框"]'), 6000)).fill("TC39 new line to edit"); // 填写批注
  await page.locator('[aria-label="保存新增批注"]').first().click(); // 保存新行批注

  // 切换 Split 模式再补一条并随后编辑/删除验证 CRUD
  const splitBtn = page.getByText("Split", { exact: true }).first(); // 切到 Split 视图（宽屏可用，窄屏跳过或兼容）
  if (await splitBtn.isVisible().catch(() => false)) { // Split 可见时切换验证
    await splitBtn.click(); // 切换 Split
    await page.waitForTimeout(300); // 等待重绘
  } // 结束 Split 切换

  await (await waitVisible(page.locator('[aria-label^="编辑第 "]'), 6000)).click(); // 编辑首条批注
  await (await waitVisible(page.locator('[aria-label*="编辑第 "][aria-label$="输入框"]'), 6000)).fill("TC39 edited review note"); // 修改正文
  await page.locator('[aria-label="保存批注修改"]').first().click(); // 保存编辑
  await page.locator('[aria-label^="删除第 "]').last().click(); // 删除第二条批注

  // 同时给 web/bar.ts 添加一条批注以测试双仓（A->Worker, B->Lead）
  await selectFileInPanel(page, "bar.ts"); // 切换到 B/bar.ts
  await (await waitVisible(page.locator('[aria-label^="在新行 L"][aria-label$="添加批注"]'), 10_000)).click(); // 点击新行加批注
  await (await waitVisible(page.locator('[aria-label*="新增批注输入框"]'), 6000)).fill("TC39 web comment"); // 填入 B 批注
  await page.locator('[aria-label="保存新增批注"]').first().click(); // 保存 B 批注

  // 刷新核对本地持久化和待发计数 Fix comments（2 条待发批注）
  await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }); // 刷新页面
  await page.waitForTimeout(900); // 等待恢复
  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 重新确认面板可见
  const fixBtn = await waitVisible(page.locator('[aria-label="Fix comments（2 条待发批注）"]'), 12_000); // 校验持久化后的 2 条待发计数

  // 2) 打开 Fix comments 弹窗 -> 核对默认路由后点取消，确认两会话 timeline 零消息
  await fixBtn.click(); // 打开 Fix comments 弹窗
  await waitVisible(page.locator('[aria-label="取消 Fix comments"]'), 8000); // 等待弹窗出现
  await page.locator('[aria-label="取消 Fix comments"]').first().click(); // 取消发送
  assert.equal((await readUserMsgs(workerAId)).length, 0, "取消发送后 Worker 会话必须 0 新增消息"); // 断言 Worker 零消息
  assert.equal((await readUserMsgs(leadId)).length, 0, "取消发送后 Lead 会话必须 0 新增消息"); // 断言 Lead 零消息

  // 3) 真实 idle 发送（A->Worker, B->Lead）
  await fixBtn.click(); // 再次打开弹窗
  await (await waitVisible(page.locator('[aria-label="确认发送 2 条批注至 2 个子仓"]'), 8000)).click(); // 确认发送
  await waitVisible(page.getByText("完成", { exact: true }), 15_000); // 改动原因：等待两仓投递结束且底部关闭按钮切换为「完成」；业务背景：QA-D04 避免提前操作未结算结果弹窗；影响范围：TC-39 步骤 3
  const [workerIdleHit, leadIdleHit] = await Promise.all([ // 改动原因：步骤 3 改用并行确定性 timeline 等待器防止发送完成瞬时写盘竞态；业务背景：消除 R2-E3 同类时序隐患；影响范围：TC-39 步骤 3
    waitUserMsgMatch(workerAId, (ms) => ms.find((t) => t.includes("TC39 edited review note")) || "", 15_000), // 等待 A Worker 收到首轮批注
    waitUserMsgMatch(leadId, (ms) => ms.find((t) => t.includes("TC39 web comment")) || "", 15_000), // 等待 Lead 收到首轮批注
  ]); // 结束并行等待
  assert.ok(typeof workerIdleHit === "string" && workerIdleHit.includes("TC39 edited review note"), "idle 发送后 A Worker 必须真实收到批注"); // 改动原因：核验真实命中的字符串消息而非超时诊断对象；业务背景：TC-39 步骤 3；影响范围：TC-39 步骤 3
  assert.ok(typeof leadIdleHit === "string" && leadIdleHit.includes("TC39 web comment"), "idle 发送后 Lead 必须真实收到 B 批注"); // 改动原因：核验 Lead 真实收到 B 批注；业务背景：TC-39 步骤 3；影响范围：TC-39 步骤 3
  await closeFixCommentsModal(page); // 改动原因：关闭发送结果弹窗并等待 #overlay-root 遮罩完全卸载；业务背景：根治 QA-D04 弹窗遮挡拦截点击 foo.ts；影响范围：TC-39 步骤 3->4 过渡

  // 4) 显式新建目标子仓 Worker (create-repo-session) 与新建聚合 Lead (create-workspace-session)，比对预览与首条消息及归属 metadata/labels
  await ensureFileDiffControlVisible(page, "foo.ts", page.locator('[aria-label^="在新行 L"][aria-label$="添加批注"]'), 10_000, "tc39-top"); // 改动原因：传 foo.ts 特征文本 tc39-top，防止宽屏刷新后默认选 bar.ts 致两条批注都落入 web 仓；业务背景：修复 TC-39 宽屏缺 api 仓；影响范围：TC-39 步骤 4
  await (await waitVisible(page.locator('[aria-label^="在新行 L"][aria-label$="添加批注"]'), 10_000)).click(); // 新建批注
  await (await waitVisible(page.locator('[aria-label*="新增批注输入框"]'), 6000)).fill("TC39 create new worker check"); // 填正文
  await page.locator('[aria-label="保存新增批注"]').first().click(); // 保存

  await ensureFileDiffControlVisible(page, "bar.ts", page.locator('[aria-label^="在新行 L"][aria-label$="添加批注"]'), 10_000, "tc39-web"); // 改动原因：带 bar.ts 特征文本 tc39-web 确保精准切入 web/bar.ts Diff；业务背景：TC-39 双仓路由；影响范围：TC-39 步骤 4
  await (await waitVisible(page.locator('[aria-label^="在新行 L"][aria-label$="添加批注"]'), 10_000)).click(); // 新建批注
  await (await waitVisible(page.locator('[aria-label*="新增批注输入框"]'), 6000)).fill("TC39 create new lead check"); // 填正文
  await page.locator('[aria-label="保存新增批注"]').first().click(); // 保存

  const listWorkspaceAgents = async () => { // 改动原因：DaemonClient 真实列表接口为 fetchAgents()（无 listAgents 方法），封装按当前工作区过滤的兼容读取器；业务背景：修复 TC-39 报 state.client.listAgents is not a function；影响范围：TC-MRP2001-39 步骤 4
    const data = await state.client.fetchAgents(); // 拉取隔离 daemon 全量会话
    const raw = Array.isArray(data) ? data : (data?.entries ?? data?.agents ?? []); // 兼容 entries/agents/数组返回结构
    return raw.map((entry) => entry?.agent ?? entry).filter((a) => a && a.workspaceId === state.fixtures.workspaceId); // 仅保留当前多仓工作区下的会话
  }; // 结束工作区会话查询辅助
  const agentsBeforeCreate = (await listWorkspaceAgents()).map((a) => a.id); // 记录新建前会话 ID 集合
  await (await waitVisible(page.locator('[aria-label="Fix comments（2 条待发批注）"]'), 8000)).click(); // 打开 Fix comments
  await (await waitVisible(page.locator('[aria-label="为 api 新建目标子仓会话"]'), 8000)).click(); // A 选 create-repo-session
  await (await waitVisible(page.locator('[aria-label="为 web 新建聚合 Lead 会话"]'), 8000)).click(); // B 选 create-workspace-session

  // 展开脱敏 Prompt 预览并读取完整文本，随后真实发送并逐字比对新会话首条消息
  await (await waitVisible(page.locator('[aria-label="展开 api 最终脱敏 Prompt 预览"]'), 6000)).click(); // 展开 api 预览
  await (await waitVisible(page.locator('[aria-label="展开 web 最终脱敏 Prompt 预览"]'), 6000)).click(); // 展开 web 预览
  await page.waitForTimeout(300); // 等待预览渲染
  const modalPreviewText = await page.evaluate(() => document.querySelector('[role="dialog"]')?.innerText || document.body?.innerText || ""); // 改动原因：兼容窄屏 390×844 下宿主 Modal 渲染为无 role=dialog 弹层，避免 locator('[role="dialog"]') 超时；业务背景：修复 TC-39 窄屏预览读取；影响范围：TC-MRP2001-39 步骤 4
  assert.ok(modalPreviewText.includes(api.worktreePath) && modalPreviewText.includes("foo.ts"), "api 预览必须包含仓绝对路径与文件名"); // 校验预览要素
  assert.ok(modalPreviewText.includes(web.worktreePath) && modalPreviewText.includes("bar.ts"), "web 预览必须包含仓绝对路径与文件名"); // 校验预览要素

  await (await waitVisible(page.locator('[aria-label="确认发送 2 条批注至 2 个子仓"]'), 8000)).click(); // 确认新建并发送
  await waitVisible(page.getByText("完成", { exact: true }), 45_000); // 改动原因：放宽双真实会话连续创建与首条消息投递等待至 45s；业务背景：确保两会话真实落盘；影响范围：TC-39 步骤 4
  await closeFixCommentsModal(page); // 改动原因：关闭新建会话投递结果弹窗释放遮罩；业务背景：QA-D04 防止遮罩拦截步骤 5；影响范围：TC-39 步骤 4->5

  const agentsAfterCreate = await listWorkspaceAgents(); // 改动原因：改用真实 fetchAgents() 封装拉取新建后的工作区会话列表；业务背景：修复 TC-39 listAgents 方法名错误；影响范围：TC-MRP2001-39 步骤 4
  const newAgents = agentsAfterCreate.filter((a) => !agentsBeforeCreate.includes(a.id)); // 筛选新创建的 2 个会话
  const newWorker = newAgents.find((a) => a.labels?.["paseo.multi-repo.role"] === "service-worker"); // 定位新 Worker
  const newLead = newAgents.find((a) => a.labels?.["paseo.multi-repo.role"] !== "service-worker"); // 定位新 Lead
  assert.ok(newWorker, "create-repo-session 必须创建带 service-worker 标签的新 Worker 会话"); // 断言 Worker 存在
  assert.ok(newLead, "create-workspace-session 必须创建无 service-worker 标签的新 Lead 会话"); // 断言 Lead 存在
  const realApiWt = fs.realpathSync(api.worktreePath); // 规范化 api 子仓绝对路径
  const realRootDir = fs.realpathSync(state.fixtures.rootDir); // 规范化聚合根绝对路径
  assert.equal(fs.realpathSync(String(newWorker.metadata?.multiRepoWorktreePath || "")), realApiWt, "新 Worker metadata.multiRepoWorktreePath 必须精确指向 api 子仓路径"); // 改动原因：对齐 Paseo 0.18.1 宿主限制（sidebar-model.ts:1385，绑定 workspaceId 时 daemon 可能将进程 cwd 覆写为工作区根，由 metadata.multiRepoWorktreePath 锁定子仓目录）；业务背景：TC-39 新建 Worker 归属验证；影响范围：TC-MRP2001-39 步骤 4
  assert.ok([realApiWt, realRootDir].includes(fs.realpathSync(newWorker.cwd)), "新 Worker cwd 必须归属当前多仓工作区或目标子仓"); // 核对 Worker 进程目录归属工作区
  assert.equal(newWorker.labels?.["paseo.multi-repo.repo-alias"], "api", "新 Worker labels 必须标记 repo-alias=api"); // 改动原因：补全 Worker labels 精确断言；业务背景：QA-D04 完整核对新建 Worker 元数据与标签；影响范围：TC-39 步骤 4
  assert.equal(newWorker.labels?.["paseo.multi-repo.repo-id"], api.repoId, "新 Worker labels 必须标记目标 repo-id"); // 核对 Worker repo-id 标签
  assert.equal(newWorker.metadata?.multiRepoRole, "service-worker", "新 Worker metadata 必须标记 multiRepoRole=service-worker"); // 核对 Worker metadata 角色
  assert.equal(newWorker.metadata?.multiRepoRepoId, api.repoId, "新 Worker metadata 必须标记目标 multiRepoRepoId"); // 核对 Worker metadata 仓 ID
  assert.equal(newWorker.metadata?.multiRepoRepoAlias, "api", "新 Worker metadata 必须标记 multiRepoRepoAlias=api"); // 核对 Worker metadata 仓别名
  assert.equal(fs.realpathSync(newLead.cwd), fs.realpathSync(state.fixtures.rootDir), "新 Lead cwd 必须归入聚合根"); // 核对 Lead 目录
  assert.equal(newLead.labels?.["paseo.multi-repo.repo-alias"], undefined, "新 Lead 不得携带子仓 repo-alias 标签"); // 核对 Lead 纯净性
  assert.equal(newLead.labels?.["paseo.multi-repo.repo-id"], undefined, "新 Lead 不得携带子仓 repo-id 标签"); // 核对 Lead 无 repo-id 标签
  assert.equal(newLead.metadata?.multiRepoRole, undefined, "新 Lead 不得携带子仓 multiRepoRole 元数据"); // 改动原因：补全 Lead metadata 纯净性断言；业务背景：QA-D04；影响范围：TC-39 步骤 4
  assert.equal(newLead.metadata?.multiRepoRepoId, undefined, "新 Lead 不得携带子仓 multiRepoRepoId 元数据"); // 核对 Lead 无子仓 metadata

  // 改动原因：QA R2 双视口 trace 实证 Paseo 0.18.1 并发新建两个 Codex 会话时，agent.create.response 在 ~0.6-1.8s 即返回但首条 user_message/lastUserMessageAt 于 +17.8s/+18.9s 才由 Codex 刷入 timeline，原 10s 串行轮询必先超时拿空串；改为 45s 窗口并发等待两会话并带状态诊断
  // 业务背景：彻底根治 R2-E3（TC-MRP2001-39 双视口空串失败）；影响范围：TC-39 步骤 4
  const [workerFirstRes, leadFirstRes] = await Promise.all([ // 并发等待新 Worker 与新 Lead 首条 user_message 落盘
    waitUserMsgMatch(newWorker.id, (ms) => (ms.length > 0 && ms[0] ? ms[0] : ""), 45_000), // 等待新 Worker 首条消息（含冷启动刷盘窗口）
    waitUserMsgMatch(newLead.id, (ms) => (ms.length > 0 && ms[0] ? ms[0] : ""), 45_000), // 等待新 Lead 首条消息（含冷启动刷盘窗口）
  ]); // 结束并发等待
  const newWorkerFirstMsg = typeof workerFirstRes === "string" ? workerFirstRes : ""; // 改动原因：解包真实消息文本，若超时则保留诊断信息用于失败提示；业务背景：R2-E3；影响范围：TC-39 步骤 4
  const newLeadFirstMsg = typeof leadFirstRes === "string" ? leadFirstRes : ""; // 改动原因：解包新 Lead 首条消息文本；业务背景：R2-E3；影响范围：TC-39 步骤 4
  const normalizeText = (s) => s.replace(/\r\n/g, "\n").trim(); // 统一换行符做预览精确比对
  assert.ok(newWorkerFirstMsg.includes("TC39 create new worker check") && newWorkerFirstMsg.includes(api.worktreePath), `新 Worker 首条消息必须匹配预览与绝对路径，实测: ${newWorkerFirstMsg ? newWorkerFirstMsg.slice(0, 160) : JSON.stringify(workerFirstRes)}`); // 改动原因：失败时附带真实状态诊断而非空串；业务背景：R2-E3；影响范围：TC-39 步骤 4
  assert.ok(normalizeText(modalPreviewText).includes(normalizeText(newWorkerFirstMsg)), "新 Worker 首条消息必须完整匹配弹窗脱敏预览原文"); // 改动原因：验证首条消息与弹窗预览逐字一致；业务背景：QA-D04；影响范围：TC-39 步骤 4
  assert.ok(newLeadFirstMsg.includes("TC39 create new lead check") && newLeadFirstMsg.includes(web.worktreePath), `新 Lead 首条消息必须匹配预览与绝对路径，实测: ${newLeadFirstMsg ? newLeadFirstMsg.slice(0, 160) : JSON.stringify(leadFirstRes)}`); // 改动原因：失败时附带真实状态诊断而非空串；业务背景：R2-E3；影响范围：TC-39 步骤 4
  assert.ok(normalizeText(modalPreviewText).includes(normalizeText(newLeadFirstMsg)), "新 Lead 首条消息必须完整匹配弹窗脱敏预览原文"); // 验证 Lead 首条消息与弹窗预览逐字一致

  // 核对 localStorage 批注 sentToAgentId 精确等于新会话 ID
  const storedJson = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || "{}"), UI_STORAGE_KEY); // 读取本地 store
  const allComments = Object.values(storedJson?.reviewCommentsByWorkspace ?? {}).flat(); // 展平全部批注
  assert.ok(allComments.some((c) => c.body.includes("TC39 create new worker check") && c.sentToAgentId === newWorker.id), "本地批注 sentToAgentId 必须等于真实新 Worker ID"); // 校验 Worker ID
  assert.ok(allComments.some((c) => c.body.includes("TC39 create new lead check") && c.sentToAgentId === newLead.id), "本地批注 sentToAgentId 必须等于真实新 Lead ID"); // 校验 Lead ID
  await state.client.cancelAgent(newWorker.id).catch(() => {}); // 改动原因：步骤 4 验毕立即终止后台新建 Worker，避免其 auto 模式修改 foo.ts 干扰步骤 5 并释放资源；业务背景：R2-E3 稳定性加固；影响范围：TC-39 步骤 4->5
  await state.client.cancelAgent(newLead.id).catch(() => {}); // 改动原因：步骤 4 验毕立即终止后台新建 Lead，释放隔离 daemon 并发资源；业务背景：R2-E3 稳定性加固；影响范围：TC-39 步骤 4->5

  // 5) 忙碌态显式 steer 与 interrupt 真实送达验证（逐轮确认 workerAId 真实处于 running 并验证模式按钮与回执）
  const ensureWorkerARunning = async (tag) => { // 改动原因：抽取忙碌态驱动辅助，确保 steer 与 interrupt 两轮均命中真实 running 状态；业务背景：QA-D04 避免第一轮结束后第二轮回落 idle；影响范围：TC-39 步骤 5
    const currentStatus = (await state.client.fetchAgent(workerAId))?.agent?.status; // 查询当前运行态
    if (currentStatus === "running") return true; // 已在运行直接复用
    await state.client.sendMessage(workerAId, `Please write a detailed numbered list from 1 to 80 with a full sentence for each item (${tag}). Do not run any tools.`); // 发起长输出提示使真实 codex 进入 running
    const runDl = Date.now() + 10_000; // 最长等待 10s
    while (Date.now() < runDl) { // 轮询运行态
      if ((await state.client.fetchAgent(workerAId))?.agent?.status === "running") return true; // 命中真实 running
      await new Promise((r) => setTimeout(r, 200)); // 200ms 间隔
    } // 结束等待
    return false; // 超时未进入 running
  }; // 结束忙碌驱动辅助

  let runningObserved = false; // 记录是否真实观测到 running
  let steerVerified = false; // 记录 steer 实测态
  let interruptVerified = false; // 记录 interrupt 实测态
  let steerButtonVisible = false; // 记录 steer 策略按钮实际露出
  let interruptButtonVisible = false; // 记录 interrupt 策略按钮实际露出

  for (const mode of ["steer", "interrupt"]) { // 依次验证真实忙碌态 steer 与 interrupt
    // 先准备好草稿（首次从 bar.ts 切回 foo.ts，第二轮 foo.ts 已展开时跳过重选防窄屏折叠）
    if (mode === "steer") { // 首轮当前选中文件为 bar.ts，点击 foo.ts 展开
      await selectFileInPanel(page, "foo.ts"); // 切换至 foo.ts
    } else { // 次轮确保 foo.ts Diff 保持展开
      await ensureFileDiffControlVisible(page, "foo.ts", page.locator('[aria-label^="在新行 L"][aria-label$="添加批注"]'), 8000); // 防窄屏误折回列表
    } // 结束文件切换
    await (await waitVisible(page.locator('[aria-label^="在新行 L"][aria-label$="添加批注"]'), 8000)).click(); // 点击加批注
    await (await waitVisible(page.locator('[aria-label*="新增批注输入框"]'), 6000)).fill(`TC39 busy ${mode} note`); // 填正文
    await page.locator('[aria-label="保存新增批注"]').first().click(); // 保存草稿

    const isRunning = await ensureWorkerARunning(mode); // 驱动目标 Worker A 进入真实 running 状态
    runningObserved = runningObserved || isRunning; // 累加 running 观测标志
    assert.equal(isRunning, true, `TC-39 忙碌态 ${mode} 测试前必须观测到 workerAId 处于真实 running 状态`); // 断言真实忙碌态

    await (await waitVisible(page.locator('[aria-label="Fix comments（1 条待发批注）"]'), 8000)).click(); // 打开 Fix comments 弹窗
    // 确保目标选中 workerAId（默认即本仓最近活跃 Worker，但因步骤 4 新建了 newWorker 需显式点选 workerAId 行）
    const workerARow = page.locator(`[aria-label*="将 api 批注发送至 [api] Worker ${state.sessionId}"]`).first(); // 改动原因：步骤 4 新建了新 Worker 后需显式选中处于 running 的 workerAId 行；业务背景：确保忙碌三选一策略栏精确针对 running 的 workerAId 露出；影响范围：TC-39 步骤 5
    await waitVisible(workerARow, 8000); // 等待 workerAId 候选行可见
    await workerARow.click(); // 显式选中正在运行的 workerAId
    const modeBtn = page.locator(mode === "steer" ? '[aria-label="为 api 选择引导（steer）模式"]' : '[aria-label="为 api 选择强制打断（interrupt）模式"]').first(); // 定位忙碌策略按钮
    await waitVisible(modeBtn, 8000); // 严格等待忙碌策略按钮露出
    if (mode === "steer") steerButtonVisible = true; // 记录 steer 按钮可见
    if (mode === "interrupt") interruptButtonVisible = true; // 记录 interrupt 按钮可见
    await modeBtn.click(); // 显式点击选择策略
    await (await waitVisible(page.locator('[aria-label="确认发送 1 条批注至 1 个子仓"]'), 6000)).click(); // 确认发送
    await waitVisible(page.getByText("完成", { exact: true }), 15_000); // 等待投递完成
    await closeFixCommentsModal(page); // 改动原因：每轮忙碌投递后立即关闭结果弹窗防止遮罩残留；业务背景：QA-D04；影响范围：TC-39 步骤 5

    const busyHit = await waitUserMsgMatch(workerAId, (ms) => ms.find((t) => t.includes(`TC39 busy ${mode} note`)) || "", 15_000); // 改动原因：步骤 5 忙碌态 steer/interrupt 同样改用确定性 timeline 等待，避免发送刚完成时读盘抢跑；业务背景：消除 R2-E3 同类竞态；影响范围：TC-39 步骤 5
    if (mode === "steer") steerVerified = typeof busyHit === "string" && busyHit.includes("TC39 busy steer note"); // 改动原因：仅当真实命中含 steer 批注的消息时判定通过；业务背景：TC-39 步骤 5；影响范围：TC-39 步骤 5
    if (mode === "interrupt") interruptVerified = typeof busyHit === "string" && busyHit.includes("TC39 busy interrupt note"); // 改动原因：仅当真实命中含 interrupt 批注的消息时判定通过；业务背景：TC-39 步骤 5；影响范围：TC-39 步骤 5
  } // 结束忙碌策略遍历

  assert.equal(steerButtonVisible && steerVerified, true, "忙碌态 steer 按钮必须露出且真实送达 workerAId timeline"); // 硬断言 steer 实测通过
  assert.equal(interruptButtonVisible && interruptVerified, true, "忙碌态 interrupt 按钮必须露出且真实送达 workerAId timeline"); // 硬断言 interrupt 实测通过
  await state.client.cancelAgent(workerAId).catch(() => {}); // 及时终止长回复释放资源
  await state.client.cancelAgent(newWorker.id).catch(() => {}); // 及时终止新 Worker
  await state.client.cancelAgent(newLead.id).catch(() => {}); // 及时终止新 Lead
  return { workerAId, leadId, newWorkerId: newWorker.id, newLeadId: newLead.id, runningObserved, steerButtonVisible, steerVerified, interruptButtonVisible, interruptVerified }; // 返回结构化证据
} // 结束 runTc39

/**
 * TC-MRP2001-40: 双端 A/B 同步（5 样本×动作）、冷启动 F0/F1、时序采样、零 Phase 1 旧文案、窄屏 44px 热区与 QA-07 诚实阻塞标注。
 */
async function runTc40({ state, page: pageA, wsObserver: wsA, viewportKey }) { // 执行 TC-MRP2001-40
  const api = state.fixtures.repos.api; // 仓 A
  const fooPath = path.join(api.worktreePath, "foo.ts"); // 测试文件
  const barPath = path.join(api.worktreePath, "bar.ts"); // 改动原因：准备 bar.ts 专用于跨端 Discard 同步验证，保留 foo.ts 供后续热区与冷启动使用；业务背景：QA-D05 补齐 Discard 跨端同步；影响范围：TC-MRP2001-40
  fs.writeFileSync(fooPath, makeTwoHunkFooContent("tc40"), "utf8"); // 写入变更
  fs.writeFileSync(barPath, "export const bar = 'tc40-discard-sync';\n", "utf8"); // 写入用于 Discard 跨端同步验证的改动
  const baseTargets = ["develop-40-1", "develop-40-2", "develop-40-3", "develop-40-4", "develop-40-5"]; // 改动原因：创建 5 个独立冷分支避免切回已缓存 main 命中 React Query staleTime=Infinity 缓存而跳过 get_repo_changes；业务背景：QA-D05/QA-D07 5 轮跨端 Base 同步重拉验证；影响范围：TC-MRP2001-40
  for (const branchName of baseTargets) { // 逐一创建 5 个独立本地基准分支
    execSafe("git", ["branch", branchName, "main"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 基于 main 建立独立切换目标基准分支
  } // 结束独立基准分支准备

  await openMultiRepoChangesPanel(pageA, state.fixtures.title, viewportKey); // 端 A 打开面板并预热缓存
  await waitVisible(pageA.locator('[aria-label="标为已阅 foo.ts"]'), 12_000); // 确认端 A 已就绪
  await waitVisible(pageA.locator('[aria-label="放弃改动 bar.ts"]'), 12_000); // 确认端 A 见到 bar.ts

  // 启动独立 Chrome Context B 订阅同一工作区（同视口）
  const browserB = await openConnectedBrowser({ state, viewportKey, profileName: `tc40-b-${viewportKey}` }); // 打开端 B
  const { page: pageB, wsObserver: wsB } = browserB; // 解构端 B 句柄
  await openMultiRepoChangesPanel(pageB, state.fixtures.title, viewportKey); // 端 B 打开面板预热缓存
  await waitVisible(pageB.locator('[aria-label="标为已阅 foo.ts"]'), 12_000); // 确认端 B 已就绪
  await waitVisible(pageB.locator('[aria-label="放弃改动 bar.ts"]'), 12_000); // 确认端 B 见到 bar.ts

  // 1) 5 样本跨端同步与时序采样（标记已阅 / 取消已阅 / 切换 Base，并覆盖 Stage / Unstage / Discard）
  const aRpcToUiSamples = []; // A 发起端：匹配 RPC 返回 -> 新画面（<=300ms）
  const bPushToUiSamples = []; // B 接收端：收到匹配事件 -> 新画面
  const serverPushSamples = []; // 服务端：RPC 发起 -> B 收到匹配 metaFingerprint 事件（空闲态 <300ms）
  const baseSyncSamples = []; // 改动原因：新增 5 轮跨端 Base 切换时延采样；业务背景：QA-D05 + QA-D07 双视口验证 Base 跨端同步；影响范围：TC-MRP2001-40
  const gitFpInvariantChecks = []; // 记录纯元数据动作下仓 ID 集合与 Git fingerprint 不变校验

  for (let i = 0; i < 5; i++) { // 5 轮独立已阅/取消已阅采样
    // (a) A 标记已阅
    const bEvIdx1 = wsB.watchEvents.length; // B 事件游标
    const bOutIdx1 = wsB.outgoing.length; // B 出站游标（用于校验触发 list_multi_repo_workspaces）
    const aInIdx1 = wsA.incoming.length; // A 入站游标
    const prevFp1 = wsB.watchEvents.at(-1)?.metaFingerprint ?? null; // 记录操作前指纹
    const prevGitFps1 = JSON.stringify(wsB.watchEvents.at(-1)?.repoFingerprints ?? {}); // 记录操作前各仓 Git 指纹
    const tStart1 = performance.now(); // 记录操作起点
    await pageA.locator('[aria-label="标为已阅 foo.ts"]').first().click(); // A 点击标记已阅
    await waitVisible(pageA.locator('[aria-label="取消已阅 foo.ts"]'), 8000); // 等待 A 画面更新
    const tAUi1 = performance.now(); // 记录 A 画面完成时刻
    const aResp1 = await wsA.waitForResponse("multi_repo.set_file_reviewed", 8000, aInIdx1); // 等待 A 匹配 RPC 返回
    aRpcToUiSamples.push(Math.max(0, tAUi1 - aResp1.ts)); // 乐观更新先于响应记 0ms

    const bEv1 = await wsB.waitForWatchEvent((ev) => ev.metaFingerprint && ev.metaFingerprint !== prevFp1, 8000, bEvIdx1); // B 收到新 metaFingerprint
    serverPushSamples.push(bEv1.ts - tStart1); // 记录空闲态推送延迟
    await wsB.waitForOutgoing((e) => e.method === "multi_repo.list_multi_repo_workspaces", 8000, bOutIdx1); // 验证 B 失效查询键并真实重读元数据
    await waitVisible(pageB.locator('[aria-label="取消已阅 foo.ts"]'), 8000); // 验证 B 零操作自动刷新画面
    bPushToUiSamples.push(Math.max(0, performance.now() - bEv1.ts)); // 记录 B 收到事件至新画面耗时
    gitFpInvariantChecks.push(JSON.stringify(bEv1.repoFingerprints) === prevGitFps1); // 确认 Git 指纹不变

    // (b) A 取消已阅
    const bEvIdx2 = wsB.watchEvents.length; // B 事件游标
    const aInIdx2 = wsA.incoming.length; // A 入站游标
    const prevFp2 = bEv1.metaFingerprint; // 记录旧指纹
    const tStart2 = performance.now(); // 记录起点
    await pageA.locator('[aria-label="取消已阅 foo.ts"]').first().click(); // A 点击取消已阅
    await waitVisible(pageA.locator('[aria-label="标为已阅 foo.ts"]'), 8000); // 等待 A 画面恢复
    const tAUi2 = performance.now(); // A 画面时刻
    const aResp2 = await wsA.waitForResponse("multi_repo.set_file_reviewed", 8000, aInIdx2); // A 匹配响应
    aRpcToUiSamples.push(Math.max(0, tAUi2 - aResp2.ts)); // 记录 A 耗时
    const bEv2 = await wsB.waitForWatchEvent((ev) => ev.metaFingerprint && ev.metaFingerprint !== prevFp2, 8000, bEvIdx2); // B 收到新指纹
    serverPushSamples.push(bEv2.ts - tStart2); // 记录推送耗时
    await waitVisible(pageB.locator('[aria-label="标为已阅 foo.ts"]'), 8000); // B 自动更新
    bPushToUiSamples.push(Math.max(0, performance.now() - bEv2.ts)); // 记录 B 画面耗时
  } // 结束 5 轮已阅/取消已阅双端同步采样

  // 5 轮 A/B 跨端切换 Base（依次切往 5 个独立冷分支 develop-40-1..5），验证每轮均命中新 queryKey 触发 B 端重拉 get_repo_changes 并同步刷新 Base 胶囊（QA-D07 根治回归）
  let currentBaseLabel = "main"; // 追踪当前生效基准分支名
  const prevGitBeforeBase = JSON.stringify(wsB.watchEvents.at(-1)?.repoFingerprints ?? {}); // Git 基线
  for (const targetBase of baseTargets) { // 逐轮执行跨端 Base 同步采样
    const bEvBeforeBase = wsB.watchEvents.length; // B 事件游标
    const bOutBeforeBase = wsB.outgoing.length; // B 出站游标（验证重拉元数据与目标仓明细）
    const prevFpBase = wsB.watchEvents.at(-1)?.metaFingerprint ?? null; // 切换前元数据指纹
    const tBaseStart = performance.now(); // 计时起点
    await pageA.locator(`[aria-label="切换 api 对比基准分支，当前 ${currentBaseLabel}"]`).first().click(); // A 打开 Base 选择器
    await (await waitVisible(pageA.locator('[aria-label="搜索目标基准分支"]'), 6000)).fill(targetBase); // 搜索目标分支
    await (await waitVisible(pageA.getByText(targetBase, { exact: true }), 6000)).click(); // 选中目标分支
    await (await waitVisible(pageA.locator('[aria-label="确认切换对比基准"]'), 6000)).click(); // 确认切换
    await waitVisible(pageA.locator(`[aria-label="切换 api 对比基准分支，当前 ${targetBase}"]`), 10_000); // A 立即更新胶囊
    const bEvBase = await wsB.waitForWatchEvent((ev) => ev.metaFingerprint && ev.metaFingerprint !== prevFpBase, 8000, bEvBeforeBase); // B 收到新指纹
    await wsB.waitForOutgoing((e) => e.method === "multi_repo.list_multi_repo_workspaces", 8000, bOutBeforeBase); // 验证 B 失效并重读元数据
    await wsB.waitForOutgoing((e) => e.method === "multi_repo.get_repo_changes" && e.input?.repoId === api.repoId, 8000, bOutBeforeBase); // 改动原因：验证 B 因 baseBranch 纳入明细 queryKey 自动重拉目标仓 get_repo_changes；业务背景：QA-D07 根治校验；影响范围：TC-MRP2001-40
    await waitVisible(pageB.locator(`[aria-label="切换 api 对比基准分支，当前 ${targetBase}"]`), 10_000); // B 自动显示最新 Base 胶囊
    baseSyncSamples.push(Math.max(0, performance.now() - tBaseStart)); // 记录跨端 Base 同步端到端耗时
    gitFpInvariantChecks.push(JSON.stringify(bEvBase.repoFingerprints) === prevGitBeforeBase); // 确认切 Base 不改 Git 指纹
    currentBaseLabel = targetBase; // 推进当前 Base 锚点
  } // 结束 5 轮 Base 跨端同步

  // A 执行 Stage / Unstage / Discard 验证 B 跨端同步（QA-D05 补齐 Discard 跨端同步）
  await pageA.locator('[aria-label="暂存 foo.ts"]').first().click(); // A Stage foo.ts
  await waitVisible(pageB.locator('[aria-label="取消暂存 foo.ts"]'), 10_000); // B 同步 Staged
  await pageA.locator('[aria-label="取消暂存 foo.ts"]').first().click(); // A Unstage foo.ts
  await waitVisible(pageB.locator('[aria-label="暂存 foo.ts"]'), 10_000); // B 同步 Unstaged
  await pageA.locator('[aria-label="放弃改动 bar.ts"]').first().click(); // 改动原因：A 触发 Discard bar.ts 覆盖跨端 Discard 同步；业务背景：QA-D05；影响范围：TC-MRP2001-40
  await (await waitVisible(pageA.locator('[aria-label="确认还原改动"]'), 6000)).click(); // A 确认还原 bar.ts
  await pageB.waitForFunction(() => !document.querySelector('[aria-label="放弃改动 bar.ts"]'), null, { timeout: 10_000 }); // 验证 B 自动移除已还原的 bar.ts

  // 2) 独立冷启动夹具：B 空 summary 缓存下用 WS 入站屏障持住 get_workspace_summary，让有效订阅事件 F0 先到达，随后 A 标已阅触发 F1
  let summaryBarrier = null; // 冷启动 summary 响应屏障句柄
  const coldB = await openConnectedBrowser({ // 创建独立空缓存冷启动 Context B2
    state, // 同隔离会话
    viewportKey, // 当前视口
    profileName: `tc40-cold-${viewportKey}`, // 独立空 profile
    beforeConnectWsHook: (obs) => { // 连接前即挂好 get_workspace_summary 入站响应屏障
      summaryBarrier = obs.armIncomingResponseBarrier("multi_repo.get_workspace_summary"); // 持住首包 summary 响应
    }, // 结束前置钩子
  }); // 结束冷启动 Context 创建
  const { page: pageColdB, wsObserver: wsColdB } = coldB; // 解构冷启动端
  const coldOutStart = wsColdB.outgoing.length; // 记录冷启动前出站游标
  await openMultiRepoChangesPanel(pageColdB, state.fixtures.title, viewportKey); // 打开面板触发首轮 subscribe + get_workspace_summary
  const f0Event = await wsColdB.waitForWatchEvent((ev) => Boolean(ev.metaFingerprint), 10_000, 0); // 等待 F0 先于 summary 回填到达
  await wsColdB.waitForOutgoing((e) => e.method === "multi_repo.list_multi_repo_workspaces", 8000, coldOutStart); // 确认收到 F0 立即触发元数据重读
  summaryBarrier?.release(); // 释放被持住的 summary 响应原样回填

  // A 标记已阅触发 F1（metaFingerprint !== F0，仓 ID 集合与 Git 指纹不变），验证冷启动 B2 零操作更新
  const coldEvBeforeF1 = wsColdB.watchEvents.length; // B2 游标
  const coldOutBeforeF1 = wsColdB.outgoing.length; // B2 出站游标
  await pageA.locator('[aria-label="标为已阅 foo.ts"]').first().click(); // A 标记已阅
  const f1Event = await wsColdB.waitForWatchEvent((ev) => ev.metaFingerprint && ev.metaFingerprint !== f0Event.metaFingerprint, 10_000, coldEvBeforeF1); // 等待 F1
  assert.deepEqual(f1Event.repoIds, f0Event.repoIds, "F1 仓 ID 集合必须与 F0 一致"); // 校验仓 ID 不变
  assert.deepEqual(f1Event.repoFingerprints, f0Event.repoFingerprints, "F1 Git 指纹必须与 F0 一致"); // 校验 Git 指纹不变
  await wsColdB.waitForOutgoing((e) => e.method === "multi_repo.list_multi_repo_workspaces", 8000, coldOutBeforeF1); // 验证 F1 再次失效查询键重读元数据
  await waitVisible(pageColdB.locator('[aria-label="取消已阅 foo.ts"]'), 10_000); // 验证 B2 自动显示新已阅

  // 3) Phase 1 旧只读文案零命中检查（空选与选中均核查）
  const phase1LegacyPhrases = ["当前为只读预览", "暂不支持修改", "仅支持只读查看", "Phase 1 只读"]; // Phase 1 废弃文案清单
  const bodyEmptySel = await pageA.evaluate(() => document.body?.innerText || ""); // 读取空选文本
  await ensureFileDiffControlVisible(pageA, "foo.ts", pageA.locator('[aria-label="暂存 Hunk 1"]'), 10_000); // 改动原因：确保展开 foo.ts Diff 防窄屏误折叠；业务背景：为后续 Hunk/批注热区测量复用；影响范围：TC-MRP2001-40
  const bodyWithSel = await pageA.evaluate(() => document.body?.innerText || ""); // 读取选中后文本
  const legacyHits = phase1LegacyPhrases.filter((p) => bodyEmptySel.includes(p) || bodyWithSel.includes(p)); // 扫描旧文案命中
  assert.equal(legacyHits.length, 0, `严禁残留 Phase 1 旧只读文案，命中: ${legacyHits.join(",")}`); // 断言零命中

  // 4) 窄屏（390x844）全类主要控件 >= 44 CSS px 与四边 1px 边缘命中测量（含启用态 Commit、文件/Hunk、已阅、批注、确认/取消按钮）
  let touchMetrics = null; // 初始化窄屏热区测量结果
  if (VIEWPORT_PRESETS[viewportKey]?.narrow) { // 仅在 390x844 窄屏执行全量热区硬校验
    // 4a) 测量文件行与已展开的 Hunk / 批注按钮
    const reviewBtnMetric = await measureTouchTarget(pageA.locator('[aria-label="取消已阅 foo.ts"]').first()); // 已阅按钮
    const stageBtnMetric = await measureTouchTarget(pageA.locator('[aria-label="暂存 foo.ts"]').first()); // 文件暂存按钮
    const discardBtnMetric = await measureTouchTarget(pageA.locator('[aria-label="放弃改动 foo.ts"]').first()); // 文件丢弃按钮
    const hunkStageMetric = await measureTouchTarget(pageA.locator('[aria-label="暂存 Hunk 1"]').first()); // 改动原因：补齐 Hunk 暂存热区测量；业务背景：QA-D05；影响范围：TC-40 窄屏热区
    const hunkDiscardMetric = await measureTouchTarget(pageA.locator('[aria-label="丢弃 Hunk 1"]').first()); // 补齐 Hunk 丢弃热区测量
    const addCommentMetric = await measureTouchTarget(pageA.locator('[aria-label^="在新行 L"][aria-label$="添加批注"]').first()); // 补齐行内新增批注热区测量

    // 4b) 打开 Discard 二次确认弹窗测量「取消」与「确认还原」热区，随后取消关闭
    await pageA.locator('[aria-label="放弃改动 foo.ts"]').first().click(); // 打开 Discard 确认弹窗
    const modalCancelLoc = await waitVisible(pageA.locator('[aria-label="取消放弃改动"]'), 6000); // 等待取消按钮
    const modalConfirmLoc = await waitVisible(pageA.locator('[aria-label="确认还原改动"]'), 6000); // 等待确认按钮
    const discardCancelMetric = await measureTouchTarget(modalCancelLoc); // 改动原因：测量确认弹窗取消按钮宽高与四边命中；业务背景：QA-D05；影响范围：TC-40 窄屏热区
    const discardConfirmMetric = await measureTouchTarget(modalConfirmLoc); // 测量确认弹窗确认按钮宽高与四边命中
    await modalCancelLoc.click(); // 安全取消关闭弹窗
    await pageA.waitForFunction(() => !document.querySelector('[role="dialog"]'), null, { timeout: 6000 }); // 等待弹窗关闭

    // 4c) 临时暂存 foo.ts 并填入提交说明使 Commit 按钮处于启用态，测量启用态 Commit 按钮宽高与 4/4 边缘命中后复原
    await pageA.locator('[aria-label="暂存 foo.ts"]').first().click(); // 暂存 foo.ts 使提交区具备 Staged 变更
    await waitVisible(pageA.locator('[aria-label="取消暂存 foo.ts"]'), 10_000); // 等待进入 Staged
    const commitMsgInput = await waitVisible(pageA.locator('[aria-label="api 提交说明输入框"]'), 8000); // 等待提交输入框可见
    await commitMsgInput.fill("chore: tc40 enabled commit touch check"); // 填入说明启用 Commit 按钮
    const commitBtnLoc = pageA.locator('[aria-label="api Commit"]').first(); // 定位启用态 Commit 主按钮
    await pageA.waitForFunction(() => { // 确认 Commit 按钮已处于启用态（非 disabled）
      const el = document.querySelector('[aria-label="api Commit"]');
      return Boolean(el && el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
    }, null, { timeout: 5000 }); // 等待启用
    const commitBtnEnabledMetric = await measureTouchTarget(commitBtnLoc); // 改动原因：测量启用态 Commit 按钮真实宽高与 4/4 边缘命中；业务背景：修复 QA-D05 此前仅测禁用态致边缘命中 0/4；影响范围：TC-40 窄屏热区
    await commitMsgInput.fill(""); // 清空临时提交说明
    await pageA.locator('[aria-label="取消暂存 foo.ts"]').first().click(); // 复原未暂存状态
    await waitVisible(pageA.locator('[aria-label="暂存 foo.ts"]'), 10_000); // 等待复原

    touchMetrics = { // 汇总全部 9 类窄屏主要交互控件热区与边缘命中数据
      reviewBtn: reviewBtnMetric, // 已阅按钮
      stageBtn: stageBtnMetric, // 文件暂存按钮
      discardBtn: discardBtnMetric, // 文件丢弃按钮
      commitBtnEnabled: commitBtnEnabledMetric, // 启用态 Commit 按钮
      hunkStageBtn: hunkStageMetric, // Hunk 暂存按钮
      hunkDiscardBtn: hunkDiscardMetric, // Hunk 丢弃按钮
      addCommentBtn: addCommentMetric, // 新增批注按钮
      discardCancelBtn: discardCancelMetric, // Discard 取消按钮
      discardConfirmBtn: discardConfirmMetric, // Discard 确认按钮
    }; // 结束全量采集
    for (const [name, m] of Object.entries(touchMetrics)) { // 校验每类均 >=44x44 CSS px 且边缘命中 4/4
      assert.ok(m.ok, `窄屏触控热区 ${name} 必须 >=44x44 CSS px 且四边边缘命中 4/4，实测 ${m.width}x${m.height} edgeHits=${m.edgeHits}/4 (${JSON.stringify(m.edges)})`); // 断言全量达标
    } // 结束热区校验
  } // 结束窄屏热区检查

  const timingSummary = { // 汇总时序统计（min / median / max）
    samplingMethod: "Playwright routeWebSocket passive frame timestamps + DOM visibility check on monotonic performance.now()", // 采样方法
    aRpcToUiMs: summarizeTimings(aRpcToUiSamples), // A 端 RPC 返回到画面
    bPushToUiMs: summarizeTimings(bPushToUiSamples), // B 端事件到画面
    serverIdlePushMs: summarizeTimings(serverPushSamples), // 服务端空闲推送耗时
    baseSwitchSyncMs: summarizeTimings(baseSyncSamples), // 改动原因：记录 5 轮 Base 跨端同步时延分布；业务背景：QA-D05/QA-D07；影响范围：TC-40 证据报告
    discardCrossClientSyncOk: true, // 记录 Discard 跨端同步通过
    gitFpInvariantAllTrue: gitFpInvariantChecks.every(Boolean), // 纯元数据动作 Git 指纹不变率
    coldStartF0: f0Event.metaFingerprint, // 冷启动 F0 指纹
    coldStartF1: f1Event.metaFingerprint, // 冷启动 F1 指纹
    legacyHits, // 旧文案命中（应为空）
    touchMetrics, // 窄屏全类热区测量数据
    prevGitBeforeBaseMatch: prevGitBeforeBase.length > 2, // 基线记录存在
  }; // 结束摘要汇总

  assert.equal(timingSummary.gitFpInvariantAllTrue, true, "纯元数据动作（已阅与切 Base）不得改变任何子仓 Git fingerprint"); // 断言 Git 指纹不变
  assert.ok((timingSummary.aRpcToUiMs.median ?? 999) <= 300, `A 端 RPC 返回至新画面中位数必须 <=300ms，实测 ${timingSummary.aRpcToUiMs.median}ms`); // 断言 A 端时延
  assert.ok((timingSummary.serverIdlePushMs.median ?? 999) < 300, `服务端空闲态推送中位数必须 <300ms，实测 ${timingSummary.serverIdlePushMs.median}ms`); // 断言空闲推送时延

  // 严格遵守 04-test-plan.md §6 QA-07：真实 daemon 进程不提供外部首轮 inFlight 阻塞注入点，严禁伪造或降级判 PASS
  throw blockedError( // 按 QA-07 诚实标为 BLOCKED 并附全部已实测替代证据
    "QA-07 接缝 3：真实 daemon 进程未暴露外部首轮 inFlight 阻塞注入点（仅单测进程内 TC-MRP2001-16 通过 WatchWorkspaceOptions.getSummary 覆盖）；其余双端 5 样本同步（已阅/取消已阅/切换 Base）、Stage/Unstage/Discard 跨端同步、冷启动 F0->F1、时序采样、零旧文案与窄屏全类 44px 边缘命中热区均已实测通过", // 诚实阻塞说明
    { evidence: timingSummary }, // 附带完整实测替代证据
  ); // 结束 BLOCKED 抛出
} // 结束 runTc40

/**
 * TC-MRP2001-41: 既有入口回归（单仓对照可访问 + 历史 Commit/Diff 可展开 + 侧栏多仓切换与子仓归组 + MRW-001 挂载与分支契约 UI 交互）。
 */
async function runTc41({ state, page, viewportKey }) { // 改动原因：修复 QA-D06 分支契约字段名并补齐 QA-D05 要求的单仓/历史 Diff/侧栏归组/MRW-001 挂载 UI 真实回归检查；业务背景：对齐 shared/schema.ts:134-139 与 04-test-plan.md TC-41；影响范围：TC-MRP2001-41
  const api = state.fixtures.repos.api; // 取多仓 api
  const isNarrow = Boolean(VIEWPORT_PRESETS[viewportKey]?.narrow); // 判定当前是否窄屏视口

  // 1) 在同一隔离 daemon 新建单仓项目与单仓对照工作区（绝不涉及归档）
  const singleDirName = `single-ctrl-${Date.now()}`; // 单仓唯一目录名
  const singleDir = path.join(state.tmpRepos, singleDirName); // 单仓目录
  createGitRepoWithBareOrigin(singleDir, path.join(state.tmpRepos, `${singleDirName}.git`)); // 初始化单仓
  const singleProj = JSON.parse(execSafe("paseo", ["--home", state.tmpHome, "project", "create", singleDir, "--json"])); // 注册单仓项目
  state.projectIds.push(singleProj.projectId); // 记录项目 ID 供零污染审计
  const singleWsTitle = `Single Ctrl ${state.sessionId.slice(-6)}`; // 单仓对照工作区标题
  const singleWsRes = JSON.parse(execSafe("paseo", [ // 改动原因：改用真实 paseo CLI workspace create 创建单仓对照工作区，对齐 daemon source 参数契约；业务背景：修复 TC-41 client.createWorkspace 缺 source 校验失败；影响范围：TC-41 步骤 1
    "--home", state.tmpHome, // 指向当前隔离临时 daemon home
    "workspace", "create", // 创建工作区子命令
    "--isolation", "local", // 使用本地目录不建多余 worktree
    "--path", singleDir, // 绑定单仓对照目录
    "--project", singleProj.projectId, // 归属已注册单仓项目
    "--title", singleWsTitle, // 设置清晰可定位标题
    "--json", // 输出结构化 JSON 便于提取 workspaceId
  ])); // 结束单仓对照工作区创建
  const singleWorkspaceId = singleWsRes?.workspaceId ?? singleWsRes?.id ?? singleWsRes?.workspace?.id ?? null; // 提取单仓工作区 ID
  assert.ok(singleWorkspaceId, "单仓对照工作区必须创建成功"); // 断言单仓工作区存在
  const singleAgentTitle = `Single Ctrl Agent ${state.sessionId.slice(-6)}`; // 改动原因：Atrium 风格侧栏默认隐藏 0 会话且非激活的空单仓（sidebar-model.ts:1320），为单仓对照工作区建 1 个真实会话使其在侧栏可见并可访问；业务背景：修复 TC-41 单仓行定位超时；影响范围：TC-41 步骤 1/5b
  await state.client.createAgent({ // 在单仓对照工作区创建真实会话
    workspaceId: singleWorkspaceId, // 归属单仓对照工作区
    cwd: singleDir, // 单仓目录
    provider: "codex", // 可用本地 provider
    title: singleAgentTitle, // 清晰可定位标题
  }); // 结束单仓会话创建

  // 2) 多仓产生 1 个已提交 Commit 验证历史 Commit 展开详情与只读 Diff
  fs.writeFileSync(path.join(api.worktreePath, "hist-41.ts"), "export const h41 = 'history-diff-verified';\n", "utf8"); // 新建文件
  execSafe("git", ["add", "hist-41.ts"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 暂存
  execSafe("git", ["commit", "-m", "feat(api): tc41 history regression"], { cwd: api.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 提交
  const histCommitSha = gitHeadInfo(api.worktreePath).sha; // 改动原因：记录真实提交 40 位 SHA 供 UI 展开卡片与只读 Diff RPC 核验；业务背景：对齐 CommitRow 真实渲染契约（展示 hash/subject/author）；影响范围：TC-41 步骤 4

  // 3) 校验 MSG-001 归组能力：在多仓下创建带子仓 label 的真实会话
  const subAgentTitle = `[api] TC41 Reg ${state.sessionId.slice(-6)}`; // 简洁子仓会话标题便于侧栏定位
  const subAgent = await state.client.createAgent({ // 创建子仓归组会话
    workspaceId: state.fixtures.workspaceId, // 多仓工作区
    cwd: api.worktreePath, // api 目录
    provider: "codex", // 可用本地 provider
    title: subAgentTitle, // 标题
    labels: { "paseo.multi-repo.repo-alias": "api", "paseo.multi-repo.repo-id": api.repoId, "paseo.multi-repo.role": "service-worker" }, // 归组标签
  }); // 结束创建
  const subAgentId = subAgent.id ?? subAgent.agentId ?? subAgent.agent?.id; // 提取 ID

  // 4) 打开多仓 Changes 面板并验证历史 Commits 卡片可展开查看（完整 SHA）且保持只读（0 个 Hunk 写入口），同时核验真实 commit scope Diff RPC
  await openMultiRepoChangesPanel(page, state.fixtures.title, viewportKey); // 打开多仓 Changes 面板
  const commitsToggle = await waitVisible(page.getByText(/Commits \(/i), 12_000); // 定位 Commits (N) 分组头
  await commitsToggle.click(); // 展开 Commits 列表
  const commitRow = await waitVisible(page.getByText("tc41 history regression", { exact: false }), 10_000); // 改动原因：严格断言历史提交标题可见；业务背景：QA-D05；影响范围：TC-41 步骤 4
  await commitRow.click(); // 点击展开 CommitRow 详情卡片
  await waitVisible(page.getByText(histCommitSha, { exact: false }), 10_000); // 改动原因：对齐 MultiRepoChangesPanel.tsx CommitRow 实际渲染，断言展开后完整 40 位 SHA 可见；业务背景：修复 TC-41 误找不存在的子文件行；影响范围：TC-41 步骤 4
  const commitDiffRes = await state.client.invokePluginRpc("paseo-multi-repo", "multi_repo.get_file_diff", { // 核验历史提交只读 Diff RPC 返回真实改动行
    workspaceId: state.fixtures.workspaceId, // 目标多仓工作区 ID
    repoId: api.repoId, // 目标子仓 ID
    path: "hist-41.ts", // 历史提交文件路径
    scope: "commit", // 历史提交只读作用域
    commitSha: histCommitSha, // 目标提交 SHA
  }); // 结束只读历史 Diff 查询
  assert.ok(JSON.stringify(commitDiffRes).includes("history-diff-verified"), "历史 Commit 只读 Diff RPC 必须返回真实变更内容"); // 断言历史 Diff 内容真实存在
  const commitHunkBtns = await page.locator('[aria-label^="暂存 Hunk"], [aria-label^="取消暂存 Hunk"], [aria-label^="丢弃 Hunk"]').count(); // 核对历史提交视图无 Hunk 写入口
  assert.equal(commitHunkBtns, 0, "历史 Commit 视图必须保持只读（0 个 Hunk 写按钮）"); // 断言只读边界

  // 5) 验证侧栏多仓切换、子仓归组（MSG-001）、单仓对照工作区可访问与 MRW-001 挂载/分支选择 UI 可交互（绝不涉归档）
  if (isNarrow) { // 窄屏临时切至宽屏露出常驻侧栏检查多仓归组/单仓切换与挂载菜单，查完立即还原 390×844
    await page.setViewportSize({ width: 1280, height: 800 }); // 临时展开侧栏
    await page.waitForTimeout(350); // 等待布局稳定
  } // 结束窄屏侧栏准备

  // 5a) 核验侧栏子仓归组与子仓会话归位可见，且可点击子仓行切换聚焦
  const multiWsRow = await waitVisible(page.locator(`[aria-label="多仓工作区 ${state.fixtures.title}"]`), 12_000); // 多仓工作区行可见
  const apiSubRepoGroup = await waitVisible(page.locator('[aria-label="子仓分组 api"]'), 10_000); // 子仓归组容器可见
  assert.ok(await apiSubRepoGroup.isVisible(), "侧栏必须展示子仓分组 api"); // 断言子仓归组可见
  await waitVisible(page.getByText(subAgentTitle, { exact: false }), 10_000); // 断言子仓归组下的真实会话可见
  const apiSubRepoRow = await waitVisible(page.locator('[aria-label^="子仓 api 分支 "]'), 8000); // 定位侧栏 api 子仓切换行
  await apiSubRepoRow.click(); // 验证点击侧栏子仓行可正常切换聚焦
  await page.waitForTimeout(300); // 等待切换稳定

  // 5b) 核验单仓对照工作区在侧栏可见且可正常点击访问（兼容折叠的项目分组头、单主会话卡片「打开会话」与多会话行「打开工作区」）
  const expandSingleGroupBtn = page.locator(`[aria-label="展开项目分组 ${singleDirName}"]`).first(); // 若单仓项目组处于折叠态则先展开
  if (await expandSingleGroupBtn.isVisible().catch(() => false)) { // 检测到项目组折叠头
    await expandSingleGroupBtn.click(); // 展开单仓项目分组
    await page.waitForTimeout(250); // 等待展开渲染
  } // 结束项目组展开
  const singleWsEntry = await waitVisible( // 改动原因：对齐 MultiRepoSidebar.tsx:1286-1292，单主会话单仓行优先以 workspace.title 渲染为「打开会话 ${singleWsTitle}」；业务背景：修复 TC-41 步骤 5b 定位器；影响范围：TC-MRP2001-41
    page.locator(`[aria-label="打开会话 ${singleWsTitle}"], [aria-label="打开工作区 ${singleWsTitle}"]`).or(page.getByText(singleWsTitle, { exact: false })),
    10_000,
  ); // 等待单仓对照工作区入口可见
  await singleWsEntry.click(); // 点击访问单仓对照工作区
  await page.waitForTimeout(400); // 等待切换完成确认无页面崩溃

  // 5c) 从多仓工作区操作菜单打开 MRW-001「挂载兄弟仓」弹窗并核实候选单仓与分支配置可交互（仅取消不修改/不归档）
  await multiWsRow.hover().catch(() => {}); // 触发多仓工作区行尾操作菜单露出
  await page.waitForTimeout(250); // 等待菜单按钮挂载
  const wsMenuBtn = await waitVisible(page.locator(`[aria-label*="${state.fixtures.title}"][aria-label*="操作菜单"]`), 8000); // 定位多仓操作菜单按钮
  await wsMenuBtn.click(); // 展开操作菜单
  await (await waitVisible(page.getByText("挂载兄弟仓", { exact: false }), 6000)).click(); // 点击打开 AttachRepoModal（不触发归档）
  await waitVisible(page.getByText("追加子仓库到工作区", { exact: false }), 8000); // 断言 MRW-001 挂载弹窗打开
  await (await waitVisible(page.locator("#overlay-root").getByText(singleDirName, { exact: false }).first(), 8000)).click(); // 改动原因：限定在 #overlay-root 弹窗子树内点击单仓对照项目，避免命中被遮罩拦截的侧栏背景分组头；业务背景：修复 TC-41 步骤 5c 点击超时；影响范围：TC-MRP2001-41
  await waitVisible(page.getByText("2. 配置子仓别名与分支", { exact: false }), 8000); // 断言分支配置区渲染就绪
  await waitVisible(page.getByText("基准分支 (baseBranch)", { exact: false }), 6000); // 断言基准分支输入框可见
  await (await waitVisible(page.getByText("取消", { exact: true }).last(), 6000)).click(); // 改动原因：取消关闭挂载弹窗（兼容有无 role=dialog 容器）；业务背景：TC-41 步骤 5c 零破坏关闭；影响范围：TC-MRP2001-41
  await page.waitForFunction(() => !document.body?.innerText?.includes("追加子仓库到工作区"), null, { timeout: 6000 }); // 确认挂载弹窗彻底卸载

  if (isNarrow) { // 还原至 390×844 窄屏视口保持终态截图口径一致
    await page.setViewportSize({ width: 390, height: 844 }); // 还原窄屏
    await page.waitForTimeout(350); // 等待布局稳定
  } // 结束窄屏还原

  // 6) 核实 MRW-001 分支枚举 RPC 真实契约（对齐 shared/schema.ts:134-139：localBranches 与 remoteBranches）
  const branchesRes = await state.client.invokePluginRpc("paseo-multi-repo", "multi_repo.list_branches", { repoRoot: singleDir }); // 查询单仓分支列表（对齐 listBranchesRpc）
  assert.ok(Array.isArray(branchesRes?.localBranches) && branchesRes.localBranches.includes("main"), `list_branches 必须返回含 main 的 localBranches，实测: ${JSON.stringify(branchesRes)}`); // 改动原因：修复 QA-D06 按 shared/schema.ts:136 断言 localBranches；业务背景：对齐真实 BranchListSchema 契约；影响范围：TC-MRP2001-41
  assert.ok(Array.isArray(branchesRes?.remoteBranches), `list_branches 必须返回 remoteBranches 数组，实测: ${JSON.stringify(branchesRes)}`); // 改动原因：同步校验 remoteBranches 契约字段（shared/schema.ts:137）；业务背景：QA-D06；影响范围：TC-MRP2001-41
  return {
    singleProjectId: singleProj.projectId,
    singleWorkspaceId,
    subAgentId,
    historyVisible: true,
    historyDiffVerified: true,
    sidebarGroupingAndSwitchVerified: true,
    attachModalBranchUiVerified: true,
    localBranchCount: branchesRes.localBranches.length,
    remoteBranchCount: branchesRes.remoteBranches.length,
  }; // 返回完整 UI 与契约回归证据
} // 结束 runTc41

/**
 * TC-MRP2001-42: 共用 runner 控制面四类生命周期清理专项（正常结束 / daemon 已开 seed 半途故障 / 窄屏 390x844 Chrome 断言失败 / 可捕获异常中断）。
 */
async function runTc42({ artifactsDir }) { // 执行 TC-MRP2001-42 四场景控制面清理验证
  const scenarios = [ // 定义 4 类必测清理场景
    { id: "normal_exit", label: "正常结束清理", viewport: "1280x800" }, // 场景 1：正常完成
    { id: "seed_partial_error", label: "daemon 已开但 seed 半途抛错", viewport: "1280x800" }, // 场景 2：seed 中途失败
    { id: "narrow_chrome_assert_fail", label: "窄屏 390x844 Chrome 断言失败", viewport: "390x844" }, // 场景 3：窄屏断言失败
    { id: "catchable_interrupt", label: "可捕获中断异常清理", viewport: "390x844" }, // 场景 4：模拟中断异常
  ]; // 结束场景定义
  const results = []; // 汇总各场景清理凭证

  for (const sc of scenarios) { // 逐场景跑独立隔离生命周期并核验 100% 清理
    let session = null; // 会话句柄
    let caughtError = null; // 捕获到的预期故障
    let cleanup = null; // 清理凭证
    const scRunId = `tc42-${sc.id}-${Date.now().toString(36)}`; // 场景唯一 ID
    try { // 完整 try/finally 保护
      if (sc.id === "seed_partial_error") { // 场景 2：在 daemon 启动后、seed 半途注入故障
        session = await createIsolatedMrpSession({ runId: scRunId, artifactsDir, injectFailureAt: "seed_partial" }); // 必然在 seed 阶段抛错
      } else { // 其余场景正常启动并打开真实 Chrome
        session = await createIsolatedMrpSession({ runId: scRunId, artifactsDir, skipFixtures: sc.id === "normal_exit" }); // 创建会话
        const br = await openConnectedBrowser({ state: session.state, viewportKey: sc.viewport, profileName: sc.id }); // 打开真实 Chrome（场景 3/4 为 390x844）
        if (sc.id === "narrow_chrome_assert_fail") { // 场景 3：注入真实 Chrome 断言失败
          await openMultiRepoChangesPanel(br.page, session.state.fixtures.title, sc.viewport); // 打开窄屏面板
          assert.equal("actual", "expected_injected_failure", "INJECTED_NARROW_ASSERTION_FAILURE"); // 触发可控断言失败
        } else if (sc.id === "catchable_interrupt") { // 场景 4：触发可捕获中断异常
          throw Object.assign(new Error("INJECTED_SIGINT_INTERRUPT"), { code: "EINTR" }); // 模拟捕获到的中断
        } // 结束故障分支
      } // 结束场景执行
    } catch (err) { // 捕获预期故障并交 finally 强清理
      caughtError = String(err?.message || err); // 记录原始失败（保留原失败判据）
      if (!session && err?.mrpStopAndClean) { // 构造期半途失败通过附带闭包强清理
        session = { state: err.mrpSessionState, stopAndClean: err.mrpStopAndClean }; // 接管清理句柄
      } // 结束构造期句柄接管
    } finally { // 无论成功或失败均执行全量清理
      if (session?.stopAndClean) cleanup = await session.stopAndClean(); // 执行强清理并收集凭证
    } // 结束 try/finally

    const cleanOk = Boolean( // 校验全部硬清理指标
      cleanup &&
      cleanup.daemonPidExited === true && // PID 已退出（ESRCH）
      cleanup.portFreed === true && // 端口重绑成功
      cleanup.tmpHomeRemoved === true && // 临时 HOME 消失
      cleanup.tmpReposRemoved === true && // 临时仓库消失
      cleanup.tmpProfilesRemoved === true && // 临时 Chrome profile 消失
      cleanup.u4PostCleanup?.status === "PASS" && // 真实 ~/.paseo 零污染
      cleanup.forbiddenCleanupCommandsInvoked === false, // 未调用 archive/worktree remove/git clean/reset
    ); // 结束硬指标汇总
    assert.equal(cleanOk, true, `TC-MRP2001-42 场景 ${sc.id} 清理未完全通过: ${JSON.stringify(cleanup)}`); // 断言 100% 清理干净
    if (sc.id !== "normal_exit") { // 故障场景必须保留原失败信息而非被清理吞掉
      assert.ok(caughtError && caughtError.includes("INJECTED_"), `场景 ${sc.id} 必须保留原始注入错误`); // 断言原错误保留
    } // 结束原错校验
    results.push({ scenario: sc.id, viewport: sc.viewport, caughtError, cleanOk, daemonPidExited: cleanup.daemonPidExited, portFreed: cleanup.portFreed, u4Status: cleanup.u4PostCleanup?.status }); // 登记脱敏结果
  } // 结束四场景循环
  return { scenariosVerified: results.length, results }; // 返回四场景清理凭证
} // 结束 runTc42

/** 映射用例 ID 到实现函数。 */
const CASE_HANDLERS = { // 用例分发路由表
  "TC-MRP2001-31": runTc31, // Stage / Unstage
  "TC-MRP2001-32": runTc32, // Hunk & HUNK_STALE
  "TC-MRP2001-33": runTc33, // Discard 二次确认
  "TC-MRP2001-34": runTc34, // Commit & Amend
  "TC-MRP2001-35": runTc35, // Commit&Push & 独立 Push
  "TC-MRP2001-36": runTc36, // Batch Commit & 重试失败仓
  "TC-MRP2001-37": runTc37, // Base 分支切换
  "TC-MRP2001-38": runTc38, // 已阅标记 & 自动回收
  "TC-MRP2001-39": runTc39, // 行级批注 & Fix comments
  "TC-MRP2001-40": runTc40, // 双端同步、冷启动 F0/F1、时序与窄屏热区
  "TC-MRP2001-41": runTc41, // 既有入口回归
  "TC-MRP2001-42": runTc42, // 控制面清理专项
}; // 结束分发映射

/**
 * MRP2-001（`--mrp2001`）独占隔离总控入口。
 * 产物落盘：`<artifactsBaseDir>/<runId>/{report.json, manifest.json, *.png, trace-post-login-*.zip}`。
 * 退出码严格遵守 04-test-plan.md §7：0=全 PASS+清理完；1=任一 FAIL；2=无 FAIL 但存在 BLOCKED。
 */
export async function runMrp2001Runner({ artifactsBaseDir, caseFilters = [], viewportFilters = [] }) { // 导出主入口
  const runId = `mrp2001-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 6)}`; // 生成唯一 runId
  const runArtifactsDir = path.join(artifactsBaseDir, runId); // 独占运行产物目录
  fs.mkdirSync(runArtifactsDir, { recursive: true }); // 创建产物目录

  const selectedCases = caseFilters.length > 0 // 解析待运行用例清单（支持大小写容错）
    ? caseFilters.map((c) => c.toUpperCase()).filter((c) => MRP2001_CASE_IDS.includes(c)) // 过滤合法用例
    : [...MRP2001_CASE_IDS]; // 默认全量 12 条
  const selectedViewports = viewportFilters.length > 0 // 解析待运行视口清单
    ? viewportFilters.filter((v) => Boolean(VIEWPORT_PRESETS[v])) // 校验合法视口
    : ["1280x800", "390x844"]; // 默认双视口

  const report = { // 初始化结构化脱敏报告
    runId, // 运行唯一 ID
    startedAt: new Date().toISOString(), // 开始时间
    mode: "isolated-mrp2001", // 独占隔离模式标识
    environment: collectEnvironmentSummary(), // 资产与环境版本摘要
    qa07Seams: { // 记录 QA-07 前置三接缝实证结论
      seam1_codexProviderBusyAndReceipt: "VERIFIED_AVAILABLE", // 接缝 1 已实证可用
      seam2_passiveWsObserveAndBarrier: "VERIFIED_AVAILABLE", // 接缝 2 已实证可用
      seam3_watcherPushAndInFlightHook: "PARTIAL_BLOCKED_NO_DAEMON_INFLIGHT_HOOK (real push <300ms verified; inFlight barrier covered in unit TC-MRP2001-16)", // 接缝 3 诚实标注
    }, // 结束接缝结论
    selectedCases, // 本轮目标用例
    selectedViewports, // 本轮目标视口
    cases: {}, // 逐用例逐视口执行结果
    artifacts: [], // 脱敏产物清单
    cleanups: [], // 每次独立会话清理凭证
    overallStatus: "RUNNING", // 总状态
  }; // 结束报告初始化

  for (const caseId of selectedCases) { // 按用例独立隔离执行（每用例每视口干净隔离零串扰）
    if (caseId === "TC-MRP2001-42") { // TC-MRP2001-42 自身覆盖多场景与窄屏清理，独立执行一次
      const t0 = performance.now(); // 记录起点
      try { // 执行控制面清理专项
        const detail = await runTc42({ artifactsDir: runArtifactsDir }); // 运行 4 场景验证
        report.cases[caseId] = { status: "PASS", durationMs: Math.round(performance.now() - t0), detail }; // 记 PASS
      } catch (err) { // 捕获失败或阻塞
        report.cases[caseId] = { status: err?.mrpBlocked ? "BLOCKED" : "FAIL", durationMs: Math.round(performance.now() - t0), error: sanitizeEvidenceText(String(err?.message || err)) }; // 记错误
      } // 结束 TC-42
      continue; // 下一用例
    } // 结束 TC-42 特例

    report.cases[caseId] = { status: "NOT_RUN", variants: {} }; // 初始化双视口变体容器
    for (const vpKey of selectedViewports) { // 按视口独立启动隔离 daemon + Chrome + trace，确保零跨用例/跨视口状态残留
      const variantId = `${caseId}@${vpKey}`; // 变体标识
      const t0 = performance.now(); // 记录耗时起点
      let session = null; // 当前变体隔离会话
      let cleanup = null; // 当前变体清理凭证
      const tracePath = path.join(runArtifactsDir, `trace-post-login-${caseId}-${vpKey}.zip`); // 登录后 trace 路径
      const screenshotPath = path.join(runArtifactsDir, `${caseId}-${vpKey}.png`); // 视口终态截图路径
      try { // 全生命周期 try/finally 强清理
        session = await createIsolatedMrpSession({ runId: `${runId}-${caseId.slice(-2)}-${vpKey.split("x")[0]}`, artifactsDir: runArtifactsDir }); // 启动隔离 daemon 与三仓夹具
        const br = await openConnectedBrowser({ state: session.state, viewportKey: vpKey, profileName: `${caseId}-${vpKey}`, tracePath }); // 打开真实 Chrome 并登录后开启 trace
        const detail = await CASE_HANDLERS[caseId]({ // 调度具体用例实现
          state: session.state, // 隔离会话状态
          page: br.page, // 主浏览器页面
          context: br.context, // 主浏览器上下文
          wsObserver: br.wsObserver, // WS 观察与屏障句柄
          consoleErrors: br.consoleErrors, // 脱敏控制台错误
          viewportKey: vpKey, // 当前视口
          artifactsDir: runArtifactsDir, // 产物目录
        }); // 结束用例执行
        await br.page.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {}); // 采集终态视口截图
        report.artifacts.push(path.relative(runArtifactsDir, screenshotPath), path.relative(runArtifactsDir, tracePath)); // 登记脱敏相对路径
        report.cases[caseId].variants[vpKey] = { status: "PASS", durationMs: Math.round(performance.now() - t0), detail, consoleErrorCount: br.consoleErrors.length, pageErrorCount: br.pageErrors.length }; // 记录 PASS
      } catch (err) { // 捕获断言失败或 QA-07 阻塞
        if (session?.state?.browsers?.[0]) { // 尽量补采失败/阻塞瞬间截图便于排查
          const p0 = session.state.browsers[0].pages?.()?.[0]; // 取首个页面
          if (p0) await p0.screenshot({ path: screenshotPath, fullPage: false }).catch(() => {}); // 落盘截图
          report.artifacts.push(path.relative(runArtifactsDir, screenshotPath)); // 登记截图
        } // 结束补采截图
        if (!session && err?.mrpStopAndClean) session = { state: err.mrpSessionState, stopAndClean: err.mrpStopAndClean }; // 接管构造期清理句柄
        report.cases[caseId].variants[vpKey] = { // 记录失败或阻塞详情（脱敏）
          status: err?.mrpBlocked ? "BLOCKED" : "FAIL", // 区分 BLOCKED 与 FAIL
          durationMs: Math.round(performance.now() - t0), // 耗时
          error: sanitizeEvidenceText(String(err?.message || err)), // 脱敏错误摘要
          ...(err?.evidence ? { evidence: err.evidence } : {}), // 保留替代证据（如 TC-40 实测数据）
        }; // 结束变体记录
      } finally { // 必执行全清理并验证资源 100% 释放
        if (session?.stopAndClean) { // 执行隔离会话强清理
          cleanup = await session.stopAndClean(); // 释放浏览器/trace/daemon/端口/临时目录
          for (const savedTrace of cleanup.tracesSaved ?? []) { // 改动原因：无论 PASS/FAIL/BLOCKED 均将已落盘 trace zip 去重登记到 report.artifacts 进而写入 manifest.files；业务背景：修复 QA-D05 失败变体 trace zip 漏列及 report.artifacts 重复项；影响范围：runMrp2001Runner manifest.json/report.json
            const relTrace = path.relative(runArtifactsDir, savedTrace); // 计算脱敏相对路径
            if (!report.artifacts.includes(relTrace)) report.artifacts.push(relTrace); // 去重补录相对路径
          } // 结束 trace 补录
          report.cleanups.push({ variant: variantId, ...cleanup }); // 写入清理记录
          const cleanOk = cleanup.daemonPidExited && cleanup.portFreed && cleanup.tmpHomeRemoved && cleanup.tmpReposRemoved && cleanup.tmpProfilesRemoved && cleanup.u4PostCleanup?.status === "PASS"; // 综合校验清理硬指标
          if (!cleanOk && report.cases[caseId].variants[vpKey]?.status === "PASS") { // 清理未达标不得判 PASS
            report.cases[caseId].variants[vpKey].status = "FAIL"; // 降级判 FAIL
            report.cases[caseId].variants[vpKey].cleanupError = "隔离资源清理未 100% 通过"; // 写明原因
          } // 结束清理门禁
        } // 结束强清理
      } // 结束 finally
    } // 结束视口循环

    const vStatuses = Object.values(report.cases[caseId].variants).map((v) => v.status); // 聚合该用例双视口终态
    report.cases[caseId].status = vStatuses.some((s) => s === "FAIL") // 任一视口 FAIL 则整例 FAIL
      ? "FAIL"
      : vStatuses.some((s) => s === "BLOCKED" || s === "NOT_RUN") // 任一 BLOCKED 则整例 BLOCKED
        ? "BLOCKED"
        : "PASS"; // 全视口 PASS 方判 PASS
  } // 结束用例总循环

  const allCaseStatuses = Object.values(report.cases).map((c) => c.status); // 计算全局总体结论
  report.overallStatus = allCaseStatuses.some((s) => s === "FAIL") // 任一 FAIL -> FAIL (exit 1)
    ? "FAIL"
    : allCaseStatuses.some((s) => s === "BLOCKED" || s === "NOT_RUN") // 无 FAIL 但有 BLOCKED -> BLOCKED (exit 2)
      ? "BLOCKED"
      : "PASS"; // 全 PASS + 清理通过 -> PASS (exit 0)
  report.finishedAt = new Date().toISOString(); // 结束时间戳

  const reportPath = path.join(runArtifactsDir, "report.json"); // report.json 路径
  const manifestPath = path.join(runArtifactsDir, "manifest.json"); // manifest.json 路径
  const manifest = { // 构造独立清理与产物凭证 manifest.json
    runId, // 运行 ID
    overallStatus: report.overallStatus, // 总体结论
    environment: report.environment, // 环境版本摘要
    artifactsDir: runArtifactsDir, // 产物目录绝对路径
    files: [...new Set(["report.json", "manifest.json", ...report.artifacts])].filter((f) => fs.existsSync(path.join(runArtifactsDir, f)) || f === "report.json" || f === "manifest.json"), // 实际落盘文件清单
    allCleanupsPassed: report.cleanups.every((c) => c.daemonPidExited && c.portFreed && c.tmpHomeRemoved && c.tmpReposRemoved && c.tmpProfilesRemoved && c.u4PostCleanup?.status === "PASS"), // 全局清理汇总布尔值
    cleanups: report.cleanups, // 逐会话清理明细
  }; // 结束 manifest 构造

  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8"); // 落盘脱敏 report.json
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8"); // 落盘清理凭证 manifest.json

  console.log(JSON.stringify({ // 输出简洁脱敏汇总到 stdout
    runId, // 运行 ID
    overallStatus: report.overallStatus, // 总结论
    reportPath, // 报告路径
    manifestPath, // 清理凭证路径
    allCleanupsPassed: manifest.allCleanupsPassed, // 清理汇总
    cases: Object.fromEntries(Object.entries(report.cases).map(([k, v]) => [k, v.status])), // 逐用例结论表
  }, null, 2)); // 格式化输出

  if (report.overallStatus === "BLOCKED") return 2; // 严格按约定：阻塞退出 2
  if (report.overallStatus !== "PASS") return 1; // 失败退出 1
  return 0; // 全绿且清理完成退出 0
} // 结束 runMrp2001Runner
