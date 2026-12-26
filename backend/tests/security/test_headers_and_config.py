"""Security headers on every answer, CORS without reflection, the production startup check, and no docs in production."""

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import FRONT, sign_in

from app import hardening, startup_checks
from app.config import Settings, settings
from app.main import docs_urls

BACKEND = Path(__file__).resolve().parents[2]
EVIL = "https://evil.example"


def assert_hardened(r):
    for name, value in hardening.HEADERS.items():
        assert r.headers.get(name.decode()) == value.decode(), name
    assert "x-powered-by" not in r.headers and "server" not in {k.lower() for k in r.headers if r.headers[k].lower().startswith("python")}


def test_every_kind_of_answer_carries_the_headers(client):
    sign_in(client, "hdr-one")
    assert_hardened(client.get("/healthz"))
    assert_hardened(client.get("/repos"))  # authenticated
    assert_hardened(client.get("/no-such-route"))  # 404
    client.cookies.clear()
    assert_hardened(client.get("/repos"))  # 401
    assert_hardened(client.post("/auth/logout"))  # 403


def test_authenticated_answers_are_never_cached_even_if_a_route_says_otherwise(client):
    sign_in(client, "hdr-two")
    assert client.get("/auth/me").headers["cache-control"] == "no-store"
    assert client.get("/account/export").headers["cache-control"] == "no-store"


def test_hsts_is_sent_with_https_only(client, monkeypatch):
    assert "strict-transport-security" not in client.get("/healthz").headers
    monkeypatch.setattr(type(settings), "secure_cookies", property(lambda s: True))
    assert "max-age=" in client.get("/healthz").headers["strict-transport-security"]


def test_cors_never_reflects_an_origin(client):
    sign_in(client, "hdr-cors")
    r = client.get("/repos", headers={"origin": EVIL})
    assert "access-control-allow-origin" not in r.headers
    p = client.options("/repos", headers={"origin": EVIL, "access-control-request-method": "GET"})
    assert p.headers.get("access-control-allow-origin") != EVIL and p.headers.get("access-control-allow-origin") != "*"
    good = client.get("/repos", headers=FRONT)
    assert good.headers["access-control-allow-origin"] == settings.frontend_url and good.headers["access-control-allow-credentials"] == "true"


def good(**changes) -> Settings:
    values = {
        "app_env": "production", "database_url": "postgresql+asyncpg://cv:Vq7w2Zr9kLm4Xn8P@db/cv", "redis_url": "redis://:Tz5mB3nQ8xV1cY6R@redis:6379/0",
        "session_secret": "k3J9pQ2xV7nM5tR8wY1zA6bC4dF0gH_iL", "fernet_key": "9dcqJ0bAcE3vIk3Ix2nF2sPXlmC1T1pW2sJrCwBwqKU=", "frontend_url": "https://app.example.com",
        "backend_url": "https://api.example.com", "github_client_id": "id", "github_client_secret": "shh",
    }
    return Settings(_env_file=None, **{**values, **changes})


def test_a_correct_production_configuration_starts():
    assert startup_checks.problems(good()) == []
    startup_checks.enforce(good())


@pytest.mark.parametrize(
    ("change", "word"),
    [
        ({"session_secret": "short"}, "SESSION_SECRET"), ({"session_secret": "change-me-change-me-change-me-change-me"}, "SESSION_SECRET"), ({"session_secret": "a" * 48}, "SESSION_SECRET"),
        ({"fernet_key": "not-a-key"}, "FERNET_KEY"), ({"frontend_url": "http://app.example.com"}, "FRONTEND_URL"),
        ({"database_url": "postgresql+asyncpg://codevision:codevision@db/cv"}, "DATABASE_URL"), ({"redis_url": "redis://redis:6379/0"}, "REDIS_URL"),
        ({"github_client_id": "", "google_client_id": ""}, "sign-in"), ({"smtp_host": "mail.example.com"}, "SMTP_PASSWORD"),
    ],
)
def test_production_refuses_to_start_on_a_leftover(change, word):
    s = good(**change)
    assert any(word in p for p in startup_checks.problems(s))
    with pytest.raises(SystemExit) as e:
        startup_checks.enforce(s)
    for value in change.values():  # the refusal names the setting, never what it holds
        if value and len(str(value)) > 5:
            assert str(value) not in str(e.value)


def test_development_is_not_held_to_it():
    assert startup_checks.problems(good(app_env="development", backend_url="http://localhost:8000", session_secret="short")) == []


def test_an_https_backend_counts_as_production_whatever_app_env_says():
    assert good(app_env="development").production is True


def test_docs_and_openapi_do_not_exist_in_production(client):
    assert docs_urls(True) == {"docs_url": None, "redoc_url": None, "openapi_url": None}
    code = (
        "import json; from fastapi.testclient import TestClient; from app.main import app; c = TestClient(app, base_url='https://api.example.com');"
        "print(json.dumps([c.get(p).status_code for p in ('/docs', '/redoc', '/openapi.json')] + [c.get('/healthz', headers={'host': 'evil.example'}).status_code]))"
    )
    env = {**__import__("os").environ, "APP_ENV": "production", "BACKEND_URL": "https://api.example.com"}
    out = subprocess.run([sys.executable, "-c", code], cwd=BACKEND, env=env, capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-800:]
    docs = json.loads(out.stdout.strip().splitlines()[-1])
    assert docs[:3] == [404, 404, 404]
    assert docs[3] == 400  # a forged Host is refused


def test_cookies_use_the_host_prefix_on_https():
    code = "from app import auth; print(auth.SESSION_COOKIE, auth.OAUTH_COOKIE)"
    env = {**__import__("os").environ, "BACKEND_URL": "https://api.example.com"}
    out = subprocess.run([sys.executable, "-c", code], cwd=BACKEND, env=env, capture_output=True, text=True, timeout=120)
    assert out.stdout.split() == ["__Host-cv_session", "__Host-cv_oauth"], out.stderr[-500:]


def test_the_env_example_holds_placeholders_only():
    for name in (".env.example", ".env.production.example"):
        for line in (BACKEND / name).read_text(encoding="utf-8").splitlines():
            key, _, value = line.partition("=")
            if line.startswith("#") or not value:
                continue
            assert not re.search(r"(SECRET|FERNET_KEY|PASSWORD|_API_KEY|_KEYS)$", key.upper()) or not value.strip(), key
