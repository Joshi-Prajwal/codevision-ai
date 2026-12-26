"""Per-user settings: stored on the server, validated, and private to the user."""

from conftest import FRONT, sign_in


def test_settings_are_saved_per_user_and_validated(client):
    sign_in(client, "prefs-a")
    assert client.get("/settings").json() == {}  # nothing saved yet: the frontend keeps its defaults
    assert client.put("/settings", json={"editorFontSize": 15, "notify": {"scanCompleted": False, "criticalFinding": True, "validationDone": True}}, headers=FRONT).status_code == 200
    assert client.put("/settings", json={"engines": ["review"]}, headers=FRONT).json() == {
        "editor.fontSize": 15, "notifications.scanCompleted": False, "notifications.criticalFinding": True, "notifications.validationDone": True,
        "analysis.defaultEngines": ["review"],
    }  # a patch merges into what was saved (old flat names are saved under the registry's keys)
    assert client.get("/settings").json()["editor.fontSize"] == 15

    for bad in ({"editorFontSize": 99}, {"engines": []}, {"engines": ["strix"]}, {"minSeverity": "urgent"}, {"nope": 1}, {"defaultBranch": " "}):
        assert client.put("/settings", json=bad, headers=FRONT).status_code == 422, bad
    assert client.put("/settings", json={"editorFontSize": 12}).status_code == 403  # CSRF: no Origin

    client.cookies.clear()
    sign_in(client, "prefs-b")
    assert client.get("/settings").json() == {}  # someone else's settings are not mine
    client.cookies.clear()
    assert client.get("/settings").status_code == 401
