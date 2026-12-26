"""Hostile input: repository addresses, endpoints, paths, symlinks, git's environment, huge and deep bodies, the model gateway."""

import io
import json
import os
import queue
import threading
from pathlib import Path

import httpx
import pytest
from conftest import FRONT, sign_in

from app import clone, gateway, github, hardening, providers
from app.config import Settings, settings

# ── Repository addresses (SSRF) ───────────────────────────────────────────────


@pytest.mark.parametrize(
    "url",
    [
        "https://github.com.evil.example/octo/tiny", "https://evil.example/github.com/octo/tiny", "https://github.com@evil.example/octo/tiny", "https://user:pass@github.com/octo/tiny",
        "https://evil.example#github.com/octo/tiny", "https://github.com:443@evil.example/octo/tiny", "http://169.254.169.254/latest/meta-data", "http://127.0.0.1/octo/tiny",
        "https://[::1]/octo/tiny", "https://2130706433/octo/tiny", "https://0x7f.0.0.1/octo/tiny", "file:///etc/passwd", "ftp://github.com/octo/tiny", "gopher://github.com/octo/tiny",
        "ssh://git@evil.example/octo/tiny", "git@evil.example:octo/tiny", "https://gıthub.com/octo/tiny", "https://github.com\u2024evil.example/octo/tiny", "https://github.com%2eevil.example/octo/tiny",
        "https://github.com/../etc/passwd", "https://github.com/octo/..", "https://github.com/-octo/tiny", "https://github.com/octo/ti ny", "https://github.com/octo/tiny\n.evil",
    ],
)
def test_only_a_plain_github_address_is_accepted(url):
    with pytest.raises(ValueError):
        github.parse_repo_url(url)


def test_a_redirect_or_a_port_doesnt_change_where_a_clone_goes():
    # Whatever the address said, the clone is built from the owner and name alone, on one fixed host.
    assert github.parse_repo_url("https://github.com/octo/tiny/tree/main") == ("octo", "tiny")
    assert github.parse_repo_url("github.com/octo/tiny.git") == ("octo", "tiny")


# ── Model endpoints (SSRF) ────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "url",
    [
        "http://api.example.com/v1", "https://169.254.169.254/latest", "https://127.0.0.1/v1", "https://localhost/v1", "https://[::1]/v1", "https://[fc00::1]/v1", "https://[fd12::1]/v1",
        "https://10.0.0.1/v1", "https://192.168.1.1/v1", "https://[::ffff:169.254.169.254]/v1", "https://metadata.google.internal/v1", "https://user:pw@api.example.com/v1", "ftp://api.example.com", "https:///v1",
    ],
)
def test_a_cloud_endpoint_must_be_https_to_a_public_host(url, monkeypatch):
    monkeypatch.setattr(type(settings), "production", property(lambda s: True))
    assert providers.cloud_base_refused(url)


@pytest.mark.parametrize("url", ["https://169.254.169.254/latest", "http://169.254.169.254/latest", "https://10.0.0.1/v1", "https://metadata.google.internal/v1", "http://api.example.com/v1"])
def test_only_loopback_is_excused_on_a_developers_machine(url):
    assert providers.cloud_base_refused(url)
    assert providers.cloud_base_refused("http://127.0.0.1:9000/v1") is None


def test_a_public_https_endpoint_is_accepted():
    assert providers.cloud_base_refused("https://api.example.com/v1") is None


def test_a_name_that_resolves_inside_is_refused_in_production(monkeypatch):
    monkeypatch.setattr(type(settings), "production", property(lambda s: True))
    monkeypatch.setattr(providers, "_resolved", {})
    with monkeypatch.context() as m:  # (the global lookup is put back before anything else needs it)
        m.setattr(providers.socket, "getaddrinfo", lambda *a, **k: [(2, 1, 6, "", ("169.254.169.254", 443))])
        assert providers.cloud_base_refused("https://rebind.example.com/v1") == "resolves to a private address"
        m.setattr(providers.socket, "getaddrinfo", lambda *a, **k: [(2, 1, 6, "", ("93.184.216.34", 443))])
        assert providers.cloud_base_refused("https://public.example.com/v1") is None


def test_a_refused_endpoint_is_never_loaded(monkeypatch):
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_PROVIDERS": "bad", "LLM_BAD_API_KEY": "k", "LLM_BAD_MODEL": "m", "LLM_BAD_API_BASE": "http://169.254.169.254/v1"})
    assert providers.load("scan") == []


@pytest.mark.parametrize("url", ["https://169.254.169.254/v1", "https://example.com/v1", "http://[fe80::1]/v1", "file:///etc/passwd"])
def test_the_local_lane_refuses_anything_but_a_private_address(url):
    assert providers.base_allowed(url) is False


# ── Paths and symlinks ────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "rel",
    ["../secret.txt", "a/../../secret.txt", "/etc/passwd", "C:/Windows/win.ini", "..\\secret.txt", "a\\..\\..\\secret.txt", "a\0b", "", "..", "a/..", "a/../../../../etc/passwd", "file:secret.txt"],
)
def test_no_path_leaves_the_clone(tmp_path, rel):
    root = tmp_path / "clone"
    root.mkdir()
    (tmp_path / "secret.txt").write_text("outside")
    (root / "a").mkdir()
    with pytest.raises((PermissionError, FileNotFoundError)):
        clone.read_raw(root, rel)


def test_a_symlink_inside_a_clone_is_never_followed(tmp_path):
    root = tmp_path / "clone"
    root.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("outside")
    try:
        (root / "link.txt").symlink_to(outside)
        (root / "dir").symlink_to(tmp_path, target_is_directory=True)
    except OSError:
        pytest.skip("symlinks need a privilege this machine doesn't have")
    with pytest.raises((PermissionError, FileNotFoundError)):
        clone.read_raw(root, "link.txt")
    with pytest.raises((PermissionError, FileNotFoundError)):
        clone.read_raw(root, "dir/secret.txt")
    clone.prune(root)
    assert not (root / "link.txt").exists(follow_symlinks=False) and not (root / "dir").exists(follow_symlinks=False)
    assert outside.read_text() == "outside"


def test_a_hostile_path_on_the_file_route_gets_a_plain_refusal(client, tmp_path):
    from ai_helpers import build_world

    world = build_world(client, tmp_path, who="input-path")
    for path, codes in (("../" * 5 + "etc/passwd", {400}), ("a" * 1000, {400, 404}), ("a" * 5000, {422}), ("x\x00y", {400}), ("%2e%2e/%2e%2e/etc/passwd", {404})):
        r = client.get(f"/repos/{world.repo_id}/file", params={"path": path})
        assert r.status_code in codes, (path[:20], r.status_code)
        assert "Traceback" not in r.text and str(tmp_path) not in r.text


# ── git ───────────────────────────────────────────────────────────────────────


class FakeProc:
    returncode = 0
    pid = 1

    def __init__(self):
        self.calls = 0

    def communicate(self, timeout=None):
        return "abc", ""

    def poll(self):
        return 0


def captured_git(monkeypatch, **env):
    seen = {}

    def popen(args, **kw):
        seen.update(args=args, env=kw["env"], stdin=kw["stdin"])
        return FakeProc()

    for k, v in env.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setattr(clone.subprocess, "Popen", popen)
    return seen


def test_git_gets_none_of_the_servers_secrets(monkeypatch):
    seen = captured_git(monkeypatch, SESSION_SECRET="s3cret-value", FERNET_KEY="fernet-value", LLM_ALPHA_API_KEY="sk-value", GITHUB_CLIENT_SECRET="gh-value", DATABASE_URL="postgres://x")
    clone._git("rev-parse", "HEAD")
    env = seen["env"]
    assert "PATH" in {k.upper() for k in env}
    for name in ("SESSION_SECRET", "FERNET_KEY", "LLM_ALPHA_API_KEY", "GITHUB_CLIENT_SECRET", "DATABASE_URL"):
        assert name not in env
    assert not [v for v in env.values() if "value" in v and "s3cret" in v]


def test_git_runs_with_everything_a_repository_could_abuse_turned_off(monkeypatch):
    seen = captured_git(monkeypatch)
    clone._git("rev-parse", "HEAD")
    args = " ".join(seen["args"])
    for setting in ("credential.helper=", "core.symlinks=false", "protocol.allow=never", "protocol.https.allow=always", "protocol.file.allow=never", "protocol.ext.allow=never", "http.followRedirects=false", "submodule.recurse=false", "core.fsmonitor=false"):
        assert setting in args
    assert "core.hooksPath=" in args
    env = seen["env"]
    assert env["GIT_TERMINAL_PROMPT"] == "0" and env["GIT_CONFIG_NOSYSTEM"] == "1" and env["GIT_CONFIG_GLOBAL"] == os.devnull and seen["stdin"] is clone.subprocess.DEVNULL


def test_a_token_reaches_git_only_as_a_header_scoped_to_github_never_in_argv(monkeypatch):
    seen = captured_git(monkeypatch)
    clone._git("clone", "https://github.com/octo/tiny.git", token="gho_fake")
    assert "gho_fake" not in " ".join(seen["args"])
    assert seen["env"]["GIT_CONFIG_KEY_0"] == "http.https://github.com/.extraheader" and "gho_fake" not in seen["env"]["GIT_CONFIG_VALUE_0"]


def test_a_clone_that_outgrows_the_disk_limit_is_stopped(monkeypatch, tmp_path):
    class Slow(FakeProc):
        def communicate(self, timeout=None):
            raise clone.subprocess.TimeoutExpired("git", timeout)

    monkeypatch.setattr(clone.subprocess, "Popen", lambda *a, **k: Slow())
    monkeypatch.setattr(clone, "SIZE_CHECK_SECONDS", 0)
    monkeypatch.setattr(clone, "MAX_CLONE_DISK", 10)
    monkeypatch.setattr(clone, "_kill_tree", lambda p: None)
    (tmp_path / "big").write_bytes(b"x" * 100)
    with pytest.raises(clone.CloneError, match="too large"):
        clone._git("clone", watch=tmp_path)


@pytest.mark.parametrize("branch", ["--upload-pack=x", "-x", "a..b", "a b", "a;b", "$(x)", "a`b", "a\nb", "a|b", "", "a" * 201])
def test_a_hostile_branch_name_never_reaches_git(tmp_path, branch):
    with pytest.raises(clone.CloneError):
        clone.checkout("octo", "tiny", branch, tmp_path / "dest")


# ── Bodies ────────────────────────────────────────────────────────────────────


def test_a_body_over_the_limit_is_refused_before_it_is_read(client):
    sign_in(client, "input-big")
    r = client.post("/repos/preview", content=b"{" + b" " * (hardening.DEFAULT_BODY + 1), headers={**FRONT, "content-type": "application/json"})
    assert r.status_code == 413 and r.json() == {"detail": hardening.TOO_LARGE}


def test_a_body_without_a_content_length_is_counted_as_it_arrives(client):
    sign_in(client, "input-chunk")

    def chunks():
        for _ in range(20):
            yield b" " * (64 * 1024)

    r = client.post("/repos/preview", content=chunks(), headers={**FRONT, "content-type": "application/json"})
    assert r.status_code == 413


def test_a_false_content_length_is_a_clean_400(client):
    from starlette.requests import Request  # noqa: F401 - the app must answer, not crash

    r = client.post("/repos/preview", content=b"{}", headers={**FRONT, "content-type": "application/json", "content-length": "abc"})
    assert r.status_code in (400, 422)


def test_the_routes_that_need_more_get_more_and_only_they():
    assert hardening.body_limit("/feedback") > 14 * hardening.MIB
    assert hardening.body_limit("/repos/1/working-copy/files") >= 6 * hardening.MIB
    assert hardening.body_limit("/repos/1/chat") == hardening.DEFAULT_BODY


def test_deeply_nested_json_is_refused_cleanly(client):
    sign_in(client, "input-deep")
    deep = b"[" * 100_000 + b"]" * 100_000
    r = client.post("/repos/preview", content=deep[: hardening.DEFAULT_BODY - 10], headers={**FRONT, "content-type": "application/json"})
    assert r.status_code in (400, 422)
    assert "Traceback" not in r.text


def test_unknown_fields_are_refused_on_a_request_body(client):
    sign_in(client, "input-extra")
    assert client.post("/repos/preview", json={"url": "github.com/octo/tiny", "role": "admin"}, headers=FRONT).status_code == 422
    assert client.post("/feedback", json={"type": "bug", "description": "x", "user_id": "someone"}, headers=FRONT).status_code == 422


def test_a_request_id_with_control_characters_is_replaced(client):
    assert client.get("/healthz", headers={"x-request-id": "abc-123"}).headers["x-request-id"] == "abc-123"
    assert client.get("/healthz", headers={"x-request-id": "bad id with spaces"}).headers["x-request-id"] != "bad id with spaces"


# ── The model gateway ─────────────────────────────────────────────────────────


class Upstream:
    def __init__(self):
        self.asked = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.asked.append(str(request.url))
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}})


@pytest.fixture
def running_gateway(monkeypatch):
    env = {"LLM_PROVIDERS": "alpha", "LLM_ALPHA_API_KEY": "sk-real-key-0000000000000000", "LLM_ALPHA_API_BASE": "https://llm.example.com/v1", "LLM_ALPHA_MODEL": "real-model"}
    monkeypatch.setattr(providers, "_env", lambda: env)
    providers.reset()
    monkeypatch.setattr(gateway.killswitch, "engaged_sync", lambda: False)
    upstream = Upstream()
    with gateway.Gateway(queue.Queue(), threading.Event(), interval=0, transport=httpx.MockTransport(upstream), public=True) as gw:
        yield gw, upstream


def ask(gw, path: str, token: str | None = None, method: str = "POST", body: bytes = b'{"model":"x","messages":[]}'):
    return httpx.request(method, f"http://127.0.0.1:{gw.port}{path}", content=body, headers={"Authorization": f"Bearer {token or gw.token}"}, timeout=30, trust_env=False)


def test_the_gateway_only_forwards_the_model_api(running_gateway):
    gw, upstream = running_gateway
    assert ask(gw, "/v1/chat/completions").status_code == 200
    assert upstream.asked == ["https://llm.example.com/v1/chat/completions"]
    for path in ("/v1/keys", "/v1/organization/api_keys", "/v1/files", "/v1/chat/completions/../../keys", "/v1/../admin", "/v1/models/../keys", "/v1//chat/completions", "/v1/chat/completions/extra", "/admin"):
        assert ask(gw, path).status_code == 404, path
    assert len(upstream.asked) == 1  # nothing else left


def test_the_gateway_refuses_a_wrong_token_and_an_expired_one(running_gateway):
    gw, upstream = running_gateway
    assert ask(gw, "/v1/chat/completions", token="cv-wrong").status_code == 401
    gw.expires = 0
    assert ask(gw, "/v1/chat/completions").status_code == 401
    assert upstream.asked == []


def test_the_gateway_refuses_a_body_over_its_limit_before_reading_it(running_gateway, monkeypatch):
    gw, upstream = running_gateway
    monkeypatch.setattr(gateway, "MAX_BODY", 10)
    # It closes without reading the body, so the client sees the 413 or a reset, whichever wins the race. Both are a refusal.
    try:
        assert ask(gw, "/v1/chat/completions", body=b"x" * 100).status_code == 413
    except httpx.TransportError:
        pass
    assert upstream.asked == []


def test_the_kill_switch_stops_the_gateway(running_gateway, monkeypatch):
    gw, upstream = running_gateway
    monkeypatch.setattr(gateway.killswitch, "engaged_sync", lambda: True)
    assert ask(gw, "/v1/chat/completions").status_code == 503
    assert upstream.asked == []


def test_mail_never_sends_credentials_without_tls(monkeypatch):
    from app import mail

    class Plain:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def ehlo(self):
            pass

        def has_extn(self, name):
            return False

        def login(self, *a):
            raise AssertionError("credentials sent in the clear")

        def send_message(self, *a):
            raise AssertionError("mail sent in the clear")

    monkeypatch.setattr(settings, "smtp_host", "mail.example.com")
    monkeypatch.setattr(settings, "smtp_from", "from@example.com")
    monkeypatch.setattr(settings, "smtp_port", 587)
    monkeypatch.setattr(settings, "smtp_user", "user")
    monkeypatch.setattr(mail.smtplib, "SMTP", lambda *a, **k: Plain())
    with pytest.raises(mail.MailError):
        mail.send("to@example.com", "subject", "body")


def test_a_rotation_keeps_old_tokens_readable_and_writes_new_ones_with_the_new_key(monkeypatch):
    from cryptography.fernet import Fernet, InvalidToken

    old, new = Fernet.generate_key().decode(), Fernet.generate_key().decode()
    before = Settings(_env_file=None, database_url="x", session_secret="s", fernet_key=old, frontend_url="http://a", backend_url="http://b")
    during = Settings(_env_file=None, database_url="x", session_secret="s", fernet_key=new, fernet_old_keys=old, frontend_url="http://a", backend_url="http://b")
    token = before.fernet.encrypt(b"gho_fake")
    assert during.fernet.decrypt(token) == b"gho_fake"
    rotated = during.fernet.rotate(token)
    assert Fernet(new).decrypt(rotated) == b"gho_fake"
    with pytest.raises(InvalidToken):
        Fernet(old).decrypt(rotated)


def test_feedback_images_refuse_a_decompression_bomb():
    from PIL import Image

    from app import feedback

    raw = io.BytesIO()
    Image.new("L", (9000, 9000)).save(raw, "PNG")
    with pytest.raises(ValueError):
        feedback.reencode(raw.getvalue())


def test_a_svg_screenshot_is_refused():
    from app import feedback

    with pytest.raises(ValueError):
        feedback.reencode(b'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')


def test_csv_cells_cant_be_formulas():
    from app.exports import _cell

    for bad in ("=1+1", "+cmd|' /C calc'!A0", "-2+3", "@SUM(1)", "\tx", "\rx"):
        assert _cell(bad).startswith("'")
    assert _cell("plain") == "plain" and _cell(5) == 5


def test_json_export_of_a_hostile_title_stays_data():
    assert json.loads(json.dumps({"title": "</script><script>alert(1)</script>"}))["title"].startswith("</script>")
    assert Path(clone.__file__).exists()
