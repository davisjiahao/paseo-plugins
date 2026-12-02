import assert from "node:assert/strict"; // 验证弹窗操作生命周期的实际状态
import test from "node:test"; // 使用插件既有无浏览器测试入口
import { createQuickImportOperations } from "../../client/shell/quick-import-operations"; // 直接调用弹窗采用的控制器
import { createDeferred } from "../providers/fixtures/mock-upstream"; // 以可控门闩模拟迟到的写入回包

test("QI-03 CR6 · 同步阻断第二次提交及提交时重扫", () => { // 同一渲染周期内快速点击不能发出第二个请求
  const operations = createQuickImportOperations(); // 使用与弹窗相同的操作状态
  operations.setOpen(true); // 打开一轮会话
  const apply = operations.begin("apply"); // 第一确认点击获得提交权
  assert.ok(apply); // 确认该点击启动写入
  assert.equal(operations.begin("apply"), undefined); // 同步锁即刻拒绝连击
  assert.equal(operations.begin("preview"), undefined); // 在提交中阻止替换勾选来源
  operations.finish(apply); // 当前写入结束
  assert.ok(operations.begin("preview")); // 后续扫描恢复可用
});

test("QI-03 CR6 · 旧提交回包无法改写新会话或释放新提交锁", async () => { // 覆盖关闭 -> 重开 -> 第二次提交
  const operations = createQuickImportOperations(); // 实际生命周期控制器
  operations.setOpen(true); // 第一轮会话
  const first = operations.begin("apply")!; // 首次提交保持在途
  const response = createDeferred(); // 精确控制旧 RPC 返回时刻
  let summaryUpdated = false; // 模拟组件相同的结果写回条件
  const late = response.promise.then(() => { // 旧请求在新会话中恢复
    if (operations.isCurrent(first)) summaryUpdated = true; // 只有当前操作可改写视图
    operations.finish(first); // 旧 finally 不解锁新请求
  }); // 保存旧请求处理任务
  operations.setOpen(false); // 关闭弹窗
  operations.setOpen(true); // 新弹窗打开
  const second = operations.begin("apply")!; // 新会话可启动提交
  response.resolve(); // 让旧回包在第二次提交期间到达
  await late; // 等待结果与 finally 逻辑执行
  assert.equal(summaryUpdated, false); // 旧回包不影响新会话
  assert.equal(first.signal.aborted, true); // 关闭时使旧操作失效
  assert.equal(operations.isCurrent(second), true); // 新提交操作仍有效
  assert.equal(operations.begin("apply"), undefined); // 旧 finally 未提前解锁
});
