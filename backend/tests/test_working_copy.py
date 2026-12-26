"""The source control view's working copy: edits kept on the server, staged per file or hunk, discarded, imported from the
assistant's change set, and committed as ONE commit on a codevision/fix-* branch with one pull request, only with the
developer's approval of exactly the staged changes. GitHub is faked; nothing reaches the network."""

import base64

import pytest
from ai_helpers import SOURCE, TOKEN, build_world, use_github
from conftest import FRONT, sql

from app import workingcopy

SECRET = "AKIAABCDEFGHIJKLMNOP"
WITH_SECRET = SOURCE.replace("import sqlite3", f'import sqlite3\nAWS_KEY = "{SECRET}"')


def wc(client, world, path=""):
    r = client.get(f"/repos/{world.repo_id}/working-copy{path}")
    assert r.status_code == 200, r.text
    return r.json()


def save(client, world, content: str, path: str = "app.py"):
    r = client.put(f"/repos/{world.repo_id}/working-copy/files", json={"path": path, "content": content}, headers=FRONT)
    assert r.status_code == 200, r.text
    return r.json()


def masked_source(client, world, path="app.py") -> str:
    return client.get(f"/repos/{world.repo_id}/file", params={"path": path}).json()["content"]


def two_edits(text: str) -> str:
    return text.replace("import os", "import os  # first edit").replace("    return 1", "    return 2  # second edit")


def stage(client, world, staged=True, **body):
    r = client.post(f"/repos/{world.repo_id}/working-copy/stage", json={"staged": staged, **body}, headers=FRONT)
    assert r.status_code == 200, r.text
    return r.json()


def commit(client, world, approve=True, **body):
    extra = {}
    if approve:
        state = wc(client, world)
        r = client.post("/approvals", json={"kind": "working_copy", "targetId": state["id"]}, headers=FRONT)
        assert r.status_code == 201, r.text
        extra = {"approvalId": r.json()["approvalId"]}
    return client.post(f"/repos/{world.repo_id}/working-copy/commit", json={**extra, **body}, headers=FRONT)


@pytest.fixture
def setup(client, tmp_path, monkeypatch):
    def make(who: str, source: str = SOURCE, **gh):
        world = build_world(client, tmp_path, who=who, source=source)
        fake = use_github(monkeypatch, source=source, **gh)
        return world, fake

    return make


def test_edits_are_kept_on_the_server_and_the_file_shows_them(client, setup):
    world, fake = setup("wc-save")
    original = masked_source(client, world)
    state = save(client, world, two_edits(original))
    assert state["changed"] == 1 and state["staged"] == 0
    f = state["files"][0]
    assert f["path"] == "app.py" and f["total"] == 2 and f["added"] == 2 and f["removed"] == 2
    shown = client.get(f"/repos/{world.repo_id}/file", params={"path": "app.py"}).json()
    assert shown["edited"] is True and "first edit" in shown["content"] and "first edit" not in shown["scanned"]
    assert save(client, world, original)["changed"] == 0  # saving the scanned text back removes it
    assert fake.writes == []


def test_stage_and_unstage_per_file_and_per_hunk_and_discard_asks_nothing_of_github(client, setup):
    world, fake = setup("wc-stage")
    state = save(client, world, two_edits(masked_source(client, world)))
    first, second = (h["id"] for h in state["files"][0]["hunks"])
    assert stage(client, world, path="app.py", hunks=[first])["staged"] == 1
    assert stage(client, world, path="app.py")["staged"] == 2
    assert stage(client, world, staged=False, path="app.py", hunks=[second])["staged"] == 1
    assert client.post(f"/repos/{world.repo_id}/working-copy/stage", json={"staged": True, "path": "app.py", "hunks": ["nope"]}, headers=FRONT).status_code == 422
    discarded = client.post(f"/repos/{world.repo_id}/working-copy/discard", json={"path": "app.py", "hunks": [second]}, headers=FRONT).json()
    assert discarded["files"][0]["total"] == 1 and "second edit" not in client.get(f"/repos/{world.repo_id}/file", params={"path": "app.py"}).json()["content"]
    assert client.post(f"/repos/{world.repo_id}/working-copy/discard", json={"path": "app.py"}, headers=FRONT).json()["changed"] == 0
    assert fake.writes == []


def test_commit_is_one_commit_on_a_fix_branch_and_one_pr_only_with_the_approval(client, setup):
    world, fake = setup("wc-commit")
    state = save(client, world, two_edits(masked_source(client, world)))
    first = state["files"][0]["hunks"][0]["id"]
    stage(client, world, path="app.py", hunks=[first])
    assert commit(client, world, approve=False).status_code == 403  # no approval, no pull request
    assert fake.writes == []
    client.put(f"/repos/{world.repo_id}/working-copy/message", json={"message": "Tidy imports"}, headers=FRONT)
    r = commit(client, world)
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["result"] == "pr_opened" and out["branch"].startswith("codevision/fix-tidy-imports-")
    assert len(fake.commits) == 1 and len(fake.prs) == 1 and fake.prs[0]["base"] == "main"
    assert fake.commits[list(fake.commits)[0]]["message"] == "Tidy imports"
    assert "main" not in [b for b in fake.branch_writes() if b != out["branch"]] and set(fake.branch_writes()) == {out["branch"]}
    written = list(fake.blobs.values())[0]
    assert "first edit" in written and "second edit" not in written  # only the staged hunk
    left = out["workingCopy"]
    assert left["changed"] == 1 and left["staged"] == 0 and "second edit" in client.get(f"/repos/{world.repo_id}/file", params={"path": "app.py"}).json()["content"]
    assert left["lastPr"]["number"] == fake.prs[0]["number"]


def test_an_approval_covers_exactly_the_staged_changes(client, setup):
    world, fake = setup("wc-approval")
    state = save(client, world, two_edits(masked_source(client, world)))
    first, second = (h["id"] for h in state["files"][0]["hunks"])
    stage(client, world, path="app.py", hunks=[first])
    approval = client.post("/approvals", json={"kind": "working_copy", "targetId": state["id"]}, headers=FRONT).json()["approvalId"]
    stage(client, world, path="app.py", hunks=[second])  # staged more after approving
    assert client.post(f"/repos/{world.repo_id}/working-copy/commit", json={"approvalId": approval}, headers=FRONT).status_code == 403
    assert fake.writes == []
    assert commit(client, world).json()["result"] == "pr_opened"


def test_masked_secrets_are_restored_from_github_and_never_shown(client, setup):
    world, fake = setup("wc-secret", source=WITH_SECRET)
    shown = masked_source(client, world)
    assert SECRET not in shown
    save(client, world, shown.replace("import os", "import os  # edited"))
    stage(client, world, path="app.py")
    out = commit(client, world)
    assert out.json()["result"] == "pr_opened"
    blob = list(fake.blobs.values())[0]
    assert SECRET in blob and "•" not in blob  # the real value stays on the unchanged line it was on
    assert SECRET not in out.text and SECRET not in fake.prs[0]["body"]
    # A change that would add a masked placeholder is refused.
    masked_line = next(line for line in shown.splitlines() if "AWS_KEY" in line)
    save(client, world, masked_source(client, world).replace("import os", "import os\n" + masked_line + "  # copied", 1))
    stage(client, world, path="app.py")
    r = commit(client, world)
    assert r.status_code == 422 and "masked secret" in r.json()["detail"] and len(fake.prs) == 1


@pytest.mark.parametrize("trouble,expected", [("scope", "reauthorize"), ("revoked", "reauthorize"), ("no_write", "no_write"), ("moved", "file_changed")])
def test_github_trouble_is_said_honestly_and_creates_nothing(client, setup, trouble, expected):
    world, fake = setup(f"wc-{trouble}", push=trouble != "no_write")
    if trouble == "scope":
        client.portal.call(sql, "update users set github_scopes = 'read:user' where id = :u", {"u": world.user_id})
    if trouble == "revoked":
        fake.fail[("GET", "/repos/octo/tiny")] = (401, {"message": "Bad credentials"}, {})
    if trouble == "moved":
        fake.files["app.py"] = "print('rewritten')\n"
    save(client, world, two_edits(masked_source(client, world)))
    stage(client, world, path="app.py")
    out = commit(client, world).json()
    assert out["result"] == expected and fake.prs == [] and not [w for w in fake.writes if w[0] != "GET"]
    assert out["workingCopy"]["changed"] == 1  # the changes are kept


def test_rate_limit_and_an_existing_branch(client, setup):
    world, fake = setup("wc-rate")
    save(client, world, two_edits(masked_source(client, world)))
    stage(client, world, path="app.py")
    fake.fail[("POST", "/git/blobs")] = (403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999"})
    r = commit(client, world)
    assert r.status_code == 429 and fake.prs == []
    del fake.fail[("POST", "/git/blobs")]
    fake.exists_once = True  # the first branch name is taken: the next is used
    out = commit(client, world).json()
    assert out["result"] == "pr_opened" and len(fake.prs) == 1


def test_import_the_assistants_change_set_and_prefill_the_message(client, setup, monkeypatch, tmp_path):
    from test_oneshot import build_ready, change_set

    world, ids, model, gh, sid, events = build_ready(client, monkeypatch, tmp_path, "wc-import")
    cs = change_set(events)
    state = client.post(f"/repos/{world.repo_id}/working-copy/import", json={"changeSetId": cs["id"]}, headers=FRONT).json()
    assert {f["path"] for f in state["files"]} == {"app.py", "util.py"} and state["staged"] == state["files"][0]["total"] + state["files"][1]["total"]
    assert state["defaultMessage"].startswith("Fix 2 findings") and "Shell command built from input" in state["defaultMessage"]
    gh.files["util.py"] = (world.root / "util.py").read_text()
    out = commit(client, world).json()
    assert out["result"] == "pr_opened" and len(gh.commits) == 1 and len(gh.blobs) == 2  # one commit, both files


def test_limits_and_a_large_diff(client, setup, monkeypatch):
    world, fake = setup("wc-large")
    original = masked_source(client, world)
    big = original + "".join(f"\ndef extra_{i}():\n    return {i}\n" for i in range(400))
    monkeypatch.setattr(workingcopy, "MAX_FILES", 1)
    save(client, world, big)
    (world.root / "other.py").write_text("x = 1\n")
    r = client.put(f"/repos/{world.repo_id}/working-copy/files", json={"path": "other.py", "content": "x = 2\n"}, headers=FRONT)
    assert r.status_code == 409
    assert client.put(f"/repos/{world.repo_id}/working-copy/files", json={"path": "../etc/passwd", "content": "x"}, headers=FRONT).status_code == 400
    stage(client, world, path="app.py")
    out = commit(client, world).json()
    assert out["result"] == "pr_opened" and "shortened" in fake.prs[0]["body"]
    assert base64.b64encode(b"x").decode()  # (the blob carried the whole file)
    assert len(list(fake.blobs.values())[0].splitlines()) > 1000


def test_another_users_working_copy_is_out_of_reach(client, setup):
    world, fake = setup("wc-mine")
    state = save(client, world, two_edits(masked_source(client, world)))
    build_world(client, fake and world.root.parent.parent, who="wc-other")  # signs in as someone else
    assert client.get(f"/repos/{world.repo_id}/working-copy").status_code == 404
    assert client.post("/approvals", json={"kind": "working_copy", "targetId": state["id"]}, headers=FRONT).status_code == 404
    assert TOKEN not in str(state)


def test_the_working_copy_is_in_the_account_export_masked(client, setup):
    world, fake = setup("wc-export", source=WITH_SECRET)
    save(client, world, masked_source(client, world).replace("import os", "import os  # edited"))
    data = client.get("/account/export").text
    assert '"workingCopies"' in data and "# edited" in data and SECRET not in data and TOKEN not in data


def test_a_workflow_file_is_never_written(client, setup):
    world, fake = setup("wc-workflow")
    (world.root / ".github" / "workflows").mkdir(parents=True)
    (world.root / ".github" / "workflows" / "ci.yml").write_text("on: push\n")
    fake.files[".github/workflows/ci.yml"] = "on: push\n"
    save(client, world, "on: [push, pull_request]\n", path=".github/workflows/ci.yml")
    stage(client, world, path=".github/workflows/ci.yml")
    r = commit(client, world)
    assert r.status_code == 422 and r.json()["detail"]["kind"] == "workflow" and "make this change yourself" in r.json()["detail"]["message"]
    assert fake.prs == [] and not [w for w in fake.writes if "/git/blobs" in w[1] or "/git/refs" in w[1] and w[0] == "POST"]
