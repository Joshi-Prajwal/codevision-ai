import type { Finding, FindingCategory, Severity } from "../lib/types";
import { ago } from "./ago.ts";

// Security findings already resolved in earlier scans (fixed or dismissed). They feed the
// Security Center's Fixed/Dismissed tabs and the posture trend; the code they pointed at
// is gone, so they are never shown in the editor.

type Row = [
  repoId: string,
  title: string,
  category: FindingCategory,
  severity: Severity,
  cwe: string,
  path: string,
  evidence: "deterministic" | "ai",
  status: "fixed" | "dismissed",
  daysAgo: number,
];

const rows: Row[] = [
  ["repo_payments", "SQL built from refund reason", "injection", "critical", "CWE-89", "internal/api/refunds.go", "deterministic", "fixed", 2],
  ["repo_payments", "Webhook signature compared with ==", "crypto", "medium", "CWE-208", "internal/api/webhooks.go", "deterministic", "fixed", 4],
  ["repo_payments", "Payout endpoint missing owner check", "access-control", "high", "CWE-285", "internal/api/payouts.go", "ai", "fixed", 9],
  ["repo_payments", "SSRF via webhook URL", "injection", "medium", "CWE-918", "internal/worker/notify.go", "ai", "fixed", 16],
  ["repo_billing", "Hardcoded SMTP password", "secrets", "high", "CWE-798", "app/services/mailer.py", "deterministic", "fixed", 3],
  ["repo_billing", "yaml.load on uploaded config", "injection", "medium", "CWE-502", "app/jobs/import_config.py", "deterministic", "fixed", 6],
  ["repo_billing", "Debug mode enabled in production settings", "misconfiguration", "low", "CWE-489", "app/main.py", "deterministic", "dismissed", 12],
  ["repo_axum", "Unbounded body size on multipart route", "misconfiguration", "medium", "CWE-770", "src/extract/multipart.rs", "ai", "dismissed", 5],
  ["repo_axum", "Path traversal in static file handler", "path-traversal", "high", "CWE-22", "src/handler/files.rs", "deterministic", "fixed", 11],
  ["repo_dashweb", "Reflected XSS in search page", "xss", "high", "CWE-79", "src/routes/search.ts", "deterministic", "fixed", 1],
  ["repo_dashweb", "API token stored in localStorage", "secrets", "medium", "CWE-922", "src/lib/auth.ts", "ai", "fixed", 8],
  ["repo_dashweb", "Open redirect after login", "access-control", "low", "CWE-601", "src/routes/callback.ts", "ai", "dismissed", 19],
  ["repo_pgmeta", "SQL identifier built from table name", "injection", "high", "CWE-89", "src/lib/tables.ts", "deterministic", "fixed", 13],
  ["repo_pgmeta", "Stack traces returned to clients", "misconfiguration", "low", "CWE-209", "src/server/errors.ts", "deterministic", "fixed", 22],
  ["repo_ledger", "MD5 used for idempotency keys", "crypto", "medium", "CWE-328", "internal/store/keys.go", "deterministic", "fixed", 26],
  ["repo_ledger", "Admin export without role check", "access-control", "high", "CWE-285", "internal/api/export.go", "ai", "dismissed", 28],
  ["repo_docs", "Session cookie without HttpOnly", "misconfiguration", "medium", "CWE-1004", "src/server.ts", "deterministic", "fixed", 10],
  ["repo_cache", "Cache key built from raw Host header", "injection", "medium", "CWE-644", "internal/cache/keys.go", "ai", "fixed", 15],
];

const howTo: Partial<Record<FindingCategory, string>> = {
  injection: "Pass values separately from the command or query.",
  xss: "Escape output or render through a template that escapes by default.",
  "path-traversal": "Resolve the path and reject anything outside the root.",
  "access-control": "Check the caller's role or ownership before acting.",
  crypto: "Use a modern primitive and constant-time comparison.",
  secrets: "Load the value from the environment or a secret store.",
  misconfiguration: "Use a safe default and configure it per environment.",
};

export const resolvedSecurityFindings: Finding[] = rows.map(([repoId, title, category, severity, cwe, filePath, evidence, status, daysAgo], i) => ({
  id: `f_hist_${String(i + 1).padStart(2, "0")}`,
  repoId,
  engine: "security",
  category,
  severity,
  evidence,
  status,
  title,
  message: title,
  filePath,
  anchor: "",
  cwe,
  explanation: { what: title, why: "", impact: "", howToFix: howTo[category] ?? "" },
  resolvedAt: ago(daysAgo * 24 * 60),
}));
