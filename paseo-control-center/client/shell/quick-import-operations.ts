type OperationKind = "apply" | "preview"; // 扫描与提交互斥
interface Operation { // 每次请求的会话内唯一身份
  readonly id: number; // 单调序号区分新旧请求
  readonly signal: AbortSignal; // 关闭或替换操作时中止写回
}

export function createQuickImportOperations() { // 用同步状态守卫隔离弹窗会话与在途请求
  let open = false; // 当前弹窗生命周期
  let sequence = 0; // 打开、关闭及发起请求均推进序号
  let active: { kind: OperationKind; controller: AbortController } | undefined; // 同步提交锁不依赖 React 的下一次渲染
  const isCurrent = (operation: Operation) => open && operation.id === sequence && !operation.signal.aborted; // 每次恢复点验证序号和取消信号

  return {
    setOpen(next: boolean) { // 切换会话或清理卸载状态
      if (open === next) return; // 重复状态通知无需取消活跃会话
      open = next; // 同步更新开关
      sequence += 1; // 旧会话在重开时也无法写回
      active?.controller.abort(); // 忽略已发出的旧 RPC 响应对视图的修改
      active = undefined; // 只为新会话释放同步锁
    },
    begin(kind: OperationKind): Operation | undefined { // 在调用 RPC 前立即申请操作权
      if (!open || active?.kind === "apply" || (active && kind === "apply")) return undefined; // 拒绝双提交和扫描期间的提交
      active?.controller.abort(); // 较新扫描可以替代较旧扫描
      const controller = new AbortController(); // 新操作使用独立取消信号
      active = { kind, controller }; // 当前渲染周期内即持有锁
      return { id: ++sequence, signal: controller.signal }; // 发出带唯一身份的句柄
    },
    isCurrent, // 给成功、失败和 finally 共用检查
    finish(operation: Operation) { // 仅当前请求有权释放锁
      if (isCurrent(operation)) active = undefined; // 旧请求不能解锁较新的操作
    },
  };
}
