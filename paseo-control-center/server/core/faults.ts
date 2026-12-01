// 改动原因：实现可注入 FaultInjector 故障与屏障测试接缝；业务背景：支持 TC-003..006 确定性注入快照失败、第 K 文件写失败、读回失败、还原/二次回滚失败、终态 journal 失败与 chmod 失败（03 §8.2 / MOCK-PCC-pcc-001）；影响范围：atomic-fs、secrets-vault、snapshot-service、takeover-tx、tests/

export type FaultStage = // 全部受控故障注入阶段标识
  | "snapshot_create" // 拍摄 Takeover Snapshot 失败
  | "restore_pre_image" // 还原前拍摄 preRestoreImage 失败
  | "journal_init" // 初始写入 tx-journal in_progress 失败
  | "journal_terminal" // 写入 tx-journal 终态（含重试）失败
  | "file_write" // 接管阶段写第 K 个目标文件失败
  | "file_unlink" // 删除原不存在文件失败
  | "verify_effective" // 接管后有效配置读回语义校验失败
  | "restore_file" // 还原阶段恢复第 K 个目标文件失败
  | "rollback_restore" // 失败后反向回滚恢复失败
  | "chmod_dir" // 目录 chmod 0700 失败
  | "chmod_file" // 文件 chmod 0600 失败
  | "lock_entered"; // 进入目标互斥锁后的并发同步点

export interface FaultContext { // 每次触发校验点传入的上下文信息
  stage: FaultStage; // 当前所处阶段
  opId?: string; // 关联事务 opId
  targetId?: string; // 关联目标 ID
  filePath?: string; // 关联目标文件路径
  fileIndex?: number; // 多文件场景下的 0-based 序号
  attempt?: number; // 当前尝试序号（如 journal 终态 1=首次、2=重试）
}

export type FaultHook = (ctx: FaultContext) => void | Promise<void>; // 故障/屏障钩子（抛错即注入故障，返回 Promise 可挂起等待）

export interface FaultInjector { // 生产零开销故障注入器接口
  check(ctx: FaultContext): Promise<void>; // 在关键边界触发钩子
}

export class NoopFaultInjector implements FaultInjector { // 生产默认空实现（零副作用零开销）
  async check(_ctx: FaultContext): Promise<void> { // 生产路径直接返回
    return;
  }
}

export interface FaultRule { // 声明式匹配规则（用于 MOCK-PCC-pcc-001）
  stage: FaultStage; // 匹配阶段
  opId?: string; // 可选按 opId 精确匹配
  targetId?: string; // 可选按目标 ID 匹配
  filePath?: string; // 可选按路径后缀或全路径匹配
  fileIndex?: number; // 可选按第 K 个文件匹配
  attempt?: number; // 可选按第 N 次尝试匹配
  maxHits?: number; // 最大命中次数（默认无限，设 1 实现单次失败后恢复）
  onHit: FaultHook; // 命中时执行的回调（抛错或等待 barrier）
}

export class ControllableFaultInjector implements FaultInjector { // 测试用可控故障与屏障注入器
  private readonly rules: Array<FaultRule & { hits: number }> = []; // 注册的匹配规则列表
  readonly events: FaultContext[] = []; // 记录全部经过的阶段事件供断言顺序

  addRule(rule: FaultRule): () => void { // 注册一条故障规则并返回卸载函数
    const entry = { ...rule, hits: 0 }; // 初始化命中计数
    this.rules.push(entry); // 登记规则
    return () => { // 返回精确卸载句柄
      const idx = this.rules.indexOf(entry); // 查找下标
      if (idx >= 0) this.rules.splice(idx, 1); // 移除该规则
    };
  }

  clear(): void { // 清空全部规则与记录
    this.rules.length = 0; // 重置规则表
    this.events.length = 0; // 重置事件轨迹
  }

  async check(ctx: FaultContext): Promise<void> { // 检查并执行所有匹配当前上下文的规则
    this.events.push({ ...ctx }); // 记录检查点到达轨迹
    for (const rule of [...this.rules]) { // 快照遍历避免回调卸载影响迭代
      if (rule.stage !== ctx.stage) continue; // 阶段不匹配跳过
      if (rule.opId !== undefined && rule.opId !== ctx.opId) continue; // opId 不匹配跳过
      if (rule.targetId !== undefined && rule.targetId !== ctx.targetId) continue; // targetId 不匹配跳过
      if (rule.fileIndex !== undefined && rule.fileIndex !== ctx.fileIndex) continue; // 文件下标不匹配跳过
      if (rule.attempt !== undefined && rule.attempt !== ctx.attempt) continue; // 尝试次数不匹配跳过
      if (rule.filePath !== undefined && ctx.filePath !== rule.filePath && !ctx.filePath?.endsWith(rule.filePath)) continue; // 路径不匹配跳过
      if (rule.maxHits !== undefined && rule.hits >= rule.maxHits) continue; // 超过命中上限跳过
      rule.hits += 1; // 累加命中次数
      await rule.onHit(ctx); // 触发故障抛错或异步门闩
    }
  }
}
