"""Fakes for the assistant tests: a scripted model endpoint, a stateful GitHub, and a prepared repository with one
finding in a real file. Nothing here reaches the network, Docker or a real model."""

import base64
import json
import uuid
from pathlib import Path

import httpx
from conftest import FRONT, sign_in, sql

from app import github, llm, providers
from app.config import settings

KEY = "sk-test-provider-key-0123456789abcdef"
TOKEN = "gho_user_token_0123456789abcdefghijklmnopqrstuv"
PROVIDER_ENV = {"LLM_PROVIDERS": "alpha", "LLM_ALPHA_API_KEY": KEY, "LLM_ALPHA_API_BASE": "https://llm.example/v1", "LLM_ALPHA_MODEL": "model-alpha-1"}

SOURCE = '''import os
import sqlite3


def find_user(db, name):
    query = "SELECT * FROM users WHERE name = '" + name + "'"
    return db.execute(query).fetchall()


def other():
    return 1
'''
FIXED = SOURCE.replace(
    '''    query = "SELECT * FROM users WHERE name = '" + name + "'"
    return db.execute(query).fetchall()''',
    '''    query = "SELECT * FROM users WHERE name = ?"
    return db.execute(query, (name,)).fetchall()''',
)
SNIPPET = '''    query = "SELECT * FROM users WHERE name = '" + name + "'"'''

GOOD_EDITS = [
    {
        "old": '''    query = "SELECT * FROM users WHERE name = '" + name + "'"
    return db.execute(query).fetchall()''',
        "new": '''    query = "SELECT * FROM users WHERE name = ?"
    return db.execute(query, (name,)).fetchall()''',
    }
]
GOOD_REPLY = {"edits": GOOD_EDITS}


def edited(**changes) -> list[dict]:
    """GOOD_EDITS with some of the first edit's fields replaced (or extra keys added)."""
    return [{**GOOD_EDITS[0], **changes}]


def fix_reply(edits: list | None = None, confidence: str = "high", summary: str = "Use a parameterised query.", **extra) -> str:
    return json.dumps({"edits": GOOD_EDITS if edits is None else edits, "summary": summary, "explanation": "The name is passed as a bound parameter, so it can't change the query.", "confidence": confidence, **extra})


def explain_reply(security: bool = False) -> str:
    return json.dumps({
        "problem": "The query is built by concatenating `name` into the SQL text.",
        "why_it_matters": "Anyone who controls `name` can change what the query does.",
        "attacker_view": "An attacker sends a crafted name that closes the quote and appends their own SQL." if security else "",
        "how_to_fix": "Pass `name` as a bound parameter.",
    })


class FakeModel:
    """Scripted chat-completions endpoint. `replies` are returned in order (the last repeats); a reply that is an int is that HTTP status."""

    def __init__(self, *replies):
        self.replies = list(replies)
        self.requests: list[dict] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.requests.append({"auth": request.headers.get("authorization"), "body": body, "text": request.content.decode()})
        reply = self.replies[min(len(self.requests) - 1, len(self.replies) - 1)]
        if isinstance(reply, int):
            return httpx.Response(reply, json={"error": {"message": "failed"}})
        return httpx.Response(200, json={"choices": [{"message": {"content": reply}}]})

    @property
    def calls(self) -> int:
        return len(self.requests)

    def prompts(self) -> str:
        return "\n".join(m["content"] for r in self.requests for m in r["body"]["messages"])


def use_model(monkeypatch, *replies) -> FakeModel:
    model = FakeModel(*replies)
    monkeypatch.setattr(providers, "_env", lambda: PROVIDER_ENV)
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(model))
    providers.reset()
    return model


class FakeGitHub:
    """A stateful GitHub for one repository: records every write, never touches the network."""

    def __init__(self, source: str = SOURCE, push: bool = True, archived: bool = False, private: bool = False):
        self.files = {"app.py": source}
        self.push, self.archived, self.private = push, archived, private
        self.refs = {"main": "sha-main-1"}
        self.writes: list[tuple[str, str, dict | None]] = []
        self.log: list[tuple[str, str]] = []  # every request, reads included
        self.prs: list[dict] = []
        self.fail: dict[tuple[str, str], tuple[int, dict, dict]] = {}  # (METHOD, path suffix) -> response
        self.exists_once = False
        self.network_down = False
        self.versions: dict[tuple[str, str], str] = {}  # (path, ref) -> text, for a file as it was at an older commit
        self.graphql_reply: tuple[int, dict] | None = None  # None: GitHub's own revert works
        self.blobs: dict[str, str] = {}
        self.commits: dict[str, dict] = {}
        self.tree_truncated = False
        self.commit_log: list[dict] = []  # every file commit: branch, path, message, text, the blob sha it replaced
        # Pull requests panel: other people's pull requests (GraphQL nodes' fields), each pull request's files, and the reviews posted.
        self.others: list[dict] = []
        self.pr_files: dict[int, list[dict]] = {}
        self.reviews: list[dict] = []
        self.graphql_log: list[dict] = []
        # Blame and line history: the blame ranges GraphQL answers, the commits that touched the file (newest first), and each commit as REST returns it.
        self.blame_ranges: list[dict] | None = []
        self.history: list[str] = []
        self.commit_details: dict[str, dict] = {}
        self.has_issues = True
        self.issues: list[dict] = []
        self.sarifs: list[dict] = []  # code scanning uploads, as received
        self.sarif_status = "complete"

    def pr_node(self, pr: dict) -> dict:
        """A pull request as the panel's GraphQL query returns it."""
        state = "MERGED" if pr.get("merged") else pr.get("state", "open").upper()
        checks = pr.get("checks", [{"__typename": "CheckRun", "name": "tests", "status": "COMPLETED", "conclusion": "SUCCESS"}])
        return {
            "number": pr["number"], "title": pr.get("title", f"Pull request {pr['number']}"), "url": pr.get("html_url"), "state": state, "isDraft": pr.get("draft", False),
            "updatedAt": pr.get("updated_at", "2026-10-02T12:00:00Z"), "closedAt": pr.get("closed_at"), "mergedAt": pr.get("merged_at"),
            "headRefName": pr["head"] if isinstance(pr["head"], str) else pr["head"]["ref"], "baseRefName": pr.get("base", "main"),
            "mergeable": pr.get("mergeable", "MERGEABLE"), "reviewDecision": pr.get("review"), "author": {"login": pr.get("author", "octocat")},
            "commits": {"nodes": [{"commit": {"oid": pr.get("head_sha", "sha-head"), "statusCheckRollup": {"state": "SUCCESS", "contexts": {"nodes": checks}} if checks else None}}]},
        }

    def _graphql(self, body: dict) -> httpx.Response | None:
        query = body.get("query", "")
        self.graphql_log.append(body)
        if "blame(" in query:
            if self.blame_ranges is None:
                return httpx.Response(200, json={"data": {"repository": {"object": {}}}})
            return httpx.Response(200, json={"data": {"repository": {"object": {"blame": {"ranges": self.blame_ranges}}}}})
        if "pullRequests(" in query:
            states = body["variables"]["states"]
            nodes = [self.pr_node(p) for p in [*self.prs, *self.others]]
            nodes = [n for n in nodes if n["state"] in states][: body["variables"]["first"]]
            return httpx.Response(200, json={"data": {"repository": {"pullRequests": {"nodes": nodes}}}})
        return None

    @staticmethod
    def view(pr: dict) -> dict:
        """The pull request as GitHub's API returns it: head and base are objects."""
        return {**pr, "head": {"ref": pr["head"], "sha": pr.get("head_sha", "sha-head")}, "base": {"ref": pr["base"], "sha": pr.get("base_sha")}}

    def merge(self, number: int, text: str, sha: str = "sha-main-2") -> None:
        """Someone merged the pull request: the default branch moves on and the file holds `text`; the old text stays readable at the old commit."""
        pr = next(p for p in self.prs if p["number"] == number)
        old_head = self.refs["main"]
        self.versions[("app.py", old_head)] = self.files["app.py"]
        self.files["app.py"] = text
        self.refs["main"] = sha
        pr.update(state="closed", merged=True, merged_at="2026-10-02T12:00:00Z", closed_at="2026-10-02T12:00:00Z", merge_commit_sha=sha)

    def close_on_github(self, number: int) -> None:
        next(p for p in self.prs if p["number"] == number).update(state="closed", closed_at="2026-10-02T12:00:00Z")

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if self.network_down:
            raise httpx.ConnectError("down")
        method, path = request.method, request.url.path
        body = json.loads(request.content) if request.content else None
        self.log.append((method, path))
        if method != "GET" and path != "/graphql":
            self.writes.append((method, path, body))
        for (m, suffix), (status, data, headers) in self.fail.items():
            if m == method and path.endswith(suffix):
                return httpx.Response(status, json=data, headers=headers)
        base = "/repos/octo/tiny"
        if method == "POST" and path == "/graphql" and (answer := self._graphql(body)) is not None:
            return answer
        if method == "GET" and path.startswith(f"{base}/pulls/") and path.endswith("/files"):
            number = int(path.split("/")[-2])
            if not any(p["number"] == number for p in [*self.prs, *self.others]):
                return httpx.Response(404, json={"message": "Not Found"})
            return httpx.Response(200, json=self.pr_files.get(number, []))
        if method == "POST" and path.startswith(f"{base}/pulls/") and path.endswith("/reviews"):
            number = int(path.split("/")[-2])
            self.reviews.append({"number": number, **body})
            return httpx.Response(200, json={"id": len(self.reviews), "html_url": f"https://github.com/octo/tiny/pull/{number}#pullrequestreview-{len(self.reviews)}", "state": "COMMENTED"})
        if method == "POST" and path == f"{base}/code-scanning/sarifs":
            self.sarifs.append(body)
            return httpx.Response(202, json={"id": f"sarif-{len(self.sarifs)}", "url": f"https://api.github.com/repos/octo/tiny/code-scanning/sarifs/sarif-{len(self.sarifs)}"})
        if method == "GET" and path.startswith(f"{base}/code-scanning/sarifs/"):
            errors = ["locations[0] is outside the repository"] if self.sarif_status == "failed" else None
            return httpx.Response(200, json={"processing_status": self.sarif_status, "analyses_url": None, "errors": errors})
        if method == "POST" and path == f"{base}/issues":
            n = len(self.issues) + 31
            self.issues.append({"number": n, **body})
            return httpx.Response(201, json={"number": n, "html_url": f"https://github.com/octo/tiny/issues/{n}"})
        if method == "GET" and path == f"{base}/branches":
            return httpx.Response(200, json=[{"name": n, "commit": {"sha": sha}, "protected": n == "main"} for n, sha in self.refs.items()])
        if method == "GET" and path == f"{base}/commits":
            return httpx.Response(200, json=[{"sha": sha} for sha in self.history])
        if method == "GET" and path.startswith(f"{base}/commits/"):
            sha = path.removeprefix(f"{base}/commits/")
            return httpx.Response(200, json=self.commit_details[sha]) if sha in self.commit_details else httpx.Response(404, json={"message": "Not Found"})
        if method == "GET" and path == base:
            return httpx.Response(200, json={"default_branch": "main", "archived": self.archived, "private": self.private, "has_issues": self.has_issues, "permissions": {"push": self.push, "admin": False}})
        if method == "GET" and path.startswith(f"{base}/git/ref/heads/"):
            branch = path.removeprefix(f"{base}/git/ref/heads/")
            if branch not in self.refs:
                return httpx.Response(404, json={"message": "Not Found"})
            return httpx.Response(200, json={"object": {"sha": self.refs[branch]}})
        if method == "GET" and path.startswith(f"{base}/pulls/"):
            pr = next((p for p in [*self.prs, *self.others] if str(p["number"]) == path.rsplit("/", 1)[1]), None)
            return httpx.Response(200, json=self.view(pr)) if pr else httpx.Response(404, json={"message": "Not Found"})
        if method == "PATCH" and path.startswith(f"{base}/pulls/"):
            pr = next((p for p in [*self.prs, *self.others] if str(p["number"]) == path.rsplit("/", 1)[1]), None)
            if pr is None:
                return httpx.Response(404, json={"message": "Not Found"})
            if body.get("state") == "closed" and pr["state"] == "open":
                pr.update(state="closed", closed_at="2026-10-02T12:00:00Z")
            return httpx.Response(200, json=self.view(pr))
        if method == "POST" and path == "/graphql":
            if self.graphql_reply is not None:
                return httpx.Response(self.graphql_reply[0], json=self.graphql_reply[1])
            n = len(self.prs) + 7
            self.prs.append({"number": n, "html_url": f"https://github.com/octo/tiny/pull/{n}", "state": "open", "merged": False, "title": body["variables"]["title"], "body": body["variables"]["body"], "head": f"revert-{n}", "base": "main", "base_sha": self.refs["main"], "node_id": f"PR_{n}"})
            return httpx.Response(200, json={"data": {"revertPullRequest": {"revertPullRequest": {"number": n, "url": f"https://github.com/octo/tiny/pull/{n}", "headRefName": f"revert-{n}"}}}})
        if method == "GET" and path.startswith(f"{base}/git/commits/"):
            sha = path.removeprefix(f"{base}/git/commits/")
            return httpx.Response(200, json={"sha": sha, "tree": {"sha": f"tree-of-{sha}"}})
        if method == "GET" and path.startswith(f"{base}/git/trees/"):
            return httpx.Response(200, json={"truncated": self.tree_truncated, "tree": [{"path": "app.py", "mode": "100644", "type": "blob", "sha": "blob-x"}]})
        if method == "POST" and path == f"{base}/git/blobs":
            sha = f"blob-new-{len(self.blobs)}"
            self.blobs[sha] = base64.b64decode(body["content"]).decode()
            return httpx.Response(201, json={"sha": sha})
        if method == "POST" and path == f"{base}/git/trees":
            return httpx.Response(201, json={"sha": "tree-new", "tree": body["tree"]})
        if method == "POST" and path == f"{base}/git/commits":
            sha = f"commit-new-{len(self.commits)}"
            self.commits[sha] = body
            return httpx.Response(201, json={"sha": sha})
        if method == "GET" and path.startswith(f"{base}/contents/"):
            name = path.removeprefix(f"{base}/contents/")
            text = self.versions.get((name, request.url.params.get("ref", ""))) or self.files[name]
            return httpx.Response(200, json={"type": "file", "encoding": "base64", "size": len(text), "sha": f"blob-{abs(hash(text)) % 10**6}", "content": base64.b64encode(text.encode()).decode()})
        if method == "POST" and path == f"{base}/git/refs":
            branch = body["ref"].removeprefix("refs/heads/")
            if branch in self.refs or self.exists_once:
                self.exists_once = False
                self.refs.setdefault(branch, body["sha"])
                return httpx.Response(422, json={"message": "Reference already exists"})
            self.refs[branch] = body["sha"]
            return httpx.Response(201, json={"ref": body["ref"]})
        if method == "PUT" and path.startswith(f"{base}/contents/"):
            text = base64.b64decode(body["content"]).decode()
            self.files[f"@{body['branch']}"] = text
            self.commit_log.append({"branch": body["branch"], "path": path.removeprefix(f"{base}/contents/"), "message": body["message"], "text": text, "sha": body["sha"]})
            return httpx.Response(200, json={"commit": {"sha": f"sha-fix-{len(self.commit_log)}"}, "content": {"sha": f"blob-after-{len(self.commit_log)}"}})
        if method == "POST" and path == f"{base}/pulls":
            n = len(self.prs) + 7
            pr = {"number": n, "html_url": f"https://github.com/octo/tiny/pull/{n}", "state": "open", "merged": False, "node_id": f"PR_{n}", "base_sha": self.refs[body["base"]], **body}
            self.prs.append(pr)
            return httpx.Response(201, json=pr)
        if method == "DELETE" and path.startswith(f"{base}/git/refs/heads/"):
            if self.refs.pop(path.removeprefix(f"{base}/git/refs/heads/"), None) is None:
                return httpx.Response(422, json={"message": "Reference does not exist"})
            return httpx.Response(204)
        return httpx.Response(404, json={"message": "Not Found"})

    def branch_writes(self) -> list[str]:
        """Every branch a write touched: ref creations/deletions and file commits."""
        out = []
        for method, path, body in self.writes:
            if path.endswith("/git/refs"):
                out.append(body["ref"].removeprefix("refs/heads/"))
            elif "/git/refs/heads/" in path:
                out.append(path.split("/git/refs/heads/")[1])
            elif method == "PUT":
                out.append(body["branch"])
            elif path.endswith("/pulls"):
                out.append(body["head"])
        return out


def use_github(monkeypatch, **kw) -> FakeGitHub:
    fake = FakeGitHub(**kw)
    monkeypatch.setattr(github, "transport", httpx.MockTransport(fake))
    return fake


class World:
    def __init__(self, user_id: str, repo_id: str, job_id: str, finding_id: str, root: Path):
        self.user_id, self.repo_id, self.job_id, self.finding_id, self.root = user_id, repo_id, job_id, finding_id, root


def build_world(client, tmp_path: Path, who: str = "fixer", source: str = SOURCE, provider: str = "github", scopes: str | None = "read:user,repo,user:email", engine: str = "review", private: bool = False, finding_line: int = 6) -> World:
    """A signed-in user with a repository (octo/tiny, cloned to a folder), a finished scan and one finding in app.py."""
    uid = sign_in(client, who, provider=provider, gh_token=TOKEN if provider == "github" else None, scopes=scopes if provider == "github" else None)
    root = tmp_path / "clone" / who
    root.mkdir(parents=True, exist_ok=True)
    (root / "app.py").write_text(source, newline="")
    rid = client.portal.call(
        sql,
        "insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private, clone_path) "
        "values (gen_random_uuid(), :u, 'own', 'github', 'octo', 'tiny', :url, 'main', :private, :cp) returning id",
        {"u": uid, "url": f"https://github.com/octo/tiny#{who}", "private": private, "cp": str(root)},
    )
    jid = client.portal.call(
        sql,
        "insert into scan_jobs (id, repository_id, user_id, branch, commit_sha, status, engines, stages, started_at, finished_at) "
        "values (gen_random_uuid(), :r, :u, 'main', 'abc1234def5678', 'done', '{review,security}', cast(:st as jsonb), now() - interval '1 minute', now()) returning id",
        {"r": rid, "u": uid, "st": json.dumps({"review": {"status": "done", "findings": 1}, "security": {"status": "done", "findings": 0}})},
    )
    fid = client.portal.call(
        sql,
        "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, code_snippet, status, fingerprint) "
        "values (gen_random_uuid(), :j, :e, :c, 'high', 'ai_suggestion', 'SQL built from user input', 'The query concatenates name.', 'app.py', :line, :line, 1, 60, :snip, 'open', :fp) returning id",
        {"j": jid, "e": engine, "c": "security" if engine == "security" else "security-smell", "snip": SNIPPET, "fp": f"fp-{uuid.uuid4().hex[:12]}", "line": finding_line},
    )
    client.portal.call(sql, "insert into ai_explanations (id, finding_id, what, why, impact, how_to_fix) values (gen_random_uuid(), :f, 'Engine problem', 'Engine why', '', 'Engine fix')", {"f": fid})
    return World(uid, str(rid), str(jid), str(fid), root)


def post(client, path: str, json_body: dict | None = None):
    return client.post(path, json=json_body if json_body is not None else {}, headers=FRONT)


def approve_fix(client, fix_id: str):
    """The developer approves this fix's pull request, as the app does: an approval record for it (POST /approvals), then the
    approve call carrying it. When there is nothing to approve (no diff), the approve call goes without one."""
    r = client.post("/approvals", json={"kind": "fix", "targetId": fix_id}, headers=FRONT)
    extra = {"approvalId": r.json()["approvalId"]} if r.status_code == 201 else {}
    return client.post(f"/fixes/{fix_id}/approve", json={"confirm": True, **extra}, headers=FRONT)


def approve_set(client, set_id: str):
    """The developer approves a one-shot change set's pull request (approval record, then the approve call)."""
    r = client.post("/approvals", json={"kind": "change_set", "targetId": set_id}, headers=FRONT)
    extra = {"approvalId": r.json()["approvalId"]} if r.status_code == 201 else {}
    return client.post(f"/agent/change-sets/{set_id}/approve", json={"confirm": True, **extra}, headers=FRONT)
