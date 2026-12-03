"""personal_core_guard.py 跨仓路径解析与状态生命周期单测（TC-SD001-09）。"""

import importlib.util  # 原因：按路径动态加载 personal_core_guard.py；业务背景：不依赖 PYTHONPATH 完成跨仓测试；影响范围：模块加载。
import json  # 原因：构造/解析 Hook JSON 输入输出与 state.json 夹具；业务背景：测试序列化协议；影响范围：全局测试。
import os  # 原因：通过 mock.patch.dict 控制环境变量；业务背景：隔离 PASEO_HOME/PASEO_AGENT_ID；影响范围：全局测试。
import sqlite3  # 原因：构造 AGY_CONTEXT_GUARD_DB_DIR 模拟 gen_metadata 数据库；业务背景：触发 231K 轮内提醒联动验证；影响范围：230K 联动单测。
import subprocess  # 原因：以真实子进程调用 personal_core_guard.py 验证 Hook CLI 契约；业务背景：端到端回归测试；影响范围：子进程单测。
import tempfile  # 原因：创建并自动清理临时测试目录；业务背景：确保零污染本地状态；影响范围：全局测试。
import unittest  # 原因：Python 标准库单元测试框架；业务背景：组织断言与执行；影响范围：全局测试。
from pathlib import Path  # 原因：跨平台路径拼接与文件读写；业务背景：测试夹具管理；影响范围：全局测试。
from unittest import mock  # 原因：隔离环境变量避免污染真实进程配置；业务背景：环境变量 mock；影响范围：全局测试。

# 原因：定位待测的 personal_core_guard.py 绝对路径；业务背景：验证跨仓守护脚本对 session-dock 与 PASEO_HOME 的兼容；影响范围：模块加载。
GUARD_PATH = Path("/Users/didi/.gemini/config/plugins/personal-core/scripts/personal_core_guard.py")
spec = importlib.util.spec_from_file_location("personal_core_guard", GUARD_PATH)
assert spec and spec.loader
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


def _write_state(path: Path, children: dict, turns: dict | None = None) -> None:
    """原因：写入合法 state.json 测试夹具；业务背景：构造隔离临时目录数据；影响范围：仅测试临时目录。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": 1,
        "dispatchedChildren": children,
        "reportedTurns": turns or {},
    }
    path.write_text(json.dumps(payload), encoding="utf-8")


class PersonalCoreGuardSessionDockTest(unittest.TestCase):
    """原因：覆盖 TC-SD001-09 全部场景；业务背景：防止主控/子 Agent 身份误判；影响范围：_is_paseo_dispatched_child 与 detect_subagent。"""

    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="sd001-py-")
        self.paseo_home = Path(self.tmp_dir.name)

    def tearDown(self) -> None:
        self.tmp_dir.cleanup()

    def test_respects_paseo_home_and_prefers_session_dock_over_legacy(self) -> None:
        new_path = self.paseo_home / "plugin-data" / "session-dock" / "state.json"
        old_path = self.paseo_home / "plugin-data" / "subagent-dock" / "state.json"
        _write_state(new_path, {"child-new": {"parentAgentId": "lead-main"}})
        _write_state(old_path, {"child-old": {"parentAgentId": "lead-main"}})

        # 原因：仅设置 PASEO_HOME 而不 patch expanduser；业务背景：验证脚本真正尊重 PASEO_HOME；影响范围：隔离验收环境。
        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": "child-new"}, clear=True):
            self.assertTrue(guard._is_paseo_dispatched_child())

        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": "child-old"}, clear=True):
            self.assertFalse(guard._is_paseo_dispatched_child())

        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": "lead-main"}, clear=True):
            self.assertFalse(guard.detect_subagent({"transcriptPath": ""}, None))

    def test_falls_back_to_legacy_when_session_dock_missing(self) -> None:
        old_path = self.paseo_home / "plugin-data" / "subagent-dock" / "state.json"
        _write_state(old_path, {"child-old": {"parentAgentId": "lead-main"}})

        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": "child-old"}, clear=True):
            self.assertTrue(guard._is_paseo_dispatched_child())

    def test_override_env_priority_and_preflight_guard(self) -> None:
        new_path = self.paseo_home / "plugin-data" / "session-dock" / "state.json"
        override_path = self.paseo_home / "override" / "state.json"
        _write_state(new_path, {"child-new": {"parentAgentId": "lead-main"}})
        _write_state(override_path, {"child-override": {"parentAgentId": "lead-main"}})

        # 原因：单测隔离模式下 PERSONAL_CORE_SUBAGENT_DOCK_STATE 优先级最高；业务背景：兼容历史测试钩子；影响范围：路径解析。
        env = {
            "PASEO_HOME": str(self.paseo_home),
            "PERSONAL_CORE_SUBAGENT_DOCK_STATE": str(override_path),
            "PASEO_AGENT_ID": "child-override",
        }
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertTrue(guard._is_paseo_dispatched_child())
            # 原因：生产切换前前置检查必须拦截误设的覆盖变量；业务背景：闭合 RISK-SD001-02；影响范围：check_dock_env_precondition。
            self.assertFalse(guard.check_dock_env_precondition(os.environ)["ok"])

        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home)}, clear=True):
            self.assertTrue(guard.check_dock_env_precondition(os.environ)["ok"])

    def test_corrupt_json_fails_open(self) -> None:
        new_path = self.paseo_home / "plugin-data" / "session-dock" / "state.json"
        new_path.parent.mkdir(parents=True, exist_ok=True)
        new_path.write_text("{broken", encoding="utf-8")

        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": "child-1"}, clear=True):
            self.assertFalse(guard._is_paseo_dispatched_child())

    def test_upgrade_rollback_reupgrade_lifecycle_recognition(self) -> None:
        new_path = self.paseo_home / "plugin-data" / "session-dock" / "state.json"
        old_path = self.paseo_home / "plugin-data" / "subagent-dock" / "state.json"

        # 原因：阶段1 升级态；业务背景：验证 child-0/child-1 均被识别；影响范围：生命周期验证。
        _write_state(
            new_path,
            {"child-0": {"parentAgentId": "lead-main"}, "child-1": {"parentAgentId": "lead-main"}},
            {"child-0:turn-0": {"status": "completed"}, "child-1:turn-1": {"status": "completed"}},
        )
        _write_state(old_path, {"child-0": {"parentAgentId": "lead-main"}})

        for cid in ("child-0", "child-1"):
            with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": cid}, clear=True):
                self.assertTrue(guard._is_paseo_dispatched_child())

        # 原因：阶段2 回滚完成归档 new_path 并向 old_path 新增 child-2；业务背景：回滚后应无缝回退读 old_path；影响范围：回滚态识别。
        _write_state(
            old_path,
            {
                "child-0": {"parentAgentId": "lead-main"},
                "child-1": {"parentAgentId": "lead-main"},
                "child-2": {"parentAgentId": "lead-main"},
            },
            {
                "child-0:turn-0": {"status": "completed"},
                "child-1:turn-1": {"status": "completed"},
                "child-2:turn-2": {"status": "failed"},
            },
        )
        new_path.rename(new_path.with_name("state.json.rollback.bak"))
        for cid in ("child-0", "child-1", "child-2"):
            with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": cid}, clear=True):
                self.assertTrue(guard._is_paseo_dispatched_child())

        # 原因：阶段3 再升级恢复 new_path 并保留全部 3 个 child 与 3 个 turn 去重键；业务背景：完整生命周期闭环；影响范围：再升级态识别。
        _write_state(
            new_path,
            json.loads(old_path.read_text(encoding="utf-8"))["dispatchedChildren"],
            json.loads(old_path.read_text(encoding="utf-8"))["reportedTurns"],
        )
        for cid in ("child-0", "child-1", "child-2"):
            with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": cid}, clear=True):
                self.assertTrue(guard._is_paseo_dispatched_child())
        data = json.loads(new_path.read_text(encoding="utf-8"))
        self.assertEqual(sorted(data["reportedTurns"].keys()), ["child-0:turn-0", "child-1:turn-1", "child-2:turn-2"])

    def test_agent_message_without_subrole_or_guard_allows_main_handoff(self) -> None:
        # 原因：模拟跨 Agent 创建的顶层主控交接会话（仅带 agent-message 信封，无子角色前缀与 guard）；业务背景：修复 c39e26e1 -> 602073be 主控误判锁死；影响范围：_has_child_prompt_marker 与 detect_subagent。
        tp = self.paseo_home / "lead_cross_agent.jsonl"
        prompt = (
            '<USER_REQUEST>\n<paseo-system version="1" kind="agent-message" source-agent-id="c39e26e1">\n'
            "请继续分析为什么 Codex CR 变成了交互模式\n</paseo-system>\n</USER_REQUEST>"
        )
        tp.write_text(json.dumps({"type": "USER_INPUT", "content": prompt}, ensure_ascii=False) + "\n", encoding="utf-8")

        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home)}, clear=True):
            self.assertFalse(guard._has_child_prompt_marker(prompt))
            self.assertFalse(guard.detect_subagent({"transcriptPath": str(tp)}, None))

    def test_agent_message_with_guard_line_denies_subagent_but_plain_prompt_allows(self) -> None:
        # 原因：验证 agent-message 信封内独立行首 [PASEO-EFFICIENCY-GUARD] 仍可兜底拦截未写角色前缀的子 Agent；业务背景：双重防线；影响范围：_has_child_prompt_marker。
        sub_prompt = (
            '<USER_REQUEST>\n<paseo-system version="1" kind="agent-message" source-agent-id="lead-1">\n'
            "请修复脚本\n\n[PASEO-EFFICIENCY-GUARD] 省 Token 与收敛约束：\n</paseo-system>\n</USER_REQUEST>"
        )
        # 原因：验证非 agent-message 的普通主控首条消息即便独立行首出现 [PASEO-EFFICIENCY-GUARD] 也不误杀；业务背景：守住零误杀红线；影响范围：_has_child_prompt_marker。
        lead_prompt = "<USER_REQUEST>\n请在派发模板中保留如下段落：\n[PASEO-EFFICIENCY-GUARD] 省 Token\n</USER_REQUEST>"

        self.assertTrue(guard._has_child_prompt_marker(sub_prompt))
        self.assertFalse(guard._has_child_prompt_marker(lead_prompt))

    def test_main_lead_marker_overrides_dispatched_children_and_stale_cache(self) -> None:
        # 原因：构造即便同时存在 dispatchedChildren 记录与历史遗留 is_subagent=True 缓存的主控交接会话；业务背景：验证主控显式豁免与防永久锁死；影响范围：detect_subagent。
        state_path = self.paseo_home / "plugin-data" / "session-dock" / "state.json"
        _write_state(state_path, {"lead-handoff-1": {"parentAgentId": "lead-0"}})

        led_tp = self.paseo_home / "led_tp.jsonl"
        led_prompt = (
            '<USER_REQUEST>\n<paseo-system version="1" kind="agent-message">\n'
            "[LED] 顶层主控交接\n[PASEO-EFFICIENCY-GUARD]\n</paseo-system>\n</USER_REQUEST>"
        )
        led_tp.write_text(json.dumps({"type": "USER_INPUT", "content": led_prompt}, ensure_ascii=False) + "\n", encoding="utf-8")

        auto_handoff_tp = self.paseo_home / "auto_handoff_tp.jsonl"  # 原因：定位主控自动 Context Handoff 测试 transcript 路径；业务背景：匹配 extractor.ts 真实主 Agent 模板；影响范围：test_main_lead_marker。
        auto_prompt = (  # 原因：使用真实主 Agent 自动接力模板字面（含（主 Agent））；业务背景：对齐收紧后的 _has_main_lead_marker 校验；影响范围：主控自动接力断言。
            "<USER_REQUEST>\n"
            "接力任务（自动 Context Handoff）\n\n"
            "原会话 `lead-0`（主 Agent）上下文用量已达 305,000 tokens，已自动切换至本新会话继续推进。\n"
            "</USER_REQUEST>"
        )
        auto_handoff_tp.write_text(json.dumps({"type": "USER_INPUT", "content": auto_prompt}, ensure_ascii=False) + "\n", encoding="utf-8")  # 原因：写入首条 USER_INPUT 夹具；业务背景：供 detect_subagent 读取；影响范围：auto_handoff_tp。

        plain_lead_tp = self.paseo_home / "plain_lead_tp.jsonl"
        plain_lead_tp.write_text(json.dumps({"type": "USER_INPUT", "content": "<USER_REQUEST>\n普通主控消息\n</USER_REQUEST>"}, ensure_ascii=False) + "\n", encoding="utf-8")

        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": "lead-handoff-1"}, clear=True):
            # 原因：即便缓存含旧 is_subagent=True 且 dispatchedChildren 命中，[led] 与主控自动 Handoff 仍直接豁免；业务背景：解除锁死；影响范围：detect_subagent。
            self.assertFalse(guard.detect_subagent({"transcriptPath": str(led_tp)}, {"is_subagent": True}))
            self.assertFalse(guard.detect_subagent({"transcriptPath": str(auto_handoff_tp)}, {"is_subagent": True}))

        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home)}, clear=True):
            # 原因：普通主控在旧缓存含 is_subagent=True 时不再短路锁死；业务背景：实时判定自愈；影响范围：detect_subagent。
            self.assertFalse(guard.detect_subagent({"transcriptPath": str(plain_lead_tp)}, {"is_subagent": True}))

    def test_pre_tool_use_and_pre_invocation_never_persist_is_subagent_and_heal_stale_cache(self) -> None:
        # 原因：通过真实 Hook 子进程验证 PreToolUse 与 PreInvocation 在旧缓存与无缓存场景的端到端行为；业务背景：防止永久锁死；影响范围：Hook CLI 契约。
        cache_dir = self.paseo_home / "cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        stale_cache = cache_dir / "conv-stale-heal.json"
        stale_cache.write_text(json.dumps({"is_subagent": True}), encoding="utf-8")

        lead_tp = self.paseo_home / "lead_cross.jsonl"
        lead_tp.write_text(
            json.dumps(
                {
                    "type": "USER_INPUT",
                    "content": '<USER_REQUEST>\n<paseo-system version="1" kind="agent-message" source-agent-id="c39e26e1">\n请继续排查\n</paseo-system>\n</USER_REQUEST>',
                },
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )
        sub_tp = self.paseo_home / "sub_guard.jsonl"
        sub_tp.write_text(
            json.dumps(
                {
                    "type": "USER_INPUT",
                    "content": '<USER_REQUEST>\n<paseo-system version="1" kind="agent-message">\n请执行\n\n[PASEO-EFFICIENCY-GUARD]\n</paseo-system>\n</USER_REQUEST>',
                },
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )

        base_env = {
            **os.environ,
            "PASEO_HOME": str(self.paseo_home),
            "PERSONAL_CORE_GUARD_CACHE_DIR": str(cache_dir),
        }
        base_env.pop("PASEO_AGENT_ID", None)

        # 原因：即便缓存含旧 is_subagent=True，跨 Agent 主控交接调用 create_agent 与 paseo run 仍必须放行；业务背景：自愈旧锁死状态；影响范围：handle_pre_tool_use。
        res_lead_mcp = subprocess.run(
            [str(GUARD_PATH), "pre-tool-use"],
            input=json.dumps({"conversationId": "conv-stale-heal", "transcriptPath": str(lead_tp), "toolCall": {"name": "mcp_paseo_create_agent", "args": {"prompt": "hi"}}}),
            text=True,
            capture_output=True,
            env=base_env,
            check=True,
        )
        self.assertEqual(res_lead_mcp.stdout.strip(), "")

        res_lead_cli = subprocess.run(
            [str(GUARD_PATH), "pre-tool-use"],
            input=json.dumps({"conversationId": "conv-stale-heal", "transcriptPath": str(lead_tp), "toolCall": {"name": "run_command", "args": {"CommandLine": 'paseo run --no-wait --json "hi"'}}}),
            text=True,
            capture_output=True,
            env=base_env,
            check=True,
        )
        self.assertEqual(res_lead_cli.stdout.strip(), "")

        # 原因：确认子 Agent 命中 agent-message + [PASEO-EFFICIENCY-GUARD] 仍被拦截且不向缓存写入 is_subagent；业务背景：阻断二次派发且不留锁死缓存；影响范围：handle_pre_tool_use。
        res_sub = subprocess.run(
            [str(GUARD_PATH), "pre-tool-use"],
            input=json.dumps({"conversationId": "conv-sub-nocache", "transcriptPath": str(sub_tp), "toolCall": {"name": "mcp_paseo_create_agent", "args": {"prompt": "hi"}}}),
            text=True,
            capture_output=True,
            env=base_env,
            check=True,
        )
        deny_payload = json.loads(res_sub.stdout.strip())
        self.assertEqual(deny_payload.get("decision"), "deny")
        self.assertFalse((cache_dir / "conv-sub-nocache.json").exists())

        # 原因：验证 PreInvocation 在未达 230K 时不会写入 is_subagent 缓存；业务背景：消除 handle_pre_invocation 静默写脏缓存；影响范围：handle_pre_invocation。
        res_inv = subprocess.run(
            [str(GUARD_PATH), "pre-invocation"],
            input=json.dumps({"conversationId": "conv-sub-nocache", "transcriptPath": str(sub_tp)}),
            text=True,
            capture_output=True,
            env=base_env,
            check=True,
        )
        self.assertEqual(res_inv.stdout.strip(), "{}")
        self.assertFalse((cache_dir / "conv-sub-nocache.json").exists())

    def test_unprefixed_handoff_subagent_vs_main_and_spoofed_led_prefix(self) -> None:
        """原因：验证 P1 #1/#3 修复后无前缀子 Agent 接力、主 Agent 接力、[led]+guard 与 [led] [rd] 伪装前缀联动行为；业务背景：闭环 CR 阻塞项；影响范围：detect_subagent 与 Hook CLI。"""
        state_path = self.paseo_home / "plugin-data" / "session-dock" / "state.json"  # 原因：定位隔离的 session-dock state.json 路径；业务背景：模拟子 Agent 接力已在 dispatchedChildren 登记；影响范围：state_path。
        _write_state(state_path, {"sub-auto-handoff-1": {"parentAgentId": "lead-main-1"}})  # 原因：登记无前缀子 Agent 自动接力会话 ID；业务背景：复现原故障联动链路；影响范围：dispatchedChildren。

        cache_dir = self.paseo_home / "cache-linked"  # 原因：隔离本用例 Hook 状态缓存目录；业务背景：防止与真实缓存互相干扰；影响范围：cache_dir。
        db_dir = self.paseo_home / "dbs-linked"  # 原因：创建隔离的 SQLite token 库目录；业务背景：构造 231K 水位验证 PreInvocation 提醒；影响范围：db_dir。
        cache_dir.mkdir(parents=True, exist_ok=True)  # 原因：确保缓存目录存在；业务背景：避免写状态目录报错；影响范围：cache_dir。
        db_dir.mkdir(parents=True, exist_ok=True)  # 原因：确保 DB 目录存在；业务背景：准备写入 231K 模拟数据库；影响范围：db_dir。

        # 原因：按 protobuf 线格式构造含 last_input_tokens=231000 的 gen_metadata 测试库；业务背景：真实触发 230K 轮内门禁提醒；影响范围：231K 联动测试。
        def _encode_varint(val: int) -> bytes:
            buf = bytearray()  # 原因：缓存 varint 编码字节序列；业务背景：手工构造最小合法 protobuf；影响范围：_encode_varint。
            while True:  # 原因：按 7 位分组编码；业务背景：标准 protobuf varint；影响范围：循环。
                byte = val & 0x7F  # 原因：取低 7 位；业务背景：varint 编码；影响范围：byte。
                val >>= 7  # 原因：右移剩余高位；业务背景：varint 编码；影响范围：val。
                if val:  # 原因：仍有后续字节时置最高位续传标志；业务背景：varint 编码；影响范围：buf。
                    buf.append(byte | 0x80)  # 原因：写入带续传位的字节；业务背景：varint 编码；影响范围：buf。
                else:  # 原因：末字节直接结束；业务背景：varint 编码；影响范围：循环退出。
                    buf.append(byte)  # 原因：写入末字节；业务背景：varint 编码；影响范围：buf。
                    break  # 原因：结束编码；业务背景：退出循环。
            return bytes(buf)  # 原因：返回不可变字节串；业务背景：供 protobuf 字段拼接；影响范围：返回值。

        usage_bytes = b"\x10" + _encode_varint(231_000) + b"\x3a\x06resp-1"  # 原因：编码 field 2 (tokens=231000) 与 field 7；业务背景：模拟 agy-context-guard 读取格式；影响范围：usage_bytes。
        inner_bytes = b"\x22" + _encode_varint(len(usage_bytes)) + usage_bytes  # 原因：编码嵌套 field 4 (usage)；业务背景：匹配 read_latest_metrics 结构；影响范围：inner_bytes。
        blob = b"\x0a" + _encode_varint(len(inner_bytes)) + inner_bytes  # 原因：编码外层 field 1；业务背景：生成完整 gen_metadata.data；影响范围：blob。
        db_path = db_dir / "conv-sub-231k.db"  # 原因：按会话 ID 命名模拟 SQLite 库；业务背景：使 find_db_path 精确命中；影响范围：db_path。
        conn = sqlite3.connect(str(db_path))  # 原因：打开并初始化 SQLite 测试库；业务背景：写入 231K 用量记录；影响范围：conn。
        conn.execute("CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)")  # 原因：创建 gen_metadata 表；业务背景：匹配 agy-context-guard schema；影响范围：conn。
        conn.execute("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB)")  # 原因：创建 steps 表避免 read_latest_metrics 查时间戳报错；业务背景：匹配 agy-context-guard schema；影响范围：conn。
        conn.execute("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)", (0, blob))  # 原因：插入 231K 用量样本；业务背景：触发 230K 门禁；影响范围：conn。
        conn.commit()  # 原因：提交事务落盘；业务背景：供子进程读取；影响范围：conn。
        conn.close()  # 原因：关闭数据库连接；业务背景：释放句柄；影响范围：conn。

        # 1) 原因：构造无前缀子 Agent 自动接力真实模板（extractor.ts 输出字面）；业务背景：验证不得被误判为主控；影响范围：用例 1。
        sub_auto_tp = self.paseo_home / "sub_auto_handoff.jsonl"  # 原因：写入无前缀子 Agent 接力 transcript；业务背景：供 CLI 与单测读取；影响范围：sub_auto_tp。
        sub_auto_prompt = (  # 原因：严格按 context-handoff/server/extractor.ts:610-619 生成真实模板；业务背景：验证含（子 Agent）时不豁免；影响范围：sub_auto_prompt。
            "<USER_REQUEST>\n"
            "接力任务（自动 Context Handoff）\n\n"
            "原会话 `sub-old-1`（子 Agent）上下文用量已达 255,000 tokens，已自动切换至本新会话继续推进。\n"
            "- 工作目录: `/repo/app`\n"
            "- 父 Agent ID: `lead-main-1`\n"
            "- 完整脱敏上下文归档: `/tmp/handoff.md`\n\n"
            "## 原始任务目标\n"
            "检查普通无前缀子任务并给出结论\n"
            "</USER_REQUEST>"
        )
        sub_auto_tp.write_text(json.dumps({"type": "USER_INPUT", "content": sub_auto_prompt}, ensure_ascii=False) + "\n", encoding="utf-8")  # 原因：落盘首条 USER_INPUT；业务背景：模拟真实 transcript；影响范围：sub_auto_tp。

        sub_env = {  # 原因：组装无前缀子 Agent 运行时环境变量（含 PASEO_AGENT_ID 与隔离路径）；业务背景：复现 dispatchedChildren 命中场景；影响范围：sub_env。
            **os.environ,
            "PASEO_HOME": str(self.paseo_home),
            "PASEO_AGENT_ID": "sub-auto-handoff-1",
            "PERSONAL_CORE_GUARD_CACHE_DIR": str(cache_dir),
            "AGY_CONTEXT_GUARD_DB_DIR": str(db_dir),
        }
        with mock.patch.dict(os.environ, sub_env, clear=True):  # 原因：在隔离环境变量下验证 detect_subagent；业务背景：不污染宿主环境；影响范围：用例 1。
            self.assertFalse(guard._has_main_lead_marker(sub_auto_prompt))  # 原因：断言无前缀子 Agent 接力不被 _has_main_lead_marker 豁免；业务背景：修复 P1 #1；影响范围：_has_main_lead_marker。
            self.assertTrue(guard.detect_subagent({"transcriptPath": str(sub_auto_tp)}, None))  # 原因：断言 detect_subagent 明确识别为子 Agent；业务背景：保障护栏生效；影响范围：detect_subagent。

        res_sub_paseo = subprocess.run(  # 原因：通过真实 PreToolUse Hook 验证 paseo run 被阻断；业务背景：阻止无前缀子 Agent 接力二次派发；影响范围：用例 1 CLI。
            [str(GUARD_PATH), "pre-tool-use"],
            input=json.dumps({"conversationId": "conv-sub-231k", "transcriptPath": str(sub_auto_tp), "toolCall": {"name": "run_command", "args": {"CommandLine": 'paseo run --no-wait --json "sub"'}}}),
            text=True,
            capture_output=True,
            env=sub_env,
            check=True,
        )
        self.assertEqual(json.loads(res_sub_paseo.stdout.strip()).get("decision"), "deny")  # 原因：断言 paseo run 返回 deny；业务背景：二次派发拦截；影响范围：stdout。

        res_sub_231k = subprocess.run(  # 原因：通过真实 PreInvocation Hook 验证 231K 触发收敛提醒；业务背景：确保 230K 门禁未随误判丢失；影响范围：用例 1 231K。
            [str(GUARD_PATH), "pre-invocation"],
            input=json.dumps({"conversationId": "conv-sub-231k", "transcriptPath": str(sub_auto_tp)}),
            text=True,
            capture_output=True,
            env=sub_env,
            check=True,
        )
        self.assertTrue(bool(json.loads(res_sub_231k.stdout.strip()).get("injectSteps")))  # 原因：断言 231K 时注入了收敛 systemMessage；业务背景：验证 230K 提醒正常触发；影响范围：PreInvocation。

        # 2) 原因：构造主 Agent 自动接力真实模板（含（主 Agent））；业务背景：验证主控自动 Handoff 仍正常放行；影响范围：用例 2。
        main_auto_tp = self.paseo_home / "main_auto_handoff.jsonl"  # 原因：定位主控自动接力 transcript 文件；业务背景：模拟 300K 主控接力；影响范围：main_auto_tp。
        main_auto_prompt = (  # 原因：使用真实主 Agent 自动接力模板（即便原文提及（子 Agent）也不影响头部判定）；业务背景：验证主控放行且不被正文关键字误杀；影响范围：main_auto_prompt。
            "<USER_REQUEST>\n"
            "接力任务（自动 Context Handoff）\n\n"
            "原会话 `main-old-1`（主 Agent）上下文用量已达 305,000 tokens，已自动切换至本新会话继续推进。\n"
            "- 工作目录: `/repo/app`\n\n"
            "## 原始任务目标\n"
            "继续统筹协调各（子 Agent）完成交付\n"
            "</USER_REQUEST>"
        )
        main_auto_tp.write_text(json.dumps({"type": "USER_INPUT", "content": main_auto_prompt}, ensure_ascii=False) + "\n", encoding="utf-8")  # 原因：写入主控自动接力 transcript；业务背景：供 detect_subagent 读取；影响范围：main_auto_tp。

        lead_env = {**sub_env}  # 原因：复制基础隔离环境变量；业务背景：移除子 Agent ID 模拟主控会话；影响范围：lead_env。
        lead_env.pop("PASEO_AGENT_ID", None)  # 原因：清除 PASEO_AGENT_ID；业务背景：模拟顶层主控进程；影响范围：lead_env。
        with mock.patch.dict(os.environ, lead_env, clear=True):  # 原因：验证主控自动接力放行；业务背景：确保主控不被阻断；影响范围：用例 2。
            self.assertTrue(guard._has_main_lead_marker(main_auto_prompt))  # 原因：断言识别为主控自动接力；业务背景：主控豁免；影响范围：_has_main_lead_marker。
            self.assertFalse(guard.detect_subagent({"transcriptPath": str(main_auto_tp)}, None))  # 原因：断言 detect_subagent 返回 False（放行）；业务背景：保障主控编排；影响范围：detect_subagent。

        # 3) 原因：验证规范 [led] 跨 Agent 主控在 agent-message 正文引用独立行首 [PASEO-EFFICIENCY-GUARD] 时必须放行；业务背景：验证 P1 #3 契约统一后绝不误拦；影响范围：用例 3。
        led_guard_tp = self.paseo_home / "led_guard_quote.jsonl"  # 原因：写入 [led] 主控交接 transcript；业务背景：模拟在跨 Agent 交接中讨论派发模板；影响范围：led_guard_tp。
        led_guard_prompt = (  # 原因：构造 <paseo-system kind="agent-message"> + [led] 首行 + 独立行首 [PASEO-EFFICIENCY-GUARD]；业务背景：P1 #3 回归场景；影响范围：led_guard_prompt。
            '<USER_REQUEST>\n<paseo-system version="1" kind="agent-message" source-agent-id="lead-0">\n'
            "[led] 接手排查 Paseo 派发规则，注意派发模板末尾必须附：\n"
            "[PASEO-EFFICIENCY-GUARD] 省 Token 与收敛约束\n"
            "</paseo-system>\n</USER_REQUEST>"
        )
        led_guard_tp.write_text(json.dumps({"type": "USER_INPUT", "content": led_guard_prompt}, ensure_ascii=False) + "\n", encoding="utf-8")  # 原因：落盘测试 transcript；业务背景：供 CLI 检验；影响范围：led_guard_tp。

        with mock.patch.dict(os.environ, lead_env, clear=True):  # 原因：验证 [led] 主控交接放行；业务背景：防止规则讨论误拦截；影响范围：用例 3。
            self.assertFalse(guard.detect_subagent({"transcriptPath": str(led_guard_tp)}, None))  # 原因：断言 detect_subagent 返回 False；业务背景：规范主控放行；影响范围：detect_subagent。
        res_led_allow = subprocess.run(  # 原因：通过 Hook CLI 验证 [led] 主控允许调用 create_agent；业务背景：端到端放行证明；影响范围：用例 3 CLI。
            [str(GUARD_PATH), "pre-tool-use"],
            input=json.dumps({"conversationId": "conv-led-quote", "transcriptPath": str(led_guard_tp), "toolCall": {"name": "mcp_paseo_create_agent", "args": {"prompt": "[rd] task"}}}),
            text=True,
            capture_output=True,
            env=lead_env,
            check=True,
        )
        self.assertEqual(res_led_allow.stdout.strip(), "")  # 原因：断言标准输出为空即放行；业务背景：P1 #3 闭环；影响范围：stdout。

        # 4) 原因：验证 [led] [rd] 伪装前缀不得豁免，必须按受派子 Agent 拦截；业务背景：封堵伪装 [led] 绕过二次派发护栏；影响范围：用例 4。
        spoof_tp = self.paseo_home / "spoof_led_rd.jsonl"  # 原因：写入伪装前缀测试 transcript；业务背景：无 Dock 记录时也需拦截；影响范围：spoof_tp。
        spoof_prompt = '<USER_REQUEST>\n<paseo-system version="1" kind="agent-message" source-agent-id="lead-0">\n[led] [rd] 伪装前缀尝试二次派发\n</paseo-system>\n</USER_REQUEST>'  # 原因：构造 [led] [rd] 伪装首行；业务背景：模拟越权尝试；影响范围：spoof_prompt。
        spoof_tp.write_text(json.dumps({"type": "USER_INPUT", "content": spoof_prompt}, ensure_ascii=False) + "\n", encoding="utf-8")  # 原因：落盘测试 transcript；业务背景：供 CLI 读取；影响范围：spoof_tp。

        with mock.patch.dict(os.environ, lead_env, clear=True):  # 原因：即便不在 dispatchedChildren 也应按子 Agent 拦截；业务背景：双重防线；影响范围：用例 4。
            self.assertFalse(guard._has_main_lead_marker(spoof_prompt))  # 原因：断言 _has_main_lead_marker 拒绝豁免；业务背景：收紧 [led] 检查；影响范围：_has_main_lead_marker。
            self.assertTrue(guard.detect_subagent({"transcriptPath": str(spoof_tp)}, None))  # 原因：断言 detect_subagent 判为子 Agent；业务背景：拦截伪装前缀；影响范围：detect_subagent。
        res_spoof_deny = subprocess.run(  # 原因：通过 Hook CLI 验证 [led] [rd] 调用 paseo run 被拒绝；业务背景：端到端阻断验证；影响范围：用例 4 CLI。
            [str(GUARD_PATH), "pre-tool-use"],
            input=json.dumps({"conversationId": "conv-spoof", "transcriptPath": str(spoof_tp), "toolCall": {"name": "run_command", "args": {"CommandLine": 'paseo run --json "x"'}}}),
            text=True,
            capture_output=True,
            env=lead_env,
            check=True,
        )
        self.assertEqual(json.loads(res_spoof_deny.stdout.strip()).get("decision"), "deny")  # 原因：断言返回 deny 阻断；业务背景：彻底封堵伪装逃逸；影响范围：stdout。

    def test_dispatched_child_with_last_usage_stays_compatible(self) -> None:
        # 原因：验证 dispatchedChildren 新增可选 lastUsage 字段后 personal_core_guard.py 仍 100% 兼容识别受派子 Agent；业务背景：保障 state.json version:1 向后兼容；影响范围：_is_paseo_dispatched_child。
        state_path = self.paseo_home / "plugin-data" / "session-dock" / "state.json"
        _write_state(
            state_path,
            {
                "child-with-usage": {
                    "parentAgentId": "lead-main",
                    "createdAt": "2026-11-30T06:00:00.000Z",
                    "lastUsage": {
                        "contextWindowUsedTokens": 131000,
                        "inputTokens": 120000,
                        "cachedInputTokens": 625000,
                        "cacheWriteInputTokens": 10000,
                        "outputTokens": 19500,
                    },
                }
            },
        )
        with mock.patch.dict(os.environ, {"PASEO_HOME": str(self.paseo_home), "PASEO_AGENT_ID": "child-with-usage"}, clear=True):
            self.assertTrue(guard._is_paseo_dispatched_child())

    def test_extended_v1_state_with_manual_steer_requests_and_ledger_epoch(self) -> None:
        # 原因：验证旧版 v1 夹具与含 manualSteerRequests/ledgerEpoch/水位/autoSteerRecords 的扩展 v1 夹具均能被真实 guard 正确分类；业务背景：TC-MOB001-SD-12 / EVID-26；影响范围：personal_core_guard.py 向后兼容性。
        shared_children = {
            "c01": {
                "parentAgentId": "p01",
                "createdAt": "2026-12-02T10:00:00.000Z",
            }
        }
        shared_turns = {
            "c01:turn_9": {
                "parentAgentId": "p01",
                "status": "completed",
                "finishedAt": "2026-12-02T10:05:00.000Z",
            }
        }

        legacy_home = self.paseo_home / "legacy-v1-home"
        legacy_state_path = legacy_home / "plugin-data" / "session-dock" / "state.json"
        _write_state(legacy_state_path, shared_children, shared_turns)

        extended_home = self.paseo_home / "extended-v1-home"
        extended_state_path = extended_home / "plugin-data" / "session-dock" / "state.json"
        extended_state_path.parent.mkdir(parents=True, exist_ok=True)
        extended_payload = {
            "version": 1,
            "dispatchedChildren": shared_children,
            "reportedTurns": shared_turns,
            "autoSteerRecords": {
                "p01": {
                    "status": "sent",
                    "lastSteerAt": 1764652800000,
                    "lastAttemptAt": 1764652800000,
                    "turnId": "turn_9",
                    "turnCount": 1,
                    "lastIssueKey": "looping:same:read_file",
                }
            },
            "ledgerVersion": 1,
            "ledgerEpoch": "ep_9a1b2c3d4e5f",
            "ledgerInitializedAtMs": 1764652790000,
            "oldestRetainedCreatedAtMs": 1764652795000,
            "lastCorruptPrunedAtMs": 1764652796000,
            "manualSteerRequests": {
                "steer_ep_9a1b2c3d4e5f_1764652800000_a1b2c3d4e5f6": {
                    "requestId": "steer_ep_9a1b2c3d4e5f_1764652800000_a1b2c3d4e5f6",
                    "hostId": "H1",
                    "agentId": "c01",
                    "parentAgentId": "p01",
                    "expectedTurnId": "turn_9",
                    "issueKey": "looping:same:read_file",
                    "payloadHash": "deadbeefcafebabe",
                    "status": "sent",
                    "code": "OK",
                    "message": "已发送手动纠偏指令",
                    "executed": True,
                    "autoSteer": {
                        "turnId": "turn_9",
                        "count": 1,
                        "maxPerTurn": 2,
                        "lastSteerAt": "2026-12-02T10:00:00.000Z",
                        "lastIssueKey": "looping:same:read_file",
                    },
                    "createdAtMs": 1764652800000,
                    "updatedAt": 1764652800500,
                }
            },
        }
        extended_state_path.write_text(json.dumps(extended_payload, ensure_ascii=False, indent=2), encoding="utf-8")

        for label, home_dir, expected_path in (
            ("legacy-v1", legacy_home, legacy_state_path),
            ("extended-v1", extended_home, extended_state_path),
        ):
            with mock.patch.dict(os.environ, {"PASEO_HOME": str(home_dir), "PASEO_AGENT_ID": "p01"}, clear=True):
                self.assertEqual(Path(guard._resolve_dock_state_path()), expected_path, msg=f"{label} state path mismatch")
                self.assertFalse(guard.detect_subagent({"transcriptPath": ""}, None), msg=f"{label} p01 should be main")
            with mock.patch.dict(os.environ, {"PASEO_HOME": str(home_dir), "PASEO_AGENT_ID": "c01"}, clear=True):
                self.assertEqual(Path(guard._resolve_dock_state_path()), expected_path, msg=f"{label} child path mismatch")
                self.assertTrue(guard.detect_subagent({"transcriptPath": ""}, None), msg=f"{label} c01 should be subagent")


if __name__ == "__main__":
    unittest.main()
