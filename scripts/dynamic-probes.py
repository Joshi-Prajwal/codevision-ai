"""Black-box probes of a running local stack: python scripts/dynamic-probes.py [--api http://localhost:8100] [--web http://localhost:3100]

Refuses any host but localhost. Sends no cookie but a made-up one. Prints one line per check and exits 1 on a failure."""

import argparse
import sys
from urllib.parse import urlsplit

import httpx

FAILED: list[str] = []
SENSITIVE = (".env", ".env.local", ".git/config", ".git/HEAD", "backend/.env.local", "package.json", "next.config.ts", "tsconfig.json", ".next/BUILD_ID", "_next/static/../../.env")


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"{'ok  ' if ok else 'FAIL'}  {name}{f'  ({detail})' if detail and not ok else ''}")
    if not ok:
        FAILED.append(name)


def local(url: str) -> str:
    if urlsplit(url).hostname not in ("localhost", "127.0.0.1", "::1"):
        sys.exit(f"Refusing {url}: these probes run against localhost only.")
    return url.rstrip("/")


def api_probes(c: httpx.Client, api: str, web_origin: str) -> None:
    r = c.get(f"{api}/healthz")
    check("api: health answers", r.status_code == 200)
    for name in ("x-content-type-options", "x-frame-options", "content-security-policy", "referrer-policy", "permissions-policy", "cross-origin-opener-policy", "cache-control"):
        check(f"api: {name}", name in r.headers)
    check("api: no powered-by header", "x-powered-by" not in r.headers)
    for path in ("/repos", "/auth/me", "/account/export", "/admin/users", "/admin/audit", "/usage", "/healthz/details", "/history"):
        check(f"api: {path} needs a session", c.get(f"{api}{path}").status_code == 401)
    check("api: a made-up session is refused", c.get(f"{api}/auth/me", headers={"cookie": "cv_session=" + "A" * 43}).status_code == 401)
    evil = {"origin": "https://evil.example"}
    r = c.get(f"{api}/repos", headers=evil)
    check("api: CORS doesn't reflect an origin", "access-control-allow-origin" not in r.headers)
    r = c.options(f"{api}/repos", headers={**evil, "access-control-request-method": "POST"})
    check("api: CORS preflight refuses it", r.headers.get("access-control-allow-origin") not in ("*", "https://evil.example"))
    check("api: a cross-site write is refused", c.post(f"{api}/auth/logout", headers=evil).status_code == 403)
    check("api: a write without Origin is refused", c.post(f"{api}/auth/logout").status_code == 403)
    check("api: method override is ignored", c.post(f"{api}/account", headers={"x-http-method-override": "DELETE", "origin": web_origin}).status_code in (401, 404, 405))
    for path in ("//repos", "/repos/", "/%2e%2e/repos", "/repos/..%2f..%2fetc%2fpasswd/tree", "/./repos", "/REPOS"):
        r = c.get(f"{api}{path}")
        check(f"api: {path} gives nothing", r.status_code in (301, 307, 308, 400, 401, 404, 405, 422) and "root:" not in r.text)
    for path in ("/metrics", "/debug", "/.env", "/.git/config", "/admin", "/server-status"):
        check(f"api: {path} isn't there", c.get(f"{api}{path}").status_code in (401, 403, 404))
    r = c.post(f"{api}/repos/preview", content=b"{bad json", headers={"origin": web_origin, "content-type": "application/json"})
    check("api: malformed JSON leaks nothing", "Traceback" not in r.text and r.status_code in (401, 422))
    r = c.post(f"{api}/repos/preview", content=b"x" * (300 * 1024), headers={"origin": web_origin, "content-type": "application/json"})
    check("api: a huge body is refused", r.status_code == 413)
    r = c.get(f"{api}/auth/github/login", follow_redirects=False)
    cookie = r.headers.get("set-cookie", "")
    check("api: login redirects without leaking", r.status_code == 302)
    if "cv_oauth" in cookie:
        check("api: OAuth cookie is HttpOnly and SameSite", "httponly" in cookie.lower() and "samesite=lax" in cookie.lower())
        location = r.headers.get("location", "")
        if "github.com" in location:
            check("api: PKCE and state are sent", "code_challenge=" in location and "state=" in location and "code_challenge_method=S256" in location)
    r = c.get(f"{api}/auth/github/callback", params={"code": "x", "state": "y"}, follow_redirects=False)
    check("api: a forged callback signs nobody in", r.status_code == 302 and "cv_session" not in r.headers.get("set-cookie", ""))
    r = c.get(f"{api}/auth/github/connect", params={"next": "https://evil.example"}, follow_redirects=False)
    check("api: no open redirect", "evil.example" not in r.headers.get("location", ""))


def web_probes(c: httpx.Client, web: str) -> None:
    r = c.get(f"{web}/login")
    check("web: the login page answers", r.status_code == 200)
    csp = r.headers.get("content-security-policy", "")
    check("web: CSP with a nonce", "'nonce-" in csp and "'strict-dynamic'" in csp)
    check("web: no unsafe-eval", "unsafe-eval" not in csp)
    check("web: no unsafe-inline for scripts", "script-src" in csp and "unsafe-inline" not in csp.split("script-src")[1].split(";")[0])
    check("web: framing refused", "frame-ancestors 'none'" in csp and r.headers.get("x-frame-options") == "DENY")
    for name in ("x-content-type-options", "referrer-policy", "permissions-policy", "cross-origin-opener-policy"):
        check(f"web: {name}", name in r.headers)
    check("web: no powered-by header", "x-powered-by" not in r.headers)
    a, b = c.get(f"{web}/login").headers.get("content-security-policy"), csp
    check("web: the nonce changes per request", a != b)
    for path in SENSITIVE:
        r = c.get(f"{web}/{path}")
        check(f"web: /{path} isn't served", r.status_code in (400, 404) or "text/html" in r.headers.get("content-type", ""), str(r.status_code))
    page = c.get(f"{web}/login").text
    maps = [s for s in page.split('"') if s.startswith("/_next/static/") and s.endswith(".js")][:3]
    for script in maps:
        check(f"web: no source map for {script[-24:]}", c.get(f"{web}{script}.map").status_code == 404)
    for path in ("/_next/image?url=http://169.254.169.254/&w=64&q=75", "/_next/image?url=/icon.svg&w=64&q=75"):
        check(f"web: image optimizer closed ({path[:24]})", c.get(f"{web}{path}").status_code in (400, 404))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--api", default="http://localhost:8100")
    parser.add_argument("--web", default="http://localhost:3100")
    args = parser.parse_args()
    api, web = local(args.api), local(args.web)
    with httpx.Client(timeout=15, trust_env=False) as c:
        api_probes(c, api, "http://localhost:3000")
        web_probes(c, web)
    print(f"\n{len(FAILED)} failed")
    sys.exit(1 if FAILED else 0)


if __name__ == "__main__":
    main()
