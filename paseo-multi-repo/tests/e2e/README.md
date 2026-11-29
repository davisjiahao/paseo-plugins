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

## 安全与清理保证
- 脚本绝不打印任何密码、token、pairing URL 或 `Authorization` 内容；Playwright trace 仅在登录成功进入主界面后才开启。
- 脚本绝不修改 `~/.paseo/config.json` 或插件业务源码。
- 全部测试项目与工作区均使用 `/tmp/paseo-e2e-repos-<ts>/` 下的独立临时 Git 仓与 bare remote，并在 `try/finally` 中清理临时工作区、临时 worktree、临时项目、临时 Repository Set、还原原侧边栏视图与主题，并关闭浏览器实例。
