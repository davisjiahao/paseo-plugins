# paseo-multi-repo 真实浏览器 E2E 验收套件

使用本机真实 `/Applications/Google Chrome.app` 与 Playwright（`/opt/homebrew/lib/node_modules/playwright`）对已加载至 Paseo Daemon（`127.0.0.1:6767`）的 `paseo-multi-repo` 插件执行一期（T5/T6/T7/T8）Case 1–5 端到端 UI 验收。

## 为什么不直接调用 `e2e` CLI？
- 本机 `~/.local/bin/e2e` 校验 Node 版本须 `>=22.22.3 || >=24.8.0`，而默认 Node 为 `v23.10.0`、`/opt/homebrew/opt/node@22/bin/node` 为 `v22.22.2`（差一个 patch）。
- 因此本脚本直接复用系统已安装的 `playwright`（`1.58.2`）驱动真实 `/Applications/Google Chrome.app`（`158.0.8127.88`），并附加 `--disable-features=LocalNetworkAccessChecks --allow-insecure-localhost` 以允许 `https://app.paseo.sh` 连接 `ws://127.0.0.1:6767/ws`。

## 运行方式

1. **方案 A · 独立隔离无密码临时 Paseo Daemon（推荐 · 零弹窗、零触碰 `~/.paseo`）**：
   ```bash
   node ~/paseo-plugins/paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs --isolated
   ```
   或使用环境变量 `PASEO_E2E_ISOLATED=1`。脚本会自动：
   - 探测空闲回环端口（`16767–16899`），在 `/private/tmp/paseo-e2e-home-<ts>` 启动独立无密码临时 Paseo Daemon（仅加载 `paseo-multi-repo`，`relay.enabled: false`，`workspaceBaseDir` 指向临时 home 子目录）；
   - 创建 `svc-a`、`svc-b` 与单仓对照 `single-svc` 临时 Git 仓库并注册至临时 Daemon，用真实 Chrome 158 驱动 `https://app.paseo.sh` 跑通 Case 1–5 全链路；
   - 在 `try/finally` 中停止临时 Daemon、确认端口释放并清理全部临时目录与旧产物。

2. **方案 B · 连接本机主 Paseo Daemon（`127.0.0.1:6767` · macOS 原生隐藏密码弹窗授权）**：
   ```bash
   node ~/paseo-plugins/paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs
   ```
   当 `PASEO_DAEMON_PASSWORD` 未设置且 `relay` 关闭时，脚本会在自身 Node 进程内部调用 `/usr/bin/osascript` 弹出 macOS 原生隐藏密码框向用户请求本机 Paseo Daemon 密码；密码仅驻留进程局部变量内存，填入「连接」后立即置空。

3. **或通过内存环境变量 / 配对链接运行（方案 B）**：
   ```bash
   # 方式 A：传入内存环境变量（切勿写入仓库或日志）
   PASEO_DAEMON_PASSWORD="<your-daemon-password>" \
     node ~/paseo-plugins/paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs

   # 方式 B：使用启用 relay 后生成的配对链接
   PASEO_PAIRING_URL="<your-pairing-url>" \
     node ~/paseo-plugins/paseo-multi-repo/tests/e2e/paseo-multi-repo.e2e.mjs
   ```

## 隔离运行的 Capability Preflight

主 runner 为每次 `paseo plugin ls` 探活设置最多 10 秒的硬超时。回环端口耗尽或 daemon 未就绪时报告 `BLOCKED(env)` 并返回 2。隔离 daemon 就绪后，runner 在加载 Playwright 和创建业务夹具前给 MCP 与桌面探针共用 5 秒。预检读取隔离配置中的启用和注入开关，并通过本轮回环端点实际调用 MCP `tools/list`。关键工具为 `create_agent`、`list_agents`、`send_agent_prompt`。MRS-001 用例仍用本轮 Lead 的真实工具调用验证插件工具注入。

选中 TC22（包括 MRS-001 全量）时，`MRS_DESKTOP_NOTIFICATION_DRIVER` 须指向驱动模块的绝对路径。驱动在预检时执行 `probe({ client, manifest, workspaceId: null, signal })`，并提供用例阶段使用的 `verifyNotifications`。预检只验证驱动就绪，TC22 继续按实际捕获的通知 ID 核验展示、点击和导航。

MRS-001 的 `run.json` 与主 runner 的时间戳报告均记录 `preflight`，包括 `mcpEnabled`、`agentToolsCount`、`desktopDriverReady`、`durationMs`、`missing` 和共享 `config.json` 的 `sharedConfigSha256Before`、`sharedConfigSha256After`。未要求桌面能力或尚未进入探针时，相关字段为 `null`。缺少必选能力时报告 `BLOCKED(env)` 并返回 2。共享配置的摘要在清理后复核，读取失败或两次摘要不一致时将异常记入 `preflight`。已有断言 `FAIL` 保留退出码 1，其余状态报告 `BLOCKED(env)` 并返回 2。

显式 `--mrp2001` 或 `PASEO_E2E_MRP2001=1` 会分流到独立的 Phase 2 双视口 harness。它按自身的浏览器、宿主和夹具门禁运行，报告存于 `artifacts/mrp2001/<runId>/`。上文描述的 MCP、TC22 驱动预检和 `preflight` 字段适用于主 runner。

## 安全与清理保证
- 脚本绝不打印任何密码、token、pairing URL 或 `Authorization` 内容；Playwright trace 仅在登录成功进入主界面后才开启。
- 脚本绝不修改 `~/.paseo/config.json` 或插件业务源码。
- 全部测试项目与工作区均使用 `/tmp/paseo-e2e-repos-<ts>/` 下的独立临时 Git 仓与 bare remote，并在 `try/finally` 中清理临时工作区、临时 worktree、临时项目、临时 Repository Set、还原原侧边栏视图与主题，并关闭浏览器实例。
