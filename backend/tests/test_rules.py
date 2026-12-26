"""The deterministic rule pack: for every rule a line it must catch and a line it must not; the bundled-secret pair;
anchoring and fingerprints like every other finding; de-duplication against what the engines already reported; and the
stage inside a real pipeline run (engine and clone faked as in test_incremental.py)."""

import json

import pytest
from conftest import sql
from test_incremental import findings_of, repo, scan  # noqa: F401 - `repo` is a fixture
from test_review import KEY

from app import review, rules

ALL_RULES = list(rules.RULES)
TOKEN = "ghp_" + "A1b2C3d4E5f6G7h8I9j0" * 2  # token-shaped, not a real token

# rule id → (file, a snippet it must catch, the line of the hit, the safe version, a must-not-fire case)
CASES = {
    "js-eval": ("a.js", "const out = eval(userInput);", 1, "const out = JSON.parse(userInput);", 'console.log("never call eval(x) here");'),
    "js-new-function": ("a.js", "const f = new Function('a', body);", 1, "const f = function (a) { return a; };", "// new Function(body) was removed"),
    "py-eval-exec": ("a.py", "result = eval(expr)", 1, "result = ast.literal_eval(expr)", "result = model.eval(batch)"),
    "js-dangerous-html": ("a.tsx", "<div dangerouslySetInnerHTML={{ __html: html }} />", 1, "<div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />", '<div dangerouslySetInnerHTML={{ __html: "<b>Static</b>" }} />'),
    "js-inner-html": ("a.ts", "el.innerHTML = message;", 1, "el.textContent = message;", "el.innerHTML = '<b>Loading</b>';"),
    "py-template-string": (
        "a.py", "def page():\n    template = '''<h1>%s</h1>''' % request.args['name']\n    return render_template_string(template)", 3,
        "def page():\n    return render_template_string('<h1>{{ name }}</h1>', name=request.args['name'])",
        "def page():\n    template = '<h1>{{ name }}</h1>'\n    return render_template_string(template, name=name)",
    ),
    "js-define-secret": ("vite.config.ts", "'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY),", 1, "'process.env.NODE_ENV': JSON.stringify(mode),", "'process.env.PUBLIC_URL': JSON.stringify(url),"),
    "secret-token-shape": ("a.py", f'TOKEN = "{TOKEN}"', 1, 'TOKEN = os.environ["GITHUB_TOKEN"]', 'TOKEN_URL = "https://github.com/login/oauth/access_token"'),
    "secret-literal": ("a.py", 'DB_PASSWORD = "hunter2-prod-Xy9"', 1, 'DB_PASSWORD = "your-password-here"', 'row = {"key": "settings-page"}'),
    "js-random-token": ("a.js", "const resetToken = Math.random().toString(36).slice(2);", 1, "const resetToken = crypto.randomUUID();", "const jitterMs = Math.random() * 250;"),
    "py-jwt-no-verify": (
        "a.py", "claims = jwt.decode(token, verify=False)", 1, "claims = jwt.decode(token, key, algorithms=['HS256'])",
        "claims = jwt.decode(\n    token,\n    key,\n    algorithms=['HS256'],\n    options={'verify_exp': False},\n)",
    ),
    "js-jwt-none": ("a.js", "jwt.verify(token, key, { algorithms: ['none', 'HS256'] });", 1, "jwt.verify(token, key, { algorithms: ['HS256'] });", "const note = 'jwt.verify with algorithms none is unsafe';"),
    "py-tls-no-verify": ("a.py", "r = requests.get(url, verify=False)", 1, "r = requests.get(url, verify=certifi.where())", "# verify=False was removed"),
    "js-tls-no-verify": ("a.js", "const agent = new https.Agent({ rejectUnauthorized: false });", 1, "const agent = new https.Agent({ rejectUnauthorized: true });", "// rejectUnauthorized: false only in the old proxy"),
    "node-tls-reject-off": ("a.js", "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';", 1, "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';", "if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') warn();"),
    "cors-wildcard-credentials": (
        "a.py", "app.add_middleware(\n    CORSMiddleware,\n    allow_origins=['*'],\n    allow_credentials=True,\n)", 1,
        "app.add_middleware(CORSMiddleware, allow_origins=['https://app.example.com'], allow_credentials=True)", "CORS(app)",
    ),
    "py-sql-string": (
        "a.py", "def find(term):\n    q = \"SELECT name FROM users WHERE name = '%s'\" % term\n    return db.execute(q)", 3,
        "def find(term):\n    return db.execute('SELECT name FROM users WHERE name = %s', (term,))",
        "def find():\n    q = 'SELECT name FROM users'\n    return db.execute(q)",
    ),
    "py-shell-true": ("a.py", "subprocess.run(\n    cmd,\n    shell=True,\n)", 1, 'subprocess.run(["ls", path])', "subprocess.run(['ls'], shell=False)"),
    "py-os-system": ("a.py", "os.system('ping -c 1 ' + host)", 1, "subprocess.run(['ping', '-c', '1', host])", "os.system('clear')"),
    "js-exec-built": ("a.js", "exec(`ping -c 1 ${host}`, cb);", 1, "execFile('ping', ['-c', '1', host], cb);", "const m = /a+/.exec(text + suffix);"),
    "py-unsafe-load": ("a.py", "obj = pickle.loads(blob)", 1, "obj = json.loads(blob)", "cfg = yaml.load(text, Loader=yaml.SafeLoader)"),
    "py-flask-debug": ("a.py", "app.run(host='0.0.0.0', debug=True)", 1, "app.run(debug=os.environ.get('FLASK_DEBUG') == '1')", "asyncio.run(main(debug=True))"),
    "py-weak-password-hash": ("a.py", "hashed = hashlib.md5(password.encode()).hexdigest()", 1, "hashed = bcrypt.hashpw(password.encode(), bcrypt.gensalt())", "etag = hashlib.md5(body).hexdigest()"),
    "js-weak-password-hash": ("a.js", "const h = crypto.createHash('sha256').update(password).digest('hex');", 1, "const h = await scrypt(password, salt, 64);", "const etag = crypto.createHash('md5').update(body).digest('hex');"),
    "js-debugger": ("a.js", "  debugger;", 1, "  const debuggerOn = false;", "// debugger;"),
    "py-bare-except": ("a.py", "try:\n    go()\nexcept:\n    pass", 3, "try:\n    go()\nexcept ValueError:\n    pass", "# except: was too broad"),
    "py-mutable-default": ("a.py", "def add(item, bucket=[]):", 1, "def add(item, bucket=None):", "def add(item, bucket=()):"),
}


@pytest.fixture
def pack(monkeypatch):
    monkeypatch.setattr(rules, "RULES", ALL_RULES)  # conftest switches the pack off for engine tests


def hits(tmp_path, files: dict[str, str]) -> list[dict]:
    for rel, body in files.items():
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / rel).write_text(body, newline="")
    return rules.scan(tmp_path)[0]


def test_every_rule_has_a_case_and_the_parts_a_finding_needs():
    assert set(CASES) == {r.id for r in ALL_RULES} - {"js-bundled-secret-use"}
    for r in ALL_RULES:
        assert r.title and r.why and r.hint and r.severity in review.SEVERITIES and r.engine in ("review", "security")


@pytest.mark.parametrize("rule_id", sorted(CASES))
def test_each_rule_catches_its_pattern(rule_id, tmp_path, pack):
    name, bad, line, _, _ = CASES[rule_id]
    found = hits(tmp_path, {name: bad + "\n"})
    assert [(d["rule_id"], d["raw"]["line"]) for d in found] == [(rule_id, line)]
    d = found[0]
    assert d["evidence_tier"] == "deterministic" and d["engine"] == rules.BY_ID[rule_id].engine and d["explanation"]["how_to_fix"]
    assert d["fingerprint"] == review.fingerprint(name, d["category"], d["code_snippet"])


@pytest.mark.parametrize("rule_id", sorted(CASES))
def test_each_rule_leaves_the_safe_version_alone(rule_id, tmp_path, pack):
    name, _, _, good, _ = CASES[rule_id]
    assert hits(tmp_path, {name: good + "\n"}) == []


@pytest.mark.parametrize("rule_id", sorted(CASES))
def test_each_rule_has_a_look_alike_it_must_not_fire_on(rule_id, tmp_path, pack):
    name, _, _, _, never = CASES[rule_id]
    assert hits(tmp_path, {name: never + "\n"}) == []


def test_comments_tests_and_examples_never_fire(tmp_path, pack):
    assert hits(tmp_path, {
        "src/a.js": "// eval(userInput) was removed\n/* el.innerHTML = x; */\n",
        "src/b.py": "# result = eval(expr)\n",
        "tests/test_app.py": "result = eval(expr)\n",
        "src/app.test.ts": "const out = eval(userInput);\n",
        "examples/demo.py": "subprocess.run(cmd, shell=True)\n",
        "node_modules/lib/index.js": "eval(code)\n",
        "app/static/loader.js": ("var a=1;" * 60 + "\n") * 3 + "if(g){eval(g+a+f)}\n",  # minified, vendored
    }) == []


def test_a_keyword_in_a_trailing_comment_or_a_message_is_not_code(tmp_path, pack):
    # The word "password" or "token" in a comment or a message on the same line is prose, not the value being hashed.
    assert hits(tmp_path, {
        "src/a.py": "digest = hashlib.sha256(data).hexdigest()  # a content digest, not a password\n",
        "src/b.py": 'h = hashlib.md5(data).hexdigest()  ; log("hashing the password list is elsewhere")\n',
        "src/c.ts": 'const d = crypto.createHash("sha256").update(data).digest("hex"); // not a password\n',
        "src/d.js": "const id = Math.random(); // not a token\n",
    }) == []
    # The same calls on a password or a token in the code still fire.
    found = hits(tmp_path, {
        "src/e.py": "h = hashlib.md5(password.encode()).hexdigest()  # fast hash\n",
        "src/f.js": 'const h = crypto.createHash("md5").update(password).digest("hex"); // fast hash\n',
        "src/g.js": 'localStorage.setItem("token", Math.random().toString(36));\n',
    })
    assert sorted(d["rule_id"] for d in found) == ["js-random-token", "js-weak-password-hash", "py-weak-password-hash"]


def test_a_react_key_or_a_dictionary_key_is_not_a_credential(tmp_path, pack):
    assert hits(tmp_path, {"src/App.tsx": '<motion.div key="security-panel" />\n', "src/a.py": 'row = {"key": "settings-page"}\n'}) == []


def test_the_secret_a_build_config_bundles_is_followed_to_the_browser_code_that_reads_it(tmp_path, pack):
    found = hits(tmp_path, {
        "vite.config.ts": "export default {\n  define: {\n    'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY),\n  },\n};\n",
        "src/services/ai.ts": "const a = 1;\nconst ai = new Client({ apiKey: process.env.GEMINI_API_KEY });\nconst mode = process.env.NODE_ENV;\n",
        "src/other.ts": "const url = process.env.API_URL;\n",  # not bundled by the config: must not fire
    })
    assert sorted((d["rule_id"], d["file_path"], d["start_line"]) for d in found) == [
        ("js-bundled-secret-use", "src/services/ai.ts", 2), ("js-define-secret", "vite.config.ts", 3),
    ]
    assert "GEMINI_API_KEY" in next(d["title"] for d in found if d["rule_id"] == "js-bundled-secret-use")


def test_no_build_config_means_no_bundled_secret_finding(tmp_path, pack):
    assert hits(tmp_path, {"server/ai.ts": "const ai = new Client({ apiKey: process.env.GEMINI_API_KEY });\n"}) == []


def test_a_token_is_one_finding_and_its_value_is_never_stored(tmp_path, pack):
    found = hits(tmp_path, {"a.py": f'API_KEY = "{TOKEN}"\n'})
    assert [d["rule_id"] for d in found] == ["secret-token-shape"]  # not also "hardcoded credential"
    assert TOKEN not in json.dumps(found) and TOKEN[:4] in found[0]["code_snippet"]


def test_a_repeated_line_is_anchored_by_its_neighbours(tmp_path, pack):
    found = hits(tmp_path, {"a.py": "def f():\n    eval(a)\n\ndef g():\n    eval(a)\n"})
    assert [d["raw"]["line"] for d in found] == [2, 5]
    assert all(d["start_line"] <= d["raw"]["line"] <= d["end_line"] and "def " in d["code_snippet"] for d in found)  # widened to be unique
    assert len({d["fingerprint"] for d in found}) == 2


def test_a_hit_an_engine_already_reported_is_covered():
    hit = {"file_path": "a.py", "start_line": 4, "end_line": 4, "category": "secrets", "engine": "security", "fingerprint": "f1", "raw": {"line": 4}}
    same_place = {"file_path": "a.py", "start_line": 3, "end_line": 5, "category": "security-smell", "fingerprint": "x"}
    assert rules.covered(hit, [same_place])
    assert rules.covered(hit, [{**same_place, "start_line": 9, "end_line": 9, "fingerprint": "f1"}])  # same fingerprint
    assert not rules.covered(hit, [{**same_place, "category": "performance"}])  # a different kind of issue at that line
    assert not rules.covered(hit, [{**same_place, "file_path": "b.py"}])
    assert not rules.covered(hit, [{**same_place, "start_line": 5, "end_line": 7}])


# ── The stage inside a scan ──────────────────────────────────


def rules_stage_of(client, jid: str) -> dict:
    return json.loads(client.portal.call(sql, "select (stages->'rules')::text from scan_jobs where id = :i", {"i": jid}))


def test_rule_hits_the_review_already_reported_are_not_stored_twice(client, repo, pack):  # noqa: F811
    rid, jid = repo
    from app import pipeline

    pipeline.run_scan(jid)
    stage = rules_stage_of(client, jid)
    # src/app.py line 4 (a token-shaped key) and line 8 (SQL from an f-string) are both in the review's findings already.
    assert stage["status"] == "done" and stage["findings"] == 0 and stage["covered"] == 2 and stage["files"] == 2
    assert not [f for f in findings_of(client, jid) if f["title"] in (rules.BY_ID["py-sql-string"].title, rules.BY_ID["secret-token-shape"].title)]
    job = next(j for j in client.get("/repos").json()["queue"] if j["id"] == jid)
    assert job["rules"] == {"status": "done", "message": None, "files": 2, "findings": 0, "covered": 2, "corroborated": 2, "rules": len(ALL_RULES), "version": rules.VERSION}


def test_rule_hits_the_engines_missed_are_stored_as_deterministic_findings(client, repo, pack, monkeypatch):  # noqa: F811
    rid, jid = repo
    from app import pipeline

    monkeypatch.setattr(review, "run_batch", lambda *a, **k: review.Batch(0, [], result={"comments": []}))  # the model finds nothing
    pipeline.run_scan(jid)
    assert rules_stage_of(client, jid)["findings"] == 2
    rows = json.loads(client.portal.call(sql, "select json_agg(json_build_object('rule', rule_id, 'tier', evidence_tier, 'line', start_line, 'snippet', code_snippet) order by start_line)::text from findings where scan_job_id = :i", {"i": jid}))
    assert [(r["rule"], r["tier"], r["line"]) for r in rows] == [("secret-token-shape", "deterministic", 4), ("py-sql-string", "deterministic", 8)]
    assert "0123456789abcdefgh" not in json.dumps(rows) and KEY not in json.dumps(rows)
    # Counted with everything else in the open counts (the review ran, so the scan counts).
    job = next(j for j in client.get("/repos").json()["queue"] if j["id"] == jid)
    assert job["counts"]["high"] == 2
    # A later incremental scan does not carry rule findings over: the pack runs again over every file, once.
    client.changed = []
    second = scan(client, rid)
    assert json.loads(client.portal.call(sql, "select count(*)::text from findings where scan_job_id = :i and rule_id is not null", {"i": second})) == 2


def test_every_rule_is_listed_in_the_docs():
    from pathlib import Path

    doc = (Path(__file__).parents[2] / "docs" / "rules.md").read_text(encoding="utf-8")
    assert [r.id for r in ALL_RULES if f"| `{r.id}` |" not in doc] == []
