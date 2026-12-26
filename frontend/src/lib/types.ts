// Shared domain types. Mirrors the unified Finding model in docs/03-TECHNICAL.md §3.

export type AuthProvider = "github" | "google";

export interface User {
  id: string;
  name: string;
  login: string;
  email?: string;
  /** Profile picture from the sign-in provider (live mode). */
  avatarUrl?: string;
  provider: AuthProvider;
  githubConnected: boolean;
  /** Live mode: false when the GitHub grant predates private-repo access (offer a reconnect). */
  githubPrivateAccess?: boolean;
  onboarded: boolean;
  /** Live mode: the Terms version in force and the one this user accepted (null: never). The app asks when they differ. */
  terms?: { current: string; accepted: string | null };
  /** The account's verified email is in the server's ADMIN_EMAILS: the Admin link shows (every admin API checks again). */
  admin?: boolean;
}

export type RepoSource = "own" | "pasted";
/** Where a repository's code may go: Cloud, Hybrid (read locally, verify and fix in the cloud as masked excerpts) or Local only. */
export type PrivacyMode = "cloud" | "hybrid" | "local";

export interface Repo {
  id: string;
  owner: string;
  name: string;
  fullName: string; // owner/name
  url: string;
  source: RepoSource;
  description: string;
  language: string;
  defaultBranch: string;
  branches: string[];
  commit: string; // short SHA of the scanned commit
  /** The branch the workspace shows (the branch switcher); its scanned commit is `commit`. */
  viewedBranch?: string;
  stars: number;
  sizeKb: number;
  isPrivate: boolean;
  updatedAt: string; // ISO
  addedAt: string; // ISO — when it was added to CodeVision
  privacyMode?: PrivacyMode;
  cloudFallback?: boolean;
  /** False for a private repository added before modes existed: asked once before its next scan. */
  modeConfirmed?: boolean;
}

/** A repository in the signed-in user's GitHub account (My Repos tab). */
export interface GitHubRepo {
  owner: string;
  name: string;
  fullName: string;
  description: string;
  language: string;
  isPrivate: boolean;
  updatedAt: string;
  defaultBranch: string;
  branches: string[];
}

export interface RepoFile {
  path: string; // repo-relative, forward slashes
  language: string; // Monaco language id
  content: string; // secrets already masked (backend masks before delivery)
}

/** Result of pasting a public GitHub URL, before it is queued. */
export interface RepoPreview {
  url: string;
  owner: string;
  name: string;
  description: string;
  language: string;
  stars: number;
  sizeKb: number;
  defaultBranch: string;
  branches: string[];
  license: string | null;
  isPrivate: boolean;
  latestCommit: { sha: string; date: string };
}

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type Engine = "review" | "security";
export type Evidence = "deterministic" | "ai" | "validated";

export type FindingCategory =
  // review engine
  | "bug"
  | "code-smell"
  | "logic"
  | "performance"
  | "maintainability"
  | "thread-safety"
  | "security-smell" // a risky pattern the code review noticed (unverified; not a security-engine finding)
  // security engine
  | "injection"
  | "xss"
  | "path-traversal"
  | "auth"
  | "access-control"
  | "crypto"
  | "secrets"
  | "misconfiguration"
  | "ssrf"
  | "deserialization"
  | "csrf"
  | "xxe"
  | "redirect"
  | "upload"
  | "dependency"
  | "vulnerability";

export interface Explanation {
  what: string;
  why: string;
  impact: string;
  howToFix: string;
  /** Security findings: how someone could exploit it, in plain words (written by the assistant on request). */
  attackerView?: string;
  /** True once the assistant has written this explanation (live), or the sample one was "generated" (mock). */
  generated?: boolean;
}

export type ValidationStatus = "pending" | "running" | "passed" | "failed";

export interface ValidationStep {
  id: string;
  label: string;
  status: ValidationStatus;
  log?: string;
}

export interface ValidationRun {
  kind: "poc" | "tests";
  /** Isolated sandbox the run executed in, e.g. "sbx-4f21". */
  sandboxId?: string;
  status: ValidationStatus;
  steps: ValidationStep[];
  /** PoC transcript or test output (masked). Lines starting "$ " are commands. */
  artifact?: string;
}

export interface Finding {
  id: string;
  repoId: string;
  engine: Engine;
  category: FindingCategory;
  severity: Severity;
  /** Exactly one tier. "validated" only with a passed sandbox run in `validation`. */
  evidence: Evidence;
  /** "resolved": a re-check of the default branch no longer found it (never set without one). */
  status: "open" | "fixed" | "dismissed" | "resolved";
  /** Why it was dismissed: the reason, and the developer's own words when given (Ignore with reason). */
  dismissal?: { reason: DismissReason; note: string | null };
  title: string;
  message: string;
  filePath: string;
  /**
   * Exact code text the finding points at. The line/column are derived from
   * this at render time (see lib/anchor.ts), so findings never drift.
   */
  anchor: string;
  ruleId?: string;
  /** Found by the built-in analysis (the model asked directly) because the engine's container couldn't run. */
  analysis?: "built-in";
  /** Deterministic rules that matched this same finding. Corroboration only: the finding keeps its tier and is counted once. */
  corroboratedBy?: RuleMatch[];
  cwe?: string;
  owasp?: string;
  /** CVSS v3 base score for security findings. */
  cvss?: number;
  /** Live: the first line of the finding in the scanned commit (the editor places it by `anchor`). */
  line?: number;
  explanation: Explanation;
  /** Security engine: the proof of concept it wrote (masked). Only a Validated finding's was run in the sandbox. */
  poc?: { steps: string; code: string; output: string };
  fix?: FixSuggestion;
  validation?: ValidationRun;
  /** When a fixed/dismissed/resolved finding was resolved (ISO). */
  resolvedAt?: string;
  /** The last re-check against the default branch (live; mock mode shows sample results). */
  recheck?: Recheck;
  /** Set when a Resolved finding appeared again in a later scan and was reopened. */
  reopenedAt?: string;
  /** With a baseline set: false = it was already known when the baseline was marked. */
  sinceBaseline?: boolean;
  /** The files on screen moved past the scan this finding is from, and its file changed since (or GitHub could not say). */
  fromEarlierCommit?: boolean;
  /** Once a fix for it was merged: still present (a re-check after the merge or a later scan found it), or not verified yet. */
  afterMerge?: AfterMerge;
  /** Live: "Update to latest" carried this security finding over from an earlier scan (the security engine didn't run on the
   * update). `note`: its file changed and no rule could re-check it, so it may be out of date. */
  carried?: { from: string; note?: string };
  /** The GitHub issue opened for this finding (or for the same finding in an earlier scan). */
  issue?: { number: number; url: string };
}

/** What is known about an Open finding after its fix was merged. Resolved only ever comes from a re-check. */
export interface AfterMerge {
  state: "present" | "unverified";
  /** What found it still there: the rules right after the merge, a re-check, or a later scan. */
  by?: "merge" | "recheck" | "rescan";
  note?: string;
  prNumber?: number;
  prUrl?: string;
}

/** No edit in the finding's file alone can fix it: why, a short numbered plan, and the files involved. Never a diff. */
export interface BroaderChange {
  reason: string;
  plan: string[];
  files: string[];
  /** "rules": decided by CodeVision's rules; "engine": the review engine's own answer. */
  source: "rules" | "engine";
}

/** A deterministic rule that matched a finding an engine reported ("Also matched by rule <id>"). */
export interface RuleMatch {
  ruleId: string;
  title: string;
  message: string;
  cwe?: string | null;
}

/** What a re-check of the default branch found. "unavailable" is never stored. */
export interface Recheck {
  /** "reopened": the fix was reverted (GitHub confirmed the revert was merged), so a Resolved finding is Open again. */
  result: "resolved" | "present" | "reopened";
  reason?: string;
  at: string;
  branch: string;
  commit: string;
  line?: number;
  checked: string[];
  note?: string;
}

/** "proposed" is the Suggested state. "pr_opened": approved, and GitHub confirmed the pull request. "no_fix": no change passed the safety checks. */
export type FixStatus = "proposed" | "approved" | "pr_opened" | "merged" | "closed" | "reverted" | "discarded" | "rejected" | "superseded" | "failed" | "no_fix";

export interface FixSuggestion {
  id: string;
  findingId: string;
  filePath: string;
  summary: string;
  /** Exact text in the file that the fix replaces (must exist verbatim). */
  before: string;
  after: string;
  status: FixStatus;
  /** Why this change is safe (shown in Fix review). */
  rationale?: string;
  /** Validation results already known for this fix. */
  checks?: string[];
  /** 0–100, from sandbox replay and test results. */
  confidence?: number;
  /** Set when approved: who, when, the commit it landed in, and the sandbox re-test. */
  approvedBy?: string;
  approvedAt?: string;
  commit?: string;
  retest?: { status: "passed" | "failed"; sandboxId: string };
  /** Live: how sure the review engine is, in words. Never "validated": a suggested change isn't run in a sandbox. */
  confidenceLevel?: "high" | "medium" | "low";
  /** Things a reviewer must check (a new network call or dependency, a weakened security check). */
  flags?: string[];
  /** Live: the unified diff (secrets masked), and its size. */
  diff?: string;
  added?: number;
  removed?: number;
  /** Why it failed, or why there is no automatic fix. */
  error?: string;
  /** "no_fix" because the finding needs a broader change than one file: the plan to follow instead. */
  broader?: BroaderChange;
  /** The rules that matched the flagged code, re-run on the patched copy before the diff was shown. */
  ruleCheck?: { rules: string[]; result: string };
  /** Once a pull request is open: its branch, number and address. */
  branch?: string;
  prNumber?: number;
  prUrl?: string;
  /** The pull request that reverts a merged fix, and what GitHub last said about it (never "Reverted" until it is merged). */
  revertPrNumber?: number;
  revertPrUrl?: string;
  revertState?: "open" | "merged" | "closed";
  /** Mock mode: this is sample data, not a real suggestion or pull request. */
  sample?: boolean;
}

/** One line of the "Revert AI changes" panel: a fix and what became of it on GitHub. */
export interface RepoFix {
  id: string;
  findingId: string;
  findingTitle: string;
  severity: Severity;
  filePath: string;
  /** "suggested" is the Suggested chip; the rest are as GitHub last said. */
  status: "suggested" | "approved" | "pr_opened" | "merged" | "closed" | "reverted" | "discarded" | "failed";
  /** Offered as a patch only (no write access): nothing on GitHub to undo. */
  patchOnly: boolean;
  summary: string;
  branch: string | null;
  branchExists: boolean | null;
  prUrl: string | null;
  prNumber: number | null;
  merged: boolean;
  mergeSha: string | null;
  revertPrUrl: string | null;
  revertPrNumber: number | null;
  revertState: "open" | "merged" | "closed" | null;
  at: string | null;
  syncedAt: string | null;
  /** What Undo would do, in words: the confirmation dialog shows `plan` verbatim. */
  undo: { action: "close_pr" | "revert" | "discard" | "none"; plan: string };
  final: boolean;
  /** Mock mode: sample data, nothing here touches GitHub. */
  sample?: boolean;
}

export type UndoResultKind =
  | "discarded" | "closed" | "already_closed" | "already_discarded" | "already_reverted" | "revert_opened" | "revert_open"
  | "cannot_revert" | "state_changed" | "nothing_to_undo" | "reauthorize" | "no_write";

export interface UndoOutcome {
  result: UndoResultKind;
  message: string;
  feature?: string;
  fix: RepoFix;
  prUrl?: string;
  revertPrUrl?: string;
  branchDeleted?: boolean;
  /** When a merged fix can't be reverted automatically: the reverse change, to apply by hand. */
  reverseDiff?: string | null;
  sample?: boolean;
}

export interface UndoAllOutcome {
  done: { fixId: string; findingTitle: string; prNumber: number | null; result: UndoResultKind; message: string }[];
  skipped: { fixId: string; findingTitle: string; prNumber: number | null; reason: string }[];
  notice: { kind: string; message: string; feature?: string } | null;
  fixes: RepoFix[];
  sample?: boolean;
}

export interface RefreshOutcome {
  fixes: RepoFix[];
  refreshed: number;
  skipped: number;
  notice: { kind: string; message: string; feature?: string } | null;
  at: string;
  /** A fix was seen merged: whether "Update to latest" started by itself (and its scan), or why not. */
  update?: { started: boolean; job?: ScanJob; reason?: string } | null;
  sample?: boolean;
}

/** Is the scan the workspace shows still the branch's head on GitHub? Read on open, on focus and every few minutes. */
export interface Freshness {
  state: "current" | "behind" | "diverged" | "unscanned" | "rate_limited" | "reconnect" | "unavailable";
  branch?: string;
  /** The commit the workspace shows (short). */
  scanned?: string;
  /** The branch's head on GitHub (short). */
  head?: string;
  /** How many commits the head is ahead of the scan. */
  ahead?: number;
  /** CodeVision fix pull requests among those commits. */
  fixPrs?: { number: number; url: string | null }[];
  changedFiles?: string[];
  checkedAt?: string;
  /** Rate limited: when GitHub said to ask again. */
  retryAt?: string;
  message?: string;
  /** A public repository read without the rejected token: the connection still needs reconnecting. */
  reconnect?: boolean;
  sample?: boolean;
}

/** One file at the branch head next to the same file as scanned (read-only; secrets masked). */
export interface LatestFile {
  path: string;
  branch: string;
  head: string;
  scanned: string | null;
  scannedCommit: string | null;
  latest: string | null;
  sample?: boolean;
}

/** The answer of a re-check. "unavailable": the engine couldn't answer and nothing was changed. */
export type RecheckOutcome = { state: "resolved" | "present"; message: string; finding: Finding; sample?: boolean } | { state: "unavailable"; message: string; sample?: boolean };

export type ExportFormat = "sarif" | "csv" | "json";

export interface CompareItem {
  id: string;
  title: string;
  severity: Severity;
  engine: Engine;
  tier: "deterministic" | "ai_suggestion" | "validated";
  file: string;
  line: number;
  status: string;
}
export interface CompareResult {
  base: { id: string; commit: string; branch: string; finishedAt: string | null; mode: string | null };
  head: { id: string; commit: string; branch: string; finishedAt: string | null; mode: string | null };
  compared: Engine[];
  note: string | null;
  counts: { new: number; fixed: number; unchanged: number; reopened: number };
  new: CompareItem[];
  fixed: CompareItem[];
  unchanged: CompareItem[];
  reopened: CompareItem[];
  sample?: boolean;
}

/** A report built from stored data (GET /reports/{id}); mock mode builds a sample one from the sample findings. */
export interface StoredReport {
  id: string;
  scanId: string | null;
  repoId: string;
  createdAt: string;
  generatedAt: string;
  header: {
    repo: string;
    url: string;
    branch: string;
    commit: string;
    scannedAt: string | null;
    status: "done" | "failed" | "cancelled";
    trigger: string;
    engines: { requested: Engine[]; ran: Engine[]; outcomes: Record<string, { status: string; message?: string | null }> };
    analysis?: string;
    mode: string | null;
  };
  health: { score: number; band: HealthScore["band"]; label: string; complete: boolean; basis: string | null } | null;
  healthNote: string | null;
  counts: { open: number | null; severity: SeverityCounts | null; engine: Record<Engine, number> | null; tier: Record<"deterministic" | "ai_suggestion" | "validated", number> | null };
  other: { dismissed: number; fixed: number; resolved: number; reopened: number };
  /** Ignored findings with the developer's reason (reports built before this was kept have none). */
  ignored?: { title: string; severity: Severity; file: string; line: number; reason: DismissReason | null; note: string | null }[];
  topFiles: { path: string; total: number; counts: SeverityCounts; risk: number }[];
  resolved: { count: number; items: { id: string; title: string; severity: Severity; engine: Engine; filePath: string; resolvedAt: string | null }[] };
  fixes: { suggested: number; prOpened: number; merged: number; reverted: number; closed: number; discarded: number; revertOpen: number; items: { title: string; file: string; status: string; prNumber: number | null; prUrl: string | null; revertPrNumber: number | null; at: string | null }[] };
  timings: { totalSec: number | null; waitedSec: number | null; stages: Partial<Record<Engine, number>> };
  notReviewed: { items: { kind: string; label: string; count: number; files: string[] }[]; stages: { engine: Engine; label: string; status: string; message: string | null }[]; complete: boolean };
  findings: { id: string; title: string; severity: Severity; engine: Engine; tier: "deterministic" | "ai_suggestion" | "validated"; file: string; line: number; category: string; fix: string | null; corroboratedBy?: string[] }[];
  findingsShown: number;
  /** The deterministic rule pack, when it ran on this scan. */
  rules?: { files: number; findings: number; rules: number; corroborated?: number } | null;
  baseline?: { setAt: string; commit: string | null; count: number; newSinceBaseline: number; severity: SeverityCounts };
  sample?: boolean;
}

export interface StoredReportBrief {
  id: string;
  scanId: string;
  generatedAt: string;
  scannedAt: string | null;
  commit: string;
  status: string;
  health: number | null;
  open: number | null;
  mode: string | null;
}

/** What happened when a fix was approved. */
export type ApproveResult =
  | { result: "pr_opened"; prUrl?: string; prNumber: number; branch: string; alreadyOpened?: boolean; sample?: boolean }
  | { result: "patch"; reason: string; patchUrl: string }
  | { result: "reauthorize"; message: string; feature?: string }
  | { result: "file_changed"; message: string };

/** The outcome of asking the assistant for an explanation or a fix. Never fabricated: "unavailable" says so. */
export type AssistState = "ready" | "no_fix" | "unavailable" | "stale" | "failed";

export type ScanStatus =
  | "queued"
  /** Held until the developer retries: the local model doesn't answer. Nothing moves to the cloud by itself. */
  | "waiting_local"
  | "cloning"
  | "reviewing"
  | "security"
  | "validating"
  | "done"
  | "failed"
  | "cancelled";

export type SeverityCounts = Record<Severity, number>;

export interface ScanOptions {
  engines: Engine[]; // at least one
  /** "I own this / have permission" — gates live-URL testing (rule 6). Off by default. */
  liveTargetPermission: boolean;
  /** The privacy mode chosen in the dialog (applies to this and later scans of the repository). */
  privacyMode?: PrivacyMode;
  cloudFallback?: boolean;
  /** "I own this code or have permission to scan it": required to add a repository. */
  consent?: boolean;
}

export interface ScanJob extends ScanOptions {
  id: string;
  repoId: string;
  branch: string;
  commit: string;
  status: ScanStatus;
  progress: number; // 0–100 across the whole job
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  /** Open findings found so far (partial while running). */
  counts?: SeverityCounts;
  /** Mock backend only: what this scan will have found once done (keeps queue + overview consistent). */
  resultCounts?: SeverityCounts;
  /** Live: how the code review stage went. `counts` exist only when an engine actually ran. */
  review?: ReviewOutcome;
  /** Live: how the security stage went ("partial" = it stopped early and kept what it had found). */
  security?: SecurityOutcome;
  /** Live: what started it, and how the code review ran (full, or incremental with its numbers). */
  trigger?: "add" | "manual" | "rescan" | "update";
  mode?: ScanMode;
  /** Live: what analysed the scan, the same words everywhere: "Code Review", "Code Review + Security", "Rules only" (no engine
   * ran, only the deterministic rules: never called Code Review) or "Nothing analysed". */
  analysis?: string | null;
  /** Live: the small deterministic rule pack, run after the engines (no model call). */
  rules?: { status: "done" | "failed"; files?: number; findings?: number; covered?: number; corroborated?: number; rules?: number; version: string };
  /** Hybrid and Local: where the scan's model steps ran. Counts only, never a name. */
  routing?: { mode: PrivacyMode; local: number; cloud: number; cloudOverride: boolean };
  /** Hybrid: the cloud's second look at the most severe AI suggestions. It changes no tier. */
  verifier?: { status: "done" | "partial" | "skipped"; message?: string | null; checked?: number; doubtful?: number };
}

/** The local model as the server sees it: states and counts only, never an address or a name. */
export interface LocalModelStatus {
  state: "not_configured" | "unreachable" | "connected";
  latencyMs: number | null;
  contextTier: "small" | "medium" | "large" | null;
}

export interface LocalModelTest {
  result: "works" | "works_without_tools" | "failed";
  reason: string | null;
}

/** How a scan's code review ran. The security engine is always a full scan. */
export interface ScanMode {
  mode: "full" | "incremental";
  /** "Full scan" or "Incremental: N changed files, M reused". */
  label: string;
  /** Why a full scan was run when an incremental one could have been. */
  reason?: string | null;
  changed?: number;
  reused?: number;
  base?: string;
  securityFull: boolean;
}

export interface ReviewOutcome {
  status: "done" | "skipped" | "failed";
  message?: string | null;
  files?: number;
  reviewed?: number;
  findings?: number;
  /** Source files too large to review. */
  skipped?: number;
  /** Files the engine errored on, even after one retry. */
  failed?: number;
  /** Files the engine skipped on its own rules (tests and similar): never counted as reviewed. */
  filtered?: number;
  /** "N files reviewed, M skipped (too large), K failed". */
  summary?: string | null;
  seconds?: number;
}

export interface SecurityOutcome {
  /** "carried": an "Update to latest" scan didn't run the security engine; its findings came from the scan it built on. */
  status: "done" | "partial" | "skipped" | "failed" | "carried";
  /** Skipped because the local model's context is too small for it. */
  localContext?: boolean | null;
  /** carried: the short commit of the scan the findings came from. */
  from?: string;
  message?: string | null;
  files?: number;
  findings?: number;
  /** Findings whose proof of concept ran in the engine's sandbox. */
  validated?: number;
  turns?: number;
  seconds?: number;
}


/** Why a finding was dismissed. "fixed" marks it fixed; the others hide it as dismissed. */
export type DismissReason = "fixed" | "ignore" | "false_positive";

/** One stored line of a scan's log (live mode), by pipeline stage. */
export interface ScanLogLine {
  id: number;
  source: "system" | "review" | "security";
  level: "info" | "warn" | "error";
  message: string;
  ts: string; // ISO
}

/** /ws/queue: everything about the user's jobs and repositories. */
export type QueueEvent =
  | { type: "snapshot"; repos: Repo[]; queue: ScanJob[] }
  | { type: "job"; job: ScanJob }
  | { type: "removed"; repoId: string }
  | HeadEvent;

/** Where a watched branch's head is (7-character commits), or why that can't be said. `changed`: it moved since the server last looked. */
export interface HeadEvent {
  type: "head";
  repoId: string;
  branch: string;
  remote: string | null;
  /** The commit the server's copy is at, when a sync just moved it. */
  displayed: string | null;
  state: "ok" | "rate_limited" | "reconnect" | "offline";
  retryAt: string | null;
  changed: boolean;
}

/** POST /repos/{id}/sync: the server's copy moved to the branch head (no scan), or why it did not. */
export type SyncOutcome =
  | { state: "synced"; sha: string; previous: string | null; changes: { path: string; status: string | null; from: string | null }[] | null; truncated: boolean }
  | { state: "current"; sha: string; changes: [] }
  | { state: "busy" | "rate_limited" | "reconnect" | "offline" | "failed"; message?: string; retryAt?: string };

/** /ws/scans/{id}: one job's status and log lines. */
export type ScanEvent =
  | { type: "snapshot"; job: ScanJob | null; logs: ScanLogLine[] }
  | { type: "job"; job: ScanJob }
  | { type: "log"; jobId: string; log: ScanLogLine };

export type ActivityKind = "scan_started" | "review_completed" | "fix_merged" | "fix_suggested" | "repo_added";

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  title: string;
  detail: string;
  at: string; // ISO
}

export interface DashboardStats {
  repositories: number;
  addedThisWeek: number;
  openFindings: number;
  openFindingsDelta: number; // vs last week (negative = fewer)
  critical: number;
  criticalRepos: number;
  fixesAwaiting: number;
}

export interface HistoryEntry {
  id: string;
  repoId: string;
  repoFullName: string;
  branch: string;
  commit: string;
  startedAt: string;
  /** Null for a scan that never started (cancelled while queued): no run time to show. */
  durationSec: number | null;
  status: Extract<ScanStatus, "done" | "failed" | "cancelled">;
  counts: SeverityCounts;
  fixesApproved: number;
  /** Health score 0–100 for finished reviews (same formula as the Scan Overview). */
  health?: number | null;
  /** Why a failed review stopped. */
  error?: string;
  /** Live: the scan behind this row (history comes from the database), what started it, and how it ran. */
  scanId?: string;
  trigger?: "add" | "manual" | "rescan" | "update";
  mode?: string | null;
  engines?: Engine[];
  ranEngines?: Engine[];
  /** Live: what analysed the scan, e.g. "Code Review", "Rules only" (no engine ran) or "Nothing analysed". */
  analysis?: string | null;
  /** Live: the scan's open findings now (dismissals, resolutions and reopenings since); `counts` is the count at scan time. */
  openNow?: number | null;
  /** Findings a re-check confirmed Resolved in this scan. */
  resolved?: number;
  /** Mock mode: sample data. */
  sample?: boolean;
}

export interface AppNotification {
  id: string;
  kind: "scan_completed" | "scan_failed" | "critical_finding" | "validation_done";
  title: string;
  /** Mono sub-line: repo · file/branch · ids. */
  body: string;
  createdAt: string;
  read: boolean;
  /** Where the item leads (report, repo overview); findings open in the workspace instead. */
  href?: string;
  repoId?: string;
  findingId?: string;
}

// ── Scan overview (computed from a repo's findings — see lib/overview.ts) ──

export type FindingGroup = "bugs" | "smells" | "security";

export interface LanguageShare {
  name: string;
  loc: number;
}

/** Facts about the scanned snapshot that don't come from findings. */
export interface ScanMeta {
  repoId: string;
  branch: string;
  commit: string;
  finishedAt: string;
  durationSec: number;
  filesScanned: number;
  languages: LanguageShare[]; // by lines of code, largest first
}

export interface RiskyFile {
  path: string;
  counts: SeverityCounts;
  total: number;
  risk: number; // 0–100
  topSeverity: Severity;
  firstFindingId: string;
}

export interface HealthScore {
  score: number; // 0–100
  band: "healthy" | "fair" | "needs-work" | "at-risk";
  label: string;
  summary: string;
}

/** A baseline: the open findings of a repository marked as known when it was set. */
export interface BaselineInfo {
  setAt: string;
  commit: string | null;
  count: number;
}

export interface ScanOverview extends ScanMeta {
  total: number;
  counts: SeverityCounts;
  groups: Record<FindingGroup, { total: number; counts: SeverityCounts }>;
  suggestedFixes: number;
  filesWithFindings: number;
  topFiles: RiskyFile[];
  health: HealthScore;
  /** Live: how each engine went on this scan; a group whose engine didn't run is "not scanned", never "none found". */
  stages?: { review?: string; security?: string };
  /** Findings a re-check confirmed Resolved (they never count in the totals above), newest first. */
  resolved?: { count: number; items: { id: string; title: string; severity: Severity; engine: Engine; filePath: string; resolvedAt: string | null }[] };
  /** Resolved findings that are open again: reported again by a scan, or their fix was reverted. */
  reopened?: number;
  baseline?: BaselineInfo | null;
}

// ── Workspace ────────────────────────────────────────────────

export interface ChatContext {
  repoId: string;
  repoName: string;
  filePath?: string;
  findingId?: string;
  findingTitle?: string;
  findingSeverity?: Severity;
}

export interface ChatSnippet {
  file: string;
  line: number;
  code: string;
  tone: "bad" | "good" | "neutral";
}

export type ChatBlock = { kind: "text"; text: string } | { kind: "code"; snippet: ChatSnippet };

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  at: string;
  text: string; // user text, or plain-text summary of an assistant reply
  ref?: string; // e.g. "server.ts:24"
  blocks?: ChatBlock[];
  sources?: string;
  fixFindingId?: string;
}

export type FixValidationStepState = "waiting" | "running" | "passed" | "failed" | "cancelled";

export interface FixValidationStepPlan {
  id: string;
  title: string;
  command: string; // shown while waiting/running
  result: string; // shown once passed
  /** Duration reported by the sandbox, in seconds. */
  reportedSec: number;
  /** How long the mock takes to play this step, in ms. */
  playMs: number;
  /** Live counter while running, e.g. files scanned. */
  counter?: { total: number; label: string };
}

export interface FixValidationPlan {
  fixId: string;
  fixNumber: number;
  commit: string;
  sandboxId: string;
  steps: FixValidationStepPlan[];
  /** Files cycled through the "current file" line while scanning. */
  sampleFiles: string[];
}

export interface FixReviewData {
  finding: Finding;
  fix: FixSuggestion;
  original: string; // file content before the fix
  suggested: string; // file content after the fix
  added: number;
  removed: number;
  commit: string;
  /** Live: the branch the pull request would use, the branch it targets, and whether the code moved on since the fix was written. */
  branch?: string;
  defaultBranch?: string;
  repoFullName?: string;
  stale?: boolean;
}

// ── Sandbox session (bottom panel: terminal, engine logs, agents) ──

/** Colour roles for terminal/log text; mapped to design tokens by the UI. */
export type LogTone =
  | "text"
  | "muted"
  | "dim"
  | "accent"
  | "success"
  | "warning"
  | "error"
  | "critical"
  | "high"
  | "medium"
  | "low";

export interface LogSpan {
  text: string;
  tone?: LogTone;
  /** Render a small inline progress bar (terminal only); text is the percentage label. */
  bar?: number; // 0–1
}

export type SessionChannel = "terminal" | "review" | "security";
export type LogLevel = "info" | "match" | "comment" | "reflect" | "done" | "sandbox" | "plan" | "trace" | "fuzz" | "warn" | "valid";

export interface SessionEvent {
  /** ms after the session starts streaming. */
  at: number;
  channel: SessionChannel;
  /** Engine logs only. */
  level?: LogLevel;
  spans: LogSpan[];
}

export type AgentStatus = "running" | "done" | "waiting";

export interface AgentUpdate {
  at: number;
  agentId: string;
  status: AgentStatus;
  detail?: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  role: string;
}

export interface SandboxSession {
  id: string; // e.g. "sx_7f3a21"
  repoId: string;
  shell: string; // "zsh"
  cwd: string; // prompt shown after the stream, e.g. "~/src/orders-api (fix/218) $ "
  /** Session clock (seconds) when streaming starts. */
  clockStartSec: number;
  /** Wall-clock ISO time of the first event (log timestamps). */
  startedAt: string;
  events: SessionEvent[]; // sorted by `at`
  agents: AgentInfo[];
  agentUpdates: AgentUpdate[]; // sorted by `at`
}

// ── Security Center / Security Report ──

/** A security finding with where it lives, for tables and reports. */
export interface SecurityRow {
  finding: Finding;
  repoId: string;
  repoName: string; // short name, e.g. "orders-api"
  line: number | null; // null when the code is gone (resolved findings)
  /** Tool inside the security engine that reported it: semgrep, bandit, gitleaks or strix. */
  tool: string;
}

export interface SecurityCenterData {
  repos: Repo[];
  /** Security findings across all repos, every status. */
  rows: SecurityRow[];
  lastFullScanAt: string | null;
}

export interface SecurityReportData {
  repo: Repo;
  branch: string;
  commit: string;
  filesScanned: number;
  sessionId: string;
  runtime: string; // sandbox image, e.g. "strix-runtime:0.9"
  /** Open security findings, most severe first. */
  rows: SecurityRow[];
  /** Contact found in the repo's SECURITY.md (pasted repos), if any. */
  securityContact: string | null;
  hasSecurityPolicy: boolean;
}

// ── Final report ──

export type ReportStatus = "fix-approved" | "fix-pending" | "fixed" | "open" | "dismissed";

export interface ReportRow {
  ref: string; // "F01"
  finding: Finding;
  line: number | null;
  tool: string;
  status: ReportStatus;
}

export interface SnippetLine {
  n: number;
  text: string;
  changed: boolean;
}

export interface ReportFix {
  ref: string;
  findingId: string;
  title: string;
  filePath: string;
  approvedBy?: string;
  approvedAt?: string;
  commit?: string;
  retest: FixSuggestion["retest"] | null;
  before: SnippetLine[];
  after: SnippetLine[];
}

export interface FinalReportData {
  id: string; // "rpt_9c41e2"
  repo: Repo;
  branch: string;
  commit: string;
  scannedAt: string;
  durationSec: number;
  filesScanned: number;
  loc: number;
  generatedAt: string;
  /** Every finding from this scan, most severe first. */
  rows: ReportRow[];
  health: { score: number; grade: string; after: number };
  fixes: { approved: number; pending: number };
  validation: {
    status: "passed" | "partial" | "failed" | "not-run";
    exploitsConfirmed: number;
    exploitsRun: number;
    retested: number;
    approved: number;
  };
  approvedFixes: ReportFix[];
  engines: { name: string; version: string }[];
}

// ── Settings ──

export interface ActiveSession {
  id: string;
  device: string; // "Windows · Chrome"
  location: string;
  lastActiveAt: string;
  current: boolean;
}

export interface AccountInfo {
  version: string;
  workspace: string;
  github: {
    connected: boolean;
    login: string;
    orgs: string[];
    connectedAt: string | null;
    /** Least privilege (TECHNICAL §9): what each granted scope is used for. */
    scopes: { name: string; why: string }[];
    /** Whether GitHub still accepts the saved token (checked when Settings opens; "unknown" when GitHub couldn't be asked). */
    health?: "connected" | "reconnect" | "unknown";
    healthMessage?: string;
  };
  google: { email: string; lastUsedAt: string };
  sessions: ActiveSession[];
}

/** GET /usage: the signed-in account's own numbers, from stored data. Model tokens by kind only (cloud or local). */
export type UsageReport = {
  days: number;
  since: string;
  scans: {
    perDay: { day: string; count: number }[];
    total: number;
    finished: number;
    done: number;
    failed: number;
    cancelled: number;
    failureRate: number | null;
    cancelRate: number | null;
    averageSeconds: number | null;
  };
  queue: { queued: number; running: number };
  findings: {
    repositories: number;
    byTier: { deterministic: number; ai_suggestion: number; validated: number };
    bySeverity: Record<Severity, number>;
  };
  fixes: { byStatus: Record<string, number> };
  tokens: { perDay: { day: string; cloud: number; local: number }[]; cloud: number; local: number; countedSince: string | null };
  /** Model keys that could answer right now, of all configured on this server, by kind only (never a provider or a key). */
  keys?: Record<"cloud" | "local", { available: number; total: number }>;
  /** The plan and the usage limits per lane and window. */
  limits?: UsageLimits;
  /** Mock mode: sample numbers, not from a real account. */
  sample?: boolean;
};

export type UsageLane = "scan" | "assistant";

/** One rolling window of one lane: real token counts (never a reservation or an estimate). `resetsAt`: UTC (ISO 8601), when
 * a used-up window is under its limit again, else when its oldest tokens leave it; null when nothing was used. */
export type UsageWindow = {
  window: "5h" | "7d";
  label: string;
  limit: number;
  used: number;
  remaining: number;
  percentRemaining: number;
  resetsAt: string | null;
};

export type FeedbackType = "bug" | "feature" | "account" | "general";

/** GET /feedback/info: who feedback is sent as (read-only), whether this server sends email, and the limits. */
export type FeedbackInfo = { email: string | null; emailEnabled: boolean; admin: boolean; perHour: number; maxImages: number; maxImageBytes: number };

export type FeedbackInput = {
  type: FeedbackType;
  description: string;
  steps?: string;
  diagnostics?: import("@/lib/diagnostics").Diagnostics;
  /** Base64 data URLs; the server re-encodes them. */
  attachments: { name: string; data: string }[];
};

/** POST /feedback: the stored report, and what happens to its emails (queued | not_configured | failed). */
export type FeedbackResult = { id: string; status: "new"; email: "queued" | "not_configured" | "failed"; sample?: boolean };

// ── Admin panel (/admin; the API checks ADMIN_EMAILS on every call) ──

export type FeedbackStatus = "new" | "in_review" | "planned" | "done" | "closed";
export type Paged<T> = { items: T[]; page: number; perPage: number; total: number; pages: number; sample?: boolean };
export type AdminFeedbackRow = { id: string; type: FeedbackType; status: FeedbackStatus; excerpt: string; email: string | null; createdAt: string; attachments: number; notes: number };
export type AdminFeedback = {
  id: string;
  type: FeedbackType;
  status: FeedbackStatus;
  description: string;
  steps: string | null;
  diagnostics: Record<string, unknown> | null;
  email: string | null;
  emailStatus: "not_configured" | "queued" | "sent" | "failed";
  createdAt: string;
  updatedAt: string;
  user: { id: string; name: string | null };
  attachments: { id: string; contentType: string; size: number; width: number; height: number; dataUrl: string }[];
  notes: { id: string; kind: "note" | "reply"; text: string; author: string | null; createdAt: string }[];
  canReply: boolean;
  emailEnabled: boolean;
  sample?: boolean;
};
export type ReplyPreview = { to: string | null; subject: string; body: string; canSend: boolean };
export type LimitValues = { scan_5h: number | null; scan_7d: number | null; assistant_5h: number | null; assistant_7d: number | null };
export type AdminUser = {
  id: string;
  name: string;
  email: string | null;
  signInMethods: AuthProvider[];
  githubLogin: string | null;
  createdAt: string;
  lastActive: string | null;
  admin: boolean;
  usage: UsageLimits;
  override: (LimitValues & { reason: string; updatedAt: string }) | null;
};
export interface AdminCloudLane {
  lane: UsageLane;
  label: string;
  share: number;
  used: number;
  remaining: number;
  percentUsed: number;
  percentRemaining: number;
  state: "ok" | "warning" | "stopped";
}
export interface AdminCloudProvider {
  label: string;
  state: "ok" | "not_used_yet" | "resting" | "quota" | "key_rejected" | "needs_configuration";
  latencyMs: number | null;
  errors: Record<string, number>;
  lastSuccess: string | null;
  promptTokens: number;
  cachedTokens: number;
}
/** The cloud allowance per lane and each provider's health: lanes, percentages and states, never a name. */
export interface AdminCloud {
  configured: boolean;
  lanes: AdminCloudLane[];
  providers: AdminCloudProvider[];
}

export type AdminUsers = Paged<AdminUser> & { defaults: Record<UsageLane, Record<"5h" | "7d", number>> };
export type AdminAuditRow = { id: number; at: string; userId: string | null; action: string; targetId: string | null; requestId: string | null; origin: string | null; detail: Record<string, unknown> | null };

/** GET /usage/limits (and GET /usage's `limits`). */
export type UsageLimits = {
  plan: string;
  lanes: { lane: UsageLane; label: string; windows: UsageWindow[] }[];
  sample?: boolean;
};

/** Where scans run on this server. "not used": it always uses the built-in analysis, which only reads the code. "not available": the
 * engines' containers can't run now, so scans fall back to the built-in analysis. */
export type SandboxState = "available" | "not available" | "not used";

/** GET /healthz/details: whether each part answers. No secret, URL, host or provider name. */
export type HealthDetails = {
  database: "ok" | "unreachable";
  redis: "ok" | "unreachable";
  worker: { registered: number | null; lastHeartbeatSeconds: number | null; apiRunsScans: boolean };
  docker: "ok" | "unreachable" | "not installed";
  localModel: "available" | "not detected" | "not configured";
  /** The engine's own parts: the sandbox, and whether the kill switch is on. Kinds only. */
  engine?: { killSwitch?: boolean; sandbox?: SandboxState };
  sample?: boolean;
};

/** GET /repos/{id}/ai-status: can the assistant answer about this repository now? "resting": every key is cooling down and
 * `until` is the UTC minute the first is back (shown in the viewer's time zone). */
export type AiStatus = {
  mode: PrivacyMode;
  state: "available" | "resting" | "unavailable";
  until: string | null;
  message: string;
  sample?: boolean;
};

// ── Chat assistant (Beta) ─────────────────────────────────────

export type AssistantApprovalMode = "manual" | "assisted" | "full";
export type AssistantPrivacyMode = "cloud" | "hybrid" | "local";
export type AssistantTool =
  | "list_findings"
  | "get_finding"
  | "read_file"
  | "search_repo"
  | "get_report_summary"
  | "list_fixes"
  | "recheck_finding"
  | "propose_fix"
  | "open_pull_request"
  | "undo_fix"
  | "fix_findings";

export interface AssistantSession {
  id: string;
  /** A rolling summary stands in for the oldest messages of this conversation. */
  summarised?: boolean;
  repoId: string;
  findingId: string | null;
  mode: AssistantPrivacyMode;
  approvalMode: AssistantApprovalMode;
  tokenBudget: number;
  tokensUsed: number;
  prCap: number;
  prsOpened: number;
  status: "idle" | "running" | "waiting" | "stopped" | "closed";
  autoAllowed: boolean;
  createdAt: string | null;
  /** Fast / Balanced / Thorough: the session's share of the step cap and token budget (never above the server's ceilings). */
  effort?: AssistantEffort;
  /** The developer's name for the conversation (History); null = its first message. */
  title?: string | null;
  /** Mock mode: a sample session, not a real one. */
  sample?: boolean;
}

export type AssistantEffort = "fast" | "balanced" | "thorough";

/** GET /agent/sessions: one conversation in History. */
export interface AssistantHistoryItem {
  id: string;
  title: string;
  /** The developer named it (else the title is its first message). */
  named: boolean;
  mode: AssistantPrivacyMode;
  effort: AssistantEffort;
  status: AssistantSession["status"];
  createdAt: string | null;
  updatedAt: string | null;
}

/** What an approval card shows: the exact text of what will happen, and for a pull request its diff, branch and base. */
export interface AssistantCard {
  text: string;
  branch?: string;
  base?: string;
  diff?: string;
  confidence?: string | null;
}

export interface AssistantAction {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  status: "proposed" | "approved" | "auto_approved" | "rejected" | "running" | "done" | "failed";
  approvalRequired: boolean;
  /** Run without asking, because the session's approval mode allowed it. */
  auto: boolean;
  summary: string | null;
  card: AssistantCard | null;
  result: Record<string, unknown> | null;
  createdAt: string | null;
}

export interface AssistantPlanStep {
  title: string;
  status: "pending" | "running" | "done" | "skipped" | "failed";
  findingId?: string;
  note?: string;
}

export type AssistantStopState =
  | "budget"
  | "step_cap"
  | "pr_cap"
  | "timeout"
  | "unavailable"
  | "malformed"
  | "stopped"
  | "needs_you"
  | "waiting"
  | "error";

export type AssistantEvent =
  | { type: "thought"; text: string }
  | { type: "plan"; plan: { id: string; steps: AssistantPlanStep[] } }
  | { type: "tool_call"; action: AssistantAction }
  | { type: "tool_result"; action: AssistantAction }
  | { type: "approval_request"; action: AssistantAction; reason: string }
  | { type: "message"; text: string }
  /** A streamed answer so far (masked): the whole text each time. The "message" event is what counts. */
  | { type: "delta"; text: string }
  /** Something the developer should know about this answer: what was left out, or that earlier messages were summarised. */
  | { type: "notice"; message: string }
  | { type: "usage"; tokensUsed: number; tokenBudget: number; prsOpened: number; prCap: number }
  /** Still working (waiting for the model or a tool): sent every few seconds, so a slow step never looks like a hang. */
  | { type: "status"; message: string }
  | { type: "state"; state: AssistantStopState; message: string }
  /** The one-shot fix at work: reading, planning, editing, checking. */
  | { type: "progress"; phase: "reading" | "planning" | "editing" | "checking"; message: string; changeSetId: string }
  /** The one-shot fix's change set as it is now (sent as it grows, and when it is ready). */
  | { type: "changeset"; changeSet: ChangeSet }
  | { type: "done"; session: AssistantSession };

/** A session as stored: what a reload, or a stream that was lost, rebuilds the conversation from. */
export interface AssistantTranscript {
  session: AssistantSession;
  messages: { id: string; role: "user" | "assistant"; text: string; at: string }[];
  actions: AssistantAction[];
  plan: { id: string; steps: AssistantPlanStep[] } | null;
  changeSets?: ChangeSet[];
}

// ── The assistant's one-shot fix ──

/** One hunk of an edit, accepted or rejected on its own. `lines`: [" " | "-" | "+", text]. */
export interface ChangeSetHunk {
  id: string;
  /** The first line of the hunk's old text (a hint: the editor places it by content). */
  start: number;
  lines: [" " | "-" | "+", string][];
  added: number;
  removed: number;
  accepted: boolean;
}

/** A finding the change set fixes, its edit as hunks, and how it was verified. */
export interface ChangeSetItem {
  findingId: string;
  fixId: string;
  title: string;
  severity: Severity;
  file: string;
  line: number;
  summary: string;
  confidence?: string;
  flags?: string[];
  checks?: string[];
  /** "rule": a deterministic rule no longer matches the patched copy; "tests": the repository's tests passed; "unverified": says why not. */
  verification: { state: "rule" | "tests" | "unverified"; text: string };
  hunks: ChangeSetHunk[];
}

export interface ChangeSetEntry {
  findingId: string;
  title: string;
  severity: Severity;
  file: string;
  line: number;
  why?: string;
  reason?: string;
}

/** One plan and one multi-file set of checked edits, approved once before anything reaches GitHub. */
export interface ChangeSet {
  id: string;
  sessionId: string;
  repoId: string;
  status: "building" | "ready" | "empty" | "stopped" | "failed" | "pr_opened" | "patch" | "undone";
  scope: string;
  plan: { fix: ChangeSetEntry[]; skip: ChangeSetEntry[]; leftover: ChangeSetEntry[]; files: string[]; summary: string; source: "engine" | "rules" } | null;
  items: ChangeSetItem[];
  /** Edits that failed a check, with the reason. */
  dropped: ChangeSetEntry[];
  /** Why it stopped early, when it did. */
  note: string | null;
  files: string[];
  accepted: number;
  hunks: number;
  branch: string | null;
  prUrl: string | null;
  prNumber: number | null;
  createdAt: string | null;
  sample?: boolean;
}

export interface ChangeSetOutcome {
  result: "pr_opened" | "patch" | "reauthorize" | "file_changed" | "pr_cap" | "closed" | "already_closed" | "discarded" | "revert_opened" | "revert_open" | "cannot_revert";
  message?: string;
  feature?: string;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  commits?: number;
  patchUrl?: string;
  revertPrUrl?: string;
  alreadyOpened?: boolean;
  changeSet: ChangeSet;
  sample?: boolean;
}

export interface AssistantInfo {
  enabled: boolean;
  serverEnabled: boolean;
  autoAllowed: boolean;
  approvalModes: { id: AssistantApprovalMode; confirmation: string | null }[];
  ceilings: string[];
  /** "needs local model": no local model server is configured (Hybrid and Local); "not detected": one is, but it isn't answering. */
  modes: Record<AssistantPrivacyMode, "available" | "not detected" | "not configured" | "needs local model">;
  /** The last connection test found the local model can't run tools: it answers without them. */
  chatOnly?: boolean;
  limits: { steps: number; stepsFullAuto: number; tokenBudget: number; prCap: number; prCapMax: number; timeoutSeconds: number };
  sample?: boolean;
}

// ── Source control (the working copy) ──

export interface WorkingHunk {
  id: string;
  start: number;
  lines: [" " | "-" | "+", string][];
  added: number;
  removed: number;
  staged: boolean;
}

export interface WorkingFile {
  path: string;
  hunks: WorkingHunk[];
  added: number;
  removed: number;
  /** How many of its hunks are staged. */
  staged: number;
  total: number;
}

/** The developer's edits to one repository, kept on the server until they are approved into one pull request. */
export interface WorkingCopy {
  id: string | null;
  repoId: string;
  baseCommit: string | null;
  /** The files on screen moved to a newer commit after these edits were started. Nothing was changed or dropped. */
  baseChanged?: boolean;
  shownCommit?: string | null;
  files: WorkingFile[];
  changed: number;
  staged: number;
  /** The message the developer typed; null: use `defaultMessage`. */
  message: string | null;
  defaultMessage: string;
  findingIds: string[];
  lastPr: { number: number; url: string | null; branch: string; files: string[]; at: string } | null;
  sample?: boolean;
}

export interface WorkingCopyCommit {
  result: "pr_opened" | "reauthorize" | "no_write" | "file_changed";
  message?: string;
  feature?: string;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  workingCopy: WorkingCopy;
  sample?: boolean;
}

// ── GitHub workbench: pull requests, review comments, permissions ──

export interface PullCheck {
  name: string;
  /** success | failure | pending (or GitHub's own word for anything else) */
  state: string;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  url: string | null;
  state: "open" | "closed" | "merged";
  draft: boolean;
  author: string;
  head: string;
  base: string;
  headSha: string | null;
  updatedAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  checks: PullCheck[];
  checksState: string | null;
  review: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  /** Set on CodeVision's own fix pull requests: what opened it. */
  codevision: { kind: "fix" | "change_set" | "working_copy" | "branch"; fixId?: string | null; changeSetId?: string } | null;
}

export interface PullList {
  open: PullRequestSummary[];
  closed: PullRequestSummary[];
  defaultBranch: string;
  sample?: boolean;
}

export interface PullFile {
  path: string;
  previous?: string | null;
  status: string;
  additions: number;
  deletions: number;
  /** Masked unified diff; null when GitHub sends none (binary, or too large). */
  patch: string | null;
  clipped: boolean;
}

export interface PullUndo {
  result: "confirm" | "closed" | "merged" | string;
  message?: string;
}

export interface ReviewComment {
  findingId: string;
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

export interface ReviewPlan {
  number: number;
  headSha: string | null;
  event: "COMMENT";
  body: string;
  comments: ReviewComment[];
  skipped: { findingId: string; title: string; path: string; line: number; reason: string }[];
  digest: string;
  sample?: boolean;
}

export interface ReviewPosted {
  result: "posted";
  url: string | null;
  posted: number;
  skipped: ReviewPlan["skipped"];
  sample?: boolean;
}

export interface GitHubPermissionFeature {
  id: string;
  scopes: string[];
  why: string;
  atSignIn: boolean;
  granted: boolean;
}

export interface GitHubPermissions {
  connected: boolean;
  login: string | null;
  granted: string[];
  features: GitHubPermissionFeature[];
}

// ── Blame and line history (at the scanned commit) ──

export interface BlameCommit {
  sha: string;
  short: string;
  author: string;
  /** ISO; shown in the viewer's local time. */
  date: string | null;
  /** Masked. */
  message: string;
  url: string;
}

export interface BlameResult {
  commit: string;
  path: string;
  available: boolean;
  message?: string;
  ranges: { start: number; end: number; commit: BlameCommit }[];
  sample?: boolean;
}

export interface LineHistory {
  commit: string;
  path: string;
  start: number;
  end: number;
  commits: BlameCommit[];
  /** More commits exist past what was read. */
  limited: boolean;
  /** Why the walk stopped early: the file was created or renamed there, or GitHub sent no diff. */
  ended: "created" | "renamed" | "no-diff" | null;
  sample?: boolean;
}

export interface CommitDiff extends BlameCommit {
  files: PullFile[];
  sample?: boolean;
}

// ── Branch switcher ──

export interface RepoBranch {
  name: string;
  sha: string;
  protected: boolean;
  default: boolean;
  /** A CodeVision fix branch (codevision/fix-*). */
  fix: boolean;
  viewing: boolean;
  scanned: { jobId: string; commit: string; finishedAt: string | null } | null;
}

export interface BranchList {
  defaultBranch: string;
  viewing: string;
  branches: RepoBranch[];
  truncated: boolean;
  sample?: boolean;
}

export type ViewBranchResult = { result: "viewing"; branch: string; commit: string; scanId: string } | { result: "not_scanned"; branch: string; message: string };

// ── Issues from findings ──

export interface IssuePreview {
  existing: { number: number; url: string } | null;
  title?: string;
  body?: string;
  permalink?: string;
  digest?: string;
  sample?: boolean;
}

export interface IssueOpened {
  result: "created" | "exists";
  number: number;
  url: string;
  sample?: boolean;
}

// ── GitHub code scanning (SARIF upload) ──

export interface CodeScanningUpload {
  id: string;
  /** pending: GitHub is processing it. */
  status: "pending" | "complete" | "failed";
  commit: string;
  ref: string;
  results: number;
  errors: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CodeScanningPreview {
  repository: string;
  private: boolean;
  commit: string;
  ref: string;
  results: number;
  /** What becomes visible on GitHub, and to whom, in plain words. */
  visibleTo: string;
  permitted: boolean;
  /** The GitHub permission (app.scopes feature) an upload needs here. */
  feature: string;
  last: CodeScanningUpload | null;
  sample?: boolean;
}

// ── Search across the repository and symbols ──

export interface SearchOptions {
  query: string;
  regex: boolean;
  matchCase: boolean;
  wholeWord: boolean;
  /** Comma-separated globs, VS Code style: `*.ts`, `src/**` and the like. */
  include: string;
  exclude: string;
}

export interface SearchMatch {
  line: number;
  column: number;
  length: number;
  /** The line around the match (at most 200 characters), masked; `start`/`end` mark the match in it. */
  preview: string;
  start: number;
  end: number;
}

export interface SearchResult {
  files: { path: string; language: string; count: number; matches: SearchMatch[] }[];
  total: number;
  /** Stopped at `limits.maxResults`. */
  truncated: boolean;
  skipped: { binary: number; vendored: number; tooLarge: string[]; unreadable: number };
  searched: number;
  branch: string;
  commit: string;
  limits: { maxResults: number; maxFileBytes: number; deadlineSeconds: number };
  elapsedMs: number;
  sample?: boolean;
}

export interface RepoSymbol {
  name: string;
  kind: "class" | "interface" | "type" | "enum" | "struct" | "function" | "method" | "constant";
  path: string;
  line: number;
  column: number;
  container: string | null;
}

export interface RepoSymbols {
  symbols: RepoSymbol[];
  total: number;
  files: number;
  skipped: number;
  truncated: boolean;
  branch: string;
  commit: string;
  sample?: boolean;
}
