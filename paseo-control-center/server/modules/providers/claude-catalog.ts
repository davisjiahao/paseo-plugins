import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { PaseoApi } from "@getpaseo/client";
import { buildCatalogMappingIndex, readJsonObjectSafe } from "../../core/adapters/types";
import { sha256Buffer, writeFileAtomic } from "../../core/atomic-fs";
import type { ModuleContext } from "../../core/module-context";

type ClaudeConfig = Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"]["providers"][string];
type Model = NonNullable<ClaudeConfig["additionalModels"]>[number];

const MAX_ATTEMPTS = 4;
const OWNER = "paseo-control-center/claude/v1";

// 仅识别 Paseo 派发前明确拒绝的 set_daemon_config_request 错误；普通 Error 或其他错误码一律视为结果未知。
function isAccessDeniedConfigError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== "DaemonRpcError") return false;
  const rpc = error as Error & { requestId?: unknown; requestType?: unknown; code?: unknown };
  return (
    typeof rpc.requestId === "string" &&
    rpc.requestId.length > 0 &&
    rpc.requestType === "set_daemon_config_request" &&
    rpc.code === "access_denied"
  );
}

function fingerprint({ metadata, ...row }: Model): string {
  return sha256Buffer(JSON.stringify(row));
}

type Catalog = NonNullable<Awaited<ReturnType<NonNullable<ModuleContext["getClaudeCatalog"]>>>>;

function catalogRows(ctx: ModuleContext, catalog: Catalog): Model[] {
  const { models } = buildCatalogMappingIndex({ getProvidersCatalog: () => catalog });
  return models.flatMap(({ id, name, modelMetadata: meta }) => {
    const route = catalog.routeFor(id);
    if (!route) return [];
    const group = route === "group";
    if (id !== id.trim() || ctx.redactor.redactString(id) !== id || /:\/\//.test(id)) return [];
    const caps = meta?.capabilities;
    const context = meta?.contextWindow ?? meta?.maxInputTokens;
    const description = [
      "PCC", group ? "路由组" : "模型", id, context && `上下文 ${context}`,
      caps?.imageInput && "图像", caps?.toolCalling && "工具", caps?.reasoning && "推理",
    ].filter(Boolean).join(" · ");
    const efforts = caps?.reasoning === false ? [] : caps?.reasoningEfforts;
    const thinkingOptions = efforts?.filter(level => ["low", "medium", "high", "xhigh", "max"].includes(level))
      .map(level => ({ id: level, label: level }));
    const label = group ? name : meta?.displayName || name;
    const row = {
      id, label: /:\/\//.test(label) ? id : ctx.redactor.redactString(label), description,
      ...(thinkingOptions && { thinkingOptions }),
    };
    return [{ ...row, metadata: { owner: OWNER, digest: fingerprint(row) } }];
  });
}

// 仅读取 Claude 的开关和扩展行，畸形响应不能作为空配置发起覆盖写。
const configView = z.object({
  providers: z.object({
    claude: z.object({
      enabled: z.boolean().optional(),
      additionalModels: z.array(z.looseObject({
        id: z.string().min(1), label: z.string().min(1),
        description: z.string().optional(), isDefault: z.boolean().optional(),
      })).optional(),
    }).optional(),
  }),
});

function view(config: unknown) {
  const { claude } = configView.parse(config).providers;
  return { enabled: claude?.enabled !== false, rows: claude?.additionalModels ?? [] };
}

export class ClaudeCatalogSync {
  private needsRefresh = false;
  private writing?: Promise<void>;
  private active?: { api: PaseoApi; watcher: ReturnType<PaseoApi["observeEvents"]> };
  private enabled?: boolean;
  private revision = 0;
  private observe?: (rows: Model[]) => void;
  private closing = false;
  private wake?: ReturnType<typeof setTimeout>;
  private recheckAt?: number;
  private discovering?: AbortSignal;
  private stopReady?: () => void;
  private readyApi?: PaseoApi;
  private retried = false;
  private displaced?: { written: Model[]; rows: Model[] };
  private owned = new Set<string>();
  private uncertain = new Set<string>();
  private latestRows?: Model[];
  private prunePending = false;

  constructor(private readonly ctx: ModuleContext, private readonly schedule: () => void) {}

  private isManaged(row: Model, owned = this.owned): boolean {
    const digest = fingerprint(row);
    return row.metadata === undefined ? owned.has(digest) : isDeepStrictEqual(row.metadata, { owner: OWNER, digest });
  }

  private clearReady() {
    this.stopReady?.();
    this.stopReady = undefined;
    this.readyApi = undefined;
  }

  private queueLedgerPrune(rows: Model[]) {
    this.latestRows = rows;
    if (this.closing || this.observe || !this.ctx.getClaudeCatalog) return;
    // 空闲时仅在已有确认指纹失配时落盘；若有在途写则排队在其后复核，避免漏撤刚确认的行。
    const lostOwned = [...this.owned].some(hash => !rows.some(row => fingerprint(row) === hash && this.isManaged(row)));
    if (!this.writing && !lostOwned) return;
    if (this.prunePending) return;
    this.prunePending = true;
    const file = path.join(this.ctx.paths.controlCenterDir(), "claude-catalog.json");
    const prev = this.writing;
    const task = (async () => {
      if (prev) await Promise.allSettled([prev]);
      this.prunePending = false;
      if (this.closing || this.observe || !this.latestRows) return;
      const retained = new Set(this.latestRows.filter(row => this.isManaged(row)).map(fingerprint));
      if (isDeepStrictEqual(this.owned, retained)) return;
      await writeFileAtomic(file, JSON.stringify({ hashes: [...retained], pending: [...this.uncertain] }), this.ctx.fsOptions);
      this.owned = retained;
    })().catch(() => {
      this.prunePending = false;
      this.reportFailure();
    }).finally(() => {
      if (this.writing === task) this.writing = undefined;
    });
    this.writing = task;
  }

  private watch(api: PaseoApi) {
    if (this.active?.api === api) return this.active.watcher;
    if (this.closing) throw new Error("Claude catalog disconnected");
    if (this.active) void this.active.watcher.release().catch(() => this.reportFailure());
    const watcher = api.observeEvents(["status.daemon_config_changed"]);
    this.active = { api, watcher };
    watcher.subscribe({
      snapshot: () => {
        if (this.enabled !== undefined) this.schedule(); // 重连后从实时目录校准
      },
      update: message => {
        if (this.active?.watcher !== watcher) return;
        if (message.type !== "status" || message.payload.status !== "daemon_config_changed") return;
        this.revision++;
        const { rows, enabled } = view(message.payload.config);
        // 回执结束后的任意变更均说明宿主已越过先前写入，不再用旧补偿基准回滚用户后续操作。
        if (this.observe) this.observe(rows);
        else this.displaced = undefined;
        this.queueLedgerPrune(rows);
        const toggled = this.enabled !== undefined && this.enabled !== enabled;
        this.enabled = enabled;
        if (toggled) this.schedule();
      },
      error: () => {
        if (this.active?.watcher === watcher) this.active = undefined;
        this.reportFailure();
      },
    });
    return watcher;
  }

  // 一个定时器兼顾最近冷却截止点和一次补读，避免按账号轮询或快照持续失败时忙重试。
  private armWake(retry = false) {
    clearTimeout(this.wake);
    const delay = Math.min((this.recheckAt ?? Infinity) - this.ctx.clock.now(), retry ? 500 : Infinity);
    if (!this.closing && Number.isFinite(delay)) {
      this.wake = setTimeout(this.schedule, Math.min(2_147_483_647, Math.max(1, delay)));
      this.wake.unref();
    }
  }

  reportFailure() {
    this.ctx.emitEvent("target_changed", "Claude 模型目录未同步，请检查 Paseo 连接及配置，当前列表可能已过期");
  }

  async dispose() {
    this.closing = true;
    clearTimeout(this.wake);
    this.clearReady();
    const active = this.active;
    if (!active) return;
    try {
      await this.run(active.api, new AbortController().signal, 1500);
    } catch {
      // 宿主可能先释放 SDK 订阅，不能在无法观察并发写时盲目清空数组。
      this.reportFailure();
    } finally {
      await active.watcher.release();
    }
  }

  async run(api: PaseoApi, parent: AbortSignal, timeoutMs: number): Promise<void> {
    if (parent.aborted) return;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    parent.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, timeoutMs);
    timer.unref?.();
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error("Claude catalog cancelled")), { once: true });
    });
    try {
      await Promise.race([this.reconcile(api, controller.signal, timeoutMs), aborted]);
    } catch (error) {
      if (this.discovering === controller.signal && !parent.aborted && !this.closing) {
        // waitForReady 超时或返回异常时，订阅就绪事件。仅补读一次覆盖订阅建立期间的漏报。
        if (!this.retried) this.armWake(true);
        this.retried = true;
        if (this.readyApi !== api || !this.stopReady) {
          this.clearReady();
          if (api.providers.subscribe) {
            this.readyApi = api;
            this.stopReady = api.providers.subscribe(update => {
              if (update.entries.some(e => e.provider === "claude" && e.status === "ready")) this.schedule();
            });
          }
        }
      }
      throw error;
    } finally {
      if (this.discovering === controller.signal) this.discovering = undefined;
      clearTimeout(timer);
      parent.removeEventListener("abort", cancel);
    }
  }

  private async reconcile(api: PaseoApi, signal: AbortSignal, timeoutMs: number): Promise<void> {
    const check = () => {
      if (signal.aborted) throw new Error("Claude catalog cancelled");
    };
    const { ctx } = this;
    // SDK 不支持取消已发出的写请求。即使超时，也必须等该请求和所有权落盘完成再读改写。
    // 旧请求的成败由发起轮处理。补跑只等待写锁释放，不能把旧拒绝当成本轮结果。
    while (this.writing) {
      await Promise.allSettled([this.writing]);
      check();
    }
    check();
    if (!ctx.getClaudeCatalog) return;
    const catalog = this.closing ? null : await ctx.getClaudeCatalog();
    check();
    if (this.readyApi && this.readyApi !== api) {
      this.clearReady();
      this.retried = false;
    }
    this.recheckAt = catalog?.recheckAt;
    this.armWake();
    const models = catalog ? catalogRows(ctx, catalog) : [];
    // 内存用标记和内容摘要。Paseo 0.22.4 重载会剥离 metadata，此时只认本机成功写过的完整行指纹。
    const file = path.join(ctx.paths.controlCenterDir(), "claude-catalog.json");
    const ledger = await readJsonObjectSafe(file);
    const { hashes, pending } = z.object({
      hashes: z.array(z.string()), pending: z.array(z.string()).default([]),
    }).parse(ledger.kind === "missing" ? { hashes: [] } : ledger.kind === "ok" && ledger.data);
    this.owned = new Set(hashes);
    this.uncertain = new Set(pending);
    const persist = (confirmed: Set<string>, unconfirmed: Set<string>) =>
      writeFileAtomic(file, JSON.stringify({ hashes: [...confirmed], pending: [...unconfirmed] }), ctx.fsOptions);
    // 即使不必 patch，消失、改名或显式转交其他插件的行也要撤销旧凭据。
    const reconcileLedger = async (rows: Model[]) => {
      check();
      while (this.writing) {
        await Promise.allSettled([this.writing]);
        check();
      }
      const retained = new Set(rows.filter(row => this.isManaged(row)).map(fingerprint));
      const conflicts = new Set(rows.filter(row => row.metadata === undefined)
        .map(fingerprint).filter(hash => this.uncertain.has(hash) && !retained.has(hash)));
      if (isDeepStrictEqual(this.owned, retained) && isDeepStrictEqual(this.uncertain, conflicts)) return;
      const write = persist(retained, conflicts).then(() => {
        this.owned = retained;
        this.uncertain = conflicts;
      }).finally(() => {
        if (this.writing === write) this.writing = undefined;
      });
      this.writing = write;
      await write;
      check();
    };
    // 首次读配置前订阅必须已生效，整个读改写期间都必须保持同一个有效订阅。
    check();
    const watcher = this.watch(api);
    await watcher.ready;
    const subscriptionId = watcher.subscriptionId;
    const checkSubscription = () => {
      check();
      if (!subscriptionId || this.active?.watcher !== watcher || watcher.subscriptionId !== subscriptionId) {
        throw new Error("Claude catalog disconnected");
      }
    };
    const read = async () => {
      // 读取在途若出现宿主变更，丢掉可能过期的响应。连续冲突停止写入。
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        checkSubscription();
        const revision = this.revision;
        const current = view((await api.config.get()).config);
        checkSubscription();
        if (revision === this.revision) return current;
      }
      throw new Error("Claude config unstable");
    };
    const start = await read();
    this.enabled = start.enabled;
    if (!models.length || !start.enabled) {
      this.retried = false;
      this.clearReady();
    }
    await reconcileLedger(start.rows);
    checkSubscription();
    if (this.uncertain.size) ctx.emitEvent("target_changed", "Claude 模型目录存在所有权冲突，已保留未确认的模型，请检查 Paseo 配置");
    if (!models.length && !start.rows.some(row => this.isManaged(row)) && !this.needsRefresh && !this.displaced) return;
    const reserved = new Set<string>();
    if (models.length && start.enabled) {
      this.discovering = signal;
      let entry = (await api.providers.snapshot()).entries.find(e => e.provider === "claude");
      if (entry?.status === "loading") {
        check();
        entry = (await api.providers.waitForReady({ timeoutMs })).entries.find(e => e.provider === "claude");
      }
      checkSubscription();
      if (entry?.status !== "ready" || !entry.models || entry.enabled === false) throw new Error("Claude snapshot unavailable");
      this.discovering = undefined;
      this.retried = false;
      this.clearReady();
      const previous = new Map(start.rows.filter(row => this.isManaged(row)).map(row => [row.id, row]));
      for (const m of entry.models) {
        const row = previous.get(m.id);
        if (!row || m.isDefault || m.label !== row.label || m.description !== row.description) reserved.add(m.id);
        for (const alias of m.aliases ?? []) reserved.add(alias);
      }
    }
    check();

    let current = await read();
    check();
    for (let attempt = 0; ; attempt++) {
      checkSubscription();
      if (current.enabled !== start.enabled) {
        // 即使订阅事件延迟，也不能拿关闭时的快照计算开启后的模型。
        this.enabled = current.enabled;
        this.schedule();
        return;
      }
      // 仅当我们刚好覆盖了并发写，才按该写的完整顺序、修改与删除重算。断连后仍可补偿。
      const source = this.displaced && isDeepStrictEqual(current.rows, this.displaced.written)
        ? this.displaced.rows : current.rows;
      const external = source.filter(row => !this.isManaged(row));
      const taken = new Set(external.map(row => row.id));
      const additions = current.enabled
        ? models.filter(m => !reserved.has(m.id) && !taken.has(m.id)) : [];
      const additionalModels = [...external, ...additions];
      if (isDeepStrictEqual(current.rows, additionalModels)) {
        this.displaced = undefined;
        await reconcileLedger(current.rows);
        break;
      }
      if (attempt >= MAX_ATTEMPTS) throw new Error("Claude catalog conflict");
      // 先落待确认指纹。回执丢失或进程退出后，无标记的待确认行只能报冲突，不能当作自有行。
      const revision = this.revision;
      while (this.writing) {
        await Promise.allSettled([this.writing]);
        check();
      }
      checkSubscription();
      if (revision !== this.revision) {
        current = await read();
        continue;
      }
      const prevOwned = new Set(this.owned);
      const prevUncertain = new Set(this.uncertain);
      const receipts = new Set(additions.map(fingerprint));
      const unchanged = new Set([...this.owned].filter(hash => receipts.has(hash)));
      const intent = new Set([...this.uncertain, ...this.owned, ...receipts].filter(hash => !unchanged.has(hash)));
      let dispatched = false;
      let retry = false;
      // 同一写锁内完成预写与发送前校验/回滚，避免取消或明确拒绝把已确认所有权永久留在 pending。
      const write = (async () => {
        await persist(unchanged, intent);
        if (signal.aborted || !subscriptionId || this.active?.watcher !== watcher || watcher.subscriptionId !== subscriptionId || revision !== this.revision) {
          await persist(prevOwned, prevUncertain).catch(rollbackError => {
            this.owned = unchanged;
            this.uncertain = intent;
            throw rollbackError;
          });
          retry = true;
          return;
        }
        this.owned = unchanged;
        this.uncertain = intent;
        // 仅把第一次完整匹配本次提交的事件视作回声。此前每个外部事件都替换补偿基准，
        // 包括恢复到初始值。回声后的外部事件优先，不能再用旧基准补偿。
        let echoed = false;
        this.observe = rows => {
          if (echoed) this.displaced = undefined;
          else if (isDeepStrictEqual(rows, additionalModels)) echoed = true;
          else this.displaced = { written: additionalModels, rows };
        };
        dispatched = true;
        let result: Awaited<ReturnType<PaseoApi["config"]["patch"]>>;
        try {
          try {
            result = await api.config.patch({ providers: { claude: { additionalModels } } });
          } catch (error) {
            if (isAccessDeniedConfigError(error)) {
              await persist(prevOwned, prevUncertain);
              this.owned = prevOwned;
              this.uncertain = prevUncertain;
            }
            throw error;
          }
          this.observe = undefined;
          if (!isDeepStrictEqual(view(result.config).rows, additionalModels)) throw new Error("Unexpected patch response");
          this.needsRefresh = true;
          await persist(receipts, this.uncertain);
          this.owned = receipts;
        } finally {
          this.observe = undefined;
        }
      })().finally(() => {
        if (this.writing === write) this.writing = undefined;
        if (dispatched && signal.aborted && this.needsRefresh && !this.closing) this.schedule();
      });
      this.writing = write;
      await write;
      checkSubscription();
      if (retry) {
        current = await read();
        continue;
      }
      current = await read();
    }
    check();
    if (this.needsRefresh) {
      const result = await api.providers.refresh({ providers: ["claude"] });
      check();
      if (!result.acknowledged) throw new Error("Claude refresh rejected");
      this.needsRefresh = false;
    }
  }
}
