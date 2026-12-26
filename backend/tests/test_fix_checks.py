"""Fix checks that keep a cosmetic change from being offered, the "needs a broader change" outcome, and what is shown once a
fix is merged. The fixture repository has the pattern of a client that reads an API key the build config bundles into the
browser (no real key anywhere). Models and GitHub are fakes (tests/ai_helpers.py): nothing reaches the network."""

import json
import uuid
from pathlib import Path

import pytest
from ai_helpers import approve_fix, build_world, fix_reply, post, use_github, use_model
from conftest import sql

from app import verify
from app.db import SessionLocal

CLIENT = """import { Client } from "acme-ai";

const getClient = () => {
  const apiKey = process.env.ACME_API_KEY;
  if (!apiKey) throw new Error("ACME_API_KEY is missing");
  return new Client({ apiKey });
};

export const ask = async (prompt: string) => getClient().ask(prompt);
"""
CLIENT_FLAGGED = '  const apiKey = process.env.ACME_API_KEY;\n  if (!apiKey) throw new Error("ACME_API_KEY is missing");'
VITE_DEFINE = """import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "");
  return {
    define: {
      "process.env.ACME_API_KEY": JSON.stringify(env.ACME_API_KEY),
    },
  };
});
"""
VITE_PLAIN = """import { defineConfig } from "vite";

export default defineConfig({ plugins: [] });
"""
SERVER = """export function start() {
  console.log("starting with key", process.env.ACME_API_KEY);
  return true;
}
"""
FLASK = """from flask import Flask, render_template_string, request

app = Flask(__name__)


@app.route("/hello")
def hello():
    page = "<h1>Hello " + request.args.get("name", "") + "</h1>"
    return render_template_string(page)
"""
FLASK_LINE = "    return render_template_string(page)"
FLASK_COSMETIC = FLASK.replace(FLASK_LINE, "    return render_template_string(page.strip())")
FLASK_FIXED = FLASK.replace(
    '    page = "<h1>Hello " + request.args.get("name", "") + "</h1>"\n' + FLASK_LINE,
    '    return render_template_string("<h1>Hello {{ name }}</h1>", name=request.args.get("name", ""))',
)


def add_file(world, path: str, text: str) -> None:
    target = world.root / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, newline="")


def add_finding(client, world, path: str, line: int, end: int, snippet: str, title: str, message: str, *, evidence: str = "ai_suggestion",
                rule: str | None = None, job: str | None = None, fingerprint: str | None = None, engine: str = "review") -> str:
    return str(client.portal.call(
        sql,
        "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, rule_id, title, message, file_path, start_line, end_line, start_col, end_col, code_snippet, status, fingerprint) "
        "values (gen_random_uuid(), :j, :e, 'security-smell', 'critical', :ev, :r, :t, :m, :p, :l, :end, 1, 40, :s, 'open', :fp) returning id",
        {"j": job or world.job_id, "e": engine, "ev": evidence, "r": rule, "t": title, "m": message, "p": path, "l": line, "end": end, "s": snippet, "fp": fingerprint or f"fp-{uuid.uuid4().hex[:12]}"},
    ))


def merged_pr(client, gh, finding_id: str, number: int, path: str, main_text: str) -> str:
    """A fix whose pull request is open in our records; on GitHub it has been merged and the default branch holds `main_text`."""
    fix_id = client.portal.call(
        sql,
        "insert into fix_suggestions (id, finding_id, file_path, diff, status, summary, branch, pr_number, pr_url) "
        "values (gen_random_uuid(), :f, :p, '', 'pr_opened', 'x', :b, :n, :u) returning id",
        {"f": finding_id, "p": path, "b": f"codevision/fix-{number:08d}", "n": number, "u": f"https://github.com/octo/tiny/pull/{number}"},
    )
    gh.prs.append({
        "number": number, "html_url": f"https://github.com/octo/tiny/pull/{number}", "state": "closed", "merged": True, "merged_at": "2026-10-02T12:00:00Z",
        "closed_at": "2026-10-02T12:00:00Z", "merge_commit_sha": "sha-main-2", "node_id": f"PR_{number}", "head": f"codevision/fix-{number:08d}", "base": "main", "base_sha": "sha-main-1",
    })
    gh.refs[f"codevision/fix-{number:08d}"] = "sha-fix-1"
    gh.files[path] = main_text
    gh.refs["main"] = "sha-main-2"
    return str(fix_id)


def finding_in_view(client, world, finding_id: str) -> dict:
    return next(f for f in client.get(f"/repos/{world.repo_id}/findings").json()["findings"] if f["id"] == finding_id)


@pytest.fixture
def world(client, tmp_path):
    return build_world(client, tmp_path, who="hub")


# ── Needs a broader change ────────────────────────────────────────────────────


def test_a_key_the_build_config_bundles_needs_a_broader_change_and_no_model_is_asked(client, world, monkeypatch):
    add_file(world, "src/services/ai.ts", CLIENT)
    add_file(world, "vite.config.ts", VITE_DEFINE)
    add_file(world, ".env.example", "ACME_API_KEY=\n")
    fid = add_finding(client, world, "src/services/ai.ts", 4, 5, CLIENT_FLAGGED, "API key exposed on client side via process.env",
                      "The service reads ACME_API_KEY directly from process.env on the client side.")
    model = use_model(monkeypatch, fix_reply())
    out = post(client, f"/findings/{fid}/fix").json()
    assert out["state"] == "no_fix" and model.calls == 0  # decided by the rules: no model call
    fix = out["fix"]
    assert fix["summary"] == "Needs a broader change" and fix["diff"] == "" and fix["before"] == fix["after"] == ""
    b = fix["broader"]
    assert b["source"] == "rules" and "vite.config.ts" in b["reason"] and "no edit in src/services/ai.ts alone" in b["reason"]
    assert b["files"] == ["src/services/ai.ts", "vite.config.ts", ".env.example"]
    assert len(b["plan"]) == 4 and "server-side endpoint" in b["plan"][0] and "define block in vite.config.ts" in b["plan"][2] and b["plan"][3].startswith("Rotate ACME_API_KEY")
    # Nothing to approve.
    assert approve_fix(client, fix['id']).status_code == 409
    assert finding_in_view(client, world, fid)["fix"]["broader"]["plan"] == b["plan"]


def test_browser_code_reading_a_secret_needs_a_broader_change_even_without_a_define_block(client, world, monkeypatch):
    """The Security-Hub shape after its define block was removed: the browser code still reads the key."""
    add_file(world, "src/services/ai.ts", CLIENT)
    add_file(world, "vite.config.ts", VITE_PLAIN)
    fid = add_finding(client, world, "src/services/ai.ts", 4, 5, CLIENT_FLAGGED, "API key exposed on client side via process.env",
                      "The service reads ACME_API_KEY directly from process.env on the client side.")
    use_model(monkeypatch, fix_reply())
    b = post(client, f"/findings/{fid}/fix").json()["fix"]["broader"]
    assert "cannot work client-side either" in b["reason"] and b["files"] == ["src/services/ai.ts", "vite.config.ts"]
    assert "Keep ACME_API_KEY out of every build config (vite.config.ts)" in b["plan"][2]


def test_the_engine_can_say_a_finding_needs_a_broader_change_and_only_real_files_are_named(client, world, monkeypatch):
    add_file(world, "server/start.ts", SERVER)
    add_file(world, "server/config.ts", "export const port = 3000;\n")
    fid = add_finding(client, world, "server/start.ts", 2, 2, '  console.log("starting with key", process.env.ACME_API_KEY);',
                      "The API key is written to the log", "process.env.ACME_API_KEY is logged at start-up.")
    reply = json.dumps({"broader": True, "reason": "The key is logged by several start-up paths.", "plan": ["Remove the log line.", "Rotate the key."], "files": ["server/config.ts", "made/up.ts"]})
    use_model(monkeypatch, reply)
    b = post(client, f"/findings/{fid}/fix").json()["fix"]["broader"]
    assert b["source"] == "engine" and b["plan"] == ["Remove the log line.", "Rotate the key."]
    assert b["files"] == ["server/start.ts", "server/config.ts"]  # the invented path is dropped


# ── A cosmetic edit is never offered ──────────────────────────────────────────


def test_an_edit_that_keeps_the_flagged_expression_is_refused_and_never_offered(client, world, monkeypatch):
    add_file(world, "server/start.ts", SERVER)
    fid = add_finding(client, world, "server/start.ts", 2, 2, '  console.log("starting with key", process.env.ACME_API_KEY);',
                      "The API key is written to the log", "process.env.ACME_API_KEY is logged at start-up.")
    cosmetic = fix_reply([{"old": '  console.log("starting with key", process.env.ACME_API_KEY);', "new": '  console.log("starting with key:", String(process.env.ACME_API_KEY));'}])
    model = use_model(monkeypatch, cosmetic)
    out = post(client, f"/findings/{fid}/fix").json()
    assert out["state"] == "no_fix" and model.calls == 2 and "broader" not in out["fix"]
    assert "keeps `process.env.ACME_API_KEY`" in out["fix"]["error"]
    assert "rewrites the flagged line but keeps" in model.requests[1]["text"]  # the retry says why


def test_an_edit_that_changes_the_flagged_expression_is_offered_with_the_check_shown(client, world, monkeypatch):
    add_file(world, "server/start.ts", SERVER)
    fid = add_finding(client, world, "server/start.ts", 2, 2, '  console.log("starting with key", process.env.ACME_API_KEY);',
                      "The API key is written to the log", "process.env.ACME_API_KEY is logged at start-up.")
    real = fix_reply([{"old": '  console.log("starting with key", process.env.ACME_API_KEY);', "new": '  console.log("starting");'}])
    use_model(monkeypatch, real)
    fix = post(client, f"/findings/{fid}/fix").json()["fix"]
    assert fix["status"] == "suggested" and any(c["id"] == "pattern" and c["passed"] for c in fix["checks"])


# ── The rule is re-run on the patched copy ────────────────────────────────────


def test_the_rule_is_re_run_on_a_scratch_copy_and_a_change_it_still_matches_is_refused(client, tmp_path, monkeypatch):
    world = build_world(client, tmp_path, who="rules", source=FLASK)
    fid = add_finding(client, world, "app.py", 9, 9, FLASK_LINE, "render_template_string() renders a template built at runtime",
                      "A template made from request data is rendered by Jinja.", evidence="deterministic", rule="py-template-string", engine="security")
    still = fix_reply([{"old": FLASK_LINE, "new": "    return render_template_string(page.strip())"}])
    fixed = fix_reply([{"old": '    page = "<h1>Hello " + request.args.get("name", "") + "</h1>"\n' + FLASK_LINE,
                        "new": '    return render_template_string("<h1>Hello {{ name }}</h1>", name=request.args.get("name", ""))'}])
    model = use_model(monkeypatch, still, fixed)
    fix = post(client, f"/findings/{fid}/fix").json()["fix"]
    assert model.calls == 2 and "The rule still matches the patched copy: py-template-string" in model.requests[1]["text"]
    assert fix["status"] == "suggested" and fix["ruleCheck"] == {"rules": ["py-template-string"], "result": "no longer matches"}
    assert any(c["id"] == "rule" and "the rule no longer matches" in c["label"] for c in fix["checks"])

    use_model(monkeypatch, still)  # only changes the rule still matches: never offered
    out = post(client, f"/fixes/{fix['id']}/regenerate").json()
    assert out["state"] == "no_fix" and "The rule still matches the patched copy" in out["fix"]["error"]


# ── After the merge ───────────────────────────────────────────────────────────


@pytest.fixture
def rule_world(client, tmp_path):
    world = build_world(client, tmp_path, who="merger", source=FLASK)
    fid = add_finding(client, world, "app.py", 9, 9, FLASK_LINE, "render_template_string() renders a template built at runtime",
                      "A template made from request data is rendered by Jinja.", evidence="deterministic", rule="py-template-string", engine="security")
    return world, fid


def test_a_merged_fix_the_rule_still_matches_is_rechecked_at_once_and_stays_open(client, rule_world, monkeypatch):
    world, fid = rule_world
    gh = use_github(monkeypatch, source=FLASK)
    merged_pr(client, gh, fid, 21, "app.py", FLASK_COSMETIC)
    out = post(client, f"/repos/{world.repo_id}/fixes/refresh", {"force": True}).json()
    assert out["refreshed"] == 1
    f = finding_in_view(client, world, fid)
    assert f["status"] == "open" and f["fix"]["status"] == "merged"
    assert f["recheck"]["result"] == "present" and f["recheck"]["by"] == "merge" and "py-template-string still matches line 9" in f["recheck"]["note"]
    assert f["afterMerge"]["state"] == "present" and f["afterMerge"]["prNumber"] == 21


def test_a_merged_fix_that_removed_the_rule_match_is_resolved_by_the_rules(client, rule_world, monkeypatch):
    world, fid = rule_world
    gh = use_github(monkeypatch, source=FLASK)
    merged_pr(client, gh, fid, 22, "app.py", FLASK_FIXED)
    post(client, f"/repos/{world.repo_id}/fixes/refresh", {"force": True})
    f = finding_in_view(client, world, fid)
    assert f["status"] == "resolved" and f["recheck"]["result"] == "resolved" and "afterMerge" not in f


def test_a_merged_fix_for_a_model_finding_is_merged_not_verified_and_never_resolved(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    merged_pr(client, gh, world.finding_id, 23, "app.py", "print('rewritten')\n")
    post(client, f"/repos/{world.repo_id}/fixes/refresh", {"force": True})
    f = finding_in_view(client, world, world.finding_id)
    assert f["status"] == "open" and "recheck" not in f
    assert f["afterMerge"] == {"state": "unverified", "prNumber": 23, "prUrl": "https://github.com/octo/tiny/pull/23"}


def test_re_check_decides_by_the_rules_first_without_the_engine(client, rule_world, monkeypatch):
    world, fid = rule_world
    gh = use_github(monkeypatch, source=FLASK)
    merged_pr(client, gh, fid, 24, "app.py", FLASK_COSMETIC)
    client.portal.call(sql, "update fix_suggestions set status = 'merged', merged = true, closed_at = now() - interval '1 minute' where pr_number = 24")
    from app import review

    monkeypatch.setattr(review, "ensure_runtime", lambda hosts: pytest.fail("the engine must not be started"))
    out = post(client, f"/findings/{fid}/recheck").json()
    assert out["state"] == "present" and "still matches line 9" in out["message"]
    f = finding_in_view(client, world, fid)
    assert f["status"] == "open" and f["afterMerge"]["state"] == "present"


def _after_rescan(job_id: str, repo_id: str, root: Path):
    async def run():
        async with SessionLocal() as db:
            out = await verify.after_rescan(db, uuid.UUID(job_id), uuid.UUID(repo_id), "main", "def5678abcdef", root)
            await db.commit()
            return out

    return run


def new_scan(client, world) -> str:
    return str(client.portal.call(
        sql,
        "insert into scan_jobs (id, repository_id, user_id, branch, commit_sha, status, engines, stages, started_at, finished_at) "
        "values (gen_random_uuid(), :r, :u, 'main', 'def5678abcdef', 'done', '{review,security}', cast(:st as jsonb), now(), now() + interval '1 minute') returning id",
        {"r": world.repo_id, "u": world.user_id, "st": json.dumps({"review": {"status": "done", "findings": 1}, "security": {"status": "done", "findings": 0}})},
    ))


def test_a_re_scan_that_finds_it_again_shows_fix_merged_finding_still_present(client, world, monkeypatch):
    gh = use_github(monkeypatch)
    merged_pr(client, gh, world.finding_id, 25, "app.py", "x")
    post(client, f"/repos/{world.repo_id}/fixes/refresh", {"force": True})
    fp = client.portal.call(sql, "select fingerprint from findings where id = :f", {"f": world.finding_id})
    job2 = new_scan(client, world)
    again = add_finding(client, world, "app.py", 6, 6, "x", "SQL built from user input", "The query concatenates name.", job=job2, fingerprint=fp)
    assert client.portal.call(_after_rescan(job2, world.repo_id, world.root)) == {"present": 1, "resolved": 0}
    f = finding_in_view(client, world, again)
    assert f["status"] == "open" and f["afterMerge"]["state"] == "present" and f["afterMerge"]["by"] == "rescan" and f["afterMerge"]["prNumber"] == 25
    assert "def5678" in f["afterMerge"]["note"]
    old = client.portal.call(sql, "select recheck::text from findings where id = :f", {"f": world.finding_id})
    assert json.loads(old)["result"] == "present" and json.loads(old)["by"] == "rescan"


def test_a_re_scan_without_it_resolves_a_rule_finding_only_when_the_rules_say_so(client, rule_world, monkeypatch):
    world, fid = rule_world
    gh = use_github(monkeypatch, source=FLASK)
    merged_pr(client, gh, fid, 26, "app.py", FLASK_COSMETIC)
    post(client, f"/repos/{world.repo_id}/fixes/refresh", {"force": True})
    job2 = new_scan(client, world)
    (world.root / "app.py").write_text(FLASK_FIXED, newline="")  # the re-scan's clone: fixed
    assert client.portal.call(_after_rescan(job2, world.repo_id, world.root)) == {"present": 0, "resolved": 1}
    assert client.portal.call(sql, "select status from findings where id = :f", {"f": fid}) == "resolved"
    # A model finding the re-scan doesn't report again is left as it is: only a re-check may resolve it.
    assert client.portal.call(sql, "select status from findings where id = :f", {"f": world.finding_id}) == "open"
