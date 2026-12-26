"""GitHub repos, Paste-Any-Repo, clones and file serving. GitHub is faked with
httpx.MockTransport and the clone step writes a local folder, so no network is needed.
Needs a migrated database (DATABASE_URL)."""

import time
from pathlib import Path

import httpx
import pytest
from conftest import FRONT, PUBLIC, github_mock, sign_in, sql

from app import auth, clone, github, pipeline
from app.config import settings


# ── Pure helpers ─────────────────────────────────────────────


def test_parse_repo_url():
    ok = ["github.com/octo/tiny", "https://www.github.com/octo/tiny.git", "http://github.com/octo/tiny/tree/main/src", "git@github.com:octo/tiny.git", "  github.com/octo/tiny/  "]
    for url in ok:
        assert github.parse_repo_url(url) == ("octo", "tiny"), url
    bad = {
        "github.com/octo": "organization",
        "https://gitlab.com/a/b": "isn't supported",
        "https://user:tok@github.com/a/b": "credentials",
        "github.com/-bad/x": "valid GitHub owner",
        "github.com/octo/..": "valid repository name",
        "ftp://github.com/a/b": "https://",
        "github.com/a b/c": "spaces",
        "orders-api": "full repository link",
    }
    for url, msg in bad.items():
        with pytest.raises(ValueError, match=msg):
            github.parse_repo_url(url)


def test_mask_secrets_keeps_length():
    src = 'aws = "AKIAABCDEFGHIJKLMNOP"\npassword: "hunter2hunter2"\nTOKEN=ghp_' + "a" * 36 + "\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\nname = \"not-a-secret\"\n"
    out = clone.mask_secrets(src)
    assert len(out) == len(src) and out.count("\n") == src.count("\n")
    for secret in ("AKIAABCDEFGHIJKLMNOP", "hunter2hunter2", "a" * 36, "MIIEow"):
        assert secret not in out
    assert "AKIA••••" in out and 'name = "not-a-secret"' in out


def test_prune_and_read_file(tmp_path):
    root = tmp_path / "repo"
    files = {
        "src/app.py": "print('hi')\n",
        "node_modules/x/index.js": "x",
        "vendor/lib.go": "x",
        "dist/bundle.js": "x",
        "build/out.txt": "x",
        "static/app.min.js": "x",
        "static/app.js.map": "x",
        "static/long.js": "a" * 3000,
    }
    for rel, body in files.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(body, newline="")
    (root / "logo.png").write_bytes(b"\x89PNG\x00\x00binary")
    (root / "huge.txt").write_bytes(b"x" * (clone.MAX_FILE_BYTES + 1))
    (tmp_path / "outside.txt").write_text("secret outside the clone")

    assert clone.prune(root) == (1, len("print('hi')\n"))
    assert [f["path"] for f in clone.tree(root)] == ["src/app.py"]
    assert clone.read_file(root, "src/app.py") == {"path": "src/app.py", "language": "python", "content": "print('hi')\n"}
    for evil in ["../outside.txt", "src/../../outside.txt", "/etc/passwd", "C:/Windows/win.ini", "src\\..\\..\\outside.txt", "src/app.py\0", ""]:
        with pytest.raises(PermissionError):
            clone.read_file(root, evil)
    with pytest.raises(FileNotFoundError):
        clone.read_file(root, "src/missing.py")


def test_limits(tmp_path, monkeypatch):
    monkeypatch.setattr(clone, "MAX_FILES", 2)
    for i in range(3):
        (tmp_path / f"f{i}.py").write_text("x")
    with pytest.raises(clone.CloneError, match="more than 2 source files"):
        clone.prune(tmp_path)


# ── Paste Any Repo ───────────────────────────────────────────


def test_preview(client, monkeypatch):
    sign_in(client, "paste")
    transport, calls = github_mock({
        "/repos/octo/tiny": (200, PUBLIC, {}),
        "/repos/octo/tiny/branches": (200, [{"name": "dev"}, {"name": "main"}], {}),
        "/repos/octo/tiny/commits/main": (200, {"sha": "abcdef1234567", "commit": {"committer": {"date": "2026-09-01T10:00:00Z"}}}, {}),
        "/repos/octo/secret": (200, {**PUBLIC, "private": True}, {}),
        "/repos/octo/limited": (403, {"message": "API rate limit exceeded"}, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": str(int(time.time()) + 600)}),
    })
    monkeypatch.setattr(github, "transport", transport)

    r = client.post("/repos/preview", json={"url": "https://github.com/octo/tiny"}, headers=FRONT)
    assert r.status_code == 200, r.text
    p = r.json()
    assert (p["owner"], p["name"], p["stars"], p["forks"], p["license"], p["branches"]) == ("octo", "tiny", 7, 2, "MIT", ["main", "dev"])
    assert p["latestCommit"]["sha"] == "abcdef1" and p["isPrivate"] is False

    n = len(calls)
    assert client.post("/repos/preview", json={"url": "github.com/Octo/Tiny"}, headers=FRONT).status_code == 200
    assert len(calls) == n  # cached by owner/repo

    r = client.post("/repos/preview", json={"url": "github.com/octo"}, headers=FRONT)
    assert r.status_code == 422 and "organization" in r.json()["detail"]
    r = client.post("/repos/preview", json={"url": "github.com/octo/secret"}, headers=FRONT)
    assert r.status_code == 403 and "private" in r.json()["detail"]["message"]
    r = client.post("/repos/preview", json={"url": "github.com/octo/nope"}, headers=FRONT)
    assert r.status_code == 404 and "no public repository" in r.json()["detail"]["message"]
    r = client.post("/repos/preview", json={"url": "github.com/octo/limited"}, headers=FRONT)
    assert r.status_code == 429 and "Try again in about 10 minutes" in r.json()["detail"]["message"]
    assert client.post("/repos/preview", json={"url": "github.com/octo/tiny"}).status_code == 403  # CSRF: no Origin


# ── My Repos ─────────────────────────────────────────────────


def test_github_repos(client, monkeypatch):
    sign_in(client, "nogh")
    assert client.get("/github/repos").status_code == 409  # Google user, GitHub not connected

    client.cookies.clear()
    sign_in(client, "gh", provider="github", gh_token="gho_test")
    repo = {"name": "a", "full_name": "gh/a", "owner": {"login": "gh"}, "private": False, "language": None, "pushed_at": "2026-09-01T00:00:00Z", "updated_at": "x", "default_branch": "main", "stargazers_count": 1}
    pages = {"1": [repo], "2": [{**repo, "name": "b", "full_name": "gh/b"}]}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer gho_test"
        if request.url.path == "/user/repos":
            page = request.url.params.get("page", "1")
            link = {"link": '<https://api.github.com/user/repos?per_page=100&page=2>; rel="next"'} if page == "1" else {}
            return httpx.Response(200, json=pages[page], headers=link)
        if request.url.path == "/repos/gh/a/branches":
            return httpx.Response(200, json=[{"name": "main"}, {"name": "feature/x"}])
        return httpx.Response(401, json={"message": "Bad credentials"})

    monkeypatch.setattr(github, "transport", httpx.MockTransport(handler))
    r = client.get("/github/repos")
    assert [x["fullName"] for x in r.json()] == ["gh/a", "gh/b"]  # both pages
    assert r.json()[0]["language"] == "Other" and r.json()[0]["branches"] == ["main"]
    assert client.get("/github/repos/gh/a/branches").json() == ["main", "feature/x"]
    r = client.get("/github/repos/gh/revoked/branches")
    assert r.status_code == 502 and r.json()["detail"]["kind"] == "github-auth" and r.json()["detail"]["login"] == "gh"


# ── Add, clone, tree, file ───────────────────────────────────


def test_add_clone_tree_file(client, monkeypatch):
    sign_in(client, "adder")
    transport, _ = github_mock({"/repos/octo/tiny": (200, PUBLIC, {}), "/repos/octo/secret": (200, {**PUBLIC, "private": True}, {})})
    monkeypatch.setattr(github, "transport", transport)

    def fake_checkout(owner, name, branch, dest: Path, token=None, stop=None, base_sha=None):
        (dest / "src").mkdir(parents=True)
        (dest / "src" / "main.py").write_text('API_KEY = "sk_live_0123456789abcdefgh"\n')
        (dest / "README.md").write_text("# tiny\n")
        return "0123456789abcdef", 2, 60

    monkeypatch.setattr(clone, "checkout", fake_checkout)
    body = {"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "own", "engines": ["review", "security"]}
    r = client.post("/repos", json=body, headers=FRONT)
    assert r.status_code == 201, r.text
    repo, job = r.json()["repo"], r.json()["job"]
    assert repo["source"] == "pasted"  # no push access on GitHub → not "own"
    assert job["status"] == "queued" and job["engines"] == ["review", "security"]
    assert client.get(f"/repos/{repo['id']}/tree").status_code == 409  # not cloned until the worker runs it

    pipeline.run_scan(job["id"])  # what the RQ worker does
    listed = client.get("/repos").json()
    assert [(j["status"], j["progress"]) for j in listed["queue"]] == [("done", 100)] and listed["queue"][0]["commit"] == "0123456"
    assert listed["repos"][0]["commit"] == "0123456" and listed["repos"][0]["description"] == "A tiny repo"

    rid = repo["id"]
    assert client.get(f"/repos/{rid}/tree").json() == [{"path": "README.md", "language": "markdown"}, {"path": "src/main.py", "language": "python"}]
    f = client.get(f"/repos/{rid}/file", params={"path": "src/main.py"}).json()
    assert "sk_live_0123456789abcdefgh" not in f["content"] and f["content"].startswith('API_KEY = "sk_l')
    (settings.clones_dir / "secret.txt").write_text("other repo")
    for evil in ["../secret.txt", "..%2Fsecret.txt", "/etc/passwd", "C:\\Windows\\win.ini"]:
        assert client.get(f"/repos/{rid}/file", params={"path": evil}).status_code in (400, 404), evil
    assert client.get(f"/repos/{rid}/file", params={"path": "nope.py"}).status_code == 404

    # Refusals: private, bad branch, no engine.
    assert client.post("/repos", json={**body, "name": "secret"}, headers=FRONT).status_code == 403
    assert client.post("/repos", json={**body, "branch": "--upload-pack=evil"}, headers=FRONT).status_code == 422
    assert client.post("/repos", json={**body, "engines": []}, headers=FRONT).status_code == 422

    # Another user can't see or read it.
    client.cookies.clear()
    sign_in(client, "stranger")
    assert client.get("/repos").json() == {"repos": [], "queue": []}
    assert client.get(f"/repos/{rid}/tree").status_code == 404
    assert client.get(f"/repos/{rid}/file", params={"path": "README.md"}).status_code == 404


def test_failed_clone_marks_job(client, monkeypatch):
    sign_in(client, "failer")
    transport, _ = github_mock({"/repos/octo/tiny": (200, PUBLIC, {})})
    monkeypatch.setattr(github, "transport", transport)

    def too_big(*_, **__):
        raise clone.CloneError("This repository has more than 5,000 source files — too large to analyse.")

    monkeypatch.setattr(clone, "checkout", too_big)
    added = client.post("/repos", json={"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "pasted", "engines": ["review"]}, headers=FRONT).json()
    rid = added["repo"]["id"]
    pipeline.run_scan(added["job"]["id"])
    job = client.get("/repos").json()["queue"][0]
    assert job["status"] == "failed" and "5,000" in job["error"]
    assert client.get(f"/repos/{rid}/tree").status_code == 409


# ── Connect GitHub (Google users) ────────────────────────────


def test_connect_github_links_account(client, monkeypatch):
    uid = sign_in(client, "linker")
    monkeypatch.setattr(settings, "github_client_id", "test-client")
    assert client.get("/auth/github/connect?next=//evil.example", follow_redirects=False).status_code == 302
    r = client.get("/auth/github/connect?next=/home", follow_redirects=False)
    state = httpx.URL(r.headers["location"]).params["state"]

    async def fetch_access_token(**_):
        return {"access_token": "gho_linked"}

    async def get(url, token):
        body = {"id": 4242, "login": "linked-octo", "name": "Someone Else", "email": "x@example.com", "avatar_url": None}
        return httpx.Response(200, json=body, request=httpx.Request("GET", url))

    monkeypatch.setattr(auth.oauth.github, "fetch_access_token", fetch_access_token)
    monkeypatch.setattr(auth.oauth.github, "get", get)
    r = client.get(f"/auth/github/callback?code=c&state={state}", follow_redirects=False)
    assert r.headers["location"] == f"{settings.frontend_url}/home?linked=github"
    me = client.get("/auth/me").json()
    assert me["id"] == uid and me["provider"] == "google" and me["name"] == "linker"  # same identity
    assert me["github_connected"] and me["github_login"] == "linked-octo"
    assert client.portal.call(sql, "select count(*) from users where provider_user_id = '4242'") == 0  # no new user


def test_open_redirect_guard():
    assert auth._local_path("//evil.example") == "/home"
    assert auth._local_path("https://evil.example") == "/home"
    assert auth._local_path("/\\evil.example") == "/home"
    assert auth._local_path("/home?add=github") == "/home?add=github"



def test_source_with_long_lines_is_kept_but_minified_assets_and_blobs_are_not(tmp_path):
    (tmp_path / "app.py").write_text('PAGE = "' + "x" * 3000 + '"\nprint(PAGE)\n')  # a Python file with embedded HTML: real source
    (tmp_path / "bundle.js").write_text("var a=" + "1," * 2000 + "0;")  # minified
    (tmp_path / "blob.py").write_text("DATA = '" + "y" * 30_000 + "'\n")  # a data blob
    clone.prune(tmp_path)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["app.py"]
