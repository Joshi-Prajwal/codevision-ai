# Deterministic rules

A small pack of pattern rules (`backend/app/rules.py`, version 2) runs after the engines on every scan unless
it is turned off in **Settings → Analysis → Deterministic rules**. No model is called. Each finding is shown with the
evidence tier **Deterministic rule** and its rule id, and is tagged Code Review or Security by what it is about.

How a rule decides:

- It anchors on one line. Some rules then read the whole call that starts there (up to its closing parenthesis), or
  follow a local variable back to where it was built in the same Python function (SQL, templates, shell commands).
- Each rule has a negative filter for the forms that must not fire (a literal template, a parameterised query, a hash
  that is not a password, `Math.random()` for a delay, a React `key=`, a URL in a `*_TOKEN_URL` setting).
- Tests, fixtures, examples, `node_modules`, vendored code and minified files are skipped, and so are comment lines.
- Where a rule needs a keyword on the line to fire (`py-weak-password-hash`, `js-weak-password-hash`: a password-like
  name; `js-random-token`: a secret-like name), it reads the line's code only: a trailing comment never counts, and for
  the password-hash rules neither does the text of a string (a message such as "not a password"). `js-random-token`
  keeps string text, because a key such as `"token"` is what marks the value as a secret.
- A hit that a finding of the same scan already covers (same fingerprint, or a finding of the same kind on that line)
  is not stored again.

**Coverage is narrow.** A scan with no rule hits is not a clean scan. On the three repositories checked so far
(Security-Hub, DSVW, Vulnerable-Flask-App) every hit was a true positive (19 of 19), and they still miss real issues
there, for example reflected XSS in DSVW. `backend/tests/test_rules.py` has, for every rule, a snippet it must catch,
the safe version, and a look-alike it must not fire on.

| Rule id | Language | Severity | Tag | CWE | What it catches | Fix hint |
|---|---|---|---|---|---|---|
| `js-eval` | JS/TS | high | Security | CWE-95 | eval() runs a string as code. Whatever reaches eval() runs with the page's or server's full privileges, so untrusted text in it is code injection. | Remove eval(): parse data with JSON.parse, or look the function up in a fixed map. |
| `js-new-function` | JS/TS | high | Security | CWE-95 | new Function() builds code from a string. Like eval(), it compiles a string into code, so untrusted text in it becomes code injection. | Replace it with a normal function, or a lookup table of allowed functions. |
| `py-eval-exec` | Python | high | Security | CWE-95 | eval()/exec() runs a string as code. Whatever reaches eval() or exec() runs with the program's privileges, so untrusted text in it is code injection. | Use ast.literal_eval for literals, json.loads for data, or a lookup table of allowed functions. |
| `js-dangerous-html` | JS/TS | medium | Security | CWE-79 | dangerouslySetInnerHTML renders HTML built at runtime. React stops escaping what goes in here, so untrusted HTML runs as script in the visitor's browser (cross-site scripting). | Render the text normally, or sanitise the HTML first (for example with DOMPurify). |
| `js-inner-html` | JS/TS | medium | Security | CWE-79 | innerHTML is assigned HTML built at runtime. Untrusted text assigned to innerHTML is parsed as HTML, so it can run script in the visitor's browser (cross-site scripting). | Use textContent for text, or sanitise the HTML first. |
| `py-template-string` | Python | high | Security | CWE-1336 | render_template_string() renders a template built at runtime. A template made from request data or a formatted string is rendered by Jinja, so user input can run template code on the server (template injection). | Keep templates in files or literal strings and pass values as arguments: render_template('page.html', name=name). |
| `js-define-secret` | JS/TS | high | Security | CWE-200 | The build config puts a secret into the client bundle. A build-time define replaces every use with the secret's value inside the JavaScript sent to browsers, so anyone can read it from the page. | Keep the key on a server: call the provider from a backend route and give the browser only that route. Rotate the key if this was ever deployed. |
| `js-bundled-secret-use` | JS/TS | medium | Security | CWE-200 | Browser code reads a secret the build puts into the bundle. The build config replaces this with the secret's value in the JavaScript sent to browsers, so this use ships the secret to every visitor. | Move the call that needs the key to a server route; the browser should never hold it. |
| `secret-token-shape` | JS/TS / Python | high | Security | CWE-798 | A value shaped like a real access token is in the source. The value has the format of a live token (AWS, GitHub, Stripe, Google, Slack). Anyone who can read the code can use it. | Revoke the token now, then load a new one from the environment. |
| `secret-literal` | JS/TS / Python | medium | Security | CWE-798 | A credential is hardcoded in the source. A credential in the source is readable by everyone with access to the repository and stays in its history. | Read it from the environment or a secrets manager, and rotate the exposed value. |
| `js-random-token` | JS/TS | medium | Security | CWE-338 | Math.random() makes a secret value. Math.random() is predictable: values made from it for tokens, passwords or session ids can be guessed. | Use crypto.randomUUID() or crypto.getRandomValues() in the browser, crypto.randomBytes() in Node. |
| `py-jwt-no-verify` | Python | high | Security | CWE-347 | A JWT is decoded without checking its signature. Without signature verification anyone can forge a token with any user or role in it. | Verify it: jwt.decode(token, key, algorithms=['HS256']) and never verify=False or the 'none' algorithm. |
| `js-jwt-none` | JS/TS | high | Security | CWE-347 | A JWT is accepted with the 'none' algorithm. The 'none' algorithm means no signature, so anyone can forge a token. | List only the algorithm you sign with, for example algorithms: ['HS256']. |
| `py-tls-no-verify` | Python | high | Security | CWE-295 | TLS certificate checking is turned off. Without certificate checks anyone on the network path can impersonate the server and read or change the traffic. | Remove verify=False (or point verify= at a CA bundle) and keep the default SSL context. |
| `js-tls-no-verify` | JS/TS | high | Security | CWE-295 | TLS certificate checking is turned off. Without certificate checks anyone on the network path can impersonate the server and read or change the traffic. | Remove rejectUnauthorized: false; give Node the right CA instead (the ca option or NODE_EXTRA_CA_CERTS). |
| `node-tls-reject-off` | JS/TS / Python | high | Security | CWE-295 | NODE_TLS_REJECT_UNAUTHORIZED=0 turns off TLS checks for the whole process. Every HTTPS request the process makes stops checking certificates, so traffic can be intercepted. | Delete the setting; use NODE_EXTRA_CA_CERTS for a private CA. |
| `cors-wildcard-credentials` | JS/TS / Python | high | Security | CWE-942 | CORS allows any origin with credentials. Any website can make signed-in requests to this API from a visitor's browser and read the answers. | List the exact origins that may call the API, or turn credentials off. |
| `py-sql-string` | Python | high | Security | CWE-89 | SQL built from strings. A value joined into the SQL text can change the query itself (SQL injection). | Pass the values as parameters: cursor.execute('... WHERE id = %s', (value,)). |
| `py-shell-true` | Python | high | Security | CWE-78 | A subprocess runs through the shell. With shell=True the command line is parsed by the shell, so untrusted text in it can add commands (command injection). | Pass the command as a list of arguments and leave shell off. |
| `py-os-system` | Python | high | Security | CWE-78 | os.system()/os.popen() runs a command built at runtime. The command goes through the shell, so input that reaches it can add commands (command injection). | Use subprocess.run([...]) with a list of arguments and no shell. |
| `js-exec-built` | JS/TS | high | Security | CWE-78 | child_process exec() runs a command built at runtime. exec() hands the whole string to a shell, so input joined into it can add commands (command injection). | Use execFile() or spawn() with an argument array. |
| `py-unsafe-load` | Python | medium | Security | CWE-502 | Data deserialised with pickle or yaml.load. pickle and yaml.load can build arbitrary objects, so loading data an attacker controls can run code. | Use json, or yaml.safe_load; never unpickle data you did not produce. |
| `py-flask-debug` | Python | medium | Security | CWE-489 | Flask runs in debug mode. Flask's debug mode serves an interactive debugger that runs any Python sent to it, to anyone who can reach the app. | Read the flag from the environment and default it to off. |
| `py-weak-password-hash` | Python | high | Security | CWE-916 | A password is hashed with a fast hash. MD5, SHA-1 and plain SHA-2 are fast and unsalted, so leaked password hashes are cracked quickly. | Use a password hash: bcrypt, scrypt, argon2, or hashlib.pbkdf2_hmac with a salt. |
| `js-weak-password-hash` | JS/TS | high | Security | CWE-916 | A password is hashed with a fast hash. MD5, SHA-1 and plain SHA-2 are fast and unsalted, so leaked password hashes are cracked quickly. | Use bcrypt, scrypt or argon2 (crypto.scrypt in Node) with a salt. |
| `js-debugger` | JS/TS | low | Code Review | — | A debugger statement was left in. It pauses execution for anyone with developer tools open and is leftover debugging. | Delete the statement. |
| `py-bare-except` | Python | low | Code Review | — | A bare except catches everything. It also swallows KeyboardInterrupt and SystemExit and hides real errors. | Catch the exceptions you expect, or at least `except Exception`. |
| `py-mutable-default` | Python | medium | Code Review | — | A mutable default argument. The default is created once and shared by every call, so changes leak from one call to the next. | Default to None and create the list or dict inside the function. |
