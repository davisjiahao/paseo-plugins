# 余光（`paseo-assistant-lab`）

## 日常办理

日常模式独立于「余光 P0 实验」。本机显式开启后，插件跟进新发生的工作回合，检查并行修改和验收证据，只在本地生成分工建议，未确认时不给其他会话派发任务。回合结束不代表任务已验收。插件不向外部服务发送消息，不替用户提交、发布或批准权限。

在插件安装目录运行 `node server/daily-control.mjs`，末尾可加以下参数。

- `status` 查看本机配置。未配置时默认关闭。
- `report` 查看本机办理记录。默认文件位于 `~/.paseo/plugin-data/paseo-assistant-lab/daily/办理记录.md`。指定 `PASEO_HOME` 时以它为根目录。
- `observe` 仅保留跟进、冲突建议和验收，禁止新增续办。
- `on` 同时允许按任务授权的一次续办。只在需要自动跟进的本地只读任务中，将 `【余光续办一次】` 单独放在用户消息首行，下一行明确写出核对目标。不要把标记写在模板、引用或长期提示里。
- `off` 关闭日常办理。关闭不会撤销已送达原会话的请求。

续办只使用原会话的非打断队列，可能消耗模型额度。有阻塞、证据不明、取消或风险时停下，回执不明不自动重发。续办提示限定只读，原会话自身的工具权限仍由宿主管理。

## P0 隔离实验

面向原生 Paseo 会话（`>=0.18.2`）的独立实验插件，用于验证「余光」P0 最小闭环：后台主动投递自渲染卡片、事实/建议/为何此刻提醒/演示标明分层、查看依据、实质发布跟进（`发布时提醒我` → `v1.9` 主动跟进）、忽略不打扰、显式授权追问（官方非打断排队）与安全降级、持久化去重与重启恢复，以及跨 ACP Agent 切换隔离续办。

> **安全边界**：默认停用（`enabled: false`）；要求 Paseo `>=0.18.2`（支持无代理来源非打断排队 `features.nonAgentMessageQueue`，旧宿主自动安全降级，严禁伪造 `sourceAgentId` 或回退 `interrupt`）；不依赖 `genui-local`、`paseo-bots` 或公司插件；仅使用本地虚构合成样本，绝不连接真实邮箱/GitHub/公司系统，绝不自动发信；显式拒绝主环境 `~/.paseo` 路径。

## 开发与本地校验

```bash
cd paseo-assistant-lab
npm install --prefer-offline --no-audit --no-fund
npm run typecheck
npm test
```

## 空白隔离目录完整复现指引（绝不触碰 `~/.paseo` 与主 daemon）

> **强制隔离约束（不能保证隔离则严禁启动宿主）**：
> - 仅允许监听与访问本机回环 `127.0.0.1`，**严禁**自动探测或连接主 daemon，**严禁**发起任何外网请求。
> - 未配置独立非 `~/.paseo` 的 `PASEO_ASSISTANT_LAB_DATA_DIR` 或 `PASEO_HOME` 时，插件会拒绝启动回环事件桥，且绝不向 `~/.paseo` 写盘。
> - **内置语音运行时外网下载风险提醒**：Paseo `0.22.4` 内置 `speech-runtime` 在首次冷启动时可能尝试拉取 `models/local-speech` 并触发外网请求或超时；在受限/离线隔离环境中请在隔离启动环境阻止外网访问或确认无外网副作用，若无法保证完全离线/回环隔离，请勿启动隔离宿主。

### 1. 创建空白隔离目录并准备本地模型/配置

```bash
export ISOLATED_ROOT="$(mktemp -d /tmp/yuguang-p0-iso-XXXXXX)"
export ISOLATED_HOME="$ISOLATED_ROOT/fake-home"
export ISOLATED_HERMES_HOME="$ISOLATED_ROOT/hermes-home"
export ISOLATED_PASEO_HOME="$ISOLATED_ROOT/paseo-home"
export ISOLATED_DATA_DIR="$ISOLATED_ROOT/lab-data"
export ISOLATED_WS="$ISOLATED_ROOT/workspace"
export ISOLATED_LLM_PORT=18890
export ISOLATED_DAEMON_PORT=16891
export ISOLATED_BRIDGE_PORT=18891
export PLUGIN_DIR="$(pwd)"  # 在 paseo-assistant-lab 目录内执行

mkdir -p "$ISOLATED_HOME" "$ISOLATED_HERMES_HOME" "$ISOLATED_PASEO_HOME" "$ISOLATED_DATA_DIR" "$ISOLATED_WS"

# 1) 隔离 Hermes 本地模型配置（指向本地 mock OpenAI 端口，不访问外网）
cat > "$ISOLATED_HERMES_HOME/config.yaml" <<EOF
model:
  default: mock-yuguang-model
  provider: custom
  base_url: http://127.0.0.1:${ISOLATED_LLM_PORT}/v1
  api_key: lab-dummy-key
EOF

# 2) 隔离 Paseo 配置（仅监听回环 127.0.0.1，关闭 relay，不安装 GenUI）
cat > "$ISOLATED_PASEO_HOME/config.json" <<EOF
{
  "daemon": {
    "listen": "127.0.0.1:${ISOLATED_DAEMON_PORT}",
    "relay": { "enabled": false }
  },
  "agents": {
    "providers": {
      "hermes": { "enabled": true }
    }
  },
  "pluginsEnabled": true,
  "plugins": {
    "paseo-assistant-lab": {
      "source": "directory",
      "path": "${PLUGIN_DIR}",
      "enabled": true
    }
  }
}
EOF
```

### 2. 启动本地 mock OpenAI（用于观察追问实收且不触发外部调用）与隔离 Paseo Daemon

```bash
# 在独立终端启动本地 mock OpenAI（监听 127.0.0.1:${ISOLATED_LLM_PORT}）后，再启动隔离 daemon：
HOME="$ISOLATED_HOME" \
HERMES_HOME="$ISOLATED_HERMES_HOME" \
HERMES_PROFILE="paseo-lab-p0" \
OPENAI_API_KEY="lab-dummy-key" \
OPENAI_BASE_URL="http://127.0.0.1:${ISOLATED_LLM_PORT}/v1" \
PASEO_HOME="$ISOLATED_PASEO_HOME" \
PASEO_ASSISTANT_LAB_DATA_DIR="$ISOLATED_DATA_DIR" \
PASEO_ASSISTANT_LAB_HOST_ID="isolated-lab-01" \
PASEO_ASSISTANT_LAB_EVENT_PORT="$ISOLATED_BRIDGE_PORT" \
paseo daemon run --home "$ISOLATED_PASEO_HOME" &
export ISOLATED_DAEMON_PID=$!
```

### 3. 冷启动校验与握手就绪判据（`paseoReady`）

```bash
# 冷启动未有客户端/RPC 握手前：ok=true、paseoReady=false、state.enabled=false
# 注意：冷启动阶段通过回环桥调用 /enable 与 /bind 仅写本地持久化会返回 200，但此时尚无宿主 paseo 句柄，调用 POST /events 必然返回 503
curl -sS "http://127.0.0.1:${ISOLATED_BRIDGE_PORT}/health"
```

在隔离 Web/客户端连接 `ws://127.0.0.1:${ISOLATED_DAEMON_PORT}/ws` 并新建隔离 Hermes ACP 会话（或在会话中执行 `/yuguang-bind` / 点击底部胶囊「余光实验」开启并绑定）后，再次检查 `/health`：

```bash
# 就绪判据：返回中 "paseoReady": true 且 "enabled": true、已出现 binding.agentId
curl -sS "http://127.0.0.1:${ISOLATED_BRIDGE_PORT}/health"
```

### 4. 后台投递合成事件、通知、显式授权追问与缺证据演练

```bash
# 1) 初始反馈与版本错配 v1（严格经 timeline.append 投递，0 次 agent.send，触发一次实验通知）
curl -sS -X POST "http://127.0.0.1:${ISOLATED_BRIDGE_PORT}/events" \
  -H 'content-type: application/json' \
  -d '{"eventType":"initial_feedback_mismatch"}'

# 2) 在卡片点击「发布时提醒我」（或通过 /action 设为 watch_release）后，触发 v1.9 收录 #42 实质跟进 v2
curl -sS -X POST "http://127.0.0.1:${ISOLATED_BRIDGE_PORT}/events" \
  -H 'content-type: application/json' \
  -d '{"eventType":"release_v1_9_includes_42"}'

# 3) 独立缺证据安全降级演练（默认 matterId 为 paperboat-missing-evidence-drill，不与 v1 冲突）
curl -sS -X POST "http://127.0.0.1:${ISOLATED_BRIDGE_PORT}/events" \
  -H 'content-type: application/json' \
  -d '{"eventType":"missing_evidence_sample"}'
```

- **显式追问授权**：回环事件桥**严禁且已移除 `/ask`**（请求 `/ask` 返回 `404`）。追问仅能由用户在卡片内点击「就此追问」→「确认授权并追问」（或换 ACP 助手 B 后在胶囊「当前事项可重新授权续办」中显式确认）经插件 RPC `assistant-lab.ask-follow-up` 发起。
- **通知点击精准定位**：点击实验通知后仅定位高亮匹配 `hostId + agentId + cardId` 的单张卡片，滚动仅消费一次，流式回复不重复拉动。

### 5. 仅重启隔离 Paseo 验证持久恢复与去重

```bash
kill -TERM "$ISOLATED_DAEMON_PID" && wait "$ISOLATED_DAEMON_PID" 2>/dev/null || true
# 按步骤 2 相同隔离环境变量重新启动 daemon，重新握手使 paseoReady=true 后重放 v1：
curl -sS -X POST "http://127.0.0.1:${ISOLATED_BRIDGE_PORT}/events" \
  -H 'content-type: application/json' \
  -d '{"eventType":"initial_feedback_mismatch"}'
# 预期返回 status="deduplicated"，卡片不重复追加、不重复发通知。
```

### 6. 干净停止与端口释放核验（仅停本轮隔离进程）

```bash
kill -TERM "$ISOLATED_DAEMON_PID" && wait "$ISOLATED_DAEMON_PID" 2>/dev/null || true
lsof -nP -iTCP:"$ISOLATED_DAEMON_PORT" -iTCP:"$ISOLATED_BRIDGE_PORT" -sTCP:LISTEN || echo "ISOLATED_PORTS_RELEASED"
rm -rf "$ISOLATED_ROOT"
```

## 交互与安全契约说明

- **后台投递**：严格使用 `paseo.agents.ref(agentId).timeline.append`（`kind: "assistant-lab-matter-card"`），绝不调用 `agent.send` 伪造用户消息或触发模型回合。
- **原子持久化与损坏显式报错**：先原子写盘成功再更新内存；损坏 JSON/结构异常抛出 `StoreCorruptionError` 而非静默覆盖；`timeline.append` 已成功但写盘失败时登记 `unconfirmedDeliveries`，阻断盲重放并支持磁盘恢复后对账落盘。
- **官方非打断排队与降级**：显式确认追问固定传 `{ activeTurnBehavior: "queue" }`（不传伪造 `sourceAgentId`、不回退 `"interrupt"`）；在 Paseo `>=0.18.2`（实测 `0.22.4`）上空闲与忙碌均走官方排队，旧宿主不支持时安全降级为 `degraded_queue_unsupported`。
- **换 ACP 助手隔离续办**：切换助手立即撤销旧授权，向新助手客户端仅暴露脱敏最小续办摘要（不含旧助手原文、人名、授权、历史与草稿），无需重放初始事件即可重新授权续办。
