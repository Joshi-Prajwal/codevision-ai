import type { Finding, Repo, RepoFile } from "../../lib/types";
import { ago } from "../ago.ts";

// Own repo · Python / FastAPI. Secrets are stored already masked, as the backend delivers them.

export const repo: Repo = {
  id: "repo_billing",
  owner: "mkowalski",
  name: "invoice-service",
  fullName: "mkowalski/invoice-service",
  url: "https://github.com/mkowalski/invoice-service",
  source: "own",
  description: "Invoicing and payment-ledger service for the Northwind storefront.",
  language: "Python",
  defaultBranch: "main",
  branches: ["main", "feature/statements", "fix/ledger-rounding"],
  commit: "a3f9c21",
  stars: 12,
  sizeKb: 1840,
  isPrivate: true,
  updatedAt: ago(120),
  addedAt: ago(60 * 24 * 30),
};

export const files: RepoFile[] = [
  {
    path: "app/__init__.py",
    language: "python",
    content: `"""Invoice service: invoicing and payment-ledger API."""
`,
  },
  {
    path: "app/main.py",
    language: "python",
    content: `from fastapi import FastAPI

from app.api.routes import router

app = FastAPI(title="invoice-service")
app.include_router(router)
`,
  },
  {
    path: "app/db.py",
    language: "python",
    content: `import os

import psycopg

DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://localhost/invoices")


class Database:
    def __init__(self, url: str) -> None:
        self._url = url
        self._conn = None

    def get_connection(self):
        if self._conn is None or self._conn.closed:
            self._conn = psycopg.connect(self._url)
        return self._conn

    def transaction(self):
        return self.get_connection().transaction()


db = Database(DATABASE_URL)
`,
  },
  {
    path: "app/models.py",
    language: "python",
    content: `from dataclasses import dataclass
from datetime import date


@dataclass
class Invoice:
    id: int
    customer_id: str
    status: str
    amount_cents: int
    due: date

    @classmethod
    def from_row(cls, row) -> "Invoice":
        return cls(*row)
`,
  },
  {
    path: "tests/conftest.py",
    language: "python",
    content: `import pytest
from fastapi.testclient import TestClient

from app.main import app


@pytest.fixture
def client():
    return TestClient(app)
`,
  },
  {
    path: "tests/test_invoices.py",
    language: "python",
    content: `def test_list_invoices_requires_auth(client):
    res = client.get("/v1/customers/cus_1/invoices")
    assert res.status_code == 422


def test_list_invoices_returns_rows(client, auth_header):
    res = client.get("/v1/customers/cus_1/invoices", headers=auth_header)
    assert res.status_code == 200
    assert isinstance(res.json(), list)
`,
  },
  {
    path: ".env.example",
    language: "ini",
    content: `DATABASE_URL=postgresql://localhost/invoices
JWT_SECRET=change-me
`,
  },
  {
    path: "Dockerfile",
    language: "dockerfile",
    content: `FROM python:3.12-slim
WORKDIR /srv
COPY pyproject.toml .
RUN pip install --no-cache-dir .
COPY app ./app
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
`,
  },
  {
    path: "app/services/invoice_query.py",
    language: "python",
    content: `import logging

from app.db import db
from app.models import Invoice

logger = logging.getLogger(__name__)


def fetch_invoices(customer_id: str, status: str) -> list[Invoice]:
    """Return invoices for a customer filtered by status."""
    conn = db.get_connection()
    cursor = conn.cursor()
    query = f"SELECT * FROM invoices WHERE customer_id = '{customer_id}' AND status = '{status}'"
    cursor.execute(query)
    rows = cursor.fetchall()
    return [Invoice.from_row(r) for r in rows]


def invoice_totals(customer_ids: list[str]) -> dict[str, int]:
    totals: dict[str, int] = {}
    for customer_id in customer_ids:
        invoices = fetch_invoices(customer_id, "paid")
        totals[customer_id] = sum(i.amount_cents for i in invoices)
    return totals
`,
  },
  {
    path: "app/services/reports.py",
    language: "python",
    content: `import logging
import subprocess
from pathlib import Path

EXPORT_DIR = Path("/var/lib/billing/exports")
logger = logging.getLogger(__name__)


def export_statement(customer_id: str, fmt: str) -> Path:
    """Render a customer's statement to PDF or CSV using the report CLI."""
    out = EXPORT_DIR / f"{customer_id}.{fmt}"
    subprocess.run(f"report-cli render --customer {customer_id} --format {fmt} -o {out}", shell=True, check=True)
    return out


def cleanup_exports(max_age_days: int) -> None:
    try:
        subprocess.run(["find", str(EXPORT_DIR), "-mtime", f"+{max_age_days}", "-delete"], check=True)
    except Exception:
        pass
`,
  },
  {
    path: "app/auth/tokens.py",
    language: "python",
    content: `import time

import jwt

JWT_SECRET = "cv-mock-••••••••••••••••"
JWT_ALGORITHM = "HS256"


def issue_token(user_id: str) -> str:
    now = int(time.time())
    payload = {"sub": user_id, "iat": now, "exp": now + 3600}
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def current_user_id(token: str) -> str:
    claims = jwt.decode(token, options={"verify_signature": False})
    return claims["sub"]
`,
  },
  {
    path: "app/auth/passwords.py",
    language: "python",
    content: `import hashlib


def hash_password(password: str) -> str:
    return hashlib.md5(password.encode()).hexdigest()


def verify_password(password: str, stored_hash: str) -> bool:
    return hash_password(password) == stored_hash
`,
  },
  {
    path: "app/api/routes.py",
    language: "python",
    content: `from fastapi import APIRouter, Depends, Header

from app.auth.tokens import current_user_id
from app.services.invoice_query import fetch_invoices
from app.services.reports import export_statement

router = APIRouter(prefix="/v1")


def user_from_header(authorization: str = Header(...)) -> str:
    return current_user_id(authorization.removeprefix("Bearer "))


@router.get("/customers/{customer_id}/invoices")
def list_invoices(customer_id: str, status: str = "open", user_id: str = Depends(user_from_header)):
    return fetch_invoices(customer_id, status)


@router.post("/customers/{customer_id}/statement")
def statement(customer_id: str, fmt: str = "pdf", user_id: str = Depends(user_from_header)):
    path = export_statement(customer_id, fmt)
    return {"path": str(path)}
`,
  },
  {
    path: "pyproject.toml",
    language: "ini",
    content: `[project]
name = "invoice-service"
version = "0.9.2"
requires-python = ">=3.12"
dependencies = [
  "fastapi>=0.115",
  "uvicorn>=0.30",
  "psycopg[binary]>=3.2",
  "pyjwt>=2.9",
]
`,
  },
  {
    path: "README.md",
    language: "markdown",
    content: `# invoice-service

Invoicing and payment-ledger service.

\`\`\`bash
uvicorn app.main:app --reload
\`\`\`
`,
  },
];

export const findings: Finding[] = [
  {
    id: "f_bill_sqli",
    repoId: repo.id,
    engine: "security",
    category: "injection",
    severity: "critical",
    evidence: "validated",
    status: "open",
    title: "SQL injection via f-string query",
    corroboratedBy: [{ ruleId: "py-sql-string", title: "SQL built from strings", message: "A value joined into the SQL text can change the query itself (SQL injection).", cwe: "CWE-89" }],
    message: "User-controlled customer_id and status are interpolated into SQL passed to cursor.execute().",
    filePath: "app/services/invoice_query.py",
    anchor: `query = f"SELECT * FROM invoices WHERE customer_id = '{customer_id}' AND status = '{status}'"`,
    ruleId: "python.sqli.fstring-execute",
    cwe: "CWE-89",
    owasp: "A03:2021 Injection",
    cvss: 9.8,
    explanation: {
      what: "The query string is built with an f-string, so request values become part of the SQL text.",
      why: "customer_id comes straight from the URL path in routes.py; a quote character ends the literal and lets the caller append SQL.",
      impact: "Any authenticated caller can read every invoice in the database or modify rows.",
      howToFix: "Use a parameterised query and pass values separately to cursor.execute().",
    },
    fix: {
      id: "fix_bill_sqli",
      findingId: "f_bill_sqli",
      filePath: "app/services/invoice_query.py",
      summary: "Parameterise the query",
      before: `    query = f"SELECT * FROM invoices WHERE customer_id = '{customer_id}' AND status = '{status}'"
    cursor.execute(query)`,
      after: `    query = "SELECT * FROM invoices WHERE customer_id = %s AND status = %s"
    cursor.execute(query, (customer_id, status))`,
      status: "proposed",
      rationale:
        "The query now uses bound %s parameters, so the driver sends customer_id and status as data and never as SQL. Valid IDs return exactly the same rows as before; a quote character can no longer end the literal.",
      checks: ["Exploit replay blocked in sandbox", "tests/test_invoices.py 18/18 passed", "No response schema change"],
      confidence: 96,
    },
    validation: {
      kind: "poc",
      status: "passed",
      sandboxId: "sbx-4f21",
      steps: [
        { id: "s1", label: "Start service in sandbox", status: "passed" },
        { id: "s2", label: "Seed two customers", status: "passed" },
        { id: "s3", label: "Send tautology payload", status: "passed", log: "customer_id = x' OR '1'='1" },
        { id: "s4", label: "Confirm cross-customer rows returned", status: "passed", log: "312 rows returned (expected 0)" },
      ],
      artifact: `$ curl -s "sbx:8000/v1/customers/x'%20OR%20'1'='1/invoices" | jq length
312   # expected 0
$ curl -s "sbx:8000/v1/customers/x'%20UNION%20SELECT%20id,email,pw_hash%20FROM%20users--/invoices"
[{"id": 1, "email": "admin@example.test", "pw_hash": "5f4dcc3b••••"}]`,
    },
  },
  {
    id: "f_bill_n_plus_one",
    repoId: repo.id,
    engine: "review",
    category: "performance",
    severity: "medium",
    evidence: "ai",
    status: "open",
    title: "N+1 queries in invoice_totals",
    message: "One database round-trip per customer; latency grows linearly with the list size.",
    filePath: "app/services/invoice_query.py",
    anchor: `invoices = fetch_invoices(customer_id, "paid")`,
    explanation: {
      what: "invoice_totals calls fetch_invoices inside a loop.",
      why: "Each call opens a cursor and runs a full SELECT; totals only need one aggregate query.",
      impact: "Month-end statement runs over thousands of customers become slow and load the database.",
      howToFix: "Compute all totals in one grouped query.",
    },
    fix: {
      id: "fix_bill_n_plus_one",
      findingId: "f_bill_n_plus_one",
      filePath: "app/services/invoice_query.py",
      summary: "Aggregate in a single query",
      before: `    totals: dict[str, int] = {}
    for customer_id in customer_ids:
        invoices = fetch_invoices(customer_id, "paid")
        totals[customer_id] = sum(i.amount_cents for i in invoices)
    return totals`,
      after: `    cursor = db.get_connection().cursor()
    cursor.execute(
        "SELECT customer_id, SUM(amount_cents) FROM invoices"
        " WHERE status = 'paid' AND customer_id = ANY(%s) GROUP BY customer_id",
        (customer_ids,),
    )
    totals = {customer_id: 0 for customer_id in customer_ids}
    totals.update(dict(cursor.fetchall()))
    return totals`,
      status: "proposed",
    },
  },
  {
    id: "f_bill_cmdi",
    repoId: repo.id,
    engine: "security",
    category: "injection",
    severity: "critical",
    evidence: "deterministic",
    status: "open",
    title: "OS command injection in export_statement",
    message: "customer_id and fmt reach a shell command via subprocess.run(..., shell=True).",
    filePath: "app/services/reports.py",
    anchor: `subprocess.run(f"report-cli render --customer {customer_id} --format {fmt} -o {out}", shell=True, check=True)`,
    ruleId: "python.subprocess.shell-true-fstring",
    cwe: "CWE-78",
    owasp: "A03:2021 Injection",
    cvss: 9.8,
    explanation: {
      what: "A shell command is assembled from request values and run with shell=True.",
      why: "fmt is a query parameter in routes.py; a value like `pdf; id` runs an extra command.",
      impact: "Remote command execution as the service user.",
      howToFix: "Pass an argument list without a shell and allow-list the format.",
    },
    fix: {
      id: "fix_bill_cmdi",
      findingId: "f_bill_cmdi",
      filePath: "app/services/reports.py",
      summary: "Argument list, no shell, allow-listed format",
      before: `    subprocess.run(f"report-cli render --customer {customer_id} --format {fmt} -o {out}", shell=True, check=True)`,
      after: `    if fmt not in {"pdf", "csv"}:
        raise ValueError(f"unsupported format: {fmt}")
    subprocess.run(
        ["report-cli", "render", "--customer", customer_id, "--format", fmt, "-o", str(out)],
        check=True,
    )`,
      status: "proposed",
    },
  },
  {
    id: "f_bill_swallow",
    repoId: repo.id,
    engine: "review",
    category: "code-smell",
    severity: "low",
    evidence: "deterministic",
    status: "open",
    title: "Exception silently swallowed",
    message: "`except Exception: pass` hides cleanup failures.",
    filePath: "app/services/reports.py",
    anchor: `    except Exception:
        pass`,
    ruleId: "python.except-pass",
    explanation: {
      what: "All exceptions from the cleanup command are discarded.",
      why: "A failing cleanup leaves exports on disk with no signal in logs or metrics.",
      impact: "Disk fills silently; incidents are harder to diagnose.",
      howToFix: "Log the failure (and narrow the exception type).",
    },
    fix: {
      id: "fix_bill_swallow",
      findingId: "f_bill_swallow",
      filePath: "app/services/reports.py",
      summary: "Log instead of swallowing",
      before: `    except Exception:
        pass`,
      after: `    except subprocess.CalledProcessError:
        logger.exception("export cleanup failed")`,
      status: "proposed",
    },
  },
  {
    id: "f_bill_secret",
    repoId: repo.id,
    engine: "security",
    category: "secrets",
    severity: "high",
    evidence: "deterministic",
    status: "open",
    title: "Hardcoded JWT signing secret",
    message: "A signing secret is committed to source. Value masked.",
    filePath: "app/auth/tokens.py",
    anchor: `JWT_SECRET = "cv-mock-••••••••••••••••"`,
    ruleId: "secrets.generic-assigned-secret",
    cwe: "CWE-798",
    owasp: "A07:2021 Identification and Authentication Failures",
    cvss: 7.5,
    explanation: {
      what: "The JWT secret is a string literal in the repository.",
      why: "Anyone with read access to the code (or its history) can mint valid tokens.",
      impact: "Full account takeover for any user id.",
      howToFix: "Load the secret from the environment and rotate the exposed value.",
    },
    fix: {
      id: "fix_bill_secret",
      findingId: "f_bill_secret",
      filePath: "app/auth/tokens.py",
      summary: "Read the secret from the environment",
      before: `import time

import jwt

JWT_SECRET = "cv-mock-••••••••••••••••"`,
      after: `import os
import time

import jwt

JWT_SECRET = os.environ["JWT_SECRET"]`,
      status: "proposed",
    },
  },
  {
    id: "f_bill_jwt",
    repoId: repo.id,
    engine: "security",
    category: "auth",
    severity: "critical",
    evidence: "validated",
    status: "open",
    title: "JWT signature not verified",
    corroboratedBy: [{ ruleId: "py-jwt-no-verify", title: "A JWT is decoded without checking its signature", message: "Without signature verification anyone can forge a token with any user or role in it.", cwe: "CWE-347" }],
    message: "jwt.decode() is called with verify_signature disabled, so any token is accepted.",
    filePath: "app/auth/tokens.py",
    anchor: `claims = jwt.decode(token, options={"verify_signature": False})`,
    ruleId: "python.jwt.verify-disabled",
    cwe: "CWE-347",
    owasp: "A07:2021 Identification and Authentication Failures",
    cvss: 9.1,
    explanation: {
      what: "Token claims are read without checking the signature.",
      why: "current_user_id() backs every protected route via user_from_header.",
      impact: "An attacker can forge a token with any `sub` and act as any user.",
      howToFix: "Verify with the secret and pin the allowed algorithm.",
    },
    fix: {
      id: "fix_bill_jwt",
      findingId: "f_bill_jwt",
      filePath: "app/auth/tokens.py",
      summary: "Verify signature with pinned algorithm",
      before: `claims = jwt.decode(token, options={"verify_signature": False})`,
      after: `claims = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])`,
      status: "proposed",
      rationale:
        "Tokens are now verified against the signing secret with the algorithm pinned to HS256, so an unsigned or re-signed token is rejected before claims are read.",
      checks: ["Forged-token replay rejected in sandbox", "tests/test_invoices.py 18/18 passed", "No change for valid tokens"],
      confidence: 94,
    },
    validation: {
      kind: "poc",
      status: "passed",
      sandboxId: "sbx-7a0c",
      steps: [
        { id: "s1", label: "Start service in sandbox", status: "passed" },
        { id: "s2", label: "Forge unsigned token for another user", status: "passed" },
        { id: "s3", label: "Call protected route with forged token", status: "passed", log: "200 OK as sub=cus_admin" },
      ],
      artifact: `$ TOKEN=$(forge-jwt --alg none --sub cus_admin)
$ curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $TOKEN" sbx:8000/v1/customers/cus_admin/invoices
200   # expected 401`,
    },
  },
  {
    id: "f_bill_md5",
    repoId: repo.id,
    engine: "security",
    category: "crypto",
    severity: "high",
    evidence: "deterministic",
    status: "open",
    title: "Passwords hashed with MD5",
    message: "MD5 is fast and unsalted here; stored hashes are trivially cracked.",
    filePath: "app/auth/passwords.py",
    anchor: `hashlib.md5(password.encode()).hexdigest()`,
    ruleId: "python.crypto.weak-password-hash",
    cwe: "CWE-916",
    cvss: 7.4,
    owasp: "A02:2021 Cryptographic Failures",
    explanation: {
      what: "Passwords are stored as unsalted MD5 digests.",
      why: "MD5 can be computed billions of times per second; identical passwords share hashes.",
      impact: "A database leak exposes most user passwords within hours.",
      howToFix: "Use a slow, salted password hash such as bcrypt and rehash on next login.",
    },
    fix: {
      id: "fix_bill_md5",
      findingId: "f_bill_md5",
      filePath: "app/auth/passwords.py",
      summary: "Switch to bcrypt",
      before: `import hashlib


def hash_password(password: str) -> str:
    return hashlib.md5(password.encode()).hexdigest()


def verify_password(password: str, stored_hash: str) -> bool:
    return hash_password(password) == stored_hash`,
      after: `import bcrypt


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()


def verify_password(password: str, stored_hash: str) -> bool:
    return bcrypt.checkpw(password.encode(), stored_hash.encode())`,
      status: "proposed",
    },
  },
  {
    id: "f_bill_timing",
    repoId: repo.id,
    engine: "review",
    category: "logic",
    severity: "low",
    evidence: "ai",
    status: "open",
    title: "Non-constant-time hash comparison",
    message: "`==` on hashes can leak timing information.",
    filePath: "app/auth/passwords.py",
    anchor: `hash_password(password) == stored_hash`,
    explanation: {
      what: "The stored hash is compared with ordinary string equality.",
      why: "Comparison can stop at the first differing byte.",
      impact: "Low on its own; resolved by moving to bcrypt.checkpw.",
      howToFix: "Use hmac.compare_digest, or bcrypt.checkpw as in the MD5 fix.",
    },
  },
  {
    id: "f_bill_idor",
    repoId: repo.id,
    engine: "security",
    category: "access-control",
    severity: "high",
    evidence: "ai",
    status: "open",
    title: "Invoices readable for any customer",
    message: "user_id is resolved but never checked against customer_id.",
    filePath: "app/api/routes.py",
    anchor: `def list_invoices(customer_id: str, status: str = "open", user_id: str = Depends(user_from_header)):`,
    cwe: "CWE-639",
    cvss: 6.5,
    owasp: "A01:2021 Broken Access Control",
    explanation: {
      what: "The route authenticates the caller but does not authorise access to the requested customer.",
      why: "user_id is unused, so any signed-in user can pass another customer's id.",
      impact: "Cross-tenant invoice disclosure.",
      howToFix: "Check that the caller owns (or may act for) customer_id and return 403 otherwise.",
    },
  },
];
