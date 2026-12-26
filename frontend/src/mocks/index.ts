import type {
  AccountInfo,
  ActivityItem,
  AppNotification,
  Finding,
  GitHubRepo,
  HistoryEntry,
  Repo,
  RepoFile,
  RepoPreview,
  ScanJob,
  User,
} from "../lib/types";
import { ago } from "./ago.ts";
import * as invoice from "./repos/invoice-service.ts";
import * as docs from "./repos/docs-portal.ts";
import * as cache from "./repos/edge-cache.ts";
import * as shopfront from "./repos/shopfront.ts";
import { generateHistory } from "./history.ts";

export { shopfront };
export { synthesize } from "./templates.ts";
export { resolvedSecurityFindings } from "./security.ts";

// Seed data only. Pages never import this — they go through services/api.ts.
// Repos with full source + anchored findings: invoice-service, docs-portal, edge-cache.

const detailed = [invoice, docs, cache];
const DAY = 60 * 24;

export const user: User = {
  id: "usr_01",
  name: "Maya Kowalski",
  login: "mkowalski",
  email: "maya@example.com",
  provider: "github",
  githubConnected: true,
  onboarded: true, // sign-in routes to /home (set false to show the /onboarding flow)
};

const repo = (r: Omit<Repo, "url" | "fullName">): Repo => ({
  ...r,
  fullName: `${r.owner}/${r.name}`,
  url: `https://github.com/${r.owner}/${r.name}`,
});

const payments = repo({
  id: "repo_payments",
  owner: "acme",
  name: "payments-api",
  source: "own",
  description: "Payment intents, refunds and payout reconciliation.",
  language: "Go",
  defaultBranch: "main",
  branches: ["main", "release/3.1", "feat/sca-exemptions"],
  commit: "9c4e1b7",
  stars: 0,
  sizeKb: 5320,
  isPrivate: true,
  updatedAt: ago(60),
  addedAt: ago(45 * DAY),
});
const axum = repo({
  id: "repo_axum",
  owner: "tokio-rs",
  name: "axum",
  source: "pasted",
  description: "Ergonomic and modular web framework built with Tokio, Tower, and Hyper.",
  language: "Rust",
  defaultBranch: "main",
  branches: ["main"],
  commit: "3b81f0e",
  stars: 21400,
  sizeKb: 4810,
  isPrivate: false,
  updatedAt: ago(DAY),
  addedAt: ago(9 * DAY),
});
const dashWeb = repo({
  id: "repo_dashweb",
  owner: "mkowalski",
  name: "dash-web",
  source: "own",
  description: "Internal metrics dashboard.",
  language: "TypeScript",
  defaultBranch: "main",
  branches: ["main", "chore/deps"],
  commit: "5f0d2aa",
  stars: 2,
  sizeKb: 1210,
  isPrivate: false,
  updatedAt: ago(DAY),
  addedAt: ago(0),
});
const pgMeta = repo({
  id: "repo_pgmeta",
  owner: "supabase",
  name: "postgres-meta",
  source: "pasted",
  description: "A RESTful API for managing your Postgres.",
  language: "TypeScript",
  defaultBranch: "master",
  branches: ["master", "develop"],
  commit: "b7c20e9",
  stars: 1100,
  sizeKb: 3870,
  isPrivate: false,
  updatedAt: ago(2 * DAY),
  addedAt: ago(1),
});
const ledger = repo({
  id: "repo_ledger",
  owner: "acme",
  name: "ledger-core",
  source: "own",
  description: "Double-entry ledger service.",
  language: "Go",
  defaultBranch: "main",
  branches: ["main", "release/2.4"],
  commit: "e02a6f1",
  stars: 0,
  sizeKb: 2940,
  isPrivate: true,
  updatedAt: ago(3 * 60),
  addedAt: ago(12 * DAY),
});

// Order = queue order in the design; the first repo is the active one in the top bar.
export const repos: Repo[] = [payments, invoice.repo, axum, dashWeb, pgMeta, ledger, docs.repo, cache.repo];
export const files: Record<string, RepoFile[]> = Object.fromEntries(detailed.map((r) => [r.repo.id, r.files]));
export const findings: Finding[] = detailed.flatMap((r) => r.findings);

const both = { engines: ["review", "security"] as ScanJob["engines"], liveTargetPermission: false };

export const queue: ScanJob[] = [
  {
    id: "job_payments",
    repoId: payments.id,
    branch: "main",
    commit: payments.commit,
    status: "security",
    progress: 64,
    queuedAt: ago(4),
    startedAt: ago(4),
    counts: { critical: 1, high: 4, medium: 7, low: 0, info: 0 },
    ...both,
  },
  {
    id: "job_invoice",
    repoId: invoice.repo.id,
    branch: "feat/ledger-sync",
    commit: invoice.repo.commit,
    status: "reviewing",
    progress: 30,
    queuedAt: ago(9),
    startedAt: ago(8),
    ...both,
  },
  {
    id: "job_axum",
    repoId: axum.id,
    branch: "main",
    commit: axum.commit,
    status: "done",
    progress: 100,
    queuedAt: ago(120),
    startedAt: ago(118),
    finishedAt: ago(12),
    counts: { critical: 0, high: 2, medium: 3, low: 2, info: 0 },
    ...both,
  },
  {
    id: "job_dashweb",
    repoId: dashWeb.id,
    branch: "main",
    commit: dashWeb.commit,
    status: "queued",
    progress: 0,
    queuedAt: ago(0),
    ...both,
  },
  {
    id: "job_pgmeta",
    repoId: pgMeta.id,
    branch: "develop",
    commit: pgMeta.commit,
    status: "cloning",
    progress: 6,
    queuedAt: ago(1),
    startedAt: ago(1),
    ...both,
  },
  {
    id: "job_ledger",
    repoId: ledger.id,
    branch: "release/2.4",
    commit: ledger.commit,
    status: "failed",
    progress: 8,
    queuedAt: ago(180),
    startedAt: ago(180),
    finishedAt: ago(179),
    error: "auth denied",
    ...both,
  },
];

/**
 * Fixes the owner approved after the last scan — applied to the working tree and
 * re-tested in the sandbox. The Final report lists them; the SQLi and JWT fixes stay
 * pending so the workspace can show the review/approve flow.
 */
export const approvedFixes = [
  { findingId: "f_bill_cmdi", approvedBy: "mkowalski", minutesAgo: 95, commit: "e41a9c2", sandboxId: "sbx-6c02" },
  { findingId: "f_bill_md5", approvedBy: "mkowalski", minutesAgo: 70, commit: "7b20d5f", sandboxId: "sbx-6c02" },
  { findingId: "f_bill_swallow", approvedBy: "mkowalski", minutesAgo: 41, commit: "7b20d5f", sandboxId: "sbx-6c02" },
];

/** Aggregates the backend computes; repository counts are derived live in the API mock. */
export const dashboardBaseline = {
  openFindings: 47,
  openFindingsLastWeek: 56,
  critical: 3,
  criticalRepos: 2,
  fixesAwaiting: 5,
};

export const activity: ActivityItem[] = [
  { id: "act_5", kind: "scan_started", title: "Security scan started", detail: "payments-api @ 9c4e1b7", at: ago(2) },
  { id: "act_4", kind: "fix_merged", title: "Fix approved and merged", detail: "invoice_query.py:41 · #218", at: ago(16) },
  { id: "act_3", kind: "fix_suggested", title: "AI suggested a fix", detail: "webhooks.py:88 · signature check", at: ago(39) },
  { id: "act_2", kind: "review_completed", title: "Review completed · 7 findings", detail: "tokio-rs/axum @ 3b81f0e", at: ago(145) },
  { id: "act_1", kind: "repo_added", title: "Repository added", detail: "acme/ledger-core", at: ago(172) },
];

/** The signed-in user's GitHub repositories (My Repos tab) — 14 repos. */
const gh = (
  fullName: string,
  language: string,
  isPrivate: boolean,
  minutesAgo: number,
  defaultBranch = "main",
  extraBranches: string[] = [],
): GitHubRepo => {
  const [owner, name] = fullName.split("/");
  return {
    owner,
    name,
    fullName,
    description: "",
    language,
    isPrivate,
    updatedAt: ago(minutesAgo),
    defaultBranch,
    branches: [defaultBranch, ...extraBranches],
  };
};

export const githubRepos: GitHubRepo[] = [
  gh("acme/notification-hub", "Go", true, 5 * 60, "develop", ["main"]),
  gh("mkowalski/invoice-service", "Python", true, 2 * 60, "main", ["feat/ledger-sync"]),
  gh("mkowalski/cli-tools", "Rust", false, 3 * DAY),
  gh("acme/infra-terraform", "HCL", true, 7 * DAY, "main", ["staging"]),
  gh("mkowalski/dotfiles", "Shell", false, 14 * DAY, "master"),
  gh("acme/payments-api", "Go", true, 60, "main", ["release/3.1", "feat/sca-exemptions", "codevision/fix-parameterise-the-orders-query-2b8d4f13", "codevision/fix-mask-the-api-key-in-the-request-log-7c1e9a40"]),
  gh("acme/ledger-core", "Go", true, 3 * 60, "main", ["release/2.4"]),
  gh("mkowalski/dash-web", "TypeScript", false, DAY, "main", ["chore/deps"]),
  gh("mkowalski/edge-cache", "Go", false, 8 * DAY),
  gh("acme/billing-worker", "Python", true, 4 * DAY, "main", ["hotfix/retry-backoff"]),
  gh("acme/design-tokens", "TypeScript", false, 21 * DAY),
  gh("acme/k8s-manifests", "YAML", true, 12 * DAY, "main", ["prod"]),
  gh("mkowalski/advent-of-code", "Rust", false, 35 * DAY),
  gh("mkowalski/notes", "Markdown", false, 42 * DAY),
];

/** Public repositories per GitHub owner, for suggestions under an organization URL. */
export const orgDirectory: Record<string, string[]> = {
  "northwind-labs": ["orders-api", "web-sdk", "infra", "docs-portal"],
  "acme-labs": ["shopfront", "design-tokens"],
  "tokio-rs": ["axum", "tokio", "mio"],
  supabase: ["postgres-meta", "supabase", "auth"],
};

/** Public repos the Paste-Any-Repo preview knows in detail. */
export const publicRepos: RepoPreview[] = [
  shopfront.preview,
  ...[axum, pgMeta, docs.repo].map(
    (r): RepoPreview => ({
      url: r.url,
      owner: r.owner,
      name: r.name,
      description: r.description,
      language: r.language,
      stars: r.stars,
      sizeKb: r.sizeKb,
      defaultBranch: r.defaultBranch,
      branches: r.branches,
      license: r.id === axum.id ? "MIT" : "Apache-2.0",
      isPrivate: false,
      latestCommit: { sha: r.commit, date: r.updatedAt },
    }),
  ),
];

export const history: HistoryEntry[] = generateHistory(repos);

/** Linked accounts and sessions for Settings. */
export const account: AccountInfo = {
  version: "2.14.0",
  workspace: "acme",
  github: {
    connected: true,
    login: "mkowalski",
    orgs: ["acme", "northwind-labs"],
    connectedAt: ago(43 * DAY),
    scopes: [
      { name: "read:user", why: "Your name and avatar for your profile." },
      { name: "user:email", why: "Your verified email to sign you in." },
      { name: "repo", why: "Read private repositories you chose to connect, and open fix pull requests you approve." },
    ],
  },
  google: { email: "maya.kowalski@acme.dev", lastUsedAt: ago(35) },
  sessions: [
    { id: "ses_current", device: "Windows · Chrome", location: "Kraków, PL", lastActiveAt: ago(0), current: true },
    { id: "ses_mac", device: "macOS · Safari", location: "Kraków, PL", lastActiveAt: ago(2 * DAY), current: false },
    { id: "ses_ipad", device: "iPadOS · Safari", location: "Warsaw, PL", lastActiveAt: ago(9 * DAY), current: false },
  ],
};

export const notifications: AppNotification[] = [
  {
    id: "n_4",
    kind: "critical_finding",
    title: "Critical finding: SQL injection",
    body: "invoice-service · app/services/invoice_query.py:13 · CWE-89",
    createdAt: ago(2),
    read: false,
    repoId: invoice.repo.id,
    findingId: "f_bill_sqli",
  },
  {
    id: "n_3",
    kind: "validation_done",
    title: "Validation done · 2/2 exploits confirmed",
    body: "invoice-service · a3f9c21 · sx_990958",
    createdAt: ago(6),
    read: false,
    repoId: invoice.repo.id,
    href: `/security/${invoice.repo.id}`,
  },
  {
    id: "n_2",
    kind: "scan_completed",
    title: "Scan completed · 7 findings",
    body: "tokio-rs/axum · main · 3b81f0e · 2m 33s",
    createdAt: ago(12),
    read: false,
    repoId: axum.id,
    href: `/repo/${axum.id}`,
  },
  {
    id: "n_1",
    kind: "scan_failed",
    title: "Scan failed · auth denied",
    body: "ledger-core · release/2.4 · e02a6f1",
    createdAt: ago(DAY + 170),
    read: true,
    repoId: ledger.id,
    href: `/repo/${ledger.id}`,
  },
];
