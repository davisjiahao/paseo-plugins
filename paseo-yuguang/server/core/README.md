# 余光本地核心

只需 Node.js 23.10 和本机 POSIX 文件系统。可单独复制整个 `server/core/`，无需安装依赖、启动宿主或登录。以下命令在 `server/core/` 的上一级目录执行。省略 `--home` 时使用 `~/.yuguang`，独立程序不读取宿主的环境变量、设置或旧数据。自定义宿主目录下，接入端使用其 `plugin-data/paseo-yuguang/core`，独立端需显式指定同一目录。

## 本地事项与提醒

```sh
C="$HOME/.yuguang"
node server/core/standalone.ts --home "$C" add "准备周报" --due 2027-03-10T09:00:00+08:00
node server/core/standalone.ts --home "$C" list
# 用上一步返回的 id 替换 ID
node server/core/standalone.ts --home "$C" note ID "记得带上核对结果"
node server/core/standalone.ts --home "$C" update ID "准备本周周报"
node server/core/standalone.ts --home "$C" due ID 2027-03-11T10:00:00+08:00
node server/core/standalone.ts --home "$C" tick
node server/core/standalone.ts --home "$C" report
node server/core/standalone.ts --home "$C" ledger
node server/core/standalone.ts --home "$C" done ID
```

标题和备注是单行文字。日期时间需带时区，`due ID none` 取消提醒。`list` 返回当前事项，`report` 包含备注，`ledger` 包含每次变更原文。完成后仍能查询，不能再修改或提醒。输出在本机可见，请勿将私人内容重定向到共享日志。

常驻检查使用 `node server/core/standalone.ts --home "$C" serve`。它立即检查一次，此后每 30 秒检查一次。可用 `--interval-ms 60000` 改间隔。进程前台运行，可交给本机进程管理器托管。按 Ctrl+C 或发送 SIGTERM 停止，重新执行原命令会补查停机期间到期的事项。程序不创建网络服务，不执行事项里的命令，不外发。

`local/` 中的顺序事件文件是唯一事项账本。查询和接入端的只读视图都从这里重放，无需同步。新目录权限为 0700，新文件为 0600。多个写者竞争同一序号时重读再判断。每个到期安排先写提醒记录再打印一次，重复设置同一时刻不会触发新提醒。若刚落盘便异常退出，终端可能漏印，可用 `ledger` 查看。未发布的临时目录永不参与重放。请保留整份账本，禁止手删历史，读取成本随记录数增长。

## 日常办理和一次性迁移

迁移前先停用所有旧、新日常写入者和宿主接入，保持源目录静止。首次导入前请勿在目标运行 `daily on|observe|off`。本地事项可先使用。准备来自已核实绑定的身份 JSON 文件，只允许以下字段，示例需替换成实际值。

```json
{"version":1,"hostId":"local","userScope":"default","assistantId":"assistant","engineId":"hermes-acp"}
```

```sh
node server/core/migrate.ts --home "$C" --from "$OLD_DAILY" --scope "$SCOPE_FILE"
node server/core/standalone.ts --home "$C" daily status
node server/core/standalone.ts --home "$C" daily ledger
node server/core/standalone.ts --home "$C" daily report
```

仅从显式目录读取 `enabled.json`、`state.json`、`办理记录.md`。先在目标的 `backup-*` 目录逐字节备份，再复制到 `daily/`，校验后最后写 `scope.json`。拒绝软链、归属不符、组或其他用户可写的目标、已有 `daily/`、`scope.json` 或 `scope.revoked`。旧目录不更改。导入异常时保持停机，保留现场并核对备份和源文件。如需重做，使用全新空目录，不清除撤权标记。回退前先关停新接入，确认新旧账本间没有遗漏的续办或待确认记录，再恢复旧接入，勿让两者同时办理。

`daily observe` 配置只观察，`daily on` 允许接入端在已授权的原会话执行单次只读续办，`daily off` 关闭日常办理。这些命令仅更改新目录内的开关，不授予权限，也不撤销本地事项提醒。状态显示的是配置，实际生效还需要接入端核实身份与授权。报告保留生成时的状态，当前开关请查 `daily status`。
