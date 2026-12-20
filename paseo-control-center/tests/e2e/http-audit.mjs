// 改动原因：抽离 E2E HTTP 正文收集、有界真实 SSE 分片读取与零泄露审计判定纯模块（关闭 S16）；业务背景：修复 readFailed 仅计数不判 FAIL 及 SSE 超时拿空串冒充扫描的漏洞，并支持独立反例单测验证；影响范围：paseo-control-center/tests/e2e/http-audit.mjs、pcc.e2e.mjs、tests/integration/cross-module.test.ts

export const DEFAULT_SSE_MAX_BYTES = 8 * 1024; // SSE 长连接单次有界读取字节上限（8KB）
export const DEFAULT_SSE_TIMEOUT_MS = 1_200; // SSE 长连接有界读取超时上限（1200ms）

/**
 * 创建单次 HTTP/SSE 零泄露审计状态容器（记录正文缓冲、待完结 Promise 队列与统计计数）。
 */
export function createHttpAuditState() {
  return {
    bodies: [], // 累积已真实采集到的文本/JSON/有界 SSE 分片正文
    pendingReads: [], // 追踪全部在途读取 Promise 以便终态统一 await
    stats: {
      totalMatched: 0, // 匹配文本/JSON/SSE 类型的响应总数
      textCollected: 0, // 成功读取正文的普通文本/JSON 响应数
      streamMatched: 0, // 匹配 text/event-stream 的流式响应总数
      streamBounded: 0, // 成功完成有界分片读取（或正常结束）的流式响应数
      streamBytesRead: 0, // 全部流式响应累计真实读取到的 UTF-8 字节数
      streamEmptyTimeouts: 0, // 超时前 0 字节且未正常关闭的不可证流式响应数
      readFailed: 0, // 读取失败或无法核验正文的响应计数（>0 必判 FAIL）
      failedMeta: [], // 脱敏后的读取失败诊断列表（绝不含明文凭据）
    },
  };
}

/**
 * 统一提取响应头映射（兼容 Playwright Response.headers() 函数与 Fetch Headers 对象）。
 */
function readHeaderLower(res, headerName) {
  const target = headerName.toLowerCase(); // 统一小写头名
  const rawHeaders = typeof res?.headers === "function" ? res.headers() : res?.headers; // 兼容函数式与属性式响应头
  if (!rawHeaders) return ""; // 缺失响应头返回空串
  if (typeof rawHeaders.get === "function") {
    return String(rawHeaders.get(target) || "").toLowerCase(); // Fetch Headers.get 路径
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? String(v.join(", ")).toLowerCase() : String(v || "").toLowerCase(); // 普通对象头映射路径
    }
  }
  return ""; // 未命中目标头返回空串
}

/**
 * 对 Web ReadableStream 或 Response.body 执行真实有界分片读取，达到 maxBytes 或 timeoutMs 即主动取消流并返还已读字节与正文。
 */
export async function readBoundedStreamBody(streamOrResponse, options = {}) {
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_SSE_MAX_BYTES; // 规范化最大字节上限
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_SSE_TIMEOUT_MS; // 规范化超时上限
  const abortController = options.abortController || null; // 可选外部中止控制器
  const readable = streamOrResponse && typeof streamOrResponse.getReader === "function"
    ? streamOrResponse
    : streamOrResponse?.body && typeof streamOrResponse.body.getReader === "function"
      ? streamOrResponse.body
      : null; // 解析出底层 Web ReadableStream
  if (!readable) {
    throw new Error("SSE stream body does not expose a ReadableStream reader"); // 无可读流时显式报错，严禁拿空串冒充
  }

  const reader = readable.getReader(); // 获取独占流读取器
  const chunks = []; // 累积已读取的二进制分片
  let bytesRead = 0; // 已读取总字节数
  let completed = false; // 流是否在上限前自然结束
  let truncatedByBytes = false; // 是否因达到 maxBytes 上限截断
  let truncatedByTimeout = false; // 是否因达到 timeoutMs 上限截断
  const deadline = Date.now() + timeoutMs; // 计算绝对截止时间戳

  try {
    while (bytesRead < maxBytes) {
      const remainingMs = deadline - Date.now(); // 计算剩余可读时间窗口
      if (remainingMs <= 0) {
        truncatedByTimeout = true; // 已达超时边界
        break;
      }
      let timer = null; // 单次 read 超时定时器句柄
      const step = await Promise.race([ // 无论读取成功还是拒绝都清除本轮计时器
        reader.read().then((res) => ({ kind: "chunk", res })), // 等待下一真实分片到达
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), remainingMs); // 到达剩余时间窗口触发有界中止
        }),
      ]).finally(() => clearTimeout(timer)); // 清理定时器避免事件循环残留
      if (step.kind === "timeout") {
        truncatedByTimeout = true; // 标记因有界时间上限结束读取
        break;
      }
      if (step.res.done) {
        completed = true; // 流正常结束
        break;
      }
      if (step.res.value && step.res.value.byteLength > 0) {
        const remainingBytes = maxBytes - bytesRead; // 计算当前可接纳剩余字节数
        const buf = Buffer.from(step.res.value.buffer, step.res.value.byteOffset, step.res.value.byteLength); // 转为零拷贝 Buffer 切片
        if (buf.byteLength > remainingBytes) {
          chunks.push(buf.subarray(0, remainingBytes)); // 精确截断至 maxBytes
          bytesRead += remainingBytes; // 更新已读字节
          truncatedByBytes = true; // 标记达到字节上限
          break;
        }
        chunks.push(buf); // 收录完整分片
        bytesRead += buf.byteLength; // 累加已读字节
        if (bytesRead >= maxBytes) {
          truncatedByBytes = true; // 刚好达到字节上限
          break;
        }
      }
    }
  } finally {
    if (abortController && !abortController.signal.aborted) {
      abortController.abort(); // 中止底层长连接避免测试进程挂起
    }
    await reader.cancel().catch(() => undefined); // 释放底层流读取器资源
    try {
      reader.releaseLock(); // 显式释放流锁
    } catch {
      // 已释放时忽略
    }
  }

  return {
    body: Buffer.concat(chunks).toString("utf8"), // 解码真实读取到的 UTF-8 分片正文
    bytesRead, // 精确返回真实读取字节数
    truncatedByBytes, // 字节截断标记
    truncatedByTimeout, // 时间截断标记
    completed, // 是否自然 EOF 完结
  };
}

function openCdpResponseStream(cdp, requestId) { // 将同一个浏览器请求的原始响应字节桥接为可取消流
  let cleanup; // 在读取到上限时移除浏览器监听
  return new ReadableStream({ // 消费侧沿用统一的字节与时间上限
    start(controller) { // 收到响应头后立即订阅当前 requestId
      let active = true; // 防止异步响应写入已取消的流
      let ready = false; // 等待先写入 Chromium 缓冲的首批字节
      let finished = false; // 缓存可能先于 CDP 命令回包到达的完成事件
      let queuedBytes = 0; // 限制命令回包前的临时缓冲大小
      const queued = []; // 暂存开始命令生效后到达的实时分片
      const finish = () => { // 原始响应自然结束
        cleanup(); // 所有终态都解绑事件
        controller.close(); // 通知审计读取器 EOF
      }; // 结束完成处理
      const onData = (event) => { // 从原始 Network.dataReceived 事件取得数据
        if (event.requestId !== requestId || !event.data) return; // 排除他请求及已包含在 bufferedData 的事件
        const chunk = Buffer.from(event.data, "base64"); // 还原浏览器响应字节
        if (ready) controller.enqueue(chunk); // 流式采集未完成的 SSE 响应
        else if (queuedBytes < DEFAULT_SSE_MAX_BYTES) { // 命令回包前只保留审计窗口内的字节
          const bounded = chunk.subarray(0, DEFAULT_SSE_MAX_BYTES - queuedBytes); // 精确约束待合并分片
          queued.push(bounded); // 等待缓冲首片先进入审计
          queuedBytes += bounded.byteLength; // 累计暂存真实字节
        } // 结束首片顺序处理
      }; // 结束分片回调
      const onFinished = (event) => { // 监听同一请求的自然完成
        if (event.requestId !== requestId) return; // 过滤其他响应
        finished = true; // 保留命令回包前到达的完成信号
        if (ready) finish(); // 确认缓冲已写入后关闭
      }; // 结束完成回调
      const onFailed = (event) => { // 浏览器无法完成本次响应时显式报错
        if (event.requestId !== requestId) return; // 不受其它网络请求影响
        cleanup(); // 避免终态后的事件写入
        controller.error(new Error("browser_sse_original_request_failed")); // 触发正文读取失败门禁
      }; // 结束失败回调
      cleanup = () => { // 有界读取结束或失败时释放监听器
        active = false; // 丢弃可能迟到的 CDP 命令回包
        cdp.off("Network.dataReceived", onData); // 解除分片监听
        cdp.off("Network.loadingFinished", onFinished); // 解除完成监听
        cdp.off("Network.loadingFailed", onFailed); // 解除失败监听
      }; // 结束统一解绑
      cdp.on("Network.dataReceived", onData); // 先监听再开启按请求流式采集
      cdp.on("Network.loadingFinished", onFinished); // 记录短流的完成事件
      cdp.on("Network.loadingFailed", onFailed); // 记录无法读取的原始响应
      void cdp.send("Network.streamResourceContent", { requestId }).then(({ bufferedData }) => { // 同一请求的 Chromium 缓冲及后续字节
        if (!active) return; // 忽略超时取消后到达的回包
        if (bufferedData) controller.enqueue(Buffer.from(bufferedData, "base64")); // 始终先写入浏览器已缓冲数据
        for (const chunk of queued) controller.enqueue(chunk); // 保持缓冲与实时分片的原始顺序
        ready = true; // 后续分片可直接进入读取器
        if (finished) finish(); // 短流已结束时正常完结
      }, async () => { // 对命令启动前已结束的响应回退到同一请求的缓存正文
        if (!active) return; // 已取消时不再查阅请求缓存
        try { // 只向浏览器请求现有原响应正文
          const { body, base64Encoded } = await cdp.send("Network.getResponseBody", { requestId }); // 使用原 ID 取缓存，绝不发送 HTTP 请求
          if (!active) return; // 等待期间可能已超时
          if (body) controller.enqueue(Buffer.from(body, base64Encoded ? "base64" : "utf8")); // 使用浏览器返回的原始响应字节
          finish(); // 缓存正文已完整
        } catch { // 两种方式均不可读取时必须审计失败
          if (active) onFailed({ requestId }); // 复用原响应失败与清理路径
        } // 结束原请求正文回退
      }); // 结束同请求流初始化
    }, // 结束 ReadableStream 启动
    cancel() { cleanup(); }, // 本地停止审计订阅，不终止浏览器原请求
  }); // 返回只读原响应流
} // 结束 Chrome 原流桥接

export async function trackCdpEventStreamsForAudit(cdp, state, options) { // 为指定浏览器页面挂载原始 SSE 响应审计
  cdp.on("Network.responseReceived", ({ requestId, response }) => { // 由浏览器提供原请求标识、状态及响应头
    if (!readHeaderLower(response, "content-type").includes("text/event-stream")) return; // 只接管真正的 SSE
    const { status } = response; // 使用原始响应状态码
    if (status === 204 || status === 304 || (status >= 300 && status < 400)) return; // 排除无正文及重定向
    trackHttpResponseForAudit(state, response, { ...options, originalStream: openCdpResponseStream(cdp, requestId) }); // 同一请求原字节进入有界审计
  }); // 结束按网络响应分流
  await cdp.send("Network.enable"); // 在页面发出请求前开启网络事件
} // 结束 CDP 审计注册

/**
 * 将单次 HTTP/SSE 响应登记入零泄露审计队列：普通响应读全文、SSE 响应读真实有界分片、任何读取失败或零字节超时均计入 readFailed。
 */
export function trackHttpResponseForAudit(state, res, options = {}) {
  const redactText = options.redactText || ((s) => String(s ?? "")); // 诊断文本脱敏函数
  const maxStreamBytes = options.maxStreamBytes ?? DEFAULT_SSE_MAX_BYTES; // SSE 字节上限
  const streamTimeoutMs = options.streamTimeoutMs ?? DEFAULT_SSE_TIMEOUT_MS; // SSE 时间上限
  const ct = readHeaderLower(res, "content-type"); // 读取小写 Content-Type
  const resourceType = typeof res?.request === "function" ? String(res.request()?.resourceType?.() ?? "").toLowerCase() : ""; // 提取请求资源类型以识别浏览器内部 PWA 清单
  if (ct.includes("application/manifest+json") || resourceType === "manifest") return false; // 跳过浏览器内部 PWA 清单静态文件，避免 Chromium CDP 立即回收正文误判 readFailed
  const status = typeof res?.status === "function" ? res.status() : Number(res?.status ?? 0); // 兼容 Playwright 与 Fetch 状态码
  if (status === 204 || status === 304 || (status >= 300 && status < 400)) return false; // 跳过无正文与重定向响应

  const isStream = ct.includes("event-stream"); // 判定是否为 SSE 长连接流
  const isTextLike = ct.includes("json") || ct.includes("text/plain") || ct.includes("text/html"); // 判定是否为常规文本/JSON
  if (!isStream && !isTextLike) return false; // 跳过二进制静态资源

  state.stats.totalMatched += 1; // 递增已匹配审计响应数
  const rawUrl = typeof res?.url === "function" ? res.url() : String(res?.url ?? ""); // 提取响应 URL
  const safeUrl = redactText(rawUrl).slice(0, 120); // 生成脱敏短 URL 供失败诊断

  if (isStream) {
    state.stats.streamMatched += 1; // 递增流式响应总数
    const readStreamPromise = (async () => {
      const originalStream = options.originalStream ?? res?.body; // 仅消费原响应对象或原请求 ID 绑定的流
      const outcome = await readBoundedStreamBody(originalStream, { maxBytes: maxStreamBytes, timeoutMs: streamTimeoutMs }); // 无真实流时触发 readFailed

      state.stats.streamBytesRead += outcome.bytesRead; // 累加真实读取字节数
      if (outcome.bytesRead > 0) {
        state.stats.streamBounded += 1; // 记录成功读取到真实分片的 SSE 流
        state.bodies.push(outcome.body); // 将真实读取分片纳入泄露扫描缓冲
      } else if (outcome.completed) {
        state.stats.streamBounded += 1; // 服务端主动返回 0 字节且已 EOF 完结，属可核验空流
      } else {
        state.stats.streamEmptyTimeouts += 1; // 超时前 0 字节且未完结，不可冒充零泄露
        state.stats.readFailed += 1; // 计入读取失败触发审计硬 FAIL
        state.stats.failedMeta.push({
          url: safeUrl,
          status,
          kind: "stream",
          reason: "sse_stream_zero_bytes_before_timeout",
        });
      }
    })().catch((err) => {
      state.stats.readFailed += 1; // SSE 读取异常直接计入 readFailed
      state.stats.failedMeta.push({
        url: safeUrl,
        status,
        kind: "stream",
        reason: redactText(err?.message || String(err)).slice(0, 120),
      });
    });
    state.pendingReads.push(readStreamPromise); // 登记流式读取任务
    return true;
  }

  const normalReadPromise = Promise.resolve()
    .then(() => res.text()) // 完整读取普通文本/JSON 响应体
    .then((body) => {
      state.stats.textCollected += 1; // 记录普通正文成功收集数
      if (body) state.bodies.push(body); // 纳入零泄露扫描集合
    })
    .catch((err) => {
      state.stats.readFailed += 1; // 普通必要 HTTP 正文读取失败必计入 readFailed 并触发 FAIL
      state.stats.failedMeta.push({
        url: safeUrl,
        status,
        kind: "text",
        reason: redactText(err?.message || String(err)).slice(0, 120),
      });
    });
  state.pendingReads.push(normalReadPromise); // 登记普通正文读取任务
  return true;
}

/**
 * 汇总 HTTP/SSE 零泄露审计结论：任何明文命中、普通读取失败（readFailed > 0）或未读到字节的 SSE 超时均硬判 FAIL。
 */
export function evaluateHttpZeroLeakAudit(state, findLeaks) {
  const leaks = state.bodies.flatMap((body) => findLeaks(body)); // 对全部已采集正文及 SSE 真实分片执行四形态扫描
  const reasons = []; // 汇总全部不通过原因
  if (leaks.length > 0) {
    reasons.push(`http_secret_leak_detected(count=${leaks.length})`); // 检测到凭据泄露必判 FAIL
  }
  if (state.stats.readFailed > 0) {
    reasons.push(`http_response_read_failed(count=${state.stats.readFailed})`); // 任意响应正文读取失败必判 FAIL
  }
  if (state.stats.streamEmptyTimeouts > 0) {
    reasons.push(`sse_stream_unread_timeout(count=${state.stats.streamEmptyTimeouts})`); // 零字节 SSE 超时不得冒充通过
  }
  const passed = reasons.length === 0; // 仅当 0 泄露且 0 读取失败且无零字节流超时才允许 PASS
  return {
    passed, // 布尔通过判定
    status: passed ? "PASS" : "FAIL", // 标准化 PASS / FAIL 状态
    leaks, // 脱敏后的泄露标签列表
    reasons, // 失败原因明细
    bodiesScanned: state.bodies.length, // 实际参与扫描的非空正文/分片数
    stats: state.stats, // 完整统计快照
  };
}
