import assert from "node:assert/strict"; // 改动原因：引入严格断言库校验 TC22 桌面驱动分支行为（R2 P1-08）；业务背景：确保展示/点击/导航硬断言与 BLOCKED 分流可自动回归；影响范围：tests/tc22-desktop-driver.test.ts
import fs from "node:fs"; // 改动原因：在临时目录写入受控桌面驱动夹具模块并清理（R2 P1-08）；业务背景：验证真实动态 import 与模块协议校验；影响范围：tests/tc22-desktop-driver.test.ts
import os from "node:os"; // 改动原因：定位系统临时目录创建隔离夹具（R2 P1-08）；业务背景：不污染工作区文件；影响范围：tests/tc22-desktop-driver.test.ts
import path from "node:path"; // 改动原因：构造符合绝对路径要求的安全驱动文件路径（R2 P1-08）；业务背景：符合 verifyDesktopNotificationsWithDriver 绝对路径硬校验；影响范围：tests/tc22-desktop-driver.test.ts
import test from "node:test"; // 改动原因：接入仓库 node:test 自动化单测框架（R2 P1-08）；业务背景：保证 npm test 自动覆盖 TC22 桌面驱动路径；影响范围：tests/tc22-desktop-driver.test.ts
import { pathToFileURL } from "node:url"; // 改动原因：通过 file URL 动态导入 ESM 夹具模块 mrs001-cases.mjs（R2 P1-08）；业务背景：绕开 tsconfig 无 allowJs 限制并贴近真实 ESM 运行时；影响范围：tests/tc22-desktop-driver.test.ts

// 改动原因：声明 verifyDesktopNotificationsWithDriver 的 TypeScript 参数与返回约束（R2 P1-08）；业务背景：保持 strict 类型检查通过；影响范围：tests/tc22-desktop-driver.test.ts
type VerifyFn = (args: {
  desktopConnected: boolean; // 是否检测到真实桌面进程接入
  driverPath: string; // 桌面通知驱动模块绝对路径
  client: unknown; // DaemonClient 桩或实例
  page: unknown; // Playwright Page 桩或实例
  manifest: unknown; // 运行清单桩或实例
  workspaceId: string; // 期望点击后跳转的多仓工作区 ID
  notifications: Array<{ notificationId?: string; dataAction?: string }>; // 捕获到的通知帧列表
  block: (message: string) => never; // 阻塞回调
}) => Promise<Record<string, unknown> | null>; // 返回完整取证对象

/**
 * 改动原因：动态加载 tests/e2e/mrs001-cases.mjs 导出的真实 verifyDesktopNotificationsWithDriver 实现（R2 P1-08）；
 * 业务背景：直接测真实 E2E 辅助函数而非复制逻辑，确保单测与运行态完全同源；
 * 影响范围：tests/tc22-desktop-driver.test.ts。
 */
async function loadVerifyHelper(): Promise<VerifyFn> { // 加载真实辅助函数
  const casesUrl = pathToFileURL(path.resolve("tests/e2e/mrs001-cases.mjs")).href; // 解析当前包内 mrs001-cases.mjs 绝对 URL
  const mod = (await import(casesUrl)) as { verifyDesktopNotificationsWithDriver?: VerifyFn }; // 动态导入 ESM 模块
  assert.equal(typeof mod.verifyDesktopNotificationsWithDriver, "function", "mrs001-cases.mjs 必须导出 verifyDesktopNotificationsWithDriver"); // 确认导出存在
  return mod.verifyDesktopNotificationsWithDriver!; // 返回真实导出函数
} // 结束辅助函数加载

/**
 * 改动原因：构造与 mrs001-cases.mjs 一致的阻塞标记抛错辅助函数（R2 P1-08）；
 * 业务背景：区分环境能力缺失（blocked: true -> BLOCKED）与真实断言失败（AssertionError -> FAIL）；
 * 影响范围：tests/tc22-desktop-driver.test.ts。
 */
function makeBlockRecorder() { // 创建可追踪调用次数的 block 回调
  const reasons: string[] = []; // 记录所有触发的阻塞原因
  const block = (message: string): never => { // 与 E2E runner 一致抛出带 blocked 标记的异常
    reasons.push(message); // 记入调用日志
    throw Object.assign(new Error(message), { blocked: true }); // 抛出阻塞异常
  }; // 结束回调定义
  return { reasons, block }; // 返回记录数组与回调函数
} // 结束 makeBlockRecorder

test("MRS-001 R2 P1-08: TC22 verifyDesktopNotificationsWithDriver 完整覆盖 BLOCKED / FAIL / PASS 五条路径", async () => { // 覆盖 (a)-(e) 全部 5 条路径
  const verifyDesktopNotificationsWithDriver = await loadVerifyHelper(); // 加载真实被测辅助函数
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mrs001-tc22-driver-")); // 创建隔离临时驱动夹具目录
  const fakeWorkspaceId = "wks_tc22_target_01"; // 定义预期导航目标工作区 ID
  const sampleNotifications = [ // 构造带 notificationId 的两条 attach/detach 通知帧样本
    { notificationId: "notif-attach-01", dataAction: "attach" }, // 挂载通知样本
    { notificationId: "notif-detach-02", dataAction: "detach" }, // 移除通知样本
  ]; // 结束样本构造

  try { // 确保测试结束回收临时夹具目录
    // (a) desktopConnected=false -> 触发 block（BLOCKED），绝不加载或调用驱动
    { // 隔离作用域 (a)
      const { reasons, block } = makeBlockRecorder(); // 创建独立阻塞记录器
      await assert.rejects( // 断言触发带 blocked 标记的异常
        () => verifyDesktopNotificationsWithDriver({ // 调用被测函数
          desktopConnected: false, // 模拟无桌面进程接入
          driverPath: "/nonexistent/should-not-import.mjs", // 若误导入将直接报错而非 BLOCKED
          client: {}, // 占位 client
          page: {}, // 占位 page
          manifest: {}, // 占位 manifest
          workspaceId: fakeWorkspaceId, // 目标工作区 ID
          notifications: sampleNotifications, // 通知帧样本
          block, // 注入阻塞回调
        }), // 结束调用
        (err: Error & { blocked?: boolean }) => err.blocked === true, // 校验确为 BLOCKED
      ); // 结束断言
      assert.equal(reasons.length, 1, "desktopConnected=false 时应触发 1 次 block"); // 校验仅触发一次阻塞
    } // 结束分支 (a)

    // (b) desktopConnected=true 且无驱动变量 -> 触发 block（BLOCKED）
    { // 隔离作用域 (b)
      const { reasons, block } = makeBlockRecorder(); // 创建独立阻塞记录器
      await assert.rejects( // 断言空白驱动路径触发 BLOCKED
        () => verifyDesktopNotificationsWithDriver({ // 调用被测函数
          desktopConnected: true, // 模拟桌面已连接
          driverPath: "   ", // 模拟未配置驱动环境变量或空白串
          client: {}, // 占位 client
          page: {}, // 占位 page
          manifest: {}, // 占位 manifest
          workspaceId: fakeWorkspaceId, // 目标工作区 ID
          notifications: sampleNotifications, // 通知帧样本
          block, // 注入阻塞回调
        }), // 结束调用
        (err: Error & { blocked?: boolean }) => err.blocked === true, // 校验确为 BLOCKED
      ); // 结束断言
      assert.equal(reasons.length, 1, "缺失驱动配置时应触发 1 次 block"); // 校验阻塞计数
    } // 结束分支 (b)

    // (c) 驱动 probe() 返回 false -> 触发 block（BLOCKED），且严禁继续调用 verifyNotifications
    { // 隔离作用域 (c)
      const probeFalseDriver = path.join(tempDir, "driver-probe-false.mjs"); // 定义临时驱动路径
      fs.writeFileSync( // 写入 probe 返回 false 的隔离驱动模块
        probeFalseDriver, // 文件路径
        [ // 模块源码行
          "export default {", // 默认导出驱动对象
          "  async probe() { return false; },", // 探针返回未就绪
          "  async verifyNotifications() { throw new Error('probe=false 时严禁调用 verifyNotifications'); },", // 防守哨兵
          "};", // 结束导出
        ].join("\n"), // 拼接模块文本
      ); // 完成驱动写入
      const { reasons, block } = makeBlockRecorder(); // 创建独立阻塞记录器
      await assert.rejects( // 断言 probe=false 触发 BLOCKED
        () => verifyDesktopNotificationsWithDriver({ // 调用被测函数
          desktopConnected: true, // 桌面已连接
          driverPath: probeFalseDriver, // 传入临时驱动绝对路径
          client: {}, // 占位 client
          page: {}, // 占位 page
          manifest: {}, // 占位 manifest
          workspaceId: fakeWorkspaceId, // 目标工作区 ID
          notifications: sampleNotifications, // 通知帧样本
          block, // 注入阻塞回调
        }), // 结束调用
        (err: Error & { blocked?: boolean }) => err.blocked === true && err.message.includes("未就绪"), // 校验确为驱动未就绪阻塞
      ); // 结束断言
      assert.equal(reasons.length, 1, "驱动 probe() 返回 false 时应触发 1 次 block"); // 校验阻塞计数
    } // 结束分支 (c)

    // (d) 驱动 verifyNotifications() 返回错误 navigatedWorkspaceId 或 displayed=false / clicked=false -> 抛出断言失败（FAIL，blocked!==true）
    const failPayloads = [ // 构造 3 类典型桌面核验违规载荷
      { // 违规 1：点击后导航到错误工作区
        name: "wrong-workspace", // 场景名
        records: [ // 驱动返回记录
          { action: "attach", notificationId: "notif-attach-01", displayed: true, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // attach 正常
          { action: "detach", notificationId: "notif-detach-02", displayed: true, clicked: true, navigatedWorkspaceId: "wks_wrong_999" }, // detach 导航错工作区
        ], // 结束记录
      }, // 结束违规 1
      { // 违规 2：通知未实际展示
        name: "not-displayed", // 场景名
        records: [ // 驱动返回记录
          { action: "attach", notificationId: "notif-attach-01", displayed: false, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // attach 通知未实际展示（displayed 为 false 反例）
          { action: "detach", notificationId: "notif-detach-02", displayed: true, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // detach 正常
        ], // 结束记录
      }, // 结束违规 2
      { // 违规 3：通知未实际点击
        name: "not-clicked", // 场景名
        records: [ // 驱动返回记录
          { action: "attach", notificationId: "notif-attach-01", displayed: true, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // attach 正常
          { action: "detach", notificationId: "notif-detach-02", displayed: true, clicked: false, navigatedWorkspaceId: fakeWorkspaceId }, // detach 通知未实际点击（clicked 为 false 反例）
        ], // 结束记录
      }, // 结束违规 3
    ]; // 结束违规列表
    for (const scenario of failPayloads) { // 逐一验证违规载荷必须抛 AssertionError（FAIL）
      const failDriver = path.join(tempDir, `driver-fail-${scenario.name}.mjs`); // 定义违规驱动路径
      fs.writeFileSync( // 写入返回指定违规记录的隔离驱动
        failDriver, // 文件路径
        [ // 模块源码行
          "export default {", // 默认导出驱动对象
          "  async probe() { return true; },", // 探针就绪
          `  async verifyNotifications() { return { records: ${JSON.stringify(scenario.records)} }; },`, // 返回预设违规记录
          "};", // 结束导出
        ].join("\n"), // 拼接模块文本
      ); // 完成驱动写入
      const { reasons, block } = makeBlockRecorder(); // 创建独立阻塞记录器
      await assert.rejects( // 断言抛出 AssertionError 且绝不伪装为 BLOCKED
        () => verifyDesktopNotificationsWithDriver({ // 调用被测函数
          desktopConnected: true, // 桌面已连接
          driverPath: failDriver, // 传入隔离驱动路径
          client: {}, // 占位 client
          page: {}, // 占位 page
          manifest: {}, // 占位 manifest
          workspaceId: fakeWorkspaceId, // 目标工作区 ID
          notifications: sampleNotifications, // 通知帧样本
          block, // 注入阻塞回调
        }), // 结束调用
        (err: Error & { blocked?: boolean }) => err instanceof assert.AssertionError && (err as Error & { blocked?: boolean }).blocked !== true, // 改动原因：兼容 TS 类型收窄后核验非阻塞态（R2 P1-08）；业务背景：确保违规载荷走 AssertionError FAIL 而非 BLOCKED；影响范围：tests/tc22-desktop-driver.test.ts
      ); // 结束断言
      assert.equal(reasons.length, 0, `核验不符（${scenario.name}）绝不能走 block 降级，必须 FAIL`); // 校验未调用 block
    } // 结束分支 (d)

    // (e) 驱动 probe() 返回 true 且 verifyNotifications() 对 attach/detach 均返回全真与正确导航 -> PASS 并返回完整取证对象
    { // 隔离作用域 (e)
      const passDriver = path.join(tempDir, "driver-pass.mjs"); // 定义通过驱动路径
      const invocationLog = path.join(tempDir, "driver-pass-invocation.json"); // 记录驱动收到的真实参数供断言
      fs.writeFileSync( // 写入正常闭环的隔离桌面驱动
        passDriver, // 文件路径
        [ // 模块源码行
          'import fs from "node:fs";', // 引入 fs 记录真实调用参数
          "export default {", // 默认导出驱动对象
          "  async probe(ctx) {", // 实现就绪探针
          "    return Boolean(ctx?.workspaceId);", // 校验收到目标工作区 ID 并返回 true
          "  },", // 结束 probe
          "  async verifyNotifications(ctx) {", // 实现展示/点击/导航核验
          `    fs.writeFileSync(${JSON.stringify(invocationLog)}, JSON.stringify({ workspaceId: ctx.workspaceId, expectedActions: ctx.expectedActions, notifCount: ctx.notifications?.length ?? 0 }));`, // 落盘入参证明真实实调
          "    return {", // 返回完整核验记录
          "      records: [", // 两条动作核验结果
          "        { action: 'attach', notificationId: 'notif-attach-01', displayed: true, clicked: true, navigatedWorkspaceId: ctx.workspaceId },", // attach 展示+点击+正确导航
          "        { action: 'detach', notificationId: 'notif-detach-02', displayed: true, clicked: true, navigatedWorkspaceId: ctx.workspaceId },", // detach 展示+点击+正确导航
          "      ],", // 结束 records
          "    };", // 结束返回
          "  },", // 结束 verifyNotifications
          "};", // 结束导出
        ].join("\n"), // 拼接模块文本
      ); // 完成驱动写入
      const { reasons, block } = makeBlockRecorder(); // 创建独立阻塞记录器
      const evidenceObj = await verifyDesktopNotificationsWithDriver({ // 调用被测函数执行闭环核验
        desktopConnected: true, // 桌面已连接
        driverPath: passDriver, // 传入隔离通过驱动绝对路径
        client: { id: "mock-client" }, // 传入 client
        page: { id: "mock-page" }, // 传入 page
        manifest: { runId: "tc22-unit" }, // 传入 manifest
        workspaceId: fakeWorkspaceId, // 目标工作区 ID
        notifications: sampleNotifications, // 带 notificationId 的通知样本
        block, // 注入阻塞回调
      }); // 结束调用
      assert.equal(reasons.length, 0, "全真闭环路径不应触发 block"); // 断言未阻塞
      assert.ok(evidenceObj && typeof evidenceObj === "object", "PASS 时必须返回完整取证对象"); // 断言返回对象
      assert.equal(evidenceObj.ready, true, "取证对象必须记录 ready=true"); // 断言就绪标志
      assert.equal(evidenceObj.workspaceId, fakeWorkspaceId, "取证对象必须记录目标 workspaceId"); // 断言目标工作区
      assert.equal(evidenceObj.driverPath, passDriver, "取证对象必须记录驱动绝对路径"); // 断言驱动路径
      assert.deepEqual(evidenceObj.expectedNotificationIds, ["notif-attach-01", "notif-detach-02"], "取证对象必须保留 notificationId 列表"); // 断言通知 ID 列表
      assert.equal((evidenceObj.records as unknown[]).length, 2, "取证对象必须包含两条驱动核验记录"); // 断言记录条数
      const logged = JSON.parse(fs.readFileSync(invocationLog, "utf8")) as { workspaceId: string; expectedActions: string[]; notifCount: number }; // 读回驱动实际收到的调用参数
      assert.equal(logged.workspaceId, fakeWorkspaceId, "驱动必须实际收到目标 workspaceId"); // 断言实调入参
      assert.deepEqual(logged.expectedActions, ["attach", "detach"], "驱动必须收到 attach/detach 预期动作列表"); // 断言动作列表
      assert.equal(logged.notifCount, 2, "驱动必须收到两条通知帧"); // 断言通知数量
    } // 结束分支 (e)
  } finally { // 统一清理临时驱动夹具目录
    fs.rmSync(tempDir, { recursive: true, force: true }); // 删除临时目录
  } // 结束 finally
}); // 结束 TC22 桌面驱动五分支单测

/**
 * 改动原因：补充 TC22 捕获通知 ID 与动作同记录强绑定 3 个反例测试（R3 P1-08）；
 * 业务背景：直接复现 T5-B4 审查发现的“无关 ID 顶替 + actual-detach 错跳/unknown 动作”与“省略/错配 ID”误报漏洞，确保一律抛 AssertionError（FAIL）；
 * 影响范围：tests/tc22-desktop-driver.test.ts。
 */
test("MRS-001 R3 P1-08: TC22 按捕获通知 ID 与动作同记录强绑定反例均必须 FAIL", async () => { // 覆盖 T5-B4 三类强绑定反例
  const verifyDesktopNotificationsWithDriver = await loadVerifyHelper(); // 加载真实被测辅助函数
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mrs001-tc22-r3-neg-")); // 创建隔离临时驱动夹具目录
  const fakeWorkspaceId = "wks_tc22_r3_target"; // 定义预期导航目标工作区 ID
  const capturedNotifications = [ // 构造带实际捕获 ID 的 attach/detach 通知样本
    { notificationId: "actual-attach", dataAction: "attach" }, // 真实捕获到的挂载通知 ID
    { notificationId: "actual-detach", dataAction: "detach" }, // 真实捕获到的移除通知 ID
  ]; // 结束捕获通知样本构造

  try { // 确保测试结束回收临时夹具目录
    const negativeCases = [ // 定义 3 个精确复现 T5-B4 探针的反例场景
      { // 反例 1：无关 unrelated-detach 顶替动作、actual-detach 动作伪装 unknown 且跳错目标
        name: "t5-b4-unrelated-substitute-and-wrong-target", // 场景标识
        records: [ // 驱动返回记录
          { notificationId: "actual-attach", action: "attach", displayed: true, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // 正确的 actual-attach 记录
          { notificationId: "unrelated-detach", action: "detach", displayed: true, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // 目标正确的无关 unrelated-detach 记录（严禁顶替 actual-detach）
          { notificationId: "actual-detach", action: "unknown", displayed: true, clicked: true, navigatedWorkspaceId: "wks_wrong_t5b4" }, // actual-detach 实为 unknown 动作且跳转错目标
        ], // 结束记录数组
      }, // 结束反例 1
      { // 反例 2：捕获帧带不同 notificationId，驱动返回两条记录省略 notificationId
        name: "omitted-notification-ids", // 场景标识
        records: [ // 驱动返回记录
          { action: "attach", displayed: true, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // 省略 notificationId 的 attach 记录
          { action: "detach", displayed: true, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // 省略 notificationId 的 detach 记录
        ], // 结束记录数组
      }, // 结束反例 2
      { // 反例 3：驱动返回的 detach 记录 notificationId 错配（非捕获到的 actual-detach）
        name: "mismatched-detach-notification-id", // 场景标识
        records: [ // 驱动返回记录
          { notificationId: "actual-attach", action: "attach", displayed: true, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // 正确的 actual-attach 记录
          { notificationId: "wrong-detach-999", action: "detach", displayed: true, clicked: true, navigatedWorkspaceId: fakeWorkspaceId }, // notificationId 错配的 detach 记录
        ], // 结束记录数组
      }, // 结束反例 3
    ]; // 结束 3 个反例场景定义

    for (const scenario of negativeCases) { // 逐一执行反例并断言必须抛 AssertionError（绝不走 BLOCKED）
      const driverFile = path.join(tempDir, `driver-r3-${scenario.name}.mjs`); // 定义反例驱动文件路径
      fs.writeFileSync( // 写入当前反例的隔离驱动模块
        driverFile, // 模块路径
        [ // 模块源码行
          "export default {", // 默认导出驱动对象
          "  async probe() { return true; },", // 探针就绪
          `  async verifyNotifications() { return { records: ${JSON.stringify(scenario.records)} }; },`, // 返回当前反例驱动记录
          "};", // 结束导出
        ].join("\n"), // 拼接模块源码
      ); // 完成驱动写入
      const { reasons, block } = makeBlockRecorder(); // 创建独立阻塞记录器
      await assert.rejects( // 断言同记录强绑定核验必须抛 AssertionError 失败
        () => verifyDesktopNotificationsWithDriver({ // 调用真实被测辅助函数
          desktopConnected: true, // 桌面已连接
          driverPath: driverFile, // 传入反例驱动绝对路径
          client: {}, // 占位 client
          page: {}, // 占位 page
          manifest: {}, // 占位 manifest
          workspaceId: fakeWorkspaceId, // 目标工作区 ID
          notifications: capturedNotifications, // 传入带 actual-attach/actual-detach 的捕获帧
          block, // 注入阻塞回调
        }), // 结束被测调用
        (err: Error & { blocked?: boolean }) => err instanceof assert.AssertionError && (err as Error & { blocked?: boolean }).blocked !== true, // 改动原因：兼容 TS 类型收窄后校验非阻塞态（R3 P1-08）；业务背景：确保强绑定反例抛 AssertionError FAIL 而非 BLOCKED；影响范围：tests/tc22-desktop-driver.test.ts
      ); // 结束失败断言
      assert.equal(reasons.length, 0, `反例 ${scenario.name} 不得触发 block 降级，必须 FAIL`); // 校验未触发 block
    } // 结束反例循环
  } finally { // 统一清理临时夹具目录
    fs.rmSync(tempDir, { recursive: true, force: true }); // 递归删除临时目录
  } // 结束 finally
}); // 结束 R3 同记录强绑定反例测试
