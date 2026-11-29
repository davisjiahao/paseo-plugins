"""personal_core_guard.py 跨仓路径解析与状态生命周期单测（TC-SD001-09）。"""

import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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


if __name__ == "__main__":
    unittest.main()
