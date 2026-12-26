"""The settings registry on the server: the generated copy matches the frontend registry, values are validated with the
same rules, settings saved under the old flat names move to registry keys (and back on a downgrade), and the API refuses
unknown keys and invalid values instead of dropping them."""

import json
import subprocess
from pathlib import Path

from conftest import FRONT, sign_in
from test_agent import start, world  # noqa: F401

from app import settings_registry as reg

ROOT = Path(__file__).resolve().parents[2]


def test_the_api_copy_is_generated_from_the_frontend_registry():
    out = subprocess.run(
        ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e",
         "import { backendJson } from './scripts/settings.mts'; process.stdout.write(backendJson());"],
        cwd=ROOT / "frontend", capture_output=True, text=True, encoding="utf-8", check=True,
    ).stdout
    assert json.loads(out) == reg.registry(), "run npm run settings:sync"


def test_every_default_passes_its_own_rules_and_bad_values_say_why():
    for d in reg.registry()["settings"]:
        assert reg.invalid_reason(d, d["default"]) is None, d["key"]
    assert reg.problems({"editor.fontSize": 40}) == [{"key": "editor.fontSize", "reason": "must be a whole number from 11 to 18"}]
    assert reg.problems({"editor.fontSize": True})[0]["reason"].startswith("must be a whole number")  # a bool isn't a number
    assert reg.problems({"editor.lineNumbers": "sometimes"})[0]["reason"] == 'must be one of "on", "off", "relative"'
    assert reg.problems({"analysis.defaultEngines": []})[0]["reason"].startswith("must be a list of at least 1")
    assert reg.problems({"analysis.defaultEngines": ["review", "review"]})[0]["reason"] == "must not repeat a value"
    assert reg.problems({"git.localClonePaths": {"octo/tiny": "relative/path"}})[0]["reason"].endswith("must be absolute (like C:\\code\\repo or /home/you/repo)")
    assert reg.problems({"git.localClonePaths": {"not a repo": "/x"}})[0]["reason"] == '"not a repo" isn\'t an "owner/name" repository'
    assert reg.problems({"git.localClonePaths": {"octo/tiny": "C:\\code\\tiny", "a/b": "/home/me/b"}}) == []
    assert reg.problems({"keyboard.bindings": [{"command": "Run Scan", "keys": "Mod+R"}]})[0]["reason"].startswith("every binding")
    assert reg.problems({"nope.key": 1}) == [{"key": "nope.key", "reason": "isn't a setting"}]
    assert reg.problems({"editor.fontSize": None}) == []  # null resets


def test_flat_names_move_to_registry_keys_and_back():
    flat = {"editorFontSize": 15, "notify": {"scanCompleted": False, "criticalFinding": True, "validationDone": True},
            "minSeverity": "high", "theme": "light", "prScanRepos": ["octo/tiny"], "tourDone": True}
    moved = reg.migrate_flat(flat)
    assert moved == {"editor.fontSize": 15, "notifications.scanCompleted": False, "notifications.criticalFinding": True,
                     "notifications.validationDone": True, "analysis.severityToShow": "high", "workbench.colorTheme": "light",
                     "git.pullRequestScans": ["octo/tiny"], "workbench.tourDone": True}
    assert reg.migrate_flat(moved) == moved  # running it twice changes nothing
    assert reg.flatten(moved) == flat
    # a setting added with the registry has no flat name: a downgrade drops it, every older value survives
    assert reg.flatten({**moved, "editor.minimap.enabled": False}) == flat


def test_the_api_saves_registry_keys_and_refuses_what_it_cannot_save(client):
    sign_in(client, "settings-registry")
    assert client.get("/settings").json() == {}
    assert client.put("/settings", json={"editor.wordWrap": "on", "editor.tabSize": 2}, headers=FRONT).json() == {"editor.wordWrap": "on", "editor.tabSize": 2}
    assert client.put("/settings", json={"editorFontSize": 14}, headers=FRONT).json()["editor.fontSize"] == 14  # an old name still works

    r = client.put("/settings", json={"editor.tabSize": 3, "editor.cursorStyle": "wide", "made.up": True}, headers=FRONT)
    assert r.status_code == 422
    assert r.json()["detail"] == 'editor.cursorStyle must be one of "line", "line-thin", "block", "block-outline", "underline", "underline-thin"; made.up isn\'t a setting'
    assert client.get("/settings").json()["editor.tabSize"] == 2  # refused as a whole: the valid key wasn't saved either

    assert client.put("/settings", json={"editor.tabSize": None}, headers=FRONT).json() == {"editor.wordWrap": "on", "editor.fontSize": 14}  # null resets


def test_assistant_defaults_from_settings_never_exceed_the_server_ceilings(client, world, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "agent_token_budget", 25_000)
    s = start(client, world)
    assert (s["tokenBudget"], s["prCap"], s["approvalMode"]) == (25_000, settings.agent_pr_cap, "manual")  # nothing set: the server's
    client.put("/settings", json={"assistant.tokenBudget": 200_000, "assistant.prCap": 7, "assistant.defaultApprovalMode": "full"}, headers=FRONT)
    s = start(client, world)
    assert (s["tokenBudget"], s["prCap"], s["approvalMode"]) == (25_000, 7, "manual")  # clamped; a session still starts in Manual
    client.put("/settings", json={"assistant.tokenBudget": 4_000}, headers=FRONT)
    assert start(client, world)["tokenBudget"] == 4_000


def test_value_reads_saved_then_default():
    from app.models import User

    assert reg.value(User(settings={"assistantEnabled": False}), "assistant.enabled") is False  # an unmigrated row reads the same
    assert reg.value(User(settings=None), "assistant.prCap") == 3  # never saved: the registry default


def test_the_glass_effect_only_takes_its_slider_steps():
    ok = [0, 10, 20, 30, 40, 50, 70, 100]
    for v in ok:
        assert reg.problems({"workbench.glassEffect": v}) == [], v
    for bad in [5, 60, 90, -10, 101, 40.0, True, "40"]:  # (None resets a setting to its default)
        reasons = reg.problems({"workbench.glassEffect": bad})
        assert reasons and reasons[0]["reason"] == "must be one of 0, 10, 20, 30, 40, 50, 70, 100", bad
    assert reg.default("workbench.glassEffect") == 40
