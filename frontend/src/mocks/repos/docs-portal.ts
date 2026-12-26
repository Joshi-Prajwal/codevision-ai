import type { Finding, Repo, RepoFile } from "../../lib/types";
import { ago } from "../ago.ts";

// Pasted public repo · TypeScript / Express. Findings framed for learning / responsible disclosure.

export const repo: Repo = {
  id: "repo_docs",
  owner: "northwind-labs",
  name: "docs-portal",
  fullName: "northwind-labs/docs-portal",
  url: "https://github.com/northwind-labs/docs-portal",
  source: "pasted",
  description: "Markdown documentation portal with search and an admin console.",
  language: "TypeScript",
  defaultBranch: "main",
  branches: ["main", "next"],
  commit: "7e2b0d4",
  stars: 1480,
  sizeKb: 3260,
  isPrivate: false,
  updatedAt: ago(60 * 24 * 6),
  addedAt: ago(60 * 24 * 21),
};

export const files: RepoFile[] = [
  {
    path: "src/server.ts",
    language: "typescript",
    content: `import express from "express";
import cors from "cors";
import { docsRouter } from "./routes/docs";
import { adminRouter } from "./routes/admin";

const app = express();

app.use(cors({ origin: "*", credentials: true }));
app.use(express.json());

app.get("/search", (req, res) => {
  const q = String(req.query.q ?? "");
  res.send(\`<h1>Results for \${q}</h1><div id="results"></div>\`);
});

app.use("/docs", docsRouter);
app.use("/admin", adminRouter);

app.listen(process.env.PORT ?? 3000);
`,
  },
  {
    path: "src/routes/docs.ts",
    language: "typescript",
    content: `import { Router } from "express";
import path from "node:path";
import { promises as fs } from "node:fs";

const DOCS_ROOT = path.resolve("content/docs");

export const docsRouter = Router();

docsRouter.get("/raw", async (req, res) => {
  const file = String(req.query.file ?? "index.md");
  const body = await fs.readFile(path.join(DOCS_ROOT, file), "utf8");
  res.type("text/markdown").send(body);
});
`,
  },
  {
    path: "src/routes/admin.ts",
    language: "typescript",
    content: `import { Router } from "express";
import { db } from "../db";
import { requireLogin } from "../middleware/auth";

export const adminRouter = Router();

adminRouter.use(requireLogin);

adminRouter.get("/users", async (_req, res) => {
  res.json(await db.users.list());
});

adminRouter.delete("/users/:id", async (req, res) => {
  await db.users.delete(req.params.id);
  res.status(204).end();
});
`,
  },
  {
    path: "package.json",
    language: "json",
    content: `{
  "name": "docs-portal",
  "version": "2.4.0",
  "type": "module",
  "scripts": { "dev": "tsx watch src/server.ts", "build": "tsc" },
  "dependencies": { "cors": "^2.8.5", "express": "^4.21.0" }
}
`,
  },
  {
    path: "README.md",
    language: "markdown",
    content: `# docs-portal

Serve Markdown docs with search and a small admin console.
`,
  },
  {
    path: "SECURITY.md",
    language: "markdown",
    content: `# Security policy

Please report vulnerabilities privately to security@northwind.dev.
Do not open public issues for security problems. We aim to reply within 5 business days.
`,
  },
];

export const findings: Finding[] = [
  {
    id: "f_docs_xss",
    repoId: repo.id,
    engine: "security",
    category: "xss",
    severity: "high",
    evidence: "validated",
    status: "open",
    title: "Reflected XSS in /search",
    message: "The q query parameter is written into HTML without escaping.",
    filePath: "src/server.ts",
    anchor: "res.send(`<h1>Results for ${q}</h1><div id=\"results\"></div>`);",
    ruleId: "ts.express.reflected-xss",
    cwe: "CWE-79",
    cvss: 6.1,
    owasp: "A03:2021 Injection",
    explanation: {
      what: "Request input is interpolated directly into an HTML response.",
      why: "Express sends it as text/html, so a <script> in q executes in the visitor's browser.",
      impact: "Session theft or actions on behalf of anyone who opens a crafted link.",
      howToFix: "HTML-escape the value (or render through a template engine that escapes by default).",
    },
    fix: {
      id: "fix_docs_xss",
      findingId: "f_docs_xss",
      filePath: "src/server.ts",
      summary: "Escape the query before rendering",
      before: "  res.send(`<h1>Results for ${q}</h1><div id=\"results\"></div>`);",
      after:
        "  const safe = q.replace(/[&<>\"']/g, (c) => `&#${c.charCodeAt(0)};`);\n" +
        "  res.send(`<h1>Results for ${safe}</h1><div id=\"results\"></div>`);",
      status: "proposed",
    },
    validation: {
      kind: "poc",
      status: "passed",
      sandboxId: "sbx-2d9e",
      steps: [
        { id: "s1", label: "Start app in sandbox", status: "passed" },
        { id: "s2", label: "Request /search with script payload", status: "passed" },
        { id: "s3", label: "Headless browser observes script execution", status: "passed", log: "alert() fired" },
      ],
      artifact: `$ curl -s "sbx:3000/search?q=%3Cscript%3Ealert(1)%3C/script%3E"
<h1>Results for <script>alert(1)</script></h1>   # payload reflected unescaped
$ headless-check sbx:3000/search?q=... --expect-dialog
dialog fired: alert("1")`,
    },
  },
  {
    id: "f_docs_cors",
    repoId: repo.id,
    engine: "security",
    category: "misconfiguration",
    severity: "medium",
    evidence: "deterministic",
    status: "open",
    title: "Wildcard CORS with credentials",
    message: "origin: \"*\" combined with credentials: true.",
    filePath: "src/server.ts",
    anchor: `app.use(cors({ origin: "*", credentials: true }));`,
    ruleId: "ts.express.cors-wildcard",
    cwe: "CWE-942",
    cvss: 5.3,
    owasp: "A05:2021 Security Misconfiguration",
    explanation: {
      what: "The CORS policy allows every origin and asks browsers to send credentials.",
      why: "The cors package reflects the caller's origin in this mode, so any site can make credentialed requests.",
      impact: "Third-party sites can read authenticated API responses.",
      howToFix: "Allow-list trusted origins from configuration.",
    },
    fix: {
      id: "fix_docs_cors",
      findingId: "f_docs_cors",
      filePath: "src/server.ts",
      summary: "Allow-list origins from config",
      before: `app.use(cors({ origin: "*", credentials: true }));`,
      after: `app.use(cors({ origin: process.env.ALLOWED_ORIGINS?.split(",") ?? [], credentials: true }));`,
      status: "proposed",
    },
  },
  {
    id: "f_docs_traversal",
    repoId: repo.id,
    engine: "security",
    category: "path-traversal",
    severity: "high",
    evidence: "validated",
    status: "open",
    title: "Path traversal in /docs/raw",
    message: "The file query parameter is joined to DOCS_ROOT without containment checks.",
    filePath: "src/routes/docs.ts",
    anchor: `const body = await fs.readFile(path.join(DOCS_ROOT, file), "utf8");`,
    ruleId: "ts.node.path-join-user-input",
    cwe: "CWE-22",
    cvss: 7.5,
    owasp: "A01:2021 Broken Access Control",
    explanation: {
      what: "User input is joined into a filesystem path and read.",
      why: "`../` segments escape DOCS_ROOT; path.join does not prevent that.",
      impact: "Any readable file on the server (config, keys) can be downloaded.",
      howToFix: "Resolve the path and reject anything outside DOCS_ROOT.",
    },
    fix: {
      id: "fix_docs_traversal",
      findingId: "f_docs_traversal",
      filePath: "src/routes/docs.ts",
      summary: "Resolve and contain the path",
      before: `  const body = await fs.readFile(path.join(DOCS_ROOT, file), "utf8");`,
      after: `  const target = path.resolve(DOCS_ROOT, file);
  if (!target.startsWith(DOCS_ROOT + path.sep)) {
    return res.status(400).send("Invalid path");
  }
  const body = await fs.readFile(target, "utf8");`,
      status: "proposed",
    },
    validation: {
      kind: "poc",
      status: "passed",
      sandboxId: "sbx-91b3",
      steps: [
        { id: "s1", label: "Start app in sandbox", status: "passed" },
        { id: "s2", label: "Plant canary file outside DOCS_ROOT", status: "passed" },
        { id: "s3", label: "Request ../ path to canary", status: "passed", log: "canary contents returned" },
      ],
      artifact: `$ curl -s "sbx:3000/docs/raw?file=../../canary.txt"
cv-canary-7f3a   # file outside DOCS_ROOT was readable`,
    },
  },
  {
    id: "f_docs_async",
    repoId: repo.id,
    engine: "review",
    category: "bug",
    severity: "medium",
    evidence: "ai",
    status: "open",
    title: "Unhandled rejection in async route",
    message: "Express 4 does not catch rejected promises from async handlers.",
    filePath: "src/routes/docs.ts",
    anchor: `docsRouter.get("/raw", async (req, res) => {`,
    explanation: {
      what: "readFile can reject (missing file), and nothing catches it.",
      why: "Express 4 only handles synchronous throws or errors passed to next().",
      impact: "Requests hang and the process logs unhandled rejections; may crash under strict settings.",
      howToFix: "Wrap the body in try/catch and return 404, or forward the error with next(err).",
    },
  },
  {
    id: "f_docs_admin",
    repoId: repo.id,
    engine: "security",
    category: "access-control",
    severity: "critical",
    evidence: "ai",
    status: "open",
    title: "Admin routes only require login",
    message: "Any signed-in user can list and delete users.",
    filePath: "src/routes/admin.ts",
    anchor: `adminRouter.use(requireLogin);`,
    cwe: "CWE-285",
    cvss: 8.8,
    owasp: "A01:2021 Broken Access Control",
    explanation: {
      what: "The admin router checks authentication but not the admin role.",
      why: "requireLogin only confirms a session exists.",
      impact: "Privilege escalation: any user can delete accounts.",
      howToFix: "Add a role check after requireLogin for the whole router.",
    },
    fix: {
      id: "fix_docs_admin",
      findingId: "f_docs_admin",
      filePath: "src/routes/admin.ts",
      summary: "Require the admin role",
      before: `adminRouter.use(requireLogin);`,
      after: `adminRouter.use(requireLogin);
adminRouter.use((req, res, next) => {
  if (req.user?.role !== "admin") return res.status(403).end();
  next();
});`,
      status: "proposed",
    },
  },
];
