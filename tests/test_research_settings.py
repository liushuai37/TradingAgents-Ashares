"""Public web settings are resolved once, then kept with the queued research."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from server.store import Store
from server.settings import patch_preferences, public_settings, resolve_task_config, PreferencesPatch
from server.workflows import validate_retry


class ResearchSettingsTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.store = Store(f"sqlite:///{Path(self.folder.name) / 'tasks.db'}")
        self.addCleanup(self.store.db.dispose)
        self.runtime = {"profiles": ["openai/model-one", "openai/model-two"], "defaultProfile": "openai/model-one",
                        "tushareConfigured": True, "engineVersion": "1.0.0", "limits": {
                            "question": {"steps": 24, "timeMs": 50000}, "agents": {},
                            "output": {"stepTokens": 500, "finalTokens": 500}, "modelStallMs": 30000}}
        mocked = patch("server.settings.read_runtime", return_value=self.runtime)
        self.runtime_call = mocked.start()
        self.addCleanup(mocked.stop)

    def test_settings_persist_and_per_task_overrides_freeze_original_limits(self):
        patch_preferences(self.store, PreferencesPatch(defaultModel="openai/model-two", defaultDepth="quick", maxSteps=12))
        patch_preferences(self.store, PreferencesPatch(defaultMode="tushare"))
        self.assertEqual(public_settings(self.store)["defaults"]["defaultModel"], "openai/model-two")
        config = resolve_task_config(self.store, {"mode": "tushare", "depth": "deep"})
        self.assertEqual(config["limits"]["question"], {"steps": 12, "timeMs": 50000})
        self.assertEqual(config["modelProfile"], "openai/model-two")
        patch_preferences(self.store, PreferencesPatch(defaultModel=None, maxSteps=None))
        self.assertEqual(resolve_task_config(self.store, {"mode":"tushare","depth":"deep"})["modelProfile"], "openai/model-one")
        self.assertEqual(config["limits"]["question"]["steps"], 12)

    def test_offline_snapshot_never_loads_online_runtime(self):
        config = resolve_task_config(self.store, {"mode": "offline"})
        self.assertEqual(config["modelProfile"], "offline-fixture")
        self.assertEqual(config["limits"]["question"]["steps"], 2)
        self.runtime_call.assert_not_called()

    def test_unknown_model_is_rejected_and_depth_respects_operator_ceiling(self):
        with self.assertRaises(HTTPException):
            resolve_task_config(self.store, {"mode":"tushare", "modelProfile": "https://unknown.test/models"})
        patch_preferences(self.store, PreferencesPatch(maxSteps=100))
        result = resolve_task_config(self.store, {"mode": "tushare", "depth":"deep"})
        self.assertEqual(result["limits"]["question"]["steps"], 24)

    def test_review_budget_and_version_are_preserved(self):
        data = {"mode": "tushare", "symbol": "600519.SH", "workflowId": "price-review"}
        patch_preferences(self.store, PreferencesPatch(maxSteps=3))
        with self.assertRaises(HTTPException) as error:
            resolve_task_config(self.store, data)
        self.assertEqual(error.exception.status_code, 422)
        patch_preferences(self.store, PreferencesPatch(maxSteps=4))
        conf = resolve_task_config(self.store, data)
        self.assertEqual(conf["limits"]["question"]["steps"], 4)
        self.assertEqual(conf["workflow"]["id"], "price-review")
        validate_retry(data, conf)
        old_config = {**conf, "workflow": {**conf["workflow"], "version": "uninstalled"}}
        with self.assertRaises(HTTPException) as error:
            validate_retry(data, old_config)
        self.assertEqual(error.exception.status_code, 409)
        validate_retry({"mode": "offline"}, {"source": "offline"})
