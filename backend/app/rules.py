"""A small deterministic rule pack: common, low-false-positive patterns in JavaScript/TypeScript and Python.

No model is involved. A rule anchors on one line with a regular expression; it may then judge the whole call that starts
there (up to its closing parenthesis), or follow a local variable back to where it was built in the same function, and
it has a negative filter for the forms that must not fire. One rule (js-bundled-secret-use) follows the secrets a build
config injects into the client bundle to the source lines that read them. Findings carry evidence tier **Deterministic**
(shown as "Deterministic rules"), the rule id, a CWE where one applies, a message and a fix hint, and are tagged Code
Review or Security by what the rule is about. The scan stage (app.pipeline) drops a hit that another finding of the same
scan already covers. Tests, fixtures, examples, vendored and minified files are skipped.

The pack is deliberately small: a scan with no rule hits is not a clean scan, and nothing here makes a scan complete.
docs/rules.md lists every rule and what it catches."""

import re
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from app import clone, review

VERSION = "2"
MAX_FILES = 3000
MAX_HITS_PER_RULE_PER_FILE = 5
CALL_LINES = 12  # how far a call may run on below the line it starts on

JS = frozenset({".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"})
PY = frozenset({".py"})
BUILD_CONFIG = re.compile(r"(^|/)(vite|webpack|rollup|esbuild|rsbuild|next|nuxt)\.config\.[cm]?[jt]s$")
# Tests, fixtures, examples and vendored code: a pattern there is not a problem in the product.
NOT_PRODUCT = re.compile(r"(^|/)(\.git|tests?|__tests__|spec|e2e|fixtures?|mocks?|examples?|docs?|node_modules|vendor)/|[._-](test|spec)\.[a-z]+$|(^|/)test_[^/]+$|(^|/)conftest\.py$", re.I)
SECRET_NAME = r"[A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD)[A-Za-z0-9_]*"
PLACEHOLDER = re.compile(r"your|example|change.?me|placeholder|sample|dummy|xxxx|<[^>]*>|\.\.\.|test|todo|fixme|\$\{|%s|\{\}", re.I)
COMMENT = {"py": re.compile(r"^\s*#"), "js": re.compile(r"^\s*(?://|/\*|\*)")}
SQL = re.compile(r"\b(?:SELECT\b[\s\S]*\bFROM|INSERT\s+INTO|UPDATE\b[\s\S]*\bSET|DELETE\s+FROM)\b", re.I)
PY_STRING = re.compile(r"""(?i)(?P<prefix>[rbuf]{0,2})(?P<body>\"\"\"[\s\S]*?\"\"\"|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')""")
JS_STRING = re.compile(r"""(?P<body>`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')""")
PASSWORD = re.compile(r"pass(?:word|wd)?\b|\bpwd\b|password", re.I)
SECRET_USE = re.compile(r"token|secret|password|passwd|nonce|salt|session|otp|csrf|api_?key|reset_?code", re.I)


@dataclass(frozen=True)
class Rule:
    id: str
    title: str
    severity: str
    engine: str  # "review" (Code Review) or "security" (Security)
    category: str
    cwe: str | None
    languages: frozenset[str]
    pattern: re.Pattern | None  # the anchor on one line; None: matched by scan() itself (js-bundled-secret-use)
    why: str
    hint: str
    skip: Callable[[str, re.Match], bool] | None = None  # the must-not-fire forms on the line: True drops the hit
    files: re.Pattern | None = None  # only files whose path matches
    check: Callable[[list[str], int, re.Match], bool] | None = None  # judged with the file: the call, or the variable's origin


# ── Helpers: strings, calls, and where a local variable came from ────────────


def _in_string(line: str, m: re.Match) -> bool:
    """The match sits inside a quoted string (a message that mentions eval(), say): not a call."""
    before = line[: m.start()]
    return any(before.count(q) % 2 for q in ("'", '"', "`"))


def _call(lines: list[str], n: int, start: int) -> str:
    """The call that starts at column `start` of line n (1-based), up to its closing parenthesis (at most CALL_LINES lines)."""
    text, depth, opened = [], 0, False
    for i, line in enumerate(lines[n - 1 : n - 1 + CALL_LINES]):
        part = line[start:] if i == 0 else line
        for j, ch in enumerate(part):
            if ch == "(":
                depth, opened = depth + 1, True
            elif ch == ")":
                depth -= 1
                if opened and depth == 0:
                    text.append(part[: j + 1])
                    return "\n".join(text)
        text.append(part)
    return "\n".join(text)


def _first_arg(call: str) -> str:
    """The text of a call's first argument (top level: commas inside brackets and strings don't end it)."""
    inner = call[call.index("(") + 1 :] if "(" in call else ""
    depth, quote, out = 0, "", []
    for ch in inner:
        if quote:
            out.append(ch)
            if ch == quote:
                quote = ""
            continue
        if ch in "'\"`":
            quote = ch
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            if depth == 0:
                break
            depth -= 1
        elif ch == "," and depth == 0:
            break
        out.append(ch)
    return "".join(out).strip()


def _py_parts(expr: str) -> tuple[list[str], bool]:
    """(string literal contents, built?) of a Python expression: built when it uses an f-string with a placeholder, or %,
    + or .format( outside the literals."""
    literals, built = [], False
    for m in PY_STRING.finditer(expr):
        literals.append(m["body"])
        built |= "f" in m["prefix"].lower() and "{" in m["body"]
    code = PY_STRING.sub(" S ", expr)
    return literals, built or bool(re.search(r"%|\+|\.format\s*\(", code))


def _is_literal(expr: str) -> bool:
    """A plain string literal (or implicitly joined ones) and nothing else."""
    code = PY_STRING.sub(" S ", expr).strip()
    literals, built = _py_parts(expr)
    return bool(literals) and not built and re.fullmatch(r"(?:\(?\s*S\s*\)?\s*)+", code) is not None


def _function_start(lines: list[str], n: int) -> int:
    """Index of the first line of the Python function that contains line n (0 at module level)."""
    indent = len(lines[n - 1]) - len(lines[n - 1].lstrip())
    for i in range(n - 2, -1, -1):
        line = lines[i]
        if not line.strip():
            continue
        ind = len(line) - len(line.lstrip())
        if ind < indent and re.match(r"\s*(?:async\s+)?def\s", line):
            return i
    return 0


def _assignment(lines: list[str], n: int, name: str) -> str | None:
    """The right-hand side of the last `name = ...` before line n in the same function, with its continuation lines
    (an open triple-quoted string, brackets, or a trailing backslash)."""
    target = re.compile(rf"^\s*{re.escape(name)}\s*(?::[^=]+)?=(?!=)(?P<rhs>.*)$")
    for i in range(n - 2, _function_start(lines, n) - 1, -1):
        if m := target.match(lines[i]):
            text, j = m["rhs"], i
            while j + 1 < len(lines) and j - i < 40 and (text.count('"""') % 2 or text.count("'''") % 2 or text.count("(") > text.count(")") or text.rstrip().endswith("\\")):
                j += 1
                text += "\n" + lines[j]
            return text
    return None


def _origin(lines: list[str], n: int, expr: str) -> str | None:
    """What an argument really is: the expression itself, or for a bare local name the expression it was assigned from in
    the same function. None when the name has no assignment there (a parameter or a global: input we can't see)."""
    if re.fullmatch(r"[A-Za-z_]\w*", expr):
        return _assignment(lines, n, expr)
    return expr


def _sql_built(lines: list[str], n: int, m: re.Match) -> bool:
    arg = _first_arg(_call(lines, n, m.start()))
    origin = _origin(lines, n, arg)
    if origin is None:
        return False  # can't see where the query came from: say nothing
    literals, built = _py_parts(origin)
    return built and any(SQL.search(s) for s in literals)


def _template_not_literal(lines: list[str], n: int, m: re.Match) -> bool:
    arg = _first_arg(_call(lines, n, m.start()))
    if not arg:
        return False
    origin = _origin(lines, n, arg)
    return origin is None or not _is_literal(origin)  # a parameter, request data, or a string built from something


def _shell_not_literal(lines: list[str], n: int, m: re.Match) -> bool:
    arg = _first_arg(_call(lines, n, m.start()))
    if not arg:
        return False
    origin = _origin(lines, n, arg)
    return origin is None or not _is_literal(origin)


def _call_has(*required: str, absent: str | None = None) -> Callable[[list[str], int, re.Match], bool]:
    """The call that starts at the match contains every `required` pattern (and not `absent`)."""
    wanted = [re.compile(r, re.I) for r in required]
    unwanted = re.compile(absent, re.I) if absent else None

    def check(lines: list[str], n: int, m: re.Match) -> bool:
        call = _call(lines, n, m.start())
        return all(w.search(call) for w in wanted) and not (unwanted and unwanted.search(call))

    return check


def _cors_wildcard_with_credentials(lines: list[str], n: int, m: re.Match) -> bool:
    call = _call(lines, n, m.start())
    if call.startswith("add_middleware") and "CORSMiddleware" not in call:
        return False
    if not re.search(r"supports_credentials\s*=\s*True|allow_credentials\s*=\s*True|credentials\s*:\s*true", call):
        return False
    if re.search(r"""(?:origins?|allow_origins|resources)\s*[=:][^,)]*["']\*["']|origin\s*:\s*true""", call):
        return True
    # flask-cors: CORS(app, supports_credentials=True) with no origins allows every origin
    return bool(re.match(r"CORS\s*\(", call)) and not re.search(r"\b(?:origins|resources)\s*=", call)


def _js_not_literal(expr: str) -> bool:
    expr = expr.strip().rstrip(";").strip()
    if not expr:
        return False
    whole = JS_STRING.fullmatch(expr)
    return not (whole and not (expr.startswith("`") and "${" in expr))


def _placeholder(line: str, m: re.Match) -> bool:
    """A placeholder value, a URL or path (TOKEN_URL = "https://..." says where a secret comes from), or a name that is
    only "key" (a React key, a dictionary key): not a credential."""
    value = m.group("value")
    return m.group("name").lower() in ("key", "keys") or bool(PLACEHOLDER.search(value)) or len(set(value)) < 4 or "://" in value or value.startswith("/")


COMMENT_MARK = {"py": "#", "js": "//"}


def _code(line: str, lang: str, strings: bool = False) -> str:
    """The code part of one line: the trailing comment cut off and (unless `strings`) every string literal's contents
    blanked, so a keyword in a comment or in a message ("not a password") is never read as code. String literals are
    found first, so a comment marker inside a string doesn't cut the line."""
    pattern = PY_STRING if lang == "py" else JS_STRING
    blanked = pattern.sub(lambda s: s[0][0] + " " * (len(s[0]) - 2) + s[0][-1] if len(s[0]) >= 2 else s[0], line)
    cut = blanked.find(COMMENT_MARK[lang])
    kept = (blanked if not strings else line)
    return kept if cut < 0 else kept[:cut]


def _no_password(lang: str) -> Callable[[str, re.Match], bool]:
    """Skip a hash call unless a password-like name appears in the line's code (not in a comment or a string)."""
    return lambda line, m: not PASSWORD.search(_code(line, lang))


def _sanitised(line: str) -> bool:
    return bool(re.search(r"sanitize|dompurify", line, re.I))


def _html_ok(line: str, m: re.Match) -> bool:
    return _sanitised(line) or not _js_not_literal(m["rhs"])


def _dangerous_ok(line: str, m: re.Match) -> bool:
    return _sanitised(line) or not _js_not_literal(m["html"])


# ── The rules ────────────────────────────────────────────────────────────────

RULES: list[Rule] = [
    # Code execution
    Rule("js-eval", "eval() runs a string as code", "high", "security", "injection", "CWE-95", JS, re.compile(r"(?<![\w.$])eval\s*\("),
         "Whatever reaches eval() runs with the page's or server's full privileges, so untrusted text in it is code injection.",
         "Remove eval(): parse data with JSON.parse, or look the function up in a fixed map.", _in_string),
    Rule("js-new-function", "new Function() builds code from a string", "high", "security", "injection", "CWE-95", JS, re.compile(r"\bnew\s+Function\s*\("),
         "Like eval(), it compiles a string into code, so untrusted text in it becomes code injection.",
         "Replace it with a normal function, or a lookup table of allowed functions.", _in_string),
    Rule("py-eval-exec", "eval()/exec() runs a string as code", "high", "security", "injection", "CWE-95", PY, re.compile(r"(?<![\w.])(?:eval|exec)\s*\("),
         "Whatever reaches eval() or exec() runs with the program's privileges, so untrusted text in it is code injection.",
         "Use ast.literal_eval for literals, json.loads for data, or a lookup table of allowed functions.", _in_string),
    # HTML
    Rule("js-dangerous-html", "dangerouslySetInnerHTML renders HTML built at runtime", "medium", "security", "xss", "CWE-79", JS,
         re.compile(r"dangerouslySetInnerHTML\s*=\s*\{\{\s*__html\s*:\s*(?P<html>[^}]*)"),
         "React stops escaping what goes in here, so untrusted HTML runs as script in the visitor's browser (cross-site scripting).",
         "Render the text normally, or sanitise the HTML first (for example with DOMPurify).", _dangerous_ok),
    Rule("js-inner-html", "innerHTML is assigned HTML built at runtime", "medium", "security", "xss", "CWE-79", JS,
         re.compile(r"\.(?:innerHTML|outerHTML)\s*=(?!=)\s*(?P<rhs>.*)"),
         "Untrusted text assigned to innerHTML is parsed as HTML, so it can run script in the visitor's browser (cross-site scripting).",
         "Use textContent for text, or sanitise the HTML first.", _html_ok),
    Rule("py-template-string", "render_template_string() renders a template built at runtime", "high", "security", "injection", "CWE-1336", PY,
         re.compile(r"\brender_template_string\s*\("),
         "A template made from request data or a formatted string is rendered by Jinja, so user input can run template code on the server (template injection).",
         "Keep templates in files or literal strings and pass values as arguments: render_template('page.html', name=name).",
         check=_template_not_literal),
    # Secrets
    Rule("js-define-secret", "The build config puts a secret into the client bundle", "high", "security", "secrets", "CWE-200", JS,
         re.compile(rf"""['"]process\.env\.(?P<name>{SECRET_NAME})['"]\s*:"""),
         "A build-time define replaces every use with the secret's value inside the JavaScript sent to browsers, so anyone can read it from the page.",
         "Keep the key on a server: call the provider from a backend route and give the browser only that route. Rotate the key if this was ever deployed.",
         files=BUILD_CONFIG),
    Rule("js-bundled-secret-use", "Browser code reads a secret the build puts into the bundle", "medium", "security", "secrets", "CWE-200", JS, None,
         "The build config replaces this with the secret's value in the JavaScript sent to browsers, so this use ships the secret to every visitor.",
         "Move the call that needs the key to a server route; the browser should never hold it."),
    Rule("secret-token-shape", "A value shaped like a real access token is in the source", "high", "security", "secrets", "CWE-798", JS | PY,
         re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b|\b[rs]k_live_[A-Za-z0-9]{16,}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}\b"),
         "The value has the format of a live token (AWS, GitHub, Stripe, Google, Slack). Anyone who can read the code can use it.",
         "Revoke the token now, then load a new one from the environment."),
    Rule("secret-literal", "A credential is hardcoded in the source", "medium", "security", "secrets", "CWE-798", JS | PY,
         re.compile(rf"""(?i)\b(?P<name>{SECRET_NAME}|api[_-]?key|private[_-]?key|password|passwd)["']?\s*[:=]\s*(?P<q>["'`])(?P<value>[^"'`\s$]{{8,}})(?P=q)"""),
         "A credential in the source is readable by everyone with access to the repository and stays in its history.",
         "Read it from the environment or a secrets manager, and rotate the exposed value.", _placeholder),
    Rule("js-random-token", "Math.random() makes a secret value", "medium", "security", "crypto", "CWE-338", JS,
         re.compile(r"Math\.random\s*\("),
         "Math.random() is predictable: values made from it for tokens, passwords or session ids can be guessed.",
         "Use crypto.randomUUID() or crypto.getRandomValues() in the browser, crypto.randomBytes() in Node.",
         # Only when the line's code names a secret-like value (a key such as "token" in a string counts; a comment doesn't).
         lambda line, m: not SECRET_USE.search(_code(line, "js", strings=True))),
    # Authentication and transport
    Rule("py-jwt-no-verify", "A JWT is decoded without checking its signature", "high", "security", "auth", "CWE-347", PY,
         re.compile(r"\bjwt\.decode\s*\("),
         "Without signature verification anyone can forge a token with any user or role in it.",
         "Verify it: jwt.decode(token, key, algorithms=['HS256']) and never verify=False or the 'none' algorithm.",
         check=_call_has(r"""verify\s*=\s*False|["']verify_signature["']\s*:\s*False|algorithms\s*=\s*\[?\s*["']none["']""")),
    Rule("js-jwt-none", "A JWT is accepted with the 'none' algorithm", "high", "security", "auth", "CWE-347", JS,
         re.compile(r"\bjwt\.verify\s*\("),
         "The 'none' algorithm means no signature, so anyone can forge a token.",
         "List only the algorithm you sign with, for example algorithms: ['HS256'].",
         check=_call_has(r"""algorithms\s*:\s*\[[^\]]*["']none["']""")),
    Rule("py-tls-no-verify", "TLS certificate checking is turned off", "high", "security", "transport", "CWE-295", PY,
         re.compile(r"\bverify\s*=\s*False\b|\bssl\._create_unverified_context\s*\(|\bcert_reqs\s*=\s*['\"]?(?:ssl\.)?CERT_NONE|\bcheck_hostname\s*=\s*False"),
         "Without certificate checks anyone on the network path can impersonate the server and read or change the traffic.",
         "Remove verify=False (or point verify= at a CA bundle) and keep the default SSL context.",
         lambda line, m: "jwt" in line.lower()),
    Rule("js-tls-no-verify", "TLS certificate checking is turned off", "high", "security", "transport", "CWE-295", JS,
         re.compile(r"\brejectUnauthorized\s*:\s*false\b"),
         "Without certificate checks anyone on the network path can impersonate the server and read or change the traffic.",
         "Remove rejectUnauthorized: false; give Node the right CA instead (the ca option or NODE_EXTRA_CA_CERTS)."),
    Rule("node-tls-reject-off", "NODE_TLS_REJECT_UNAUTHORIZED=0 turns off TLS checks for the whole process", "high", "security", "transport", "CWE-295", JS | PY,
         re.compile(r"""NODE_TLS_REJECT_UNAUTHORIZED["'`]?\]?\s*=\s*["'`]?0\b"""),
         "Every HTTPS request the process makes stops checking certificates, so traffic can be intercepted.",
         "Delete the setting; use NODE_EXTRA_CA_CERTS for a private CA."),
    Rule("cors-wildcard-credentials", "CORS allows any origin with credentials", "high", "security", "misconfiguration", "CWE-942", JS | PY,
         re.compile(r"\bCORS\s*\(|\badd_middleware\s*\(|\bcors\s*\("),
         "Any website can make signed-in requests to this API from a visitor's browser and read the answers.",
         "List the exact origins that may call the API, or turn credentials off.", check=_cors_wildcard_with_credentials),
    # Injection
    Rule("py-sql-string", "SQL built from strings", "high", "security", "injection", "CWE-89", PY, re.compile(r"\.execute(?:many)?\s*\("),
         "A value joined into the SQL text can change the query itself (SQL injection).",
         "Pass the values as parameters: cursor.execute('... WHERE id = %s', (value,)).", check=_sql_built),
    Rule("py-shell-true", "A subprocess runs through the shell", "high", "security", "injection", "CWE-78", PY, re.compile(r"\bsubprocess\.\w+\s*\("),
         "With shell=True the command line is parsed by the shell, so untrusted text in it can add commands (command injection).",
         "Pass the command as a list of arguments and leave shell off.", check=_call_has(r"shell\s*=\s*True")),
    Rule("py-os-system", "os.system()/os.popen() runs a command built at runtime", "high", "security", "injection", "CWE-78", PY,
         re.compile(r"\bos\.(?:system|popen)\s*\("),
         "The command goes through the shell, so input that reaches it can add commands (command injection).",
         "Use subprocess.run([...]) with a list of arguments and no shell.", check=_shell_not_literal),
    Rule("js-exec-built", "child_process exec() runs a command built at runtime", "high", "security", "injection", "CWE-78", JS,
         re.compile(r"(?:(?<![\w.$])|\bchild_process\.)(?:exec|execSync)\s*\("),
         "exec() hands the whole string to a shell, so input joined into it can add commands (command injection).",
         "Use execFile() or spawn() with an argument array.", check=_call_has(r"\$\{|\+\s*\w|\w\s*\+")),
    Rule("py-unsafe-load", "Data deserialised with pickle or yaml.load", "medium", "security", "deserialization", "CWE-502", PY,
         re.compile(r"\bpickle\.loads?\s*\(|\byaml\.load\s*\((?![^)\n]*Safe)"),
         "pickle and yaml.load can build arbitrary objects, so loading data an attacker controls can run code.",
         "Use json, or yaml.safe_load; never unpickle data you did not produce."),
    # Configuration and crypto
    Rule("py-flask-debug", "Flask runs in debug mode", "medium", "security", "misconfiguration", "CWE-489", PY,
         re.compile(r"""\b\w*app\w*\.run\s*\(|\bapp\.debug\s*=\s*True\b|\.config\[["']DEBUG["']\]\s*=\s*True\b"""),
         "Flask's debug mode serves an interactive debugger that runs any Python sent to it, to anyone who can reach the app.",
         "Read the flag from the environment and default it to off.",
         check=lambda lines, n, m: ".run" not in m.group(0) or _call_has(r"debug\s*=\s*True")(lines, n, m)),
    Rule("py-weak-password-hash", "A password is hashed with a fast hash", "high", "security", "crypto", "CWE-916", PY,
         re.compile(r"\bhashlib\.(?:md5|sha1|sha224|sha256|sha384|sha512)\s*\("),
         "MD5, SHA-1 and plain SHA-2 are fast and unsalted, so leaked password hashes are cracked quickly.",
         "Use a password hash: bcrypt, scrypt, argon2, or hashlib.pbkdf2_hmac with a salt.",
         _no_password("py")),
    Rule("js-weak-password-hash", "A password is hashed with a fast hash", "high", "security", "crypto", "CWE-916", JS,
         re.compile(r"""createHash\(\s*['"](?:md5|sha1|sha256|sha512)['"]""", re.I),
         "MD5, SHA-1 and plain SHA-2 are fast and unsalted, so leaked password hashes are cracked quickly.",
         "Use bcrypt, scrypt or argon2 (crypto.scrypt in Node) with a salt.", _no_password("js")),
    # Code quality
    Rule("js-debugger", "A debugger statement was left in", "low", "review", "code-smell", None, JS, re.compile(r"^\s*debugger\s*;?\s*$"),
         "It pauses execution for anyone with developer tools open and is leftover debugging.", "Delete the statement."),
    Rule("py-bare-except", "A bare except catches everything", "low", "review", "bug", None, PY, re.compile(r"^\s*except\s*:"),
         "It also swallows KeyboardInterrupt and SystemExit and hides real errors.", "Catch the exceptions you expect, or at least `except Exception`."),
    Rule("py-mutable-default", "A mutable default argument", "medium", "review", "bug", None, PY,
         re.compile(r"^\s*(?:async\s+)?def\s+\w+\(.*=\s*(?:\[\]|\{\}|set\(\))\s*[,)]"),
         "The default is created once and shared by every call, so changes leak from one call to the next.", "Default to None and create the list or dict inside the function."),
]
BY_ID = {r.id: r for r in RULES}


def _minified(text: str) -> bool:
    """Bundled or minified code (a vendored loader without .min in its name): a hit there is the library's, not the product's."""
    lines = [line for line in text.split("\n") if line.strip()]
    return bool(lines) and sum(len(line) > 300 for line in lines) / len(lines) > 0.2


def _draft(rule: Rule, path: str, masked: str, lines: list[str], n: int, title: str) -> dict | None:
    """The finding row for a hit on line n, anchored like every other finding: the source text (secrets masked), widened
    until it occurs once in the file. A hit that cannot be anchored uniquely is dropped rather than placed wrongly."""
    anchored = review._unique_anchor(masked, lines, n, n)  # noqa: SLF001
    if not anchored:
        return None
    anchor, start, end = anchored
    return {
        "engine": rule.engine, "category": rule.category, "severity": rule.severity, "evidence_tier": "deterministic",
        "title": title, "message": rule.why, "file_path": path, "start_line": start, "end_line": end,
        "start_col": 1, "end_col": len(lines[end - 1].rstrip("\r")) + 1, "code_snippet": anchor,
        "fingerprint": review.fingerprint(path, rule.category, anchor), "rule_id": rule.id, "cwe": rule.cwe,
        "raw": {"rule": rule.id, "rulePack": VERSION, "line": n},
        "explanation": {"what": rule.why, "why": rule.why, "impact": "", "how_to_fix": rule.hint},
    }


def scan(root: Path) -> tuple[list[dict], int]:
    """Every rule over the product files of the clone → (finding drafts, files scanned). Rules read the real text (a
    placeholder is told from a credential by its value); what is stored comes from the masked text."""
    files = [f["path"] for f in clone.tree(root) if Path(f["path"]).suffix.lower() in JS | PY and not NOT_PRODUCT.search(f["path"])][:MAX_FILES]
    texts: dict[str, str] = {}
    for path in files:
        try:
            texts[path] = clone.read_raw(root, path)
        except (OSError, PermissionError):
            pass
    return scan_texts(texts), len(texts)


def build_configs(root: Path) -> dict[str, str]:
    """The clone's build configs ({path: real text}): what decides whether a process.env name is put into the client bundle."""
    out: dict[str, str] = {}
    for f in clone.tree(root):
        if BUILD_CONFIG.search(f["path"]) and not NOT_PRODUCT.search(f["path"]):
            try:
                out[f["path"]] = clone.read_raw(root, f["path"])
            except (OSError, PermissionError):
                pass
    return out


def scan_texts(texts: dict[str, str], rules: "list[Rule] | None" = None) -> list[dict]:
    """The rules (default: the active pack) over these files ({path: real text}). Build configs among them decide which
    process.env names are bundled into browser code."""
    rules = RULES if rules is None else rules
    bundled = {m["name"] for p, t in texts.items() if BUILD_CONFIG.search(p) for m in BY_ID["js-define-secret"].pattern.finditer(t)}
    bundled_use = re.compile(r"process\.env\.(" + "|".join(map(re.escape, sorted(bundled))) + r")\b") if bundled else None
    drafts: list[dict] = []
    for path, raw in texts.items():
        ext = Path(path).suffix.lower()
        if _minified(raw):
            continue
        masked = clone.mask_secrets(raw, path)
        raw_lines, lines = raw.split("\n"), masked.split("\n")
        if len(raw_lines) != len(lines):
            continue
        hits: dict[str, int] = {}
        comment = COMMENT["py" if ext in PY else "js"]
        for n, line in enumerate(raw_lines, 1):
            if comment.match(line) or len(line) > 600:
                continue
            categories: set[str] = set()  # one finding per category per line (a token is not also a "hardcoded credential")
            for rule in rules:
                if ext not in rule.languages or rule.category in categories or hits.get(rule.id, 0) >= MAX_HITS_PER_RULE_PER_FILE:
                    continue
                if rule.pattern is None:  # js-bundled-secret-use: browser source, not the config that injects it
                    m = bundled_use.search(line) if bundled_use and not BUILD_CONFIG.search(path) else None
                    title = f"{rule.title} ({m[1]})" if m else ""
                else:
                    m = rule.pattern.search(line) if not rule.files or rule.files.search(path) else None
                    title = rule.title
                if not m or (rule.skip and rule.skip(line, m)) or (rule.check and not rule.check(raw_lines, n, m)):
                    continue
                if d := _draft(rule, path, masked, lines, n, title):
                    drafts.append(d)
                    categories.add(rule.category)
                    hits[rule.id] = hits.get(rule.id, 0) + 1
    return drafts


def hits(texts: dict[str, str], path: str) -> dict[str, list[int]]:
    """Every rule of the whole pack that matches `path` among `texts`: {rule id: [lines]}. Used to re-evaluate a finding
    deterministically on a patched or newer copy of its file (whatever rules are switched on for scans)."""
    out: dict[str, list[int]] = {}
    for d in scan_texts(texts, list(BY_ID.values())):
        if d["file_path"] == path:
            out.setdefault(d["rule_id"], []).append(d["raw"]["line"])
    return out


def witnesses(texts: dict[str, str], path: str, start: int, end: int, own: "str | None" = None, corroborated: "list[str] | None" = None) -> list[str]:
    """The rules that stand for a finding: its own rule, the rules that corroborated it, and any rule that matches its
    lines (start..end) in `texts`. Empty when no deterministic rule speaks to this finding."""
    found = [r for r, lines in hits(texts, path).items() if any(start <= n <= end for n in lines)]
    return sorted({*([own] if own in BY_ID else []), *(c for c in corroborated or [] if c in BY_ID), *found})


def still_matches(texts: dict[str, str], path: str, rule_ids: list[str], before: "dict[str, list[int]] | None" = None) -> dict[str, list[int]]:
    """Of these rules, the ones that still match `path` in `texts` ({rule id: lines}). With `before` (the hits on the
    original text), a rule counts as cleared once it matches fewer times than before: the flagged occurrence is gone even
    if the same rule matches elsewhere in the file."""
    now = hits(texts, path)
    return {r: now[r] for r in rule_ids if now.get(r) and (before is None or len(now[r]) >= len(before.get(r, [])))}


def covering(draft: dict, existing: list[dict]) -> dict | None:
    """The finding of the scan that already says this, if any: the same fingerprint, or a finding on the hit's line in the
    same area (same category, or a model finding filed under security). The hit then corroborates it instead of being
    stored a second time."""
    n = draft["raw"]["line"]
    related = {draft["category"], "security-smell"} if draft["engine"] == "security" else {draft["category"]}
    return next(
        (e for e in existing if e["file_path"] == draft["file_path"] and (e["fingerprint"] == draft["fingerprint"] or (e["start_line"] <= n <= e["end_line"] and e["category"] in related))),
        None,
    )


def covered(draft: dict, existing: list[dict]) -> bool:
    return covering(draft, existing) is not None


def corroboration(draft: dict) -> dict:
    """What a finding shows as "Also matched by rule <id>"."""
    return {"ruleId": draft["rule_id"], "title": draft["title"], "message": draft["message"], "cwe": draft.get("cwe")}
