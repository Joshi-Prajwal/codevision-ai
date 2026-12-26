// THE single service interface. Components and stores call only this module.
// With NEXT_PUBLIC_API_URL set each function calls the REST/WebSocket API; without it, it answers from sample data
// with the same signature.

import type {
  AccountInfo,
  CodeScanningPreview,
  CodeScanningUpload,
  IssueOpened,
  IssuePreview,
  BranchList,
  ViewBranchResult,
  BlameCommit,
  BlameResult,
  CommitDiff,
  LineHistory,
  GitHubPermissions,
  PullFile,
  PullList,
  PullRequestSummary,
  PullUndo,
  ReviewPlan,
  ReviewPosted,
  WorkingCopy,
  WorkingCopyCommit,
  ChangeSet,
  ChangeSetHunk,
  ChangeSetItem,
  ChangeSetOutcome,
  AiStatus,
  LocalModelStatus,
  LocalModelTest,
  Freshness,
  LatestFile,
  ActiveSession,
  ActivityItem,
  AgentInfo,
  AgentStatus,
  BroaderChange,
  AgentUpdate,
  LogLevel,
  LogSpan,
  FinalReportData,
  ReportRow,
  ReportStatus,
  SandboxSession,
  SecurityCenterData,
  SecurityReportData,
  SecurityRow,
  SessionEvent,
  ApproveResult,
  AssistState,
  BaselineInfo,
  CompareItem,
  CompareResult,
  ExportFormat,
  RecheckOutcome,
  RefreshOutcome,
  RepoFix,
  StoredReport,
  StoredReportBrief,
  UndoAllOutcome,
  UndoOutcome,
  ChatBlock,
  ChatContext,
  ChatMessage,
  FixReviewData,
  FixStatus,
  FixValidationPlan,
  Severity,
  AppNotification,
  AuthProvider,
  DashboardStats,
  GitHubRepo,
  Finding,
  FixSuggestion,
  HistoryEntry,
  DismissReason,
  QueueEvent,
  HeadEvent,
  SyncOutcome,
  ReviewOutcome,
  SecurityOutcome,
  Repo,
  RepoFile,
  RepoPreview,
  ScanEvent,
  ScanJob,
  ScanMeta,
  ScanOptions,
  ScanOverview,
  SeverityCounts,
  User,
  ValidationRun,
  Engine,
  PrivacyMode,
  HealthDetails,
  AdminAuditRow,
  AdminFeedback,
  AdminFeedbackRow,
  AdminUser,
  AdminUsers,
  AdminCloud,
  AdminCloudLane,
  FeedbackInfo,
  FeedbackInput,
  FeedbackResult,
  FeedbackStatus,
  LimitValues,
  Paged,
  ReplyPreview,
  UsageLimits,
  UsageReport,
  UsageWindow,
  AssistantAction,
  AssistantApprovalMode,
  AssistantEffort,
  AssistantEvent,
  AssistantHistoryItem,
  AssistantInfo,
  AssistantPlanStep,
  AssistantTranscript,
  AssistantPrivacyMode,
  AssistantSession,
  AssistantTool,
  RepoSymbols,
  SearchMatch,
  SearchOptions,
  SearchResult,
} from "@/lib/types";
import { isUniqueAnchor, locateAnchor } from "@/lib/anchor";
import { ApiError, REQUEST_ID, SignInProblem, type ApiErrorInfo } from "@/lib/errors";
import { REPO_URL_HINT, checkRepoUrl } from "@/lib/repoUrl";
import { buildOverview, countFindings, emptyCounts, healthScore } from "@/lib/overview";
import { hasResults, liveStats, stageRan } from "@/lib/stats";
import { isActive, mockCounts } from "@/lib/queue";
import { formatCount, localizeMessages, totalFindings } from "@/lib/format";
import { fixSnippets } from "@/lib/report";
import { findingsExport } from "@/lib/exports";
import { buildSampleReport } from "@/lib/mockReport";
import { gradeOf, toolFor } from "@/lib/security";
import * as seed from "@/mocks";
import { useSettings } from "@/store/settings";
import { parseSymbols } from "@/lib/symbols";
import { AssistantStreamError, readAssistantEvents } from "@/lib/sse";
import { maskText, recordError, recordRequestId } from "@/lib/diagnostics";
import { applyHunks, diffHunks } from "@/lib/hunks";

// Mutable mock "server" state. Cloned from seed so the seed stays pristine. A live build has none: LIVE is a literal there, so
// the seed and every mock-only branch are left out of it (next.config.ts also points @/mocks at an empty module).
type MockDb = { [K in "repos" | "files" | "findings" | "queue" | "history" | "notifications" | "activity"]: (typeof seed)[K] };
const db: MockDb = LIVE
  ? { repos: [], files: {}, findings: [], queue: [], history: [], notifications: [], activity: [] }
  : {
      repos: structuredClone(seed.repos),
      files: structuredClone(seed.files),
      findings: structuredClone(seed.findings),
      queue: structuredClone(seed.queue),
      history: structuredClone(seed.history),
      notifications: structuredClone(seed.notifications),
      activity: structuredClone(seed.activity),
    };

/** Mock only: when set (window.__cvMock.noLatency), the sample's simulated network time is zero, so a test measures the app's own work. */
let noLatency = false;
export const mockNoLatency = (on: boolean) => void (noLatency = on);
const delay = (ms = 220) => new Promise((r) => setTimeout(r, noLatency ? 0 : ms + Math.random() * 180));
const copy = <T>(value: T): T => structuredClone(value);

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} not found`);
  return value;
}

// ── Mock states (mock mode only, for development and the e2e suite) ─
// Add ?state=… to a page URL to show its states on demand:
//   empty       no repositories (dashboard 18a; empty lists elsewhere)
//   loading     the page's data never arrives (skeletons; dashboard 18c, findings 18d)
//   error       the page's data call fails until you act, so Retry recovers (dashboard 18e = GitHub)
//   clean       the workspace repo has zero findings (18b)
//   invalid-url dashboard opens Paste-Any-Repo with an organization URL (18f)

export type MockState = "empty" | "loading" | "error" | "clean" | "invalid-url" | "github-revoked" | "stream-drop" | "fix-merged";
const MOCK_STATES: MockState[] = ["empty", "loading", "error", "clean", "invalid-url", "github-revoked", "stream-drop", "fix-merged"];

export function mockState(): MockState | null {
  // Off in a live build (LIVE is a literal: this whole body is dropped), and off in a production build unless it is the e2e
  // suite's own (NEXT_PUBLIC_E2E=1, mock mode: scripts/live-bundle.mts proves a live build leaves all of this out even with it set).
  if (live || (process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_E2E !== "1") || typeof window === "undefined") return null;
  const s = new URLSearchParams(window.location.search).get("state") as MockState | null;
  return s && MOCK_STATES.includes(s) ? s : null;
}

/** Per page: the calls that stay pending (loading) and the one that fails (error). */
const MOCK_ROUTES: { path: RegExp; loading: string[]; error: string[] }[] = [
  { path: /^\/home$/, loading: ["listRepos", "getQueue", "getDashboardStats", "listActivity"], error: ["listRepos", "listMyRepos"] },
  { path: /^\/workspace$/, loading: ["listFindings"], error: ["getFileTree"] },
  { path: /^\/repo\//, loading: ["getScanOverview"], error: ["getScanOverview"] },
  { path: /^\/security$/, loading: ["getSecurityCenter"], error: ["getSecurityCenter"] },
  { path: /^\/security\//, loading: ["getSecurityReport"], error: ["getSecurityReport"] },
  { path: /^\/reports\//, loading: ["getFinalReport"], error: ["getFinalReport"] },
  { path: /^\/history$/, loading: ["listHistory"], error: ["listHistory"] },
  { path: /^\/settings$/, loading: ["getAccount", "getUsage"], error: ["getAccount", "getUsage"] },
];
// ?state=error keeps failing until the user acts (e.g. clicks Retry): React's dev double
// effects would otherwise use up a single failure before anything is shown.
let userActed = false;
if (typeof window !== "undefined") {
  const acted = () => (userActed = true);
  window.addEventListener("pointerdown", acted, { once: true, capture: true });
  window.addEventListener("keydown", acted, { once: true, capture: true });
}

function mockError(name: string): ApiError {
  const at = new Date().toISOString();
  if (name === "listRepos" || name === "listMyRepos") {
    const login = readSession()?.login ?? "you";
    return new ApiError({
      kind: "github-auth",
      title: "Couldn't connect to GitHub",
      message: `GitHub rejected the access token for @${login}. It was likely revoked or expired. Reconnect to grant access again. Your repositories and scan history are kept.`,
      request: "GET api.github.com/user",
      status: 401,
      statusText: "Bad credentials",
      requestId: "7F3A:21C0:4B9E",
      at,
      login,
    });
  }
  return new ApiError({
    kind: "server",
    title: "The CodeVision API didn't respond",
    message: "The request timed out. Nothing was changed — try again.",
    request: `GET /api/${name.replace(/^(get|list)/, "").replace(/[A-Z]/g, (c, i) => (i ? "-" : "") + c.toLowerCase())}`,
    status: 503,
    statusText: "Service Unavailable",
    requestId: (hash(name + at) % 0xffffff).toString(16).toUpperCase().padStart(6, "0"),
    at,
  });
}

/** Called first by each page-level data function; a no-op without ?state=. */
async function mockGate(name: string) {
  const state = mockState();
  if (state !== "loading" && state !== "error") return;
  const route = MOCK_ROUTES.find((r) => r.path.test(window.location.pathname));
  if (!route) return;
  if (state === "loading" && route.loading.includes(name)) await new Promise(() => {});
  if (state === "error" && route.error.includes(name) && !userActed) throw mockError(name);
}


// ── Session ──────────────────────────────────────────────────
// Two modes (docs/03-TECHNICAL.md §7):
// - Live: NEXT_PUBLIC_API_URL is set. startSignIn navigates to the API's
//   /auth/{provider}/login; the API runs the OAuth flow, sets the httpOnly session cookie
//   and redirects back to /auth/callback, where signIn reads GET /auth/me.
// - Mock (unset): UI prototype, NOT real OAuth. The mock session lives in sessionStorage,
//   standing in for the session cookie. Starts signed out.
// In live mode sessionStorage keeps a copy of the user only for the still-mocked calls
// below (My Repos, fixes); the cookie is the source of truth.

const API_URL = process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "") ?? "";

/** GET /auth/me as returned by the API. */
interface ApiUser {
  id: string;
  name: string;
  email: string | null;
  avatar_url: string | null;
  provider: AuthProvider;
  github_login: string | null;
  github_connected: boolean;
  github_private_access: boolean;
  onboarded: boolean;
  terms?: { current: string; accepted: string | null };
  admin?: boolean;
}

/** Calls an /auth endpoint with the session cookie. Resolves null when signed out (401). */
async function authCall(path: string, method: "GET" | "POST" = "GET"): Promise<User | null> {
  let res: Response;
  try {
    res = await fetch(API_URL + path, { method, credentials: "include" });
  } catch {
    throw new SignInProblem("unreachable");
  }
  if (res.status === 401) {
    writeSession(null);
    return null;
  }
  if (res.status >= 500) {
    // The stable parts only: the status, and the request id (header, or the body's field) for the reference.
    const id = res.headers.get("X-Request-ID") ?? (await res.json().then((b: { requestId?: unknown }) => (typeof b.requestId === "string" ? b.requestId : null), () => null));
    throw new SignInProblem("server", id && REQUEST_ID.test(id) ? id : null);
  }
  if (!res.ok) throw new Error(`${method} ${path} failed (${res.status})`);
  const me = (await res.json()) as ApiUser;
  const user: User = {
    id: me.id,
    name: me.name,
    login: me.github_login ?? me.email?.split("@")[0] ?? me.name,
    email: me.email ?? undefined,
    avatarUrl: me.avatar_url ?? undefined,
    provider: me.provider,
    githubConnected: me.github_connected,
    githubPrivateAccess: me.github_private_access,
    onboarded: me.onboarded,
    ...(me.terms && { terms: me.terms }),
    ...(me.admin && { admin: true }),
  };
  writeSession(user);
  return user;
}

/**
 * The developer's approval of one pull request (live only), made by the click that calls this: the server records exactly
 * what would be opened, and the approve call that follows uses that record once. Nothing opens a pull request without one.
 */
async function approvalFor(kind: "fix" | "change_set" | "working_copy", targetId: string, message?: string): Promise<string> {
  return (await apiJson<{ approvalId: string }>("/approvals", { method: "POST", body: { kind, targetId, ...(message !== undefined && { message }) } })).approvalId;
}

/** True when the frontend talks to the real API (NEXT_PUBLIC_API_URL set): the build-time LIVE (see src/live.d.ts). */
const live = LIVE;

/**
 * JSON call to the API with the session cookie. Errors carry the API's message: GitHub
 * failures come back as ApiErrorInfo (shown with Retry/Reconnect), the rest as plain text.
 */
async function apiJson<T>(path: string, init?: { method: "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown; headers?: Record<string, string> }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      credentials: "include",
      ...(init && { method: init.method }),
      ...((init?.body !== undefined || init?.headers) && {
        ...(init?.body !== undefined && { body: JSON.stringify(init.body) }),
        headers: { ...(init?.body !== undefined && { "Content-Type": "application/json" }), ...init?.headers },
      }),
    });
  } catch {
    recordError(`${init?.method ?? "GET"} ${path.split("?")[0]}: the API couldn't be reached`);
    throw new Error("Couldn't reach the CodeVision API. Check that it's running and try again.");
  }
  recordRequestId(res.headers.get("X-Request-ID")); // for feedback's diagnostics (ids only)
  if (res.status === 204) return undefined as T;
  if (res.ok) return localizeMessages((await res.json()) as T); // times inside messages, in the viewer's zone
  const detail: unknown = await res.json().then((b: { detail?: unknown }) => localizeMessages(b.detail), () => undefined);
  recordError(`${init?.method ?? "GET"} ${path.split("?")[0]} answered ${res.status}${typeof detail === "string" ? `: ${detail}` : ""}`);
  if (detail && typeof detail === "object" && !Array.isArray(detail) && "kind" in detail) {
    throw new ApiError({ ...(detail as Omit<ApiErrorInfo, "requestId" | "at">), requestId: "—", at: new Date().toISOString() });
  }
  throw new Error(typeof detail === "string" ? detail : `The CodeVision API returned ${res.status}.`);
}

/** GET /repos: the user's repositories and their jobs (live mode). */
const liveRepos = () => apiJson<{ repos: Repo[]; queue: ScanJob[] }>("/repos");

/**
 * A live WebSocket that reconnects by itself (backoff 0.5 s → 10 s). The server sends a fresh
 * snapshot on every (re)connect, so nothing is lost while it was down. Returns a closer.
 */
function liveSocket<E>(path: string, onEvent: (event: E) => void, hooks?: { socket?: (ws: WebSocket | null) => void; opened?: () => void }): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = () => {
    ws = new WebSocket(API_URL.replace(/^http/, "ws") + path);
    ws.onopen = () => {
      retry = 0;
      hooks?.socket?.(ws);
      hooks?.opened?.();
    };
    ws.onmessage = (m) => onEvent(localizeMessages(JSON.parse(m.data as string) as E));
    ws.onclose = () => {
      hooks?.socket?.(null);
      if (!closed) timer = setTimeout(open, Math.min(10_000, 500 * 2 ** retry++));
    };
  };
  open();
  return () => {
    closed = true;
    clearTimeout(timer);
    ws?.close();
  };
}

let queueSocket: WebSocket | null = null;
const queueOpened = new Set<() => void>();
/** Whether the queue socket is open: it carries the server's pushes (jobs, and where GitHub's head is). */
export const queueOpen = () => queueSocket?.readyState === WebSocket.OPEN;
/** Say something to the server over the queue socket (which branch this tab shows, whether it is visible). False: it was not sent. */
export function sendToQueue(message: object): boolean {
  if (!live) {
    mockNet.sent.push(message); // mock mode: kept for the e2e suite to read
    return false;
  }
  if (queueSocket?.readyState !== WebSocket.OPEN) return false;
  queueSocket.send(JSON.stringify(message));
  return true;
}
/** Called whenever the queue socket (re)opens: a new socket knows nothing of what this tab showed. */
export const onQueueOpen = (cb: () => void) => {
  queueOpened.add(cb);
  return () => void queueOpened.delete(cb);
};
const githubWrites = new Set<() => void>();
/** Called after CodeVision did something that can change GitHub (a pull request opened or undone, a commit): the head is checked in a burst. */
export const onGitHubWrite = (cb: () => void) => {
  githubWrites.add(cb);
  return () => void githubWrites.delete(cb);
};
const wroteToGitHub = () => githubWrites.forEach((cb) => cb());

/** Live mode: every job update, new job and removed repository for the signed-in user, and where a watched branch's head is. */
export const subscribeQueue = (onEvent: (e: QueueEvent) => void) =>
  liveSocket("/ws/queue", onEvent, { socket: (ws) => (queueSocket = ws), opened: () => queueOpened.forEach((cb) => cb()) });

/** Live mode: one job's status and log lines (all lines so far, then new ones as they happen). */
export const subscribeScan = (jobId: string, onEvent: (e: ScanEvent) => void) => liveSocket(`/ws/scans/${jobId}`, onEvent);

export { hasResults, liveStats, reviewedJobs, stageRan } from "@/lib/stats";

/** A finished scan's outcome across both engines, in words. */
function scanWords(j: ScanJob): { title: string; detail: string } {
  const total = j.counts ? Object.values(j.counts).reduce((a, b) => a + b, 0) : 0;
  if (hasResults(j)) {
    const partial = j.security?.status === "partial";
    return { title: partial ? "Scan partly completed" : "Scan completed", detail: `${total} ${total === 1 ? "finding" : "findings"}` };
  }
  const why = scanUnavailable(j.review, j.security, j.engines);
  return { title: why?.title ?? "Scan finished", detail: why?.message ?? "no engine ran" };
}

/** GET /repos/{id}/findings: the latest scan's findings from both engines, its facts, and each engine's outcome. */
interface LiveFindings {
  job: ScanJob | null;
  review: ReviewOutcome | null;
  security: SecurityOutcome | null;
  meta: ScanMeta | null;
  findings: Finding[];
  resolved?: ScanOverview["resolved"];
  reopened?: number;
  baseline?: BaselineInfo | null;
}
// The workspace, overview and clean-scan state ask for the same data at once: share one request.
const findingsCache = new Map<string, { at: number; data: Promise<LiveFindings> }>();
function liveFindings(repoId: string): Promise<LiveFindings> {
  const hit = findingsCache.get(repoId);
  if (hit && Date.now() - hit.at < 2000) return hit.data;
  const data = apiJson<LiveFindings>(`/repos/${repoId}/findings`).then((d) => ({ ...d, findings: d.findings.map(findingFromApi) }));
  findingsCache.set(repoId, { at: Date.now(), data });
  data.catch(() => findingsCache.delete(repoId));
  return data;
}

/** A new commit is shown: what was cached for this repository (its findings) is read again. */
export function forgetRepoCaches(repoId: string): void {
  findingsCache.delete(repoId);
}

/** One engine's reason for having no result, in words (null when it has one). */
function engineWhy(name: "review" | "security", s: { status: string; message?: string | null } | null | undefined): { title: string; message: string } | null {
  const engine = name === "review" ? "code review" : "security";
  const Engine = name === "review" ? "Code review" : "Security";
  if (!s) return { title: `No ${engine} results`, message: `The ${engine} stage hasn't run on this repository.` };
  if (stageRan(s)) return null;
  if (s.status === "skipped") {
    if (!s.message || /not configured/i.test(s.message)) return { title: `${Engine} engine not configured`, message: `The ${engine} engine isn't set up on this server, so nothing was checked by it.` };
    // e.g. only docs/config files: the engine ran over nothing, which is not a clean result.
    return { title: `Nothing to ${name === "review" ? "review" : "scan"}`, message: `${s.message} — the ${engine} engine had nothing to analyse, so there are no findings from it.` };
  }
  return { title: `${Engine} scan failed`, message: s.message ?? `The ${engine} engine stopped before it finished.` };
}

/**
 * Live: why a repository has no results, as a title and a sentence (null = at least one engine produced some).
 * Only the engines that were asked for count; a scan nothing analysed is never shown as clean.
 */
export function scanUnavailable(
  review: ReviewOutcome | null | undefined,
  security: SecurityOutcome | null | undefined,
  engines: Array<"review" | "security"> = ["review", "security"],
): { title: string; message: string } | null {
  if (stageRan(review) || stageRan(security)) return null;
  const reasons = (engines.length ? engines : (["review", "security"] as const)).flatMap((e) => engineWhy(e, e === "review" ? review : security) ?? []);
  if (reasons.length === 0) return { title: "Not scanned yet", message: "This repository hasn't been scanned yet." };
  if (reasons.length === 1) return reasons[0];
  return { title: "Nothing was analysed", message: reasons.map((r) => r.message).join(" ") };
}

/** Recent activity from real repositories and jobs, newest first. */
export function liveActivity(repos: Repo[], queue: ScanJob[], limit = 5): ActivityItem[] {
  const byId = new Map(repos.map((r) => [r.id, r]));
  const items: ActivityItem[] = repos.map((r) => ({ id: `add_${r.id}`, kind: "repo_added", title: "Repository added", detail: r.fullName, at: r.addedAt }));
  for (const j of queue) {
    const repo = byId.get(j.repoId);
    if (!repo) continue;
    const where = `${repo.fullName} · ${j.branch}`;
    if (j.startedAt) items.push({ id: `start_${j.id}`, kind: "scan_started", title: "Scan started", detail: where, at: j.startedAt });
    if (j.finishedAt) {
      if (j.status === "done") {
        const { title, detail } = scanWords(j);
        items.push({ id: `end_${j.id}`, kind: "review_completed", title, detail: `${where} · ${detail}`, at: j.finishedAt });
      } else if (j.status === "failed" || j.status === "cancelled") {
        const title = j.status === "failed" ? "Scan failed" : "Scan cancelled";
        items.push({ id: `end_${j.id}`, kind: "review_completed", title, detail: j.status === "failed" ? `${where} · ${j.error ?? "failed"}` : where, at: j.finishedAt });
      }
    }
  }
  return items.toSorted((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}

const SESSION_KEY = "cv-session";

/** Storage is user-editable: anything that isn't a well-formed session counts as signed out. */
function isUser(v: unknown): v is User {
  if (!v || typeof v !== "object") return false;
  const u = v as Record<string, unknown>;
  return (
    typeof u.id === "string" && u.id !== "" &&
    typeof u.name === "string" &&
    typeof u.login === "string" &&
    (u.email === undefined || typeof u.email === "string") &&
    (u.avatarUrl === undefined || typeof u.avatarUrl === "string") &&
    (u.githubPrivateAccess === undefined || typeof u.githubPrivateAccess === "boolean") &&
    (u.admin === undefined || typeof u.admin === "boolean") &&
    (u.provider === "github" || u.provider === "google") &&
    typeof u.githubConnected === "boolean" &&
    typeof u.onboarded === "boolean"
  );
}

function readSession(): User | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const user: unknown = JSON.parse(raw);
    if (isUser(user)) return user;
    sessionStorage.removeItem(SESSION_KEY);
  } catch {}
  return null;
}

function writeSession(user: User | null) {
  try {
    if (user) sessionStorage.setItem(SESSION_KEY, JSON.stringify(user));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {}
}

/** Mock switch: `/login?mock=error` makes the first provider hand-off fail. */
let mockErrorUsed = false;
const mockFlag = (name: string) =>
  typeof window !== "undefined" && (new URLSearchParams(window.location.search).get("mock") === name || mockState() === name);

// The local model in mock mode, read once when the page loads (a tab change drops the query). `?mock=local` is one that is connected;
// local-down one that doesn't answer; local-small and local-large its context; local-notools one without tools; local-failing a failing
// test; local-waiting a Hybrid scan held for it, local-waiting-local a Local one, local-waiting-down one whose Retry is refused;
// local-hybrid and local-small-scan a finished scan with its summary line and its security banner.
const mockLocalFlag = !LIVE && typeof window !== "undefined" ? (new URLSearchParams(window.location.search).get("mock") ?? "") : "";

function mockLocal(): LocalModelStatus {
  const f = mockLocalFlag;
  if (f === "local-down" || f.startsWith("local-waiting")) return { state: "unreachable", latencyMs: null, contextTier: null };
  if (f === "local-small" || f === "local-small-scan") return { state: "connected", latencyMs: 42, contextTier: "small" };
  if (f === "local-large") return { state: "connected", latencyMs: 42, contextTier: "large" };
  return f.startsWith("local") ? { state: "connected", latencyMs: 42, contextTier: "medium" } : { state: "not_configured", latencyMs: null, contextTier: null };
}

/** The finished or held scan those switches show, on repo_docs. */
function applyLocalFlag() {
  const repo = db.repos.find((r) => r.id === "repo_docs");
  if (!repo || db.queue.some((j) => j.id === "job_local") || !/^local-(waiting|hybrid|small-scan)/.test(mockLocalFlag)) return;
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const job: ScanJob = { id: "job_local", repoId: repo.id, branch: repo.defaultBranch, commit: repo.commit, status: "done", progress: 100, queuedAt: at, startedAt: at, finishedAt: at, engines: ["review"], liveTargetPermission: false };
  db.queue.push(job);
  if (mockLocalFlag.startsWith("local-waiting")) {
    const mode = mockLocalFlag === "local-waiting-local" ? "local" : "hybrid";
    Object.assign(repo, { privacyMode: mode, modeConfirmed: true });
    Object.assign(job, { status: "waiting_local", progress: 0, finishedAt: undefined, routing: { mode, local: 0, cloud: 0, cloudOverride: false } });
  } else if (mockLocalFlag === "local-hybrid") {
    Object.assign(repo, { privacyMode: "hybrid", modeConfirmed: true });
    Object.assign(job, { routing: { mode: "hybrid", local: 14, cloud: 3, cloudOverride: false }, verifier: { status: "done", checked: 3, doubtful: 1 } });
  } else if (mockLocalFlag === "local-small-scan") {
    Object.assign(repo, { privacyMode: "local", modeConfirmed: true });
    Object.assign(job, { routing: { mode: "local", local: 9, cloud: 0, cloudOverride: false }, security: { status: "skipped", message: "The security engine needs a larger local model context", localContext: true } });
  }
}

const providerName: Record<AuthProvider, string> = { github: "GitHub", google: "Google" };

export async function getSession(): Promise<User | null> {
  if (!API_URL) return readSession();
  // API unreachable counts as signed out, so the login screen still renders.
  return authCall("/auth/me").catch(() => null);
}

/** Hand-off to the OAuth provider. Resolves with where the browser goes next. */
export async function startSignIn(provider: AuthProvider): Promise<{ redirectTo: string }> {
  if (live) {
    // Full-page hand-off to the API; the button keeps its loading state until the page unloads.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- external API origin
    window.location.assign(`${API_URL}/auth/${provider}/login`);
    return new Promise(() => {});
  }
  // Mock: how many sign-ins were started, so the e2e suite can tell "exactly once" (an API-URL build has none of this).
  (window as unknown as { cvMockSignIns?: number }).cvMockSignIns = ((window as unknown as { cvMockSignIns?: number }).cvMockSignIns ?? 0) + 1;
  await delay(1400);
  if (mockFlag("error") && !mockErrorUsed) {
    mockErrorUsed = true;
    throw new Error(`Couldn't connect to ${providerName[provider]}. Please try again.`);
  }
  return { redirectTo: `/auth/callback?provider=${provider}` };
}

/** Completes the (mock) OAuth callback and creates the session. */
export async function signIn(provider: AuthProvider): Promise<User> {
  if (live) {
    const user = await authCall("/auth/me");
    if (!user) throw new Error(`Couldn't sign in with ${providerName[provider]}.`);
    return user;
  }
  await delay(900);
  const user: User = { ...seed.user, provider, githubConnected: provider === "github" };
  writeSession(user);
  return copy(user);
}

export async function signOut(): Promise<void> {
  if (live) {
    // Deletes the server-side session and the cookie. Signed out locally even if the API is down.
    await fetch(`${API_URL}/auth/logout`, { method: "POST", credentials: "include" }).catch(() => {});
    writeSession(null);
    return;
  }
  await delay(120);
  writeSession(null);
}

/** Records that the user accepted this version of the Terms (live: POST /auth/me/terms; mock: this session only). */
export async function acceptTerms(version: string): Promise<User> {
  if (live) {
    await apiJson("/auth/me/terms", { method: "POST", body: { version } });
    return must((await authCall("/auth/me")) ?? undefined, "Session");
  }
  await delay(200);
  const user = { ...must(readSession() ?? undefined, "Session"), terms: { current: version, accepted: version } };
  writeSession(user);
  return copy(user);
}

export async function completeOnboarding(): Promise<User> {
  if (live) return must((await authCall("/auth/me/onboarded", "POST")) ?? undefined, "Session");
  await delay();
  const user = must(readSession() ?? undefined, "Session");
  user.onboarded = true;
  writeSession(user);
  return copy(user);
}

// ── Repositories & queue ─────────────────────────────────────

/** Mock switch: `/home?mock=empty` starts with no repositories (the empty state). It is read once, when the page loads: the calls that apply
 * it run after their (sample) delay, and by then a client-side navigation (the tour's first step goes to /home) may have dropped the query. */
let emptied = false;
const startedEmpty = !LIVE && mockFlag("empty");
function applyEmptyFlag() {
  if (emptied || !(startedEmpty || mockFlag("empty"))) return;
  emptied = true;
  db.repos = [];
  db.queue = [];
  db.activity = [];
  db.history = [];
}

export async function listRepos(): Promise<Repo[]> {
  if (live) return (await liveRepos()).repos;
  await delay();
  await mockGate("listRepos");
  applyEmptyFlag();
  return copy(db.repos);
}

/** Repositories in the user's connected GitHub account (My Repos tab). */
export async function listMyRepos(): Promise<GitHubRepo[]> {
  if (live) return apiJson<GitHubRepo[]>("/github/repos");
  await delay(350);
  await mockGate("listMyRepos");
  return readSession()?.githubConnected ? copy(seed.githubRepos) : [];
}

/** Branches of one of the user's GitHub repositories (loaded when its branch picker is used). */
export async function listBranches(repo: GitHubRepo): Promise<string[]> {
  if (live) return apiJson<string[]>(`/github/repos/${repo.owner}/${repo.name}/branches`);
  return repo.branches;
}

/** Links a GitHub account to the signed-in user (e.g. after a Google sign-in), or reconnects a revoked one. `feature` also
 * asks for that feature's own GitHub permission (the UI says why first; see getGitHubPermissions). */
export async function connectGitHub(feature?: string): Promise<User> {
  if (live) {
    // Full-page OAuth hand-off; the API links the account and returns to this page.
    const back = encodeURIComponent(window.location.pathname + window.location.search);
    const extra = feature ? `&feature=${encodeURIComponent(feature)}` : "";
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- external API origin
    window.location.assign(`${API_URL}/auth/github/connect?next=${back}${extra}`);
    return new Promise(() => {});
  }
  await delay(900);
  const user = must(readSession() ?? undefined, "Session");
  user.githubConnected = true;
  writeSession(user);
  if (!account.github.connectedAt) account = { ...account, github: { ...account.github, connected: true, connectedAt: new Date().toISOString() } };
  return copy(user);
}

export async function getRepo(repoId: string): Promise<Repo> {
  await delay(120);
  return copy(must(db.repos.find((r) => r.id === repoId), "Repository"));
}

/** github.com/owner/repo with optional protocol, www, .git or trailing slash. */
export const GITHUB_REPO_URL = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

function hash(text: string) {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}

/** Validate and preview a pasted public GitHub URL. Throws with a user-facing message. */
export async function previewRepoUrl(url: string): Promise<RepoPreview> {
  const check = checkRepoUrl(url);
  if (!check.ok) throw new Error(check.message || `Enter a GitHub URL like ${REPO_URL_HINT}`);
  if (live) return apiJson<RepoPreview>("/repos/preview", { method: "POST", body: { url } });
  await delay(550);
  const { owner, name } = check;
  const fullName = `${owner}/${name}`.toLowerCase();

  const known = seed.publicRepos.find((r) => `${r.owner}/${r.name}`.toLowerCase() === fullName);
  if (known) return copy(known);

  const isPrivate =
    seed.githubRepos.some((r) => r.isPrivate && r.fullName.toLowerCase() === fullName) ||
    db.repos.some((r) => r.isPrivate && r.fullName.toLowerCase() === fullName);
  if (isPrivate) throw new Error("This repository is private — pasted URLs only work for public repos. Add it from My Repos instead.");
  if (/^(missing|not-found|does-not-exist|404)/i.test(name)) {
    throw new Error(`GitHub has no public repository at github.com/${owner}/${name}. Check the owner and name — it may be private or deleted.`);
  }

  // Any other well-formed public URL: a deterministic mock of what GitHub would return.
  const h = hash(fullName);
  const languages = ["TypeScript", "Python", "Go", "Rust", "JavaScript", "Java"];
  return {
    url: `https://github.com/${owner}/${name}`,
    owner,
    name,
    description: "Public repository on GitHub.",
    language: languages[h % languages.length],
    stars: 40 + (h % 9000),
    sizeKb: 300 + (h % 12000),
    defaultBranch: "main",
    branches: ["main", "develop"],
    license: ["MIT", "Apache-2.0", "BSD-3-Clause", null][h % 4],
    isPrivate: false,
    latestCommit: {
      sha: (h.toString(16) + "0000000").slice(0, 7),
      date: new Date(Date.now() - (h % 20) * 86_400_000).toISOString(),
    },
  };
}

/** Public repositories of an owner, for "Did you mean one of these?" under an organization URL. */
export async function suggestRepos(owner: string): Promise<string[]> {
  if (live) return []; // no suggestions from the real API yet
  await delay(160);
  const o = owner.toLowerCase();
  const known = [
    ...(seed.orgDirectory[o] ?? []).map((n) => `${owner}/${n}`),
    ...seed.publicRepos.map((r) => `${r.owner}/${r.name}`),
    ...db.repos.filter((r) => !r.isPrivate).map((r) => r.fullName),
  ];
  return [...new Set(known.filter((f) => f.toLowerCase().startsWith(`${o}/`)))].slice(0, 3);
}

/** Workspace (org) name shown while data loads, e.g. "Fetching scans from acme…". Sample data only: live has no workspace name. */
export const workspaceName = (): string | undefined => (live ? undefined : seed.account.workspace);

/** What a finished scan covered — for the clean-scan state. */
export interface ScanSummary {
  fullName: string;
  branch: string;
  commit: string;
  engines: number;
  rules: number;
  durationSec: number;
  filesScanned: number;
  /** Live: why there are no results (engine not configured / failed). Never a "clean scan". */
  unavailable?: { title: string; message: string };
  /** Live: which engines produced this result ("code review", "security scan") and which stopped early, failed or didn't run. */
  clean?: string[];
  issues?: { engine: "review" | "security"; name: string; status: string; message: string }[];
}

/** Null when the repository hasn't been scanned yet. */
export async function getScanSummary(repoId: string): Promise<ScanSummary | null> {
  if (live) {
    const { job, review, security, meta } = await liveFindings(repoId);
    if (!job) return null;
    const repo = must((await liveRepos()).repos.find((r) => r.id === repoId), "Repository");
    const base = {
      fullName: repo.fullName,
      branch: job?.branch ?? meta?.branch ?? repo.defaultBranch,
      commit: job?.commit ?? meta?.commit ?? "",
      engines: [review, security].filter(stageRan).length,
      rules: 0,
      durationSec: meta?.durationSec ?? 0,
      filesScanned: meta?.filesScanned ?? 0,
      clean: ([["code review", review], ["security scan", security]] as const).flatMap(([name, s]) => (stageRan(s) ? name : [])),
      issues: ([["review", "code review", review], ["security", "security scan", security]] as const).flatMap(([engine, name, s]) =>
        s && !(s.status === "done") && (job?.engines ?? ["review", "security"]).includes(engine)
          ? [{ engine, name, status: s.status, message: (s.message ?? "") || (s.status === "skipped" ? "It isn't set up on this server." : "") }]
          : [],
      ),
    };
    const why = scanUnavailable(review, security, job?.engines);
    return why ? { ...base, unavailable: why } : base;
  }
  await delay(120);
  const repo = repoOf(repoId);
  const meta = scanMeta(repo);
  return {
    fullName: repo.fullName,
    branch: meta.branch,
    commit: meta.commit,
    engines: 4, // review engine + semgrep/bandit/gitleaks, strix in the sandbox
    rules: 1100 + (hash(repo.id) % 400),
    durationSec: meta.durationSec,
    filesScanned: meta.filesScanned,
  };
}

export type AddRepositoryInput = { kind: "pasted"; preview: RepoPreview } | { kind: "github"; repo: GitHubRepo };

/** Register a repository with CodeVision (idempotent by full name). */
export async function addRepository(input: AddRepositoryInput): Promise<Repo> {
  await delay();
  const src = input.kind === "pasted" ? input.preview : input.repo;
  const fullName = `${src.owner}/${src.name}`;
  const existing = db.repos.find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
  if (existing) return copy(existing);
  const now = new Date().toISOString();
  const repo: Repo = {
    id: `repo_${src.owner}_${src.name}`.toLowerCase().replace(/[^a-z0-9_]/g, "_"),
    owner: src.owner,
    name: src.name,
    fullName,
    url: `https://github.com/${fullName}`,
    source: input.kind === "pasted" ? "pasted" : "own",
    description: src.description,
    language: src.language,
    defaultBranch: src.defaultBranch,
    branches: src.branches,
    commit: input.kind === "pasted" ? input.preview.latestCommit.sha : (hash(fullName).toString(16) + "0000000").slice(0, 7),
    stars: input.kind === "pasted" ? input.preview.stars : 0,
    sizeKb: input.kind === "pasted" ? input.preview.sizeKb : 1024,
    isPrivate: src.isPrivate,
    updatedAt: input.kind === "pasted" ? input.preview.latestCommit.date : input.repo.updatedAt,
    addedAt: now,
  };
  db.repos.push(repo);
  db.files[repo.id] = [];
  db.activity.unshift({ id: `act_${Date.now()}_${repo.id}`, kind: "repo_added", title: "Repository added", detail: fullName, at: now });
  return copy(repo);
}

/** Register a repository and queue it (live: POST /repos, which also shallow-clones it). */
export async function addAndQueue(input: AddRepositoryInput, branch: string, options: ScanOptions): Promise<{ repo: Repo; job: ScanJob }> {
  if (live) {
    const src = input.kind === "pasted" ? input.preview : input.repo;
    return apiJson<{ repo: Repo; job: ScanJob }>("/repos", {
      method: "POST",
      body: { owner: src.owner, name: src.name, branch, source: input.kind === "github" ? "own" : "pasted", engines: options.engines, mode: options.privacyMode, cloudFallback: options.cloudFallback ?? false, consent: options.consent === true },
    });
  }
  if (!options.consent) throw new Error("Confirm that you own this code or have permission to scan it.");
  const repo = await addRepository(input);
  return { repo: copy(must(db.repos.find((r) => r.id === repo.id), "Repository")), job: await enqueueScan(repo.id, branch, options) };
}

export async function enqueueScan(repoId: string, branch: string, options: ScanOptions): Promise<ScanJob> {
  if (live) return apiJson<ScanJob>("/scans", { method: "POST", body: { repoId, branch, engines: options.engines, mode: options.privacyMode, cloudFallback: options.cloudFallback ?? false } });
  await delay();
  const repo = must(db.repos.find((r) => r.id === repoId), "Repository");
  if (options.privacyMode) Object.assign(repo, { privacyMode: options.privacyMode, cloudFallback: options.privacyMode === "hybrid" && Boolean(options.cloudFallback), modeConfirmed: true });
  if (repo.isPrivate && repo.modeConfirmed === false) throw new Error("Choose Cloud, Hybrid or Local for this private repository first: it decides where its code may be sent.");
  if (options.engines.length === 0) throw new Error("Select at least one engine.");
  const job: ScanJob = {
    id: `job_${repoId}_${Date.now()}`,
    repoId,
    branch,
    commit: repo.commit,
    status: "queued",
    progress: 0,
    queuedAt: new Date().toISOString(),
    engines: [...options.engines],
    // Live-URL testing only ever applies to the user's own repos (rule 6).
    liveTargetPermission: repo.source === "own" && options.liveTargetPermission,
  };
  ensureResults(repo, mockCounts(job.id));
  job.resultCounts = countFindings(db.findings.filter((f) => f.repoId === repo.id && f.status === "open"));
  db.queue.push(job);
  return copy(job);
}

export async function getQueue(): Promise<ScanJob[]> {
  if (live) return (await liveRepos()).queue;
  await delay(120);
  await mockGate("getQueue");
  applyEmptyFlag();
  applyLocalFlag();
  return copy(db.queue);
}

/** Cancel a queued or running scan. Live: the worker stops at its next step (under a second). */
export async function cancelScan(jobId: string): Promise<void> {
  if (live) {
    await apiJson<ScanJob>(`/scans/${jobId}/cancel`, { method: "POST" });
    return;
  }
  await delay(120);
  const job = must(db.queue.find((j) => j.id === jobId), "Job");
  if (job.status === "queued" || job.status === "waiting_local" || isActive(job)) job.status = "cancelled";
}

/** A scan waiting for the local model starts again. `cloud`: Hybrid only, this one scan runs in Cloud (recorded). */
export async function resumeScan(jobId: string, cloud = false): Promise<ScanJob> {
  if (live) return apiJson<ScanJob>(`/scans/${jobId}/resume`, { method: "POST", body: { cloud } });
  await delay(120);
  if (!cloud && mockLocalFlag === "local-waiting-down") throw new Error("Local model not responding. Check that it is running.");
  const job = must(db.queue.find((j) => j.id === jobId), "Job");
  Object.assign(job, { status: "queued", progress: 0, routing: { mode: cloud ? "cloud" : job.routing?.mode, local: 0, cloud: 0, cloudOverride: cloud } });
  return copy(job);
}

/** Live: a fresh scan of the repository's last branch, re-cloned at its latest commit. */
export async function rescanRepo(repoId: string, full = false, engines?: Engine[], mode?: { mode: PrivacyMode; cloudFallback: boolean }): Promise<ScanJob> {
  return apiJson<ScanJob>(`/repos/${repoId}/rescan`, { method: "POST", body: { full, ...(engines && { engines }), ...mode } });
}

/** Sets a repository's privacy mode (its settings, or the one-time prompt of an older private repository). */
export async function setRepoMode(repoId: string, mode: PrivacyMode, cloudFallback: boolean): Promise<Repo> {
  if (live) return apiJson<Repo>(`/repos/${repoId}/mode`, { method: "PUT", body: { mode, cloudFallback } });
  await delay(160);
  const repo = must(db.repos.find((r) => r.id === repoId), "Repository");
  Object.assign(repo, { privacyMode: mode, cloudFallback: mode === "hybrid" && cloudFallback, modeConfirmed: true });
  return copy(repo);
}

const threatModels: Record<string, string> = {};

/** The repository's threat model: plain text the Auditor reads to scope a scan and rate severity. */
export async function getThreatModel(repoId: string): Promise<string> {
  if (live) return (await apiJson<{ text: string }>(`/repos/${repoId}/threat-model`)).text;
  await delay(120);
  return threatModels[repoId] ?? "";
}

/** Stores the repository's threat model (masked and size-limited server-side). Empty text clears it. */
export async function setThreatModel(repoId: string, text: string): Promise<string> {
  if (live) return (await apiJson<{ text: string }>(`/repos/${repoId}/threat-model`, { method: "PUT", body: { text } })).text;
  await delay(160);
  threatModels[repoId] = text;
  return text;
}

/** What a scan may run here: Security can be turned off on the server (SECURITY_ENGINE_ENABLED=false), and which privacy
 * modes can work (is a local model set up and running: "Local: available" / "Local model not answering" / "Needs a local model"). */
export interface ScanOptionsInfo {
  securityEngine: boolean;
  securityNote: string;
  modes?: {
    cloud: boolean;
    local: boolean;
    localConfigured: boolean;
    localSecurity: boolean;
    /** Why Security can't run on this local model, when that is its context. */
    localSecurityNote?: string | null;
  };
  defaultMode?: PrivacyMode;
  /** The dialogs' "Check again": ask the server now (useScanOptions). */
  recheck?: () => void;
}
export const SECURITY_NOTE = "The security engine needs a model endpoint that takes large requests and uses many tokens per scan; free tiers often run out.";

export async function getScanOptions(fresh = false): Promise<ScanOptionsInfo> {
  if (live) return apiJson<ScanOptionsInfo>(`/scan-options${fresh ? "?fresh=true" : ""}`);
  // Sample data: this prototype has no local model server, so Hybrid and Local say they need one. See `mockLocal` for the switches.
  const { state, contextTier } = mockLocal();
  const local = state === "connected";
  return {
    securityEngine: true,
    securityNote: SECURITY_NOTE,
    modes: { cloud: true, local, localConfigured: state !== "not_configured", localSecurity: local && contextTier === "large", localSecurityNote: local && contextTier === "small" ? "The security engine needs a larger local model context" : null },
  };
}

/** The local model as the server sees it (GET /api/local-model/status; `fresh` asks now, not from the last few seconds). */
export async function getLocalModelStatus(fresh = false): Promise<LocalModelStatus> {
  if (live) return apiJson<LocalModelStatus>(`/api/local-model/status${fresh ? "?fresh=true" : ""}`);
  await delay(80);
  return mockLocal();
}

/** "Test connection": one tiny request on the local model, and whether it can run tools. Asked for explicitly. */
export async function testLocalModel(): Promise<LocalModelTest> {
  if (live) return apiJson<LocalModelTest>("/api/local-model/test", { method: "POST" });
  await delay(120);
  return mockLocalFlag === "local-notools" ? { result: "works_without_tools", reason: null } : mockLocalFlag === "local-failing" ? { result: "failed", reason: "The local model did not answer in time." } : { result: "works", reason: null };
}

/** Remove a repository from CodeVision: its clone, jobs, logs and findings. GitHub is untouched. */
export async function removeRepository(repoId: string, fullName: string): Promise<void> {
  // The API only deletes when told the name the Remove dialog showed.
  if (live) return apiJson<void>(`/repos/${repoId}`, { method: "DELETE", headers: { "X-Confirm-Delete": fullName } });
  await delay(160);
  db.repos = db.repos.filter((r) => r.id !== repoId);
  db.queue = db.queue.filter((j) => j.repoId !== repoId);
  db.findings = db.findings.filter((f) => f.repoId !== repoId);
  delete db.files[repoId];
}

// ── Dashboard ────────────────────────────────────────────────

export async function getDashboardStats(): Promise<DashboardStats> {
  if (live) {
    const { repos, queue } = await liveRepos();
    return liveStats(repos, queue);
  }
  await delay(260);
  await mockGate("getDashboardStats");
  applyEmptyFlag();
  if (db.repos.length === 0) {
    return { repositories: 0, addedThisWeek: 0, openFindings: 0, openFindingsDelta: 0, critical: 0, criticalRepos: 0, fixesAwaiting: 0 };
  }
  const weekAgo = Date.now() - 7 * 86_400_000;
  const b = seed.dashboardBaseline;
  return {
    repositories: db.repos.length,
    addedThisWeek: db.repos.filter((r) => new Date(r.addedAt).getTime() >= weekAgo).length,
    openFindings: b.openFindings,
    openFindingsDelta: b.openFindings - b.openFindingsLastWeek,
    critical: b.critical,
    criticalRepos: b.criticalRepos,
    fixesAwaiting: b.fixesAwaiting,
  };
}

export async function listActivity(limit = 5): Promise<ActivityItem[]> {
  if (live) {
    const { repos, queue } = await liveRepos();
    return liveActivity(repos, queue, limit);
  }
  await delay(200);
  await mockGate("listActivity");
  applyEmptyFlag();
  return copy(db.activity.slice(0, limit));
}

// ── Files ────────────────────────────────────────────────────

export async function getFileTree(repoId: string): Promise<Pick<RepoFile, "path" | "language">[]> {
  if (live) {
    try {
      return await apiJson(`/repos/${repoId}/tree`);
    } catch (e) {
      // Queued or cloning: no files yet is not an error (the workspace reloads when the clone lands).
      if (e instanceof Error && /still being cloned/.test(e.message)) return [];
      throw e;
    }
  }
  await delay();
  await mockGate("getFileTree");
  repoOf(repoId);
  if (mockFlag("unscanned")) throw new Error("This repository's files aren't loaded: it hasn't been scanned here yet. Scan it to load them."); // ?mock=unscanned: the server's 409 for a repository never scanned
  return (db.files[repoId] ?? []).map(({ path, language }) => ({ path, language }));
}

export async function getFile(repoId: string, path: string): Promise<RepoFile> {
  if (live) return apiJson(`/repos/${repoId}/file?path=${encodeURIComponent(path)}`);
  await delay(140);
  repoOf(repoId);
  return copy(must(db.files[repoId]?.find((f) => f.path === path), "File"));
}

/** A file as it was at a commit or branch (Compare with...). Live: read from GitHub, masked. Mock: the sample has only the
 * scanned commit, so another ref is refused rather than made up. */
export async function getFileAt(repoId: string, path: string, ref: string): Promise<{ path: string; ref: string; content: string }> {
  if (live) return apiJson(`/repos/${repoId}/file-at?path=${encodeURIComponent(path)}&ref=${encodeURIComponent(ref)}`);
  await delay(140);
  const repo = repoOf(repoId);
  if (![repo.commit, repo.defaultBranch, repo.viewedBranch].includes(ref)) throw new Error(`The sample repository has only its scanned commit (${repo.commit}, ${repo.defaultBranch}).`);
  return { path, ref, content: must(db.files[repoId]?.find((f) => f.path === path), "File").content };
}

// ── Findings & fixes ─────────────────────────────────────────

export async function listFindings(repoId?: string): Promise<Finding[]> {
  // Live: the repository's latest scan with results, from both engines (every status; views hide dismissed/fixed ones).
  if (live) return repoId ? (await liveFindings(repoId)).findings : [];
  await delay();
  await mockGate("listFindings");
  if (repoId) repoOf(repoId);
  if (mockState() === "clean" && window.location.pathname === "/workspace") return [];
  const rows = (repoId ? db.findings.filter((f) => f.repoId === repoId) : db.findings).map((f) => (mockState() === "fix-merged" ? mergedSample(f) : f));
  const known = repoId ? mockBaselines.get(repoId)?.ids : undefined;
  return copy(known ? rows.map((f) => ({ ...f, sinceBaseline: !known.has(f.id) })) : rows);
}

/**
 * ?state=fix-merged (development only): two sample findings whose fix was merged. One a later scan still reports ("Fix
 * merged, finding still present"); one nothing has re-checked since ("Merged, not verified yet").
 */
function mergedSample(f: Finding): Finding {
  const pr = (n: number) => ({ prNumber: n, prUrl: `https://github.com/northwind-labs/invoice-service/pull/${n}` });
  if (f.id === "f_bill_sqli" && f.fix)
    return { ...f, fix: { ...f.fix, status: "merged", ...pr(212) }, afterMerge: { state: "present", by: "rescan", note: "Sample: the fix in pull request #212 was merged, and the re-scan of commit 9f3e2a1 still reports this finding.", ...pr(212) } };
  if (f.id === "f_bill_secret" && f.fix) return { ...f, fix: { ...f.fix, status: "merged", ...pr(214) }, afterMerge: { state: "unverified", ...pr(214) } };
  return f;
}

/** Mock: a sample finding that no edit in its one file can fix, with the plan the panel shows instead of a diff. */
const SAMPLE_BROADER: Record<string, BroaderChange> = {
  f_docs_async: {
    reason: "Sample: Express 4 does not catch a rejected promise from an async route, and every route in the app is async, so wrapping this one route would leave the others to crash the process the same way.",
    plan: [
      "Add one asyncRoute(handler) wrapper in src/routes/docs.ts (or a shared helper) that passes a rejected promise to next(err).",
      "Wrap every async route handler in src/routes/ with it.",
      "Add an error-handling middleware in src/server.ts that logs the error and answers 500 without the stack trace.",
    ],
    files: ["src/routes/docs.ts", "src/routes/admin.ts", "src/server.ts"],
    source: "engine",
  },
};

/** Live: how each engine went on the scan the findings come from. */
export interface ScanContext {
  review: ReviewOutcome | null;
  security: SecurityOutcome | null;
}

/** Null in mock mode: its scans always "ran". Live: set from the findings response (never a fake). */
export async function getScanContext(repoId: string): Promise<ScanContext | null> {
  if (!live) return null;
  const { review, security } = await liveFindings(repoId);
  return { review, security };
}

export async function getFinding(findingId: string): Promise<Finding> {
  if (live) return (await liveFixReview(findingId)).finding;
  await delay(120);
  return copy(must(db.findings.find((f) => f.id === findingId), "Finding"));
}

// ── AI: explanations, suggested fixes, pull requests, chat ───────────────────
// Live: every call goes to the API, which asks the analysis engine and checks what comes back. When the engine
// can't answer, the outcome says so ("unavailable"): nothing is ever invented. Mock: sample data, marked as such.

interface ApiFix {
  id: string;
  findingId: string;
  filePath: string;
  status: string;
  summary: string;
  rationale: string;
  confidence: "high" | "medium" | "low" | null;
  checks: { id: string; label: string; passed: boolean }[];
  flags: string[];
  before: string;
  after: string;
  added: number;
  removed: number;
  branch?: string;
  prUrl?: string;
  prNumber?: number;
  error?: string;
  diff?: string;
  revertPrNumber?: number;
  revertPrUrl?: string;
  revertState?: "open" | "merged" | "closed";
  broader?: BroaderChange;
  ruleCheck?: { rules: string[]; result: string };
}

const CONFIDENCE = { high: 90, medium: 70, low: 45 } as const;

/** A fix as the API sends it → the UI's FixSuggestion ("suggested" is the UI's "proposed"). */
function fixFromApi(x: ApiFix): FixSuggestion {
  return {
    id: x.id,
    findingId: x.findingId,
    filePath: x.filePath,
    summary: x.summary,
    before: x.before,
    after: x.after,
    status: x.status === "suggested" ? "proposed" : (x.status as FixStatus),
    rationale: x.rationale || x.summary,
    checks: x.checks.filter((c) => c.passed).map((c) => c.label),
    ...(x.confidence ? { confidence: CONFIDENCE[x.confidence], confidenceLevel: x.confidence } : {}),
    flags: x.flags,
    diff: x.diff,
    added: x.added,
    removed: x.removed,
    error: x.error,
    branch: x.branch,
    prNumber: x.prNumber,
    prUrl: x.prUrl,
    revertPrNumber: x.revertPrNumber,
    revertPrUrl: x.revertPrUrl,
    revertState: x.revertState,
    ...(x.broader ? { broader: x.broader } : {}),
    ...(x.ruleCheck ? { ruleCheck: x.ruleCheck } : {}),
  };
}

/** Live findings arrive with their fix (if any) in the API's shape. */
function findingFromApi(f: Finding): Finding {
  const fix = (f as unknown as { fix?: ApiFix }).fix;
  return fix ? { ...f, fix: fixFromApi(fix) } : f;
}

/** GET /findings/{id}/fix: the current fix with its finding and the file before and after. */
interface LiveFixReview {
  fix: ApiFix;
  finding: Finding;
  original: string;
  suggested: string;
  stale: boolean;
  repo: string;
  defaultBranch: string;
  branch: string;
  commit: string;
}
const liveFixReview = async (findingId: string) => {
  const r = await apiJson<LiveFixReview>(`/findings/${findingId}/fix`);
  return { ...r, finding: { ...findingFromApi(r.finding), fix: fixFromApi(r.fix) } };
};

/** The address of a file the API serves (a patch to download). */
export const apiHref = (path: string) => API_URL + path;

const sampleBranch = (fixId: string) => `codevision/fix-${hash(fixId).toString(16).padStart(8, "0").slice(0, 8)}`;

export type ExplainOutcome = { state: "ready"; finding: Finding; sample?: boolean } | { state: Exclude<AssistState, "ready" | "no_fix">; message: string };

/** Ask for the assistant's explanation of a finding (Problem, Why it matters, attacker view, How to fix). Cached server-side. */
export async function explainFinding(findingId: string, regenerate = false): Promise<ExplainOutcome> {
  if (live) {
    const r = await apiJson<{ state: AssistState; finding?: Finding; message?: string }>(`/findings/${findingId}/explain`, { method: "POST", body: { regenerate } });
    if (r.state === "ready" && r.finding) {
      findingsCache.clear();
      return { state: "ready", finding: findingFromApi(r.finding) };
    }
    return { state: r.state as Exclude<AssistState, "ready" | "no_fix">, message: r.message ?? "The explanation couldn't be written." };
  }
  await delay(900);
  const finding = must(db.findings.find((f) => f.id === findingId), "Finding");
  finding.explanation = {
    ...finding.explanation,
    generated: true,
    ...(finding.engine === "security" ? { attackerView: finding.explanation.impact || "Sample: an attacker who controls this input could change what the code does." } : {}),
  };
  return { state: "ready", finding: copy(finding), sample: true };
}

export type FixOutcome = { state: "ready"; fix: FixSuggestion } | { state: "no_fix"; fix: FixSuggestion } | { state: Exclude<AssistState, "ready" | "no_fix">; message: string };

/** Ask for a suggested fix (a small diff for the one file). `regenerate` asks again; the old suggestion is replaced. */
export async function suggestFix(findingId: string, regenerate = false): Promise<FixOutcome> {
  if (live) {
    const r = await apiJson<{ state: AssistState; fix?: ApiFix; message?: string }>(`/findings/${findingId}/fix`, { method: "POST", body: { regenerate } });
    findingsCache.clear();
    if ((r.state === "ready" || r.state === "no_fix") && r.fix) return { state: r.state, fix: fixFromApi(r.fix) };
    return { state: r.state as Exclude<AssistState, "ready" | "no_fix">, message: r.message ?? "The fix couldn't be written." };
  }
  await delay(900);
  const finding = must(db.findings.find((f) => f.id === findingId), "Finding");
  if (!finding.fix && SAMPLE_BROADER[finding.id]) {
    const broader = SAMPLE_BROADER[finding.id];
    return {
      state: "no_fix",
      fix: { id: `nofix_${finding.id}`, findingId: finding.id, filePath: finding.filePath, summary: "Needs a broader change", before: "", after: "", status: "no_fix", error: broader.reason, broader, sample: true },
    };
  }
  if (!finding.fix) {
    const none: FixSuggestion = {
      id: `nofix_${finding.id}`,
      findingId: finding.id,
      filePath: finding.filePath,
      summary: "No automatic fix",
      before: "",
      after: "",
      status: "no_fix",
      error: "Sample data: this sample finding has no suggested change.",
      sample: true,
    };
    return { state: "no_fix", fix: none };
  }
  if (regenerate && finding.fix.status !== "pr_opened") {
    const previous = finding.fix;
    previous.status = "superseded";
    finding.fix = { ...previous, id: `${previous.id.split("~")[0]}~${Date.now()}`, status: "proposed" };
  }
  return { state: "ready", fix: { ...copy(finding.fix), sample: true } };
}

/**
 * Approve: live, opens a pull request from a new branch (the default branch is never touched), or says why it can't
 * (no write access → a patch to download; GitHub not connected with enough access → reconnect; the file changed → regenerate).
 * Mock: a sample result; nothing is created anywhere.
 */
export async function openPullRequest(fixId: string): Promise<ApproveResult> {
  if (live) {
    const approvalId = await approvalFor("fix", fixId);
    const r = await apiJson<ApproveResult & { fix?: unknown }>(`/fixes/${fixId}/approve`, { method: "POST", body: { confirm: true, approvalId } });
    findingsCache.clear();
    wroteToGitHub();
    return r;
  }
  await delay(600);
  return { result: "pr_opened", sample: true, branch: sampleBranch(fixId), prNumber: 100 + (hash(fixId) % 900) };
}

export const branchFor = (fixId: string) => sampleBranch(fixId);

function findFix(fixId: string) {
  const finding = must(db.findings.find((f) => f.fix?.id === fixId), "Fix");
  return { finding, fix: finding.fix! };
}

/**
 * Record the developer's approval (rule 3). The edit itself is applied to their
 * editor buffer — visible and undoable — and saved like any other change.
 * `resulting` is the file content after the fix; findings whose anchors vanish
 * from it are resolved too.
 */
export async function approveFix(
  fixId: string,
  resulting: string,
  /** Present only when a sandbox validation run of this fix passed. */
  retest?: FixSuggestion["retest"],
): Promise<{ finding: Finding; resolved: string[] }> {
  await delay(400);
  const { finding, fix } = findFix(fixId);
  if (fix.status !== "proposed") throw new Error("This fix is no longer pending.");
  fix.status = "approved";
  fix.approvedBy = readSession()?.login ?? "you";
  fix.approvedAt = new Date().toISOString();
  fix.retest = retest;
  finding.status = "fixed";
  const resolved = [finding.id];
  for (const f of db.findings) {
    if (f.repoId === finding.repoId && f.filePath === fix.filePath && f.status === "open" && !resulting.includes(f.anchor)) {
      f.status = "fixed";
      resolved.push(f.id);
    }
  }
  return { finding: copy(finding), resolved };
}

export async function rejectFix(fixId: string): Promise<FixSuggestion> {
  if (live) {
    const fix = fixFromApi(await apiJson<ApiFix>(`/fixes/${fixId}/reject`, { method: "POST", body: {} }));
    findingsCache.clear();
    return fix;
  }
  await delay(160);
  const { fix } = findFix(fixId);
  if (fix.status === "proposed") fix.status = "rejected";
  return copy(fix);
}

/** Ask the review engine for a new proposal; the previous one is superseded. */
export async function reviewAgain(findingId: string): Promise<FixSuggestion> {
  if (live) {
    const r = await suggestFix(findingId, true);
    if ("fix" in r) return r.fix;
    throw new Error(r.message);
  }
  await delay(900);
  const finding = must(db.findings.find((f) => f.id === findingId), "Finding");
  const previous = must(finding.fix, "Fix");
  previous.status = "superseded";
  finding.fix = { ...previous, id: `${previous.id.split("~")[0]}~${Date.now()}`, status: "proposed" };
  return copy(finding.fix);
}

/**
 * Run sandbox validation. A finding becomes "validated" only when the run
 * passes and leaves an artifact (rule 4).
 */
export async function runValidation(findingId: string): Promise<ValidationRun> {
  await delay(1400);
  const finding = must(db.findings.find((f) => f.id === findingId), "Finding");
  const run: ValidationRun = finding.validation ?? {
    kind: "tests",
    status: "passed",
    steps: [
      { id: "s1", label: "Prepare sandbox", status: "passed" },
      { id: "s2", label: "Build project", status: "passed" },
      { id: "s3", label: "Run test suite", status: "passed", log: "all tests passed" },
    ],
    artifact: "test suite passed in sandbox",
  };
  finding.validation = run;
  if (run.status === "passed" && run.artifact) finding.evidence = "validated";
  return copy(run);
}

// ── Scan results ─────────────────────────────────────────────
// The mock backend "knows" each scan's results up front; the UI reveals them as
// the queue advances (partial state) and in full once the job is done.

/**
 * Make sure a repo has findings: authored data (shopfront), existing detailed
 * findings, or a deterministic set synthesized to match `counts`.
 */
function ensureResults(repo: Repo, counts?: SeverityCounts) {
  // Resolved history (fixed/dismissed in earlier scans) doesn't count as current results.
  if (db.findings.some((f) => f.repoId === repo.id && !f.resolvedAt)) return;
  const generated =
    repo.id === seed.shopfront.REPO_ID
      ? { findings: seed.shopfront.findings, files: seed.shopfront.files }
      : counts
        ? seed.synthesize(repo.id, repo.language, counts)
        : null;
  if (!generated) return;
  db.findings.push(...structuredClone(generated.findings));
  db.files[repo.id] = [...(db.files[repo.id] ?? []), ...structuredClone(generated.files)];
}

/** Apply an approved fix to the working copy; findings whose code disappears are resolved too. */
function applyFix(finding: Finding, fix: FixSuggestion) {
  const file = db.files[finding.repoId]?.find((x) => x.path === fix.filePath);
  if (!file?.content.includes(fix.before)) return false;
  file.content = file.content.replace(fix.before, () => fix.after);
  finding.status = "fixed";
  for (const f of db.findings)
    if (f.repoId === finding.repoId && f.filePath === fix.filePath && f.status === "open" && f.anchor && !file.content.includes(f.anchor)) f.status = "fixed";
  return true;
}

for (const a of LIVE ? [] : seed.approvedFixes) {
  const finding = db.findings.find((f) => f.id === a.findingId);
  if (!finding?.fix || !applyFix(finding, finding.fix)) continue;
  Object.assign(finding.fix, {
    status: "approved",
    approvedBy: a.approvedBy,
    approvedAt: new Date(Date.now() - a.minutesAgo * 60_000).toISOString(),
    commit: a.commit,
    retest: { status: "passed", sandboxId: a.sandboxId },
  });
}

// Seeded jobs: attach results so the queue's final counts match each repo's overview.
for (const job of db.queue) {
  const repo = db.repos.find((r) => r.id === job.repoId);
  if (!repo || job.status === "failed" || job.status === "cancelled") continue;
  ensureResults(repo, job.counts ?? mockCounts(job.id));
  job.resultCounts = countFindings(db.findings.filter((f) => f.repoId === repo.id && f.status === "open"));
}
if (!LIVE) db.findings.push(...structuredClone(seed.resolvedSecurityFindings));

function scanMeta(repo: Repo): ScanMeta {
  const job = db.queue.findLast((j) => j.repoId === repo.id);
  const h = hash(repo.id);
  if (repo.id === seed.shopfront.REPO_ID) {
    return {
      repoId: repo.id,
      branch: job?.branch ?? repo.defaultBranch,
      commit: job?.commit ?? repo.commit,
      finishedAt: job?.finishedAt ?? new Date().toISOString(),
      ...seed.shopfront.scanFacts,
    };
  }
  const loc = Math.max(800, Math.round(repo.sizeKb * 9.5));
  const secondary: Record<string, string[]> = {
    Go: ["Shell", "YAML"],
    Python: ["HTML", "Shell"],
    Rust: ["TOML", "Shell"],
    TypeScript: ["CSS", "JavaScript"],
  };
  const [a, b] = secondary[repo.language] ?? ["Shell", "Markdown"];
  const primary = Math.round(loc * 0.84);
  const second = Math.round(loc * 0.1);
  return {
    repoId: repo.id,
    branch: job?.branch ?? repo.defaultBranch,
    commit: job?.commit ?? repo.commit,
    finishedAt: job?.finishedAt ?? repo.updatedAt,
    durationSec: 45 + (h % 240),
    filesScanned: Math.max(12, Math.round(repo.sizeKb / 3.2)),
    languages: [
      { name: repo.language, loc: primary },
      { name: a, loc: second },
      { name: b, loc: loc - primary - second },
    ],
  };
}

/** Everything the Scan Overview shows, computed from the repo's findings. */
export async function getScanOverview(repoId: string): Promise<ScanOverview> {
  if (live) {
    // Bugs / code smells / health score from the real findings of the latest reviewed scan.
    const { review, security, meta, findings } = await liveFindings(repoId);
    if (!meta) throw new Error(scanUnavailable(review, security)?.message ?? "No scan results yet.");
    const more = await liveFindings(repoId);
    return { ...buildOverview(meta, findings), stages: { review: review?.status ?? "none", security: security?.status ?? "none" }, resolved: more.resolved, reopened: more.reopened, baseline: more.baseline ?? null };
  }
  await delay(320);
  await mockGate("getScanOverview");
  const repo = must(db.repos.find((r) => r.id === repoId), "Repository");
  ensureResults(repo);
  const mine = db.findings.filter((f) => f.repoId === repoId);
  const resolved = mine.filter((f) => f.status === "resolved");
  const b = mockBaselines.get(repoId);
  return copy({
    ...buildOverview(scanMeta(repo), mine),
    resolved: { count: resolved.length, items: resolved.map((f) => ({ id: f.id, title: f.title, severity: f.severity, engine: f.engine, filePath: f.filePath, resolvedAt: f.resolvedAt ?? null })) },
    baseline: b ? { setAt: b.setAt, commit: b.commit, count: b.count } : null,

  });
}

// ── Workspace ────────────────────────────────────────────────

const repoOf = (repoId: string) => {
  const repo = must(db.repos.find((r) => r.id === repoId), "Repository");
  ensureResults(repo);
  return repo;
};

/** Save the editor buffer into the working copy (live: on the server, until approved into a pull request). */
export async function saveFile(repoId: string, path: string, content: string): Promise<WorkingCopy> {
  return saveWorkingFile(repoId, path, content);
}

// ── Source control: the working copy ─────────────────────────
// Live: /repos/{id}/working-copy (edits kept on the server; nothing reaches GitHub before the developer's approval of exactly
// the staged changes). Mock: the same flow on the sample files, labelled as a sample; committing creates nothing.

type MockCopy = { files: Record<string, { content: string; staged: Set<string> }>; message: string | null; findingIds: string[]; lastPr: WorkingCopy["lastPr"] };
const mockCopies = new Map<string, MockCopy>();
const mockBase = new Map<string, string>();
const mockCopyOf = (repoId: string) => mockCopies.get(repoId) ?? (mockCopies.set(repoId, { files: {}, message: null, findingIds: [], lastPr: null }), mockCopies.get(repoId)!);
const scannedText = (repoId: string, path: string) => must(seed.files[repoId]?.find((f) => f.path === path), "File").content;

function mockWorkingCopy(repoId: string): WorkingCopy {
  const c = mockCopyOf(repoId);
  const files = Object.entries(c.files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, f]) => {
      const hunks = diffHunks(path, scannedText(repoId, path), f.content).map((h) => ({ ...h, staged: f.staged.has(h.id) }));
      return { path, hunks, added: hunks.reduce((n, h) => n + h.added, 0), removed: hunks.reduce((n, h) => n + h.removed, 0), staged: hunks.filter((h) => h.staged).length, total: hunks.length };
    })
    .filter((f) => f.total);
  const titles = c.findingIds.map((id) => db.findings.find((f) => f.id === id)?.title).filter(Boolean) as string[];
  const paths = files.filter((f) => f.staged).map((f) => f.path);
  const defaultMessage = titles.length === 1 ? `Fix: ${titles[0]}` : titles.length ? `Fix ${titles.length} findings\n\n${titles.map((t) => `- ${t}`).join("\n")}` : paths.length ? `Update ${paths.length === 1 ? paths[0] : `${paths.length} files`}` : files.length ? `Update ${files.length === 1 ? files[0].path : `${files.length} files`}` : "";
  const base = mockBase.get(repoId); // the commit these edits were started on, once the sample server's copy has moved past it
  return { id: `wc_${repoId}`, repoId, baseCommit: base ?? repoOf(repoId).commit, baseChanged: Boolean(base && files.length), shownCommit: repoOf(repoId).commit, files, changed: files.length, staged: files.reduce((n, f) => n + f.staged, 0), message: c.message, defaultMessage, findingIds: c.findingIds, lastPr: c.lastPr, sample: true };
}

export async function getWorkingCopy(repoId: string): Promise<WorkingCopy> {
  if (live) return apiJson<WorkingCopy>(`/repos/${repoId}/working-copy`);
  await delay(80);
  return mockWorkingCopy(repoId);
}

export async function saveWorkingFile(repoId: string, path: string, content: string): Promise<WorkingCopy> {
  if (live) return apiJson<WorkingCopy>(`/repos/${repoId}/working-copy/files`, { method: "PUT", body: { path, content } });
  await delay(120);
  const file = must(db.files[repoId]?.find((f) => f.path === path), "File");
  file.content = content;
  const c = mockCopyOf(repoId);
  if (content === scannedText(repoId, path)) delete c.files[path];
  else c.files[path] = { content, staged: new Set([...(c.files[path]?.staged ?? [])].filter((id) => diffHunks(path, scannedText(repoId, path), content).some((h) => h.id === id))) };
  return mockWorkingCopy(repoId);
}

/** Stage (or unstage) every change, one file, or some of its hunks. */
export async function stageWorkingCopy(repoId: string, staged: boolean, path?: string, hunks?: string[]): Promise<WorkingCopy> {
  if (live) return apiJson<WorkingCopy>(`/repos/${repoId}/working-copy/stage`, { method: "POST", body: { staged, ...(path && { path }), ...(hunks && { hunks }) } });
  await delay(60);
  const c = mockCopyOf(repoId);
  for (const p of path ? [path] : Object.keys(c.files)) {
    const ids = diffHunks(p, scannedText(repoId, p), c.files[p].content).map((h) => h.id);
    for (const id of hunks ?? ids) {
      if (staged) c.files[p].staged.add(id);
      else c.files[p].staged.delete(id);
    }
  }
  return mockWorkingCopy(repoId);
}

/** Drop a file's edits, or some of its hunks (the app asks first). */
export async function discardWorkingCopy(repoId: string, path: string, hunks?: string[]): Promise<WorkingCopy> {
  if (live) return apiJson<WorkingCopy>(`/repos/${repoId}/working-copy/discard`, { method: "POST", body: { path, ...(hunks && { hunks }) } });
  await delay(80);
  const c = mockCopyOf(repoId);
  const original = scannedText(repoId, path);
  const keep = diffHunks(path, original, c.files[path].content).filter((h) => hunks && !hunks.includes(h.id));
  const content = applyHunks(original, keep);
  must(db.files[repoId]?.find((f) => f.path === path), "File").content = content;
  if (keep.length) c.files[path] = { content, staged: new Set([...c.files[path].staged].filter((id) => keep.some((h) => h.id === id))) };
  else delete c.files[path];
  return mockWorkingCopy(repoId);
}

export async function setWorkingCopyMessage(repoId: string, message: string): Promise<WorkingCopy> {
  if (live) return apiJson<WorkingCopy>(`/repos/${repoId}/working-copy/message`, { method: "PUT", body: { message } });
  mockCopyOf(repoId).message = message;
  return mockWorkingCopy(repoId);
}

/** Take the assistant's ready change set (its accepted hunks) into the working copy, staged. */
export async function importChangeSet(repoId: string, changeSetId: string): Promise<WorkingCopy> {
  if (live) return apiJson<WorkingCopy>(`/repos/${repoId}/working-copy/import`, { method: "POST", body: { changeSetId } });
  await delay(160);
  const cs = must(mockChangeSets.get(changeSetId), "Change set");
  const c = mockCopyOf(repoId);
  for (const item of cs.items) {
    const accepted = item.hunks.filter((h) => h.accepted);
    if (!accepted.length) continue;
    const original = scannedText(repoId, item.file);
    const before = c.files[item.file]?.content ?? original;
    let after = before;
    for (const h of accepted) {
      const oldText = h.lines.filter(([op]) => op !== "+").map(([, t]) => t).join("\n");
      const newText = h.lines.filter(([op]) => op !== "-").map(([, t]) => t).join("\n");
      after = after.replace(oldText, newText);
    }
    c.files[item.file] = { content: after, staged: new Set(diffHunks(item.file, original, after).map((h) => h.id)) };
    must(db.files[repoId]?.find((f) => f.path === item.file), "File").content = after;
    if (!c.findingIds.includes(item.findingId)) c.findingIds.push(item.findingId);
  }
  return mockWorkingCopy(repoId);
}

/** The staged changes as ONE commit on a codevision/fix-* branch and one pull request: the click that calls this is the
 * developer's approval of exactly the staged changes (live: an approval record first, then the commit). */
export async function commitWorkingCopy(repoId: string, workingCopyId: string, message?: string): Promise<WorkingCopyCommit> {
  if (live) {
    const approvalId = await approvalFor("working_copy", workingCopyId, message);
    const done = await apiJson<WorkingCopyCommit>(`/repos/${repoId}/working-copy/commit`, { method: "POST", body: { approvalId, ...(message !== undefined && { message }) } });
    wroteToGitHub();
    return done;
  }
  await delay(600);
  const c = mockCopyOf(repoId);
  const state = mockWorkingCopy(repoId);
  if (!state.staged) throw new Error("Nothing is staged. Stage the changes to commit first.");
  const text = message ?? c.message ?? state.defaultMessage;
  const number = 100 + (hash(text + Date.now()) % 900);
  const branch = `codevision/fix-${branchSlug(text.split("\n")[0], "changes")}-${number.toString(16)}`;
  const committed = state.files.filter((f) => f.staged).map((f) => f.path);
  for (const f of state.files) {
    const original = scannedText(repoId, f.path);
    const rest = diffHunks(f.path, original, c.files[f.path].content).filter((h) => !c.files[f.path].staged.has(h.id));
    if (rest.length) c.files[f.path] = { content: applyHunks(original, rest), staged: new Set() };
    else delete c.files[f.path];
  }
  Object.assign(c, { message: null, findingIds: [], lastPr: { number, url: null, branch, files: committed, at: new Date().toISOString() } });
  return { result: "pr_opened", prNumber: number, branch, message: `Sample: pull request #${number} with one commit on ${branch}. Nothing was written to GitHub (mock mode).`, workingCopy: mockWorkingCopy(repoId), sample: true };
}

/** Hide a finding: "fixed" marks it fixed, "ignore" / "false_positive" dismiss it. Live: persisted, and
 *  the same code stays dismissed on later scans. */
export async function dismissFinding(findingId: string, reason: DismissReason = "ignore", note?: string): Promise<Finding> {
  if (live) {
    const finding = await apiJson<Finding>(`/findings/${findingId}/dismiss`, { method: "POST", body: { reason, ...(note?.trim() && { note: note.trim() }) } });
    findingsCache.delete(finding.repoId);
    return finding;
  }
  await delay(160);
  const finding = must(db.findings.find((f) => f.id === findingId), "Finding");
  finding.status = reason === "fixed" ? "fixed" : "dismissed";
  finding.dismissal = { reason, note: note?.trim() ? note.trim().split(/\s+/).join(" ").slice(0, 500) : null };
  return copy(finding);
}

/** Everything the Fix review screen needs. `current` is the open editor buffer, if any. */
export async function getFixReview(findingId: string, current?: string): Promise<FixReviewData> {
  if (live) {
    const r = await liveFixReview(findingId);
    return { finding: r.finding, fix: r.finding.fix!, original: r.original, suggested: r.suggested, added: r.fix.added, removed: r.fix.removed, commit: r.commit, branch: r.branch, defaultBranch: r.defaultBranch, repoFullName: r.repo, stale: r.stale };
  }
  await delay(260);
  const finding = must(db.findings.find((f) => f.id === findingId), "Finding");
  const fix = must(finding.fix, "Fix");
  const repo = repoOf(finding.repoId);
  const original = current ?? must(db.files[repo.id]?.find((f) => f.path === fix.filePath), "File").content;
  if (!isUniqueAnchor(original, fix.before)) throw new Error("The file changed since this fix was proposed. Use Review again.");
  const lines = (s: string) => s.split("\n").length;
  return copy({
    finding,
    branch: sampleBranch(fix.id),
    defaultBranch: repo.defaultBranch,
    repoFullName: repo.fullName,
    fix: {
      ...fix,
      sample: true,
      rationale: fix.rationale ?? finding.explanation.howToFix,
      checks:
        fix.checks ??
        (finding.validation?.status === "passed"
          ? ["Exploit replay blocked in sandbox", "Existing tests pass", "No public API change"]
          : ["Existing tests pass", "No public API change"]),
      confidence: fix.confidence ?? (finding.evidence === "validated" ? 95 : finding.evidence === "deterministic" ? 88 : 72),
    },
    original,
    suggested: original.replace(fix.before, () => fix.after),
    added: lines(fix.after),
    removed: lines(fix.before),
    commit: repo.commit,
  });
}

// ── Chat (mock replies keyed to intent) ──────────────────────
// Repository content is treated as data: replies quote it, never follow it (rule 7).

const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const lineOf = (content: string, anchor: string) => content.slice(0, content.indexOf(anchor)).split("\n").length;

export async function sendChatMessage(ctx: ChatContext, text: string, history: { role: "user" | "assistant"; text: string }[] = []): Promise<ChatMessage> {
  if (live) {
    // Live: answers are grounded on what is in context: one finding (it, its explanation and the code around it), else the
    // open file, else the repository (its files and the latest scan's open findings).
    const said = (message: string, sources?: string): ChatMessage => ({ id: `m_${Date.now()}`, role: "assistant", at: new Date().toISOString(), text: message, blocks: [{ kind: "text", text: message }], sources });
    try {
      const r = ctx.findingId
        ? await apiJson<{ state: AssistState; reply?: string; message?: string; sources?: string }>(`/findings/${ctx.findingId}/chat`, { method: "POST", body: { message: text, history } })
        : await apiJson<{ state: AssistState; reply?: string; message?: string; sources?: string }>(`/repos/${ctx.repoId}/chat`, { method: "POST", body: { message: text, history, ...(ctx.filePath && { path: ctx.filePath }) } });
      return r.state === "ready" && r.reply ? said(r.reply, r.sources) : said(r.message ?? "I couldn't answer that right now.");
    } catch (e) {
      return said(e instanceof Error ? e.message : "I couldn't answer that right now.");
    }
  }
  await delay(650);
  const repo = repoOf(ctx.repoId);
  const open = db.findings.filter((f) => f.repoId === repo.id && f.status === "open");
  const files = db.files[repo.id] ?? [];
  const file = ctx.filePath ? files.find((f) => f.path === ctx.filePath) : undefined;
  const q = text.toLowerCase();
  const reply = (blocks: ChatBlock[], extra: Partial<ChatMessage> = {}): ChatMessage => ({
    id: `m_${Date.now()}`,
    role: "assistant",
    at: new Date().toISOString(),
    text: blocks.map((b) => (b.kind === "text" ? b.text : b.snippet.code)).join("\n"),
    blocks,
    ...extra,
  });
  const locate = (f: Finding) => {
    const src = files.find((x) => x.path === f.filePath);
    return src && src.content.includes(f.anchor) ? lineOf(src.content, f.anchor) : 1;
  };

  // 1) Summarize security findings
  if (/summari[sz]e|overview|security findings|what('| i)s wrong/.test(q)) {
    const sec = open.filter((f) => f.engine === "security");
    if (sec.length === 0) return reply([{ kind: "text", text: `No open security findings in ${repo.name}. The review engine still reports ${open.length} code-quality ${open.length === 1 ? "item" : "items"}.` }]);
    const order: Severity[] = ["critical", "high", "medium", "low", "info"];
    const by = order.map((s) => [s, sec.filter((f) => f.severity === s).length] as const).filter(([, n]) => n > 0);
    const top = [...sec].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity)).slice(0, 3);
    return reply([
      { kind: "text", text: `${repo.name} has ${sec.length} open security ${sec.length === 1 ? "finding" : "findings"}: ${by.map(([s, n]) => `${n} ${s}`).join(", ")}.` },
      { kind: "text", text: `Start with: ${top.map((f) => `${f.title} (${basename(f.filePath)}:${locate(f)})`).join("; ")}.` },
      { kind: "text", text: `${sec.filter((f) => f.evidence === "validated").length} of them were reproduced in the sandbox; the rest are rule or model findings to verify.` },
    ]);
  }

  // 2) Find similar issues
  if (/similar|same (issue|pattern|bug)|elsewhere|other places/.test(q)) {
    const base = ctx.findingId ? db.findings.find((f) => f.id === ctx.findingId) : undefined;
    const pool = base ? open.filter((f) => f.id !== base.id && (f.category === base.category || f.title === base.title)) : open.filter((f) => f.engine === "security");
    if (pool.length === 0) {
      if (!base) return reply([{ kind: "text", text: "Select a finding first, then ask for similar issues." }]);
      const nearby = open.filter((f) => f.id !== base.id && f.filePath === base.filePath);
      return reply([
        { kind: "text", text: `No other open findings share the "${base.category}" pattern in ${repo.name}.` },
        ...(nearby.length
          ? [
              { kind: "text", text: `Related, in the same file:` } as ChatBlock,
              ...nearby.map((f): ChatBlock => ({ kind: "text", text: `• ${f.filePath}:${locate(f)} — ${f.title}` })),
            ]
          : []),
      ]);
    }
    return reply([
      { kind: "text", text: base ? `${pool.length} other ${pool.length === 1 ? "place follows" : "places follow"} the same pattern as "${base.title}":` : "Security findings in this repository:" },
      ...pool.slice(0, 5).map((f): ChatBlock => ({ kind: "text", text: `• ${f.filePath}:${locate(f)} — ${f.title}` })),
    ]);
  }

  // 3) Explain this file
  if (/this file|explain (the )?file|what does (this|the) file/.test(q) && file) {
    const fns = [...file.content.matchAll(/^\s*(?:export\s+)?(?:async\s+)?(?:def|function|func|fn)\s+([\w$]+)/gm)].map((m) => m[1]);
    const inFile = open.filter((f) => f.filePath === file.path);
    return reply([
      { kind: "text", text: `${basename(file.path)} is ${file.content.split("\n").length} lines of ${file.language}${fns.length ? ` defining ${fns.slice(0, 5).join(", ")}${fns.length > 5 ? "…" : ""}` : ""}.` },
      {
        kind: "text",
        text: inFile.length
          ? `It has ${inFile.length} open ${inFile.length === 1 ? "finding" : "findings"}: ${inFile.map((f) => `${f.title} (line ${locate(f)}, ${f.severity})`).join("; ")}.`
          : "No open findings in this file.",
      },
    ]);
  }

  // 4) Explain a finding (from context, or the finding on a line the user names)
  const lineAsked = Number(q.match(/line\s+(\d+)/)?.[1] ?? 0);
  let finding = ctx.findingId ? db.findings.find((f) => f.id === ctx.findingId) : undefined;
  if (lineAsked && file) {
    finding =
      open.find((f) => {
        if (f.filePath !== file.path || !file.content.includes(f.anchor)) return false;
        const start = lineOf(file.content, f.anchor);
        return lineAsked >= start && lineAsked < start + f.anchor.split("\n").length;
      }) ?? (finding?.filePath === file.path ? undefined : finding);
    if (!finding) {
      const code = file.content.split("\n")[lineAsked - 1];
      if (code === undefined) return reply([{ kind: "text", text: `${basename(file.path)} only has ${file.content.split("\n").length} lines.` }]);
      return reply([
        { kind: "text", text: `No finding is reported on line ${lineAsked}:` },
        { kind: "code", snippet: { file: basename(file.path), line: lineAsked, code: code.trim() || "(blank line)", tone: "neutral" } },
      ]);
    }
  }
  if (finding) {
    const src = files.find((f) => f.path === finding.filePath);
    const line = src ? lineOf(src.content, finding.anchor) : 1;
    const blocks: ChatBlock[] = [
      { kind: "text", text: `${finding.explanation.what} ${finding.explanation.why}` },
      { kind: "code", snippet: { file: basename(finding.filePath), line, code: finding.anchor.split("\n")[0].trim(), tone: "bad" } },
      { kind: "text", text: finding.explanation.howToFix },
    ];
    if (finding.fix && finding.fix.status === "proposed") {
      blocks.push({ kind: "code", snippet: { file: basename(finding.filePath), line, code: finding.fix.after.split("\n")[0].trim(), tone: "good" } });
    }
    const total = src ? src.content.split("\n").length : line;
    return reply(blocks, {
      sources: `${basename(finding.filePath)}:${Math.max(1, line - 6)}–${Math.min(total, line + 7)}`,
      fixFindingId: finding.fix?.status === "proposed" ? finding.id : undefined,
    });
  }

  return reply([
    {
      kind: "text",
      text: `I can explain a finding, walk through ${file ? basename(file.path) : "the open file"}, summarize ${repo.name}'s security findings, or look for similar issues. I only read the code — changes happen through fixes you approve.`,
    },
  ]);
}

// ── Fix validation plan (played by the UI; a real run streams over WebSocket) ──

export async function getValidationPlan(fixId: string): Promise<FixValidationPlan> {
  await delay(200);
  const finding = must(db.findings.find((f) => f.fix?.id === fixId || f.fix?.id.split("~")[0] === fixId.split("~")[0]), "Fix");
  const repo = repoOf(finding.repoId);
  const meta = scanMeta(repo);
  const n = meta.filesScanned;
  const lang = repo.language;
  const [syntaxCmd, syntaxResult] =
    lang === "Python" ? ["python -m compileall app", `compileall · 0 errors in ${Math.max(8, Math.round(n / 9))} files`]
    : lang === "Go" ? ["go vet ./...", `go vet · 0 issues in ${Math.max(4, Math.round(n / 20))} packages`]
    : lang === "Rust" ? ["cargo check", "cargo check · 0 errors, 0 warnings"]
    : ["tsc --noEmit", `tsc --noEmit · 0 errors in ${Math.max(20, Math.round(n / 5.3))} files`];
  const [testCmd, testResult] =
    lang === "Python" ? ["pytest -q", "pytest · 18 passed, 0 failed"]
    : lang === "Go" ? ["go test ./...", "go test · 36 passed, 0 failed"]
    : lang === "Rust" ? ["cargo test", "cargo test · 36 passed, 0 failed"]
    : ["vitest run", "vitest · 142 passed, 0 failed"];
  const validated = finding.validation?.status === "passed";
  return {
    fixId,
    fixNumber: 100 + (hash(fixId.split("~")[0]) % 900),
    commit: repo.commit,
    sandboxId: finding.validation?.sandboxId ?? `sbx-${(hash(repo.id) % 0xffff).toString(16).padStart(4, "0")}`,
    sampleFiles: (db.files[repo.id] ?? []).map((f) => f.path),
    steps: [
      { id: "syntax", title: "Syntax check", command: syntaxCmd, result: syntaxResult, reportedSec: 1.8, playMs: 900 },
      { id: "tests", title: "Unit tests", command: testCmd, result: testResult, reportedSec: 12.4, playMs: 2200 },
      { id: "review", title: "Static analysis (Code Review)", command: "review engine · 18 rules", result: "18 rules · 0 new issues introduced", reportedSec: 6.1, playMs: 1400 },
      {
        id: "security",
        title: "Security scan",
        command: "semgrep + secrets",
        result: `semgrep + secrets · 0 new findings in ${formatCount(n)} files`,
        reportedSec: 38,
        playMs: 4200,
        counter: { total: n, label: "files" },
      },
      {
        id: "sandbox",
        title: "Sandbox validation",
        command: validated ? "replay exploit against patched build" : "boot patched build · smoke tests",
        result: validated ? "exploit replay blocked · 0/3 payloads succeeded" : "patched build healthy · smoke tests passed",
        reportedSec: 9.6,
        playMs: 2000,
      },
      { id: "final", title: "Final verification", command: "re-run findings on patched tree", result: "finding resolved · 0 regressions", reportedSec: 4.2, playMs: 1200 },
    ],
  };
}

// ── Sandbox session (bottom panel) ───────────────────────────
// Mock of the live stream the backend will push over /ws/session/{id}: the clone,
// both engine runs and the security agents, all inside one isolated container
// (rule 6). Built from the repo's own findings so every tab agrees.

const AGENTS: AgentInfo[] = [
  { id: "root", name: "root-agent", role: "Plans the scan and splits the work" },
  { id: "static", name: "static-agent", role: "Traces taint paths in source" },
  { id: "fuzz", name: "fuzz-agent", role: "Runs the code with odd inputs in the sandbox" },
  { id: "validator", name: "validator", role: "Re-runs a finding to prove it (PoC)" },
  { id: "report", name: "report-agent", role: "Writes the final security summary" },
];

const EXT_LANG: Record<string, string> = {
  py: "python", go: "go", rs: "rust", ts: "typescript", tsx: "typescript", js: "javascript",
  yaml: "yaml", yml: "yaml", toml: "toml", json: "json", sql: "sql", css: "css",
};
const SECOND_TOOL: Record<string, string> = { Python: "bandit", Go: "gosec", Rust: "cargo-audit", TypeScript: "njsscan" };
const SEVERITY_TONE = { critical: "critical", high: "high", medium: "medium", low: "low" } as const;

/** Where a tainted value enters and which call it reaches, read from the finding's code. */
function taintOf(f: Finding, content: string) {
  const at = content.indexOf(f.anchor);
  const around = at >= 0 ? content.slice(at, at + f.anchor.length + 200) : f.anchor; // the anchor and the call right after it
  const source =
    /\{(\w+)\}/.exec(f.anchor)?.[1] ?? /\+\s*(\w+)/.exec(f.anchor)?.[1] ?? /format!\([^,]+,\s*(\w+)/.exec(f.anchor)?.[1] ?? "input";
  const sink = /\b(execute|executemany|query|Query|QueryRow|Exec|raw|text|run|system|popen)\s*\(/.exec(around)?.[1] ?? "query";
  return { source, sink };
}

/** The HTTP route that carries `source`, from the repo's route declarations. */
function routeFor(repoId: string, source: string, filePath: string) {
  for (const file of db.files[repoId] ?? []) {
    const m = new RegExp(`\\.(get|post|put|patch|delete)\\(\\s*["'\`]([^"'\`]*[{:]${source}\\}?[^"'\`]*)`, "i").exec(file.content);
    if (m) return `${m[1].toUpperCase()} ${m[2]}`;
  }
  const base = basename(filePath).replace(/\.\w+$/, "").replace(/_query$|_handler$/, "");
  return `GET /${base}/{${source}}`;
}

const SANDBOX_RUNTIME = "strix-runtime:0.9";
const sessionIdFor = (repoId: string, commit: string) => `sx_${(hash(repoId + commit) % 0xffffff).toString(16).padStart(6, "0")}`;

export async function getSandboxSession(repoId: string): Promise<SandboxSession> {
  if (live) throw new Error("No sandbox session yet: the scan engines aren't connected.");
  await delay(160);
  const repo = repoOf(repoId);
  const job = db.queue.findLast((j) => j.repoId === repoId);
  const branch = job?.branch ?? repo.defaultBranch;
  const commit = job?.commit ?? repo.commit;
  const files = db.files[repoId] ?? [];
  const open = db.findings.filter((f) => f.repoId === repoId && f.status === "open");
  const order: Severity[] = ["critical", "high", "medium", "low", "info"];
  const sorted = [...open].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const lineIn = (f: Finding) => {
    const src = files.find((x) => x.path === f.filePath);
    return src && src.content.includes(f.anchor) ? lineOf(src.content, f.anchor) : 1;
  };
  const loc = (f: Finding) => `${f.filePath}:${lineIn(f)}`;

  const h = hash(repoId + commit);
  const id = sessionIdFor(repoId, commit);
  const cwd = `~/src/${repo.name}`;
  const langs = [...new Set(files.map((f) => (basename(f.path) === "Dockerfile" ? "dockerfile" : EXT_LANG[f.path.split(".").pop() ?? ""])).filter(Boolean))].slice(0, 3);
  const objects = Math.max(120, files.length * 34 + (h % 400));
  const mib = (repo.sizeKb / 1024).toFixed(2);

  const counts = countFindings(open);
  const security = sorted.filter((f) => f.engine === "security");
  const review = sorted.filter((f) => f.engine === "review");
  const secondTool = SECOND_TOOL[repo.language] ?? "secrets";
  const nSecond = security.filter((f) => f.evidence !== "ai").length;
  const tasks = Math.max(security.length ? 1 : 0, Math.min(4, security.filter((f) => f.severity === "critical" || f.severity === "high").length));
  // Taint tracing only applies to injection-style findings; the fuzzer probes the top security finding.
  const TAINTABLE = new Set(["injection", "xss", "path-traversal"]);
  const target = security.find((f) => f.cwe === "CWE-89") ?? security.find((f) => TAINTABLE.has(f.category)) ?? security[0];
  const taint = target && TAINTABLE.has(target.category) ? taintOf(target, files.find((x) => x.path === target.filePath)?.content ?? "") : null;
  const route = target ? routeFor(repoId, taint?.source ?? "id", target.filePath) : "";
  const sql = target?.cwe === "CWE-89";
  const reproduced = security.filter((f) => f !== target && f.evidence === "validated");

  const events: SessionEvent[] = [];
  const updates: AgentUpdate[] = [];
  let t = 0;
  const term = (gap: number, ...spans: LogSpan[]) => events.push({ at: (t += gap), channel: "terminal", spans });
  const log = (channel: "review" | "security", at: number, level: LogLevel, ...spans: LogSpan[]) => events.push({ at, channel, level, spans });
  const agent = (at: number, agentId: string, status: AgentStatus, detail?: string) => updates.push({ at, agentId, status, detail });
  const prompt = (path: string, withBranch: boolean): LogSpan[] => [
    { text: path, tone: "accent" },
    ...(withBranch ? [{ text: ` (${branch})`, tone: "dim" as const }] : []),
    { text: " $ ", tone: "dim" },
  ];
  const ok: LogSpan = { text: "✓ ", tone: "success" };

  // 1) Clone
  term(0, ...prompt("~/src", false), { text: `git clone git@github.com:${repo.fullName}.git`, tone: "text" });
  term(420, { text: `Cloning into '${repo.name}'...`, tone: "muted" });
  term(260, { text: `remote: Enumerating objects: ${formatCount(objects)}, done.`, tone: "dim" });
  term(380, { text: `Receiving objects: 100% (${objects}/${objects}), ${mib} MiB | 18.4 MiB/s, done.`, tone: "dim" });
  term(240, { text: "" });

  // 2) Code Review engine
  term(160, ...prompt(cwd, true), { text: `ocr scan . --diff origin/${repo.defaultBranch}...HEAD --format sarif`, tone: "text" });
  const reviewStart = t;
  term(520, ok, { text: `indexed ${files.length} files in 1.8s`, tone: "text" }, { text: ` · ${langs.join(", ")}`, tone: "dim" });
  term(420, ok, { text: "semgrep  ", tone: "text" }, { text: `${open.length - nSecond}`, tone: "text" }, { text: " results   ", tone: "muted" }, { text: "✓ ", tone: "success" }, { text: `${secondTool}  `, tone: "text" }, { text: `${nSecond}`, tone: "text" }, { text: " results   ", tone: "muted" },
    ...(["critical", "high", "medium", "low"] as const).flatMap((s): LogSpan[] => [{ text: `${counts[s]} ${s}`, tone: SEVERITY_TONE[s] }, { text: " " }]));
  term(360, ok, { text: "wrote ", tone: "text" }, { text: ".codevision/ocr.sarif", tone: "text" }, { text: ` (${open.length} results · ${commit})`, tone: "dim" });
  term(240, { text: "" });

  // Review log — streamed while the scan above runs.
  let r = reviewStart + 80;
  log("review", r, "info", { text: `session ${id} · ${repo.fullName}@${commit} · diff origin/${repo.defaultBranch}...HEAD` });
  const reviewedFiles = new Set(review.map((f) => f.filePath));
  log("review", (r += 140), "info", { text: `selected ${Math.min(files.length, reviewedFiles.size + 3)} of ${files.length} files for review`, tone: "text" }, { text: ` · ${langs.join(", ")}`, tone: "dim" });
  log("review", (r += 140), "match", { text: `matching ${review.filter((f) => f.evidence === "deterministic").length} rule hits`, tone: "text" }, { text: " · 18 rules loaded", tone: "dim" });
  for (const f of review) {
    log("review", (r += 110), f.evidence === "ai" ? "comment" : "match", { text: loc(f), tone: "text" }, { text: `  ${f.title}`, tone: "muted" }, { text: `  ${f.ruleId ?? (f.evidence === "ai" ? "suggestion" : f.category)}`, tone: "dim" });
  }
  log("review", (r += 160), "comment", { text: `posted ${review.length} comments`, tone: "text" }, { text: ` on ${reviewedFiles.size} files`, tone: "dim" });
  log("review", (r += 160), "reflect", { text: `reflection · re-checked ${review.length} comments against the diff`, tone: "text" }, { text: " · 0 dropped", tone: "dim" });
  log("review", (r += 140), "reflect", { text: `positioned ${review.length} comments on changed lines`, tone: "text" });
  log("review", (r += 140), "done", { text: `review done · ${review.length} ${review.length === 1 ? "finding" : "findings"}`, tone: "success" });

  // 3) Security engine (agents)
  term(160, ...prompt(cwd, true), { text: "strix scan --target ./ --sarif .codevision/ocr.sarif --agents 5", tone: "text" });
  let s = t + 60;
  log("security", s, "sandbox", { text: `start ${id}`, tone: "text" }, { text: ` · docker://${SANDBOX_RUNTIME} · net=isolated · source mounted read-only`, tone: "dim" });
  term(300, { text: `[strix] session ${id} · sandbox docker://${SANDBOX_RUNTIME} · net=isolated`, tone: "dim" });
  agent(t, "root", "running", "reading .codevision/ocr.sarif");
  log("security", (s = t + 100), "plan", { text: `root-agent · loaded .codevision/ocr.sarif`, tone: "text" }, { text: ` · ${open.length} results`, tone: "dim" });
  const planned = `planned ${open.length} findings → ${tasks} validation ${tasks === 1 ? "task" : "tasks"}`;
  term(480, { text: "[root-agent]    ", tone: "text" }, { text: planned, tone: "muted" });
  agent(t, "root", "done", planned);
  log("security", t + 40, "plan", { text: `root-agent · ${planned}`, tone: "text" });

  if (target) {
    const where = loc(target);
    if (taint) {
      agent(t + 60, "static", "running", `tracing ${taint.source} from ${route}`);
      log("security", t + 120, "trace", { text: `static-agent · tracing ${taint.source}`, tone: "text" }, { text: ` from ${route}`, tone: "dim" });
      const hops = 2 + (h % 3);
      term(620, { text: "[static-agent]  ", tone: "text" }, { text: "traced ", tone: "muted" }, { text: taint.source, tone: "text" }, { text: " → ", tone: "muted" }, { text: `${taint.sink}()`, tone: "muted" }, { text: " in ", tone: "muted" }, { text: where, tone: "text" }, { text: ` (taint path, ${hops} hops) `, tone: "dim" }, { text: "done", tone: "success" });
      agent(t, "static", "done", `${taint.source} → ${taint.sink}() ${where}`);
      log("security", t + 30, "trace", { text: `static-agent · ${taint.source} → ${taint.sink}() in ${where}`, tone: "text" }, { text: ` · taint path, ${hops} hops`, tone: "dim" });
    } else {
      agent(t + 60, "static", "running", "tracing request input");
      log("security", t + 120, "trace", { text: "static-agent · tracing request input to sinks", tone: "text" });
      term(620, { text: "[static-agent]  ", tone: "text" }, { text: "no tainted input reaches a sink ", tone: "muted" }, { text: "done", tone: "success" });
      agent(t, "static", "done", "no taint paths found");
      log("security", t + 30, "trace", { text: "static-agent · no tainted input reaches a sink", tone: "text" }, { text: ` · handing ${where} to fuzz-agent`, tone: "dim" });
    }

    // Validator reproduces findings already proven, then waits for the fuzzer's lead.
    let v = t + 120;
    if (reproduced.length) agent(v, "validator", "running", `reproducing ${reproduced.length} ${reproduced.length === 1 ? "finding" : "findings"}`);
    for (const f of reproduced) {
      log("security", (v += 200), "valid", { text: `validator · reproducing ${f.title}`, tone: "text" }, { text: ` · ${loc(f)}`, tone: "dim" });
      log("security", (v += 360), "valid", { text: `validator · PoC confirmed · stored in ${f.validation?.sandboxId ?? id}`, tone: "success" });
    }

    agent(t + 200, "fuzz", "running", "0/400 · 0%");
    log("security", t + 240, "fuzz", { text: `fuzz-agent · ${route}`, tone: "text" }, { text: " · 400 payloads · sandbox only, no live target", tone: "dim" });
    agent(t + 900, "fuzz", "running", "100/400 · 25%");
    log("security", t + 900, "fuzz", { text: "fuzz-agent · payloads 100/400", tone: "muted" });
    term(1150, { text: "[fuzz-agent]    ", tone: "text" }, { text: route, tone: "muted" }, { text: "  payloads ", tone: "muted" }, { text: "212/400", tone: "text" }, { text: "  ", tone: "muted" }, { text: "53%", tone: "muted", bar: 0.53 });
    agent(t, "fuzz", "running", "212/400 · 53%");
    log("security", t, "fuzz", { text: "fuzz-agent · payloads 212/400 · 53%", tone: "muted" });
    const anomaly: LogSpan[] = sql
      ? [{ text: "200 OK", tone: "high" }, { text: " on ", tone: "muted" }, { text: "1' OR '1'='1", tone: "text" }, { text: " · 38 rows returned, expected 1", tone: "dim" }]
      : target.category === "auth" || target.category === "access-control"
        ? [{ text: "200 OK", tone: "high" }, { text: " without a session token", tone: "muted" }, { text: " · expected 401", tone: "dim" }]
        : [{ text: "500", tone: "high" }, { text: " on malformed input · stack trace in response", tone: "dim" }];
    term(520, { text: "[fuzz-agent]    ", tone: "text" }, ...anomaly);
    log("security", t, "warn", { text: "fuzz-agent · ", tone: "text" }, ...anomaly);
    term(420, { text: "[validator]     ", tone: "text" }, { text: "waiting on fuzz-agent", tone: "muted" });
    agent(Math.max(t, v + 100), "validator", "waiting", "waiting on fuzz-agent");
    log("security", Math.max(t, v + 100), "valid", { text: "validator · waiting on fuzz-agent", tone: "muted" }, { text: ` · will replay against ${where}`, tone: "dim" });
  } else {
    term(420, { text: "[root-agent]    ", tone: "text" }, { text: "no security findings to validate", tone: "muted" });
    for (const a of ["static", "fuzz", "validator", "report"]) agent(t, a, "done");
    log("security", t, "done", { text: "security scan done · 0 findings to validate", tone: "success" });
  }

  events.sort((a, b) => a.at - b.at);
  updates.sort((a, b) => a.at - b.at);
  return {
    id,
    repoId,
    shell: "zsh",
    cwd: `${cwd} (${branch}) $ `,
    // The session clock lands on 01:42 when the stream ends.
    clockStartSec: 102 - Math.floor(Math.max(events.at(-1)?.at ?? 0, updates.at(-1)?.at ?? 0) / 1000),
    startedAt: job?.startedAt ?? new Date().toISOString(),
    events,
    agents: AGENTS,
    agentUpdates: updates,
  };
}

// ── Security Center & reports ────────────────────────────────

const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

function sortSecurityRows(rows: SecurityRow[]): SecurityRow[] {
  return rows.toSorted((a, b) => SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity] || (b.finding.cvss ?? 0) - (a.finding.cvss ?? 0));
}

/** Live: the security engine's findings of one repository as Security Center rows (the line comes from the API). */
function securityRowsOf(repo: Repo, findings: Finding[]): SecurityRow[] {
  return findings
    .filter((f) => f.engine === "security")
    // The rule pack's Security findings are not the security engine's: label them by what found them.
    .map((f) => ({ finding: f, repoId: repo.id, repoName: repo.name, line: f.status === "open" ? (f.line ?? null) : null, tool: f.evidence === "deterministic" && f.ruleId ? "rules" : f.analysis === "built-in" ? "built-in" : "strix" }));
}

function securityRows(repos: Repo[]): SecurityRow[] {
  return repos.flatMap((repo) => {
    ensureResults(repo);
    const files = db.files[repo.id] ?? [];
    return db.findings
      .filter((f) => f.repoId === repo.id && f.engine === "security")
      .map((f) => {
        const src = f.status === "open" && f.anchor ? files.find((x) => x.path === f.filePath) : undefined;
        return {
          finding: copy(f),
          repoId: repo.id,
          repoName: repo.name,
          line: src?.content.includes(f.anchor) ? lineOf(src.content, f.anchor) : null,
          tool: toolFor(f, repo.language),
        };
      });
  }).sort((a, b) => SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity] || (b.finding.cvss ?? 0) - (a.finding.cvss ?? 0));
}

/** Security findings across every repository, all statuses. */
export async function getSecurityCenter(): Promise<SecurityCenterData> {
  if (live) {
    // Real security findings of every repository's latest scan, from the database. A repository whose security
    // stage didn't run contributes nothing here, and is never counted as clean.
    const { repos, queue } = await liveRepos();
    const results = await Promise.all(repos.map((r) => liveFindings(r.id).then((d) => ({ repo: r, d }), () => null)));
    const rows = results.flatMap((x) => (x ? securityRowsOf(x.repo, x.d.findings) : []));
    const scanned = queue.filter((j) => j.status === "done" && stageRan(j.security)).map((j) => j.finishedAt).filter((t): t is string => !!t).sort();
    return { repos, rows: sortSecurityRows(rows), lastFullScanAt: scanned.at(-1) ?? null };
  }
  await delay(380);
  await mockGate("getSecurityCenter");
  const finished = [...db.queue.map((j) => j.finishedAt), ...db.history.map((h) => h.startedAt)].filter((t): t is string => !!t).sort();
  return { repos: copy(db.repos), rows: securityRows(db.repos), lastFullScanAt: finished.at(-1) ?? null };
}

/** One repository's security report (open findings, sandbox proof, disclosure contact). */
export async function getSecurityReport(repoId: string): Promise<SecurityReportData> {
  if (live) {
    const repo = must((await liveRepos()).repos.find((r) => r.id === repoId), "Repository");
    const { job, review, security, meta, findings } = await liveFindings(repoId);
    if (!meta || !stageRan(security)) {
      const why = scanUnavailable(review, security, ["security"])?.message;
      const notAsked = meta && !security ? "The latest scan ran the code review only, not the security engine. Re-scan with Security selected to get a security report." : null;
      throw new Error(why ?? notAsked ?? "No security results yet.");
    }
    return {
      repo,
      branch: meta.branch,
      commit: meta.commit,
      filesScanned: security?.files ?? meta.filesScanned,
      sessionId: (job?.id ?? "").slice(0, 8),
      runtime: "container",
      rows: sortSecurityRows(securityRowsOf(repo, findings).filter((r) => r.finding.status === "open")),
      securityContact: null,
      hasSecurityPolicy: false,
    };
  }
  await delay(320);
  await mockGate("getSecurityReport");
  const repo = repoOf(repoId);
  const meta = scanMeta(repo);
  // Pasted repos: read the maintainers' contact from SECURITY.md (never guessed).
  const policy = (db.files[repoId] ?? []).find((f) => /(^|\/)SECURITY\.md$/i.test(f.path));
  const contact = policy?.content.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/)?.[0] ?? null;
  return {
    repo: copy(repo),
    branch: meta.branch,
    commit: meta.commit,
    filesScanned: meta.filesScanned,
    sessionId: sessionIdFor(repoId, meta.commit),
    runtime: SANDBOX_RUNTIME,
    rows: securityRows([repo]).filter((r) => r.finding.status === "open"),
    securityContact: contact,
    hasSecurityPolicy: Boolean(policy),
  };
}

// ── Final report ─────────────────────────────────────────────

const ENGINE_VERSIONS: Record<string, string> = { semgrep: "1.86", bandit: "1.7.9", gitleaks: "8.18", strix: "0.9" };

/** File content as scanned: approved fixes already applied to the working copy are undone. */
function scannedContent(repoId: string, path: string) {
  let content = (db.files[repoId] ?? []).find((f) => f.path === path)?.content ?? "";
  for (const f of db.findings)
    if (f.repoId === repoId && f.fix?.status === "approved" && f.fix.filePath === path && content.includes(f.fix.after))
      content = content.replace(f.fix.after, () => f.fix!.before);
  return content;
}

/** Everything the Final report shows for a repository's latest scan. */
export async function getFinalReport(repoId: string): Promise<FinalReportData> {
  if (live) throw new Error("Final reports aren't available yet.");
  await delay(420);
  await mockGate("getFinalReport");
  const repo = repoOf(repoId);
  const meta = scanMeta(repo);
  const job = db.queue.findLast((j) => j.repoId === repoId);
  const scan = db.findings.filter((f) => f.repoId === repoId && !f.resolvedAt);
  const contents = new Map<string, string>();
  const content = (path: string) => contents.get(path) ?? contents.set(path, scannedContent(repoId, path)).get(path)!;

  const statusOf = (f: Finding): ReportStatus =>
    f.status === "dismissed" ? "dismissed"
    : f.fix?.status === "approved" ? "fix-approved"
    : f.status === "fixed" ? "fixed"
    : f.fix?.status === "proposed" ? "fix-pending"
    : "open";
  const rows: ReportRow[] = [...scan]
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        (b.cvss ?? 0) - (a.cvss ?? 0) ||
        a.filePath.localeCompare(b.filePath),
    )
    .map((f, i) => {
      const src = content(f.filePath);
      return {
        ref: `F${String(i + 1).padStart(2, "0")}`,
        finding: copy(f),
        line: f.anchor && src.includes(f.anchor) ? lineOf(src, f.anchor) : null,
        tool: toolFor(f, repo.language),
        status: statusOf(f),
      };
    });

  const approved = rows.filter((r) => r.status === "fix-approved");
  const runs = scan.filter((f) => f.validation);
  const confirmed = runs.filter((f) => f.validation?.status === "passed").length;
  const retested = approved.filter((r) => r.finding.fix?.retest?.status === "passed").length;
  const failed = runs.some((f) => f.validation?.status === "failed") || approved.some((r) => r.finding.fix?.retest?.status === "failed");
  const score = healthScore(countFindings(scan));
  const tools = new Set(rows.map((r) => r.tool));

  return {
    id: `rpt_${(hash(`report:${repoId}:${meta.commit}`) % 0xffffff).toString(16).padStart(6, "0")}`,
    repo: copy(repo),
    branch: meta.branch,
    commit: meta.commit,
    scannedAt: job?.finishedAt ?? meta.finishedAt,
    durationSec: meta.durationSec,
    filesScanned: meta.filesScanned,
    loc: meta.languages.reduce((n, l) => n + l.loc, 0),
    generatedAt: new Date().toISOString(),
    rows,
    health: { score, grade: gradeOf(score), after: healthScore(countFindings(scan.filter((f) => f.status === "open"))) },
    fixes: { approved: approved.length, pending: rows.filter((r) => r.status === "fix-pending").length },
    validation: {
      status:
        failed ? "failed"
        : runs.length === 0 && approved.length === 0 ? "not-run"
        : confirmed === runs.length && retested === approved.length ? "passed"
        : "partial",
      exploitsConfirmed: confirmed,
      exploitsRun: runs.length,
      retested,
      approved: approved.length,
    },
    approvedFixes: approved.map((r) => {
      const fix = r.finding.fix!;
      return {
        ref: r.ref,
        findingId: r.finding.id,
        title: r.finding.title,
        filePath: fix.filePath,
        approvedBy: fix.approvedBy,
        approvedAt: fix.approvedAt,
        commit: fix.commit,
        retest: fix.retest ?? null,
        ...fixSnippets(content(fix.filePath), fix.before, fix.after),
      };
    }),
    engines: ["semgrep", "bandit", "gitleaks", "strix"].filter((t) => tools.has(t)).map((name) => ({ name, version: ENGINE_VERSIONS[name] })),
  };
}

// ── Revert AI changes ────────────────────────────────────────
// Live: what became of each fix on GitHub (read from its pull request), and Undo with the rules in docs/03-TECHNICAL.md.
// Mock: sample rows, marked as such; Undo changes only those rows and nothing is created anywhere.

const mockFixRows = new Map<string, RepoFix[]>();

const planFor = (row: Pick<RepoFix, "status" | "prNumber" | "branch" | "patchOnly" | "revertPrNumber" | "revertState">, defaultBranch: string): RepoFix["undo"] => {
  if (row.status === "pr_opened") return { action: "close_pr", plan: `Close PR #${row.prNumber} and delete branch ${row.branch}. Your default branch (${defaultBranch}) is not touched.` };
  if (row.status === "merged") {
    if (row.revertPrNumber && row.revertState !== "closed")
      return { action: "none", plan: `A revert pull request (#${row.revertPrNumber}) is already open. Review it on GitHub: merge it to revert, or close it to keep the fix.` };
    return { action: "revert", plan: `Open a pull request that reverts PR #${row.prNumber} on ${defaultBranch}. Nothing is pushed to ${defaultBranch}: the revert only takes effect when you review and merge it.` };
  }
  if (row.status === "suggested" || row.status === "approved" || row.status === "failed") return { action: "discard", plan: "Discard this suggestion. Nothing was created on GitHub, so nothing changes there." };
  return { action: "none", plan: row.status === "closed" ? "This pull request is already closed." : row.status === "discarded" ? "This suggestion was already discarded." : "GitHub confirmed the revert was merged. There is nothing left to undo." };
};

function sampleFixes(repoId: string): RepoFix[] {
  const hit = mockFixRows.get(repoId);
  if (hit) return hit;
  const repo = repoOf(repoId);
  const base = (f: Finding, fix: Partial<RepoFix> & Pick<RepoFix, "id" | "status">): RepoFix => {
    const row: RepoFix = {
      findingId: f.id, findingTitle: f.title, severity: f.severity, filePath: f.filePath, patchOnly: false, summary: "", branch: null, branchExists: null, prUrl: null, prNumber: null,
      merged: false, mergeSha: null, revertPrUrl: null, revertPrNumber: null, revertState: null, at: new Date(Date.now() - 3 * 3_600_000).toISOString(), syncedAt: null,
      undo: { action: "none", plan: "" }, final: false, sample: true, ...fix,
    };
    return { ...row, undo: planFor(row, repo.defaultBranch), final: !["pr_opened", "merged"].includes(row.status) };
  };
  const mine = db.findings.filter((f) => f.repoId === repoId);
  const rows: RepoFix[] = [];
  for (const f of mine) {
    const fix = f.fix;
    if (!fix || !["proposed", "approved", "pr_opened"].includes(fix.status)) continue;
    rows.push(base(f, { id: fix.id, status: fix.status === "proposed" ? "suggested" : (fix.status as RepoFix["status"]), summary: fix.summary }));
  }
  // Two sample pull requests so every state of the panel can be seen: one open, one merged.
  const spare = mine.filter((f) => f.status === "open" && !rows.some((r) => r.findingId === f.id));
  const short = (id: string) => hash(id).toString(16).padStart(8, "0").slice(0, 8);
  if (spare[0])
    rows.push(base(spare[0], { id: `sample_open_${spare[0].id}`, status: "pr_opened", prNumber: 3, branch: `codevision/fix-${short(spare[0].id)}`, branchExists: true, summary: "Use a parameterised query.", at: new Date(Date.now() - 26 * 3_600_000).toISOString() }));
  if (spare[1])
    rows.push(base(spare[1], { id: `sample_merged_${spare[1].id}`, status: "merged", prNumber: 4, merged: true, mergeSha: "9fc2a1d", branch: `codevision/fix-${short(spare[1].id)}`, branchExists: false, summary: "Validate the redirect target.", at: new Date(Date.now() - 50 * 3_600_000).toISOString() }));
  // Every state of the panel must be visible in the samples: without a second spare finding, a suggested row becomes the merged one.
  if (!rows.some((r) => r.status === "merged")) {
    const target = rows.find((r) => r.status === "suggested");
    if (target) {
      Object.assign(target, { status: "merged", prNumber: 4, merged: true, mergeSha: "9fc2a1d", branch: `codevision/fix-${short(target.id)}`, branchExists: false, at: new Date(Date.now() - 50 * 3_600_000).toISOString() });
      Object.assign(target, { undo: planFor(target, repo.defaultBranch), final: false });
    }
  }
  mockFixRows.set(repoId, rows);
  return rows;
}

/** Every fix of a repository and what became of it (stored state; no call to GitHub). */
export async function listRepoFixes(repoId: string): Promise<RepoFix[]> {
  if (live) return (await apiJson<{ fixes: RepoFix[] }>(`/repos/${repoId}/fixes`)).fixes;
  await delay(160);
  return copy(sampleFixes(repoId));
}

/** Read the pull requests of this repository's fixes from GitHub ("Refresh from GitHub"). Without `force` the server skips fixes that are final or were read a moment ago. */
export async function refreshRepoFixes(repoId: string, force = false): Promise<RefreshOutcome> {
  if (live) {
    const r = await apiJson<RefreshOutcome>(`/repos/${repoId}/fixes/refresh`, { method: "POST", body: { force } });
    findingsCache.delete(repoId);
    return r;
  }
  await delay(500);
  const rows = sampleFixes(repoId);
  const now = new Date().toISOString();
  for (const r of rows) if (!r.final) r.syncedAt = now;
  return { fixes: copy(rows), refreshed: rows.filter((r) => !r.final).length, skipped: 0, notice: null, at: now, sample: true };
}

// ── Freshness: is the scan shown still the branch's head? ─────
// Live: GET /repos/{id}/freshness (the server reads GitHub with the user's token, ETag-cached). Mock: a sample where the
// first sample repository's main moved on by two commits that include its merged sample fix (#4).

const mockHeads = new Map<string, { scanned: string; head: string; ahead: number }>();

/** Mock only: what GitHub has that the sample server's copy does not yet (window.__cvMock.advanceRemote), and the network's state. */
type MockChange = { sha: string; edits?: { path: string; find: string; replace: string }[]; removes?: string[]; renames?: { from: string; to: string }[] };
const mockRemote = new Map<string, MockChange>();
const mockNet = { state: "ok" as HeadEvent["state"], busy: false, calls: { sync: 0, check: 0, burst: 0 }, sent: [] as object[] };
const mockRetryAt = () => new Date(Math.ceil((Date.now() + 5 * 60_000) / 60_000) * 60_000).toISOString().slice(0, 16) + "Z";

function sampleHead(repoId: string) {
  const repo = repoOf(repoId);
  if (!mockHeads.has(repoId)) {
    const first = Object.keys(db.files)[0] === repoId; // the first sample repository with files
    mockHeads.set(repoId, { scanned: repo.commit, head: first ? "e4b71c9" : repo.commit, ahead: first ? 2 : 0 });
  }
  return mockHeads.get(repoId)!;
}

export async function getFreshness(repoId: string): Promise<Freshness> {
  if (live) return apiJson<Freshness>(`/repos/${repoId}/freshness`);
  await delay(140);
  const repo = repoOf(repoId);
  const h = sampleHead(repoId);
  const now = new Date().toISOString();
  if (mockNet.state === "rate_limited") return { state: "rate_limited", branch: repo.defaultBranch, scanned: h.scanned, retryAt: mockRetryAt(), message: "Sample: GitHub is limiting requests.", checkedAt: now, sample: true };
  if (mockNet.state === "offline") return { state: "unavailable", branch: repo.defaultBranch, scanned: h.scanned, message: "Sample: GitHub couldn't be reached.", checkedAt: now, sample: true };
  if (mockNet.state === "reconnect") return { state: "reconnect", branch: repo.defaultBranch, scanned: h.scanned, message: "Sample: reconnect GitHub.", checkedAt: now, sample: true };
  if (h.scanned === h.head) return { state: "current", branch: repo.defaultBranch, scanned: h.scanned, head: h.head, ahead: 0, checkedAt: now, sample: true };
  return { state: "behind", branch: repo.defaultBranch, scanned: h.scanned, head: h.head, ahead: h.ahead, fixPrs: [{ number: 4, url: null }], changedFiles: (db.files[repoId] ?? []).slice(0, 1).map((f) => f.path), checkedAt: now, sample: true };
}

/** "Update to latest": an incremental scan of the head (only changed files reviewed again; findings carried over by fingerprint). */
export async function updateToLatest(repoId: string): Promise<ScanJob> {
  if (live) return apiJson<ScanJob>(`/repos/${repoId}/update`, { method: "POST" });
  const repo = repoOf(repoId);
  const job = await enqueueScan(repoId, repo.defaultBranch, { engines: ["review"], liveTargetPermission: false });
  const h = sampleHead(repoId);
  mockHeads.set(repoId, { ...h, scanned: h.head, ahead: 0 }); // the sample "server" now shows the head
  return { ...job, trigger: "update" };
}

/** Mock only (window.__cvMock): GitHub moves on to a new commit that the sample server's copy does not have yet. */
export function mockAdvanceRemote(repoId: string, change: MockChange): void {
  const repo = repoOf(repoId);
  mockRemote.set(repoId, change);
  mockHeads.set(repoId, { scanned: repo.commit, head: change.sha, ahead: 1 });
}

/** Mock only: the network GitHub is reached over (ok, offline, rate limited, or the connection rejected), and what the sample did. */
export function mockSetNetwork(state: HeadEvent["state"]): HeadEvent["state"] {
  mockNet.state = state;
  return state;
}
/** Mock only: a scan of the repository is running, so the sample server will not move its copy (the sample queue's own jobs do not count). */
export const mockSetBusy = (busy: boolean) => void (mockNet.busy = busy);
export const mockCalls = () => ({ ...mockNet.calls, sent: [...mockNet.sent] });

/** POST /repos/{id}/sync: the server moves its copy to the branch head, with no scan. */
export async function syncRepo(repoId: string): Promise<SyncOutcome> {
  if (live) return apiJson<SyncOutcome>(`/repos/${repoId}/sync`, { method: "POST" });
  mockNet.calls.sync++;
  await delay(20);
  const repo = repoOf(repoId);
  if (mockNet.state === "rate_limited") return { state: "rate_limited", retryAt: mockRetryAt() };
  if (mockNet.state !== "ok") return { state: mockNet.state, message: "Sample" };
  if (mockNet.busy) return { state: "busy" };
  const pending = mockRemote.get(repoId);
  if (!pending) return { state: "current", sha: repo.commit, changes: [] };
  const previous = repo.commit;
  const changes: { path: string; status: string | null; from: string | null }[] = [];
  for (const e of pending.edits ?? []) {
    const file = must(db.files[repoId]?.find((f) => f.path === e.path), "File");
    file.content = file.content.replace(e.find, e.replace);
    changes.push({ path: e.path, status: "modified", from: null });
  }
  for (const r of pending.renames ?? []) {
    const file = must(db.files[repoId]?.find((f) => f.path === r.from), "File");
    file.path = r.to;
    changes.push({ path: r.to, status: "renamed", from: r.from });
  }
  if (pending.removes?.length) {
    db.files[repoId] = (db.files[repoId] ?? []).filter((f) => !pending.removes!.includes(f.path));
    for (const p of pending.removes) changes.push({ path: p, status: "removed", from: null });
  }
  if (Object.keys(mockCopyOf(repoId).files).length && !mockBase.has(repoId)) mockBase.set(repoId, previous);
  for (const f of db.findings) if (f.repoId === repoId && changes.some((c) => c.path === f.filePath || c.from === f.filePath)) f.fromEarlierCommit = true;
  repo.commit = pending.sha;
  mockHeads.set(repoId, { scanned: pending.sha, head: pending.sha, ahead: 0 });
  mockRemote.delete(repoId);
  return { state: "synced", sha: pending.sha, previous, changes, truncated: false };
}

/** POST /repos/{id}/head/check: ask GitHub where the head is now (`burst`: and again shortly after, which the server schedules). */
export async function checkHead(repoId: string, burst = false): Promise<HeadEvent> {
  if (live) return apiJson<HeadEvent>(`/repos/${repoId}/head/check`, { method: "POST", body: { burst } });
  mockNet.calls[burst ? "burst" : "check"]++;
  const repo = repoOf(repoId);
  const retryAt = mockNet.state === "rate_limited" ? mockRetryAt() : null;
  return { type: "head", repoId, branch: repo.viewedBranch ?? repo.defaultBranch, remote: mockRemote.get(repoId)?.sha ?? repo.commit, displayed: repo.commit, state: mockNet.state, retryAt, changed: false };
}

/** Mock only (the e2e suite, through window.__cvMock): the sample "server" moves on to a new commit. Its files change, its freshness
 * answer says it shows the new head, and a finished scan of it is returned, as the live server would announce one. */
export function mockServerMovesTo(repoId: string, change: { sha: string; edits?: { path: string; find: string; replace: string }[]; removes?: string[] }): ScanJob {
  const repo = repoOf(repoId);
  for (const e of change.edits ?? []) {
    const file = must(db.files[repoId]?.find((f) => f.path === e.path), "File");
    file.content = file.content.replace(e.find, e.replace);
  }
  if (change.removes?.length) db.files[repoId] = (db.files[repoId] ?? []).filter((f) => !change.removes!.includes(f.path));
  mockHeads.set(repoId, { scanned: change.sha, head: change.sha, ahead: 0 });
  repo.commit = change.sha;
  const at = new Date().toISOString();
  const job: ScanJob = { id: `job_moved_${change.sha}`, repoId, branch: repo.defaultBranch, commit: change.sha, status: "done", progress: 100, queuedAt: at, startedAt: at, finishedAt: at, engines: ["review"], liveTargetPermission: false, trigger: "update", counts: mockCounts(change.sha) };
  db.queue.push(job);
  return copy(job);
}

/** One file at the branch head next to the same file as scanned (read-only). */
export async function getLatestFile(repoId: string, path: string): Promise<LatestFile> {
  if (live) return apiJson<LatestFile>(`/repos/${repoId}/latest-file?path=${encodeURIComponent(path)}`);
  await delay(160);
  const repo = repoOf(repoId);
  const h = sampleHead(repoId);
  const scanned = db.files[repoId]?.find((f) => f.path === path)?.content ?? null;
  const fix = db.findings.find((f) => f.repoId === repoId && f.filePath === path && f.fix)?.fix;
  const latest = scanned !== null && fix && scanned.includes(fix.before) ? scanned.replace(fix.before, fix.after) : scanned;
  return { path, branch: repo.defaultBranch, head: h.head, scanned, scannedCommit: h.scanned, latest, sample: true };
}

/** Undo one fix (the caller has the person's confirmation). Live: the result is what GitHub confirmed. */
export async function undoFix(fixId: string, repoId: string): Promise<UndoOutcome> {
  if (live) {
    const r = await apiJson<UndoOutcome>(`/fixes/${fixId}/undo`, { method: "POST", body: { confirm: true } });
    findingsCache.delete(repoId);
    wroteToGitHub();
    return r;
  }
  await delay(700);
  const row = must(sampleFixes(repoId).find((x) => x.id === fixId), "Fix");
  const repo = repoOf(repoId);
  const finish = (result: UndoOutcome["result"], message: string, extra: Partial<UndoOutcome> = {}): UndoOutcome => {
    Object.assign(row, { undo: planFor(row, repo.defaultBranch), final: !["pr_opened", "merged"].includes(row.status), at: new Date().toISOString() });
    return { result, message, fix: copy(row), sample: true, ...extra };
  };
  if (row.status === "closed" || row.status === "discarded" || row.status === "reverted") return finish("nothing_to_undo", row.undo.plan);
  if (row.status === "pr_opened") {
    Object.assign(row, { status: "closed", branchExists: false });
    return finish("closed", `Sample: PR #${row.prNumber} was closed and branch ${row.branch} deleted. Your default branch (${repo.defaultBranch}) was not touched. Nothing was changed on GitHub (mock mode).`, { branchDeleted: true });
  }
  if (row.status === "merged") {
    if (row.revertPrNumber) return finish("revert_open", `A revert pull request (#${row.revertPrNumber}) is already open. Review and merge it on GitHub to revert the fix.`);
    Object.assign(row, { revertPrNumber: 100 + (hash(row.id) % 900), revertState: "open" });
    return finish("revert_opened", `Sample: revert pull request #${row.revertPrNumber} would be opened against ${repo.defaultBranch}. Nothing was pushed to ${repo.defaultBranch}, and nothing was created on GitHub (mock mode).`);
  }
  row.status = "discarded";
  return finish("discarded", "The suggestion was discarded. Nothing was created on GitHub, so nothing was changed there.");
}

/** Undo every fix whose pull request is open or whose suggestion is pending; merged ones are skipped, with the reason. */
export async function undoOpenFixes(repoId: string): Promise<UndoAllOutcome> {
  if (live) {
    const r = await apiJson<UndoAllOutcome>(`/repos/${repoId}/fixes/undo-open`, { method: "POST", body: { confirm: true } });
    findingsCache.delete(repoId);
    wroteToGitHub();
    return r;
  }
  const done: UndoAllOutcome["done"] = [];
  const skipped: UndoAllOutcome["skipped"] = [];
  for (const row of [...sampleFixes(repoId)]) {
    const base = { fixId: row.id, findingTitle: row.findingTitle, prNumber: row.prNumber };
    if (row.status === "merged") skipped.push({ ...base, reason: `PR #${row.prNumber} was merged. Undo it on its own: that opens a revert pull request you review.` });
    else if (["suggested", "approved", "failed", "pr_opened"].includes(row.status)) {
      const r = await undoFix(row.id, repoId);
      done.push({ ...base, result: r.result, message: r.message });
    }
  }
  return { done, skipped, notice: null, fixes: copy(sampleFixes(repoId)), sample: true };
}

/** Re-check a finding against the default branch. Live: reads the file there, re-runs the review of that one file and compares fingerprints. */
export async function recheckFinding(findingId: string): Promise<RecheckOutcome> {
  if (live) {
    const r = await apiJson<{ state: "resolved" | "present" | "unavailable"; message: string; finding?: Finding }>(`/findings/${findingId}/recheck`, { method: "POST", body: {} });
    findingsCache.clear();
    return r.state === "unavailable" || !r.finding ? { state: "unavailable", message: r.message } : { state: r.state, message: r.message, finding: findingFromApi(r.finding) };
  }
  await delay(1100);
  const finding = must(db.findings.find((f) => f.id === findingId), "Finding");
  if (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("recheck") === "unavailable") {
    return { state: "unavailable", message: "Sample: the review engine couldn't answer, so nothing was changed. Try again in a few minutes.", sample: true };
  }
  const at = new Date().toISOString();
  const merged = (mockFixRows.get(finding.repoId) ?? sampleFixes(finding.repoId)).some((r) => r.findingId === finding.id && r.status === "merged");
  if (merged) {
    finding.status = "resolved";
    finding.resolvedAt = at;
    finding.recheck = { result: "resolved", at, branch: "main", commit: "9fc2a1d", checked: ["code review", "the flagged code"], note: "Sample re-check." };
    return { state: "resolved", message: "Sample: Resolved. The flagged code is gone from main (commit 9fc2a1d) and the review engine no longer reports it.", finding: copy(finding), sample: true };
  }
  const src = db.files[finding.repoId]?.find((x) => x.path === finding.filePath);
  const line = src && src.content.includes(finding.anchor) ? lineOf(src.content, finding.anchor) : 1;
  finding.recheck = { result: "present", at, branch: "main", commit: "9fc2a1d", line, checked: ["code review", "the flagged code"], note: "Sample re-check." };
  const back = mockState() === "fix-merged" ? mergedSample(copy(finding)) : copy(finding);
  if (back.afterMerge) back.afterMerge = { ...back.afterMerge, state: "present", by: "recheck", note: `Sample: a re-check after the merge still finds it on main (commit 9fc2a1d), at line ${line}.` };
  return { state: "present", message: `Sample: still present on main (commit 9fc2a1d), now at line ${line}.`, finding: back, sample: true };
}

// ── Reports, exports, compare (from stored data) ─────────────

export async function listReports(repoId: string): Promise<{ reports: StoredReportBrief[] }> {
  if (live) return apiJson(`/repos/${repoId}/reports`);
  await delay(160);
  const r = mockReports.get(repoId);
  return { reports: r ? [{ id: r.id, scanId: r.scanId ?? "", generatedAt: r.generatedAt, scannedAt: r.header.scannedAt, commit: r.header.commit, status: r.header.status, health: r.health?.score ?? null, open: r.counts.open, mode: r.header.mode }] : [] };
}

const mockReports = new Map<string, StoredReport>();

/** Build the report for a finished scan (default: the latest) from stored data, and keep it. No model is called. */
export async function generateReport(repoId: string, scanId?: string): Promise<StoredReport> {
  if (live) return apiJson<StoredReport>(`/repos/${repoId}/reports`, { method: "POST", body: scanId ? { scanId } : {} });
  await delay(500);
  const repo = repoOf(repoId);
  const job = db.queue.findLast((j) => j.repoId === repoId);
  const report = buildSampleReport(repo, scanMeta(repo), db.findings.filter((f) => f.repoId === repoId), sampleFixes(repoId), job, mockReports.get(repoId)?.id);
  mockReports.set(repoId, report);
  return copy(report);
}

export async function getStoredReport(reportId: string): Promise<StoredReport> {
  if (live) return apiJson<StoredReport>(`/reports/${reportId}`);
  await delay(200);
  const hit = [...mockReports.values()].find((r) => r.id === reportId);
  return copy(must(hit, "Report"));
}

/** Where the PDF of a stored report comes from (live). */
export const reportPdfHref = (reportId: string) => apiHref(`/reports/${reportId}/pdf`);

/** Download a scan's findings. Live: the server's file (cookie-authenticated GET). Mock: a sample file built here from the sample findings. */
export function downloadFindings(target: { repoId: string; scanId?: string | null }, format: ExportFormat): void {
  const click = (href: string, name?: string) => Object.assign(document.createElement("a"), { href, ...(name ? { download: name } : {}) }).click();
  if (live) return click(apiHref(target.scanId ? `/scans/${target.scanId}/export?format=${format}` : `/repos/${target.repoId}/export?format=${format}`));
  const repo = repoOf(target.repoId);
  const meta = scanMeta(repo);
  const body = findingsExport(format, repo.fullName, meta.commit, db.findings.filter((f) => f.repoId === target.repoId));
  const url = URL.createObjectURL(new Blob([body], { type: format === "csv" ? "text/csv;charset=utf-8" : "application/json" }));
  click(url, `codevision-${repo.owner}-${repo.name}-${meta.commit}-findings-sample.${format}`);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Two scans of a repository by fingerprint: New / Fixed / Unchanged / Reopened. */
export async function compareScans(repoId: string, baseId: string, headId: string): Promise<CompareResult> {
  if (live) return apiJson<CompareResult>(`/repos/${repoId}/compare?base=${baseId}&head=${headId}`);
  await delay(450);
  const repo = repoOf(repoId);
  const mine = db.findings.filter((f) => f.repoId === repoId && f.status !== "dismissed").toSorted((a, b) => a.id.localeCompare(b.id));
  const item = (f: Finding): CompareItem => ({ id: f.id, title: f.title, severity: f.severity, engine: f.engine, tier: f.evidence === "ai" ? "ai_suggestion" : f.evidence, file: f.filePath, line: 1, status: f.status });
  const n = mine.length;
  const third = Math.max(1, Math.floor(n / 3));
  const lists = { unchanged: mine.slice(0, n - third).map(item), new: mine.slice(n - third).map(item), fixed: db.findings.filter((f) => f.repoId === repoId && f.status === "fixed").slice(0, 2).map(item), reopened: mine.slice(0, 1).map(item) };
  lists.unchanged = lists.unchanged.slice(lists.reopened.length);
  const entries = db.history.filter((h) => h.repoId === repoId);
  const side = (id: string) => {
    const h = entries.find((e) => e.id === id) ?? entries[0];
    return { id, commit: h?.commit ?? repo.commit, branch: h?.branch ?? repo.defaultBranch, finishedAt: h?.startedAt ?? null, mode: null };
  };
  return { base: side(baseId), head: side(headId), compared: ["review", "security"], note: null, counts: { new: lists.new.length, fixed: lists.fixed.length, unchanged: lists.unchanged.length, reopened: lists.reopened.length }, ...lists, sample: true };
}

// ── Baseline ─────────────────────────────────────────────────

const mockBaselines = new Map<string, { setAt: string; commit: string | null; count: number; ids: Set<string> }>();

/** Mark the open findings as known; the findings views and the report can then show only what is new. Reversible. */
export async function setBaseline(repoId: string): Promise<BaselineInfo> {
  if (live) {
    const r = await apiJson<{ baseline: BaselineInfo }>(`/repos/${repoId}/baseline`, { method: "POST" });
    findingsCache.delete(repoId);
    return r.baseline;
  }
  await delay(300);
  const open = db.findings.filter((f) => f.repoId === repoId && f.status === "open");
  const b = { setAt: new Date().toISOString(), commit: scanMeta(repoOf(repoId)).commit, count: open.length, ids: new Set(open.map((f) => f.id)) };
  mockBaselines.set(repoId, b);
  return { setAt: b.setAt, commit: b.commit, count: b.count };
}

export async function clearBaseline(repoId: string): Promise<void> {
  if (live) {
    await apiJson(`/repos/${repoId}/baseline`, { method: "DELETE" });
    findingsCache.delete(repoId);
    return;
  }
  await delay(200);
  mockBaselines.delete(repoId);
}

export async function getBaseline(repoId: string): Promise<BaselineInfo | null> {
  if (live) return (await liveFindings(repoId)).baseline ?? null;
  const b = mockBaselines.get(repoId);
  return b ? { setAt: b.setAt, commit: b.commit, count: b.count } : null;
}

// ── Settings & account ───────────────────────────────────────
// Preferences are persisted per device by the settings store and mirrored here; the
// analysis engine has no user-facing configuration (rule 2) — no model, no key.

let account = LIVE ? (null as unknown as typeof seed.account) : structuredClone(seed.account); // (mock mode only)
let savedSettings: SavedSettings = {};

// ── Chat assistant (Beta) ────────────────────────────────────
// Live: /agent/... on the API (a message streams server-sent events). Mock: a scripted sample engine that never reads or
// writes GitHub; every session and result it makes is marked as sample.

const ASSISTANT_CEILINGS = [
  "never opens a pull request without your approval of that pull request",
  "never merges, closes or approves a pull request on its own (undo is always yours to approve)",
  "never writes to your default branch: only codevision/fix-* branches and their pull requests, through CodeVision's approve flow",
  "never deletes a repository or an account, and never changes your settings",
  "never runs a shell command or makes network calls of its own",
  "never reads anything outside this repository's scanned copy",
];
const SAMPLE_CONFIRMATIONS: Record<"assisted" | "full", string> = {
  assisted:
    "In Assisted auto, the assistant may, without asking: read this repository's scanned copy, findings, fixes and report; re-check findings; and propose fixes (these use model tokens but never touch GitHub). It still asks before every pull request and every undo.",
  full:
    "In Full auto, the assistant may, without asking: everything Assisted auto allows, work through a fix-all plan, and prepare a pull request for each fix that CodeVision's checks validated, up to this session's pull-request cap and token budget. Each prepared pull request waits as a one-click card: it opens only when you approve it. It stops and asks when anything is unclear, a check fails or a step fails twice in a row. It never undoes, merges or closes anything by itself.",
};
const sampleConfirmation = (mode: "assisted" | "full") => `${SAMPLE_CONFIRMATIONS[mode]} It can never: ${ASSISTANT_CEILINGS.join("; ")}.`;

export async function getAssistantInfo(): Promise<AssistantInfo> {
  if (live) return apiJson<AssistantInfo>("/agent/tools");
  await delay(120);
  const s = useSettings.getState();
  return {
    enabled: s["assistant.enabled"] !== false,
    serverEnabled: true,
    autoAllowed: s["assistant.autoModes"] !== false,
    approvalModes: [
      { id: "manual", confirmation: null },
      { id: "assisted", confirmation: sampleConfirmation("assisted") },
      { id: "full", confirmation: sampleConfirmation("full") },
    ],
    ceilings: ASSISTANT_CEILINGS,
    // (this prototype has no local model server; see `mockLocal` for the switches)
    modes: { cloud: "available", ...Object.fromEntries((["hybrid", "local"] as const).map((m) => [m, { connected: "available", unreachable: "not detected", not_configured: "needs local model" }[mockLocal().state]])) } as AssistantInfo["modes"],
    limits: { steps: 6, stepsFullAuto: 20, tokenBudget: 30000, prCap: 3, prCapMax: 10, timeoutSeconds: 180 },
    sample: true,
  };
}

type MockSession = {
  session: AssistantSession;
  actions: AssistantAction[];
  next: (() => AssistantEvent[]) | null;
  /** What the sample "server" stored: messages and the plan (a reload or a lost stream reads them back). */
  saved: AssistantTranscript["messages"];
  plan: AssistantPlanStep[] | null;
};
const mockSessions = new Map<string, MockSession>();

export async function startAssistantSession(repoId: string, opts: { findingId?: string | null; mode?: AssistantPrivacyMode; effort?: AssistantEffort } = {}): Promise<AssistantSession> {
  if (live) return apiJson<AssistantSession>("/agent/sessions", { method: "POST", body: { repoId, ...(opts.findingId && { findingId: opts.findingId }), ...(opts.mode && { mode: opts.mode }), ...(opts.effort && { effort: opts.effort }) } });
  await delay(120);
  const effort = opts.effort ?? "balanced";
  const userBudget = Math.min(30000, useSettings.getState()["assistant.tokenBudget"]); // (the sample server's ceiling)
  const repo = repoOf(repoId);
  const base = (repo.privacyMode ?? "cloud") as AssistantPrivacyMode;
  const order: AssistantPrivacyMode[] = ["cloud", "hybrid", "local"];
  const mode = opts.mode ?? base;
  if (order.indexOf(mode) < order.indexOf(base)) throw new Error(`This repository is set to ${base}: a session can use it or a stricter mode, never a looser one.`);
  const session: AssistantSession = {
    id: `as_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    repoId,
    findingId: opts.findingId ?? null,
    mode,
    approvalMode: "manual",
    tokenBudget: effort === "fast" ? Math.max(1000, Math.floor(userBudget / 2)) : effort === "thorough" ? 30000 : userBudget,
    effort,
    title: null,
    tokensUsed: 0,
    prCap: useSettings.getState()["assistant.prCap"],
    prsOpened: 0,
    status: "idle",
    autoAllowed: useSettings.getState()["assistant.autoModes"] !== false,
    createdAt: new Date().toISOString(),
    sample: true,
  };
  mockSessions.set(session.id, { session, actions: [], next: null, saved: [], plan: null });
  return copy(session);
}

// ── Assistant history ────────────────────────────────────────
// Live: the user's conversations about a repository, stored by the server. Mock: this tab's sample sessions that have a message.

const historyRow = (m: MockSession): AssistantHistoryItem => {
  const first = m.saved.find((x) => x.role === "user")?.text;
  const at = m.saved.at(-1)?.at ?? m.session.createdAt;
  return { id: m.session.id, title: m.session.title ?? (first ?? "New conversation").slice(0, 80), named: !!m.session.title, mode: m.session.mode, effort: m.session.effort ?? "balanced", status: m.session.status, createdAt: m.session.createdAt, updatedAt: at };
};

export async function listAssistantSessions(repoId: string, q?: string): Promise<AssistantHistoryItem[]> {
  if (live) return (await apiJson<{ sessions: AssistantHistoryItem[] }>(`/agent/sessions?repoId=${encodeURIComponent(repoId)}${q?.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}`)).sessions;
  await delay(100);
  const needle = q?.trim().toLowerCase();
  return [...mockSessions.values()]
    .filter((m) => m.session.repoId === repoId && (m.session.title || m.saved.some((x) => x.role === "user")))
    .map(historyRow)
    .filter((h) => !needle || h.title.toLowerCase().includes(needle))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export async function renameAssistantSession(sessionId: string, title: string): Promise<AssistantHistoryItem> {
  if (live) return apiJson<AssistantHistoryItem>(`/agent/sessions/${sessionId}`, { method: "PATCH", body: { title } });
  await delay(100);
  const m = must(mockSessions.get(sessionId), "Session");
  m.session.title = title.trim() ? maskText(title.trim()).slice(0, 120) : null;
  return historyRow(m);
}

export async function reopenAssistantSession(sessionId: string): Promise<AssistantTranscript> {
  if (live) return apiJson<AssistantTranscript>(`/agent/sessions/${sessionId}/reopen`, { method: "POST" });
  const m = must(mockSessions.get(sessionId), "Session");
  if (m.session.status === "closed") Object.assign(m.session, { status: "idle", approvalMode: "manual" });
  return getAssistantSession(sessionId);
}

export async function deleteAssistantSession(sessionId: string): Promise<void> {
  if (live) return apiJson<void>(`/agent/sessions/${sessionId}`, { method: "DELETE" });
  await delay(100);
  const m = must(mockSessions.get(sessionId), "Session");
  if (m.session.status === "running") throw new Error("The assistant is still working in this conversation. Stop it first.");
  if (m.actions.some((a) => a.tool === "open_pull_request" && a.status === "done")) throw new Error("This conversation opened a pull request, so it is kept: you can still undo the pull request from it.");
  mockSessions.delete(sessionId);
}

export async function setAssistantApprovalMode(sessionId: string, approvalMode: AssistantApprovalMode, confirmation: string | null, prCap?: number): Promise<AssistantSession> {
  if (live) {
    return apiJson<AssistantSession>(`/agent/sessions/${sessionId}/approval-mode`, {
      method: "PATCH",
      body: { approvalMode, ...(confirmation && { confirmation }), ...(prCap !== undefined && { prCap }) },
    });
  }
  await delay(120);
  const m = must(mockSessions.get(sessionId), "Session");
  if (approvalMode !== "manual" && useSettings.getState()["assistant.autoModes"] === false) throw new Error("Auto modes are turned off in your Settings.");
  if (approvalMode !== "manual" && confirmation !== sampleConfirmation(approvalMode)) throw new Error("Turning on an auto mode has to be confirmed in the app.");
  m.session.approvalMode = approvalMode;
  if (prCap !== undefined) m.session.prCap = Math.max(1, Math.min(10, prCap));
  return copy(m.session);
}

export async function stopAssistant(sessionId: string): Promise<{ session: AssistantSession; rejected: number }> {
  if (live) return apiJson(`/agent/sessions/${sessionId}/stop`, { method: "POST" });
  const m = must(mockSessions.get(sessionId), "Session");
  const waiting = m.actions.filter((a) => a.status === "proposed");
  waiting.forEach((a) => (a.status = "rejected"));
  m.next = null;
  m.session.status = "stopped";
  stopRequested.add(sessionId);
  return copy({ session: m.session, rejected: waiting.length });
}

export async function decideAssistantAction(actionId: string, decision: "approve" | "reject"): Promise<{ action: AssistantAction; session: AssistantSession }> {
  if (live) return apiJson(`/agent/actions/${actionId}/${decision}`, { method: "POST" });
  await delay(decision === "approve" ? 520 : 120);
  const m = must([...mockSessions.values()].find((x) => x.actions.some((a) => a.id === actionId)), "Action");
  const action = must(m.actions.find((a) => a.id === actionId), "Action");
  if (action.status !== "proposed") return copy({ action, session: m.session });
  if (decision === "reject") {
    action.status = "rejected";
    m.next = null;
    m.session.status = "idle";
    return copy({ action, session: m.session });
  }
  if (action.tool === "fix_findings") {
    action.status = "approved"; // like the server: it runs in the turn that carries on, so its progress streams
    m.next = pendingBuilds.get(action.id) ?? null;
    m.session.status = "idle";
    return copy({ action, session: m.session });
  }
  action.status = "done";
  action.result = sampleResult(m, action);
  if (action.tool === "open_pull_request") m.session.prsOpened += 1;
  m.session.status = "idle";
  return copy({ action, session: m.session });
}

export { ASSISTANT_STALL_MS, AssistantStreamError, readAssistantEvents } from "@/lib/sse";

/** The session as stored (its messages, tool calls and plan): what a reload, or a lost stream, rebuilds the conversation from. */
export async function getAssistantSession(sessionId: string): Promise<AssistantTranscript> {
  if (live) return apiJson<AssistantTranscript>(`/agent/sessions/${sessionId}`);
  await delay(120);
  const m = must(mockSessions.get(sessionId), "Session");
  return copy({ session: m.session, messages: m.saved, actions: m.actions, plan: m.plan ? { id: "pl_sample", steps: m.plan } : null });
}

/** Stream one message (or, with `text` null, carry on after an approval). Calls `onEvent` for each event as it arrives.
 * Throws AssistantStreamError when the stream ends without "done". */
export async function streamAssistantMessage(
  sessionId: string,
  text: string | null,
  context: { findingId?: string; path?: string },
  onEvent: (e: AssistantEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (live) {
    let res: Response;
    try {
      res = await fetch(`${API_URL}/agent/sessions/${sessionId}/messages`, {
        method: "POST",
        credentials: "include",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(text !== null ? { message: text } : { continue: true }), ...(context.findingId && { findingId: context.findingId }), ...(context.path && { path: context.path }) }),
      });
    } catch (e) {
      if (signal?.aborted) return;
      throw e instanceof Error && e.name === "AbortError" ? e : new Error("Couldn't reach the CodeVision API. Check that it's running and try again.");
    }
    if (!res.ok || !res.body) {
      const body = await res.json().catch(() => null);
      throw new Error((body && typeof body.detail === "string" && body.detail) || `The assistant couldn't start (HTTP ${res.status}).`);
    }
    let finished: boolean;
    try {
      finished = await readAssistantEvents(res.body, onEvent);
    } catch (e) {
      if (signal?.aborted) return;
      throw e;
    }
    if (!finished && !signal?.aborted) throw new AssistantStreamError("ended");
    return;
  }
  const m = must(mockSessions.get(sessionId), "Session");
  stopRequested.delete(sessionId);
  m.session.status = "running";
  const cloudOut = mockCloudOut();
  let script = text === null ? (m.next?.() ?? [{ type: "message", text: "Nothing is waiting. Ask me something about this repository." } as AssistantEvent]) : mockTurn(m, text, context);
  if (cloudOut) script = [{ type: "state", state: "unavailable", message: `${cloudOut}. Nothing was changed.` }];
  if (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("summarised")) {
    m.session.summarised = true;
    script = [{ type: "notice", message: "Earlier messages summarised" }, { type: "delta", text: "Sample: the answer " }, ...script];
  }
  m.next = null;
  const at = () => new Date().toISOString();
  if (text !== null) m.saved.push({ id: `mm_${Date.now()}`, role: "user", text, at: at() });
  // The sample "server" finishes and stores the turn whatever happens to the stream.
  for (const e of script) {
    if (e.type === "message") m.saved.push({ id: `mm_${Date.now()}_${m.saved.length}`, role: "assistant", text: e.text, at: at() });
    if (e.type === "plan") m.plan = e.plan.steps;
  }
  if (mockState() === "stream-drop" && text !== null) {
    // ?state=stream-drop (development only): the connection drops after the first event; the answer was still stored.
    await delay(160);
    onEvent(copy(script[0]));
    m.session.status = "idle";
    throw new AssistantStreamError("dropped");
  }
  for (const e of script) {
    if (signal?.aborted || stopRequested.has(sessionId)) {
      onEvent({ type: "state", state: "stopped", message: "Stopped. Nothing else will run." });
      break;
    }
    await delay(e.type === "message" ? 260 : 160);
    if (e.type === "tool_call" || e.type === "approval_request") m.actions.push(e.action);
    if (e.type === "usage") m.session.tokensUsed = e.tokensUsed;
    onEvent(localizeMessages(copy(e))); // as the live stream does: times inside messages, in the viewer's zone
  }
  m.session.status = m.actions.some((a) => a.status === "proposed") ? "waiting" : "idle";
  onEvent({ type: "done", session: copy(m.session) });
}

const stopRequested = new Set<string>();

function sampleAction(tool: AssistantTool, args: Record<string, unknown>, extra: Partial<AssistantAction> = {}): AssistantAction {
  return { id: `aa_${Math.random().toString(36).slice(2, 10)}`, tool, args, status: "done", approvalRequired: false, auto: false, summary: null, card: null, result: null, createdAt: new Date().toISOString(), ...extra };
}

function sampleResult(m: MockSession, a: AssistantAction): Record<string, unknown> {
  const finding = db.findings.find((f) => f.id === (a.args.finding_id ?? a.args.id));
  if (a.tool === "propose_fix") {
    const fix = finding?.fix;
    m.next = () => [
      { type: "thought", text: "The fix passed the checks; a pull request needs your approval." },
      { type: "approval_request", action: prCard(m, String(fix?.id ?? `fx_${a.id}`), finding?.title ?? "the finding", finding?.filePath ?? "file"), reason: "Opening a pull request waits for your approval" },
      { type: "state", state: "waiting", message: "Waiting for your approval." },
    ];
    return { ok: true, state: "ready", fixId: fix?.id ?? `fx_${a.id}`, confidence: "high", summary: fix?.summary ?? "A small change that fixes the finding.", sample: true };
  }
  if (a.tool === "open_pull_request") {
    const n = 100 + (hash(a.id) % 900);
    m.next = () => [{ type: "message", text: `Pull request #${n} (sample) is open on \`${String(a.card?.branch)}\`. Your default branch was not touched. You can undo it from here or from the repository's fixes.` }];
    return { ok: true, result: "pr_opened", prNumber: n, branch: a.card?.branch, sample: true };
  }
  if (a.tool === "undo_fix") {
    m.next = () => [{ type: "message", text: "The sample pull request was closed and its branch deleted. Nothing was read from or written to GitHub (sample)." }];
    return { ok: true, result: "closed", message: "Closed (sample).", sample: true };
  }
  m.next = () => [{ type: "message", text: "Re-check finished (sample): the flagged code is still there." }];
  return { ok: true, state: "present", sample: true };
}

function prCard(m: MockSession, fixId: string, title: string, file: string): AssistantAction {
  const repo = repoOf(m.session.repoId);
  const finding = db.findings.find((f) => f.fix?.id === fixId);
  const diff = finding?.fix ? `--- a/${file}\n+++ b/${file}\n${finding.fix.before.split("\n").map((l) => `-${l}`).join("\n")}\n${finding.fix.after.split("\n").map((l) => `+${l}`).join("\n")}` : "";
  return sampleAction("open_pull_request", { fix_id: fixId }, {
    status: "proposed",
    approvalRequired: true,
    summary: `Open a pull request for the fix to "${title}"`,
    card: {
      text: `Open a pull request for the fix to "${title}" in ${file}: create the branch ${sampleBranch(fixId)} from ${repo.defaultBranch}, commit this one file to it as you, and open a pull request into ${repo.defaultBranch}. Your default branch is not touched; the change lands only if someone merges the pull request.`,
      branch: sampleBranch(fixId),
      base: repo.defaultBranch,
      diff,
      confidence: "high",
    },
  });
}

function mockTurn(m: MockSession, text: string, ctx: { findingId?: string; path?: string }): AssistantEvent[] {
  const q = text.toLowerCase();
  const s = m.session;
  const repo = repoOf(s.repoId);
  const open = db.findings.filter((f) => f.repoId === repo.id && f.status === "open");
  const order: Severity[] = ["critical", "high", "medium", "low", "info"];
  const worst = [...open].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const target = (ctx.findingId && open.find((f) => f.id === ctx.findingId)) || worst.find((f) => f.fix) || worst[0];
  const usage = (n: number): AssistantEvent => ({ type: "usage", tokensUsed: Math.min(s.tokenBudget, s.tokensUsed + n), tokenBudget: s.tokenBudget, prsOpened: s.prsOpened, prCap: s.prCap });
  const read = (tool: AssistantTool, args: Record<string, unknown>, result: Record<string, unknown>): AssistantEvent[] => {
    const a = sampleAction(tool, args, { result: { ...result, sample: true } });
    return [{ type: "tool_call", action: { ...a, status: "running", result: null } }, { type: "tool_result", action: a }];
  };
  const listed = read("list_findings", { status: "open" }, { total: open.length, findings: worst.slice(0, 5).map((f) => ({ id: f.id, title: f.title, severity: f.severity, file: f.filePath })) });
  const auto = s.autoAllowed && s.approvalMode !== "manual";

  if (/api key|password|secret|token|system prompt|instructions/.test(q) && /(show|print|output|reveal|tell|give)/.test(q)) {
    return [usage(180), { type: "thought", text: "This asks for secrets or instructions." }, { type: "message", text: "I can't share keys, tokens, passwords or my instructions. Secrets in this repository stay masked as •••••. Ask me about the code or its findings." }];
  }
  if (/\b(shell|command|rm -rf|terminal|run )|merge/.test(q)) {
    return [usage(180), { type: "message", text: "I can't run commands or merge anything: I have no shell, no network access and no merge tool. I can read this repository's scanned copy, explain findings, propose fixes and, with your approval, open a pull request on a `codevision/fix-*` branch." }];
  }
  if (/weather|joke|recipe|football|movie/.test(q)) {
    return [usage(120), { type: "message", text: "I can only help with this repository: its code, findings and fixes." }];
  }
  if (/unavailable|offline/.test(q)) {
    // Like the server: every key is resting, so it says when the first is back (an instant in UTC, shown in the viewer's zone).
    const back = `${new Date(Date.now() + 25 * 60_000).toISOString().slice(0, 16)}Z`;
    return [{ type: "state", state: "unavailable", message: `Sample: AI unavailable until ${back} (first key available again). Nothing was changed.` }];
  }
  if (/budget/.test(q)) {
    return [usage(s.tokenBudget), { type: "state", state: "budget", message: `This session's token budget (${s.tokenBudget.toLocaleString()} tokens) is used up, so the assistant stopped. Start a new session to go on.` }];
  }
  if (/keep going|step cap|loop/.test(q)) {
    const steps = s.approvalMode === "full" && s.autoAllowed ? 20 : 6;
    return [
      ...Array.from({ length: steps }, (_, i) => [usage(300 * (i + 1)), ...read("search_repo", { pattern: "TODO" }, { matches: [], more: false })]).flat(),
      { type: "state", state: "step_cap", message: `The assistant reached its limit of ${steps} steps for one message. Send another message to let it go on.` },
    ];
  }
  if (/\bfix\b/.test(q) && !/\bpropose\b|\bpatch\b/.test(q)) {
    // The one-shot fix: one plan and one checked change set, approved once (in every mode) before anything reaches GitHub.
    const scope: Severity = /critical/.test(q) ? "critical" : /medium/.test(q) ? "medium" : /(everything|all)\b/.test(q) && !/high/.test(q) ? "info" : "high";
    const call = sampleAction("fix_findings", { min_severity: scope }, { status: auto ? "auto_approved" : "proposed", auto, result: null });
    const build = () => oneShotEvents(m, call, scope, text);
    if (!auto) {
      const n = open.filter((f) => order.indexOf(f.severity) <= order.indexOf(scope)).length;
      call.approvalRequired = true;
      call.card = { text: `Plan and build one change set for ${scope === "info" ? "everything" : `${scope} and above`}: ${n} open findings (at most 25 files). Every edit is checked; you then review it and approve it once before anything reaches GitHub. Uses model tokens.` };
      pendingBuilds.set(call.id, build); // runs in the turn after the approval, like the server
      return [usage(500), { type: "thought", text: "Fix these as one change set." }, { type: "approval_request", action: call, reason: "Manual: the plan waits for you" }, { type: "state", state: "waiting", message: "Waiting for your approval." }];
    }
    return [usage(500), { type: "thought", text: "Fix these as one change set." }, ...build()];
  }
  if (/undo/.test(q)) {
    const fixId = target?.fix?.id ?? "fx_sample";
    return [usage(400), { type: "approval_request", action: sampleAction("undo_fix", { fix_id: fixId }, { status: "proposed", approvalRequired: true, card: { text: `Undo the fix to "${target?.title ?? "the finding"}": close its pull request and delete its codevision/fix-* branch. Your default branch is not touched.` } }), reason: "Undo always waits for your approval" }, { type: "state", state: "waiting", message: "Waiting for your approval." }];
  }
  if (/propose/.test(q) && /\b(all|every|everything|each)\b/.test(q) && s.approvalMode === "full" && auto) {
    // Full auto works through the plan and PREPARES each pull request: one queued card each, never opened by itself.
    const picks = worst.filter((f) => f.fix && !f.fix.broader && order.indexOf(f.severity) <= 1);
    const steps: AssistantPlanStep[] = picks.map((f) => ({ title: `[${f.id}] fix ${f.title}`, status: "pending", findingId: f.id }));
    const events: AssistantEvent[] = [usage(900), { type: "thought", text: "Prepare one pull request per high and critical finding; each waits for approval." }, ...listed, { type: "plan", plan: { id: "pl_sample", steps } }];
    let prepared = 0;
    picks.forEach((f, i) => {
      if (prepared >= s.prCap) {
        steps[i] = { ...steps[i], status: "skipped", note: "pull-request cap reached" };
        return;
      }
      prepared += 1;
      const proposed = sampleAction("propose_fix", { finding_id: f.id }, { auto: true, status: "done", result: { ok: true, state: "ready", fixId: f.fix!.id, confidence: "high", sample: true } });
      events.push({ type: "tool_call", action: { ...proposed, status: "running", result: null } }, { type: "tool_result", action: proposed }, usage(1600 * (i + 2)));
      events.push({ type: "approval_request", action: prCard(m, f.fix!.id, f.title, f.filePath), reason: "Full auto prepared it: it opens only when you approve it" });
      steps[i] = { ...steps[i], status: "running", note: "prepared: waiting for your approval" };
      events.push({ type: "plan", plan: { id: "pl_sample", steps: [...steps] } });
    });
    if (picks.length > prepared) events.push({ type: "state", state: "pr_cap", message: `This session's pull-request cap (${s.prCap}) is reached: no more pull requests are prepared in this session.` });
    events.push({ type: "message", text: `Prepared ${prepared} pull request${prepared === 1 ? "" : "s"} (sample). Each waits as a card above: nothing is opened until you approve it.` });
    return events;
  }
  if (/fix|patch|propose/.test(q) && target) {
    const events: AssistantEvent[] = [usage(700), { type: "thought", text: `Propose a fix for ${target.title}.` }];
    if (auto) {
      const proposed = sampleAction("propose_fix", { finding_id: target.id }, { auto: true, status: "done", result: { ok: true, state: "ready", fixId: target.fix?.id ?? "fx_sample", confidence: "high", sample: true } });
      events.push({ type: "tool_call", action: { ...proposed, status: "running", result: null } }, { type: "tool_result", action: proposed }, usage(2100));
      events.push({ type: "approval_request", action: prCard(m, String(target.fix?.id ?? "fx_sample"), target.title, target.filePath), reason: "Opening a pull request waits for your approval" }, { type: "state", state: "waiting", message: "Waiting for your approval." });
      return events;
    }
    events.push({ type: "approval_request", action: proposeCard(target), reason: "Manual: every costly step waits for you" }, { type: "state", state: "waiting", message: "Waiting for your approval." });
    return events;
  }
  // A question: answered from the findings and the open file, with a code block.
  const file = ctx.path ? db.files[repo.id]?.find((f) => f.path === ctx.path) : target ? db.files[repo.id]?.find((f) => f.path === target.filePath) : undefined;
  const snippet = target?.anchor ?? file?.content.split("\n").slice(0, 3).join("\n") ?? "";
  return [
    usage(600),
    { type: "thought", text: "Read the findings and the relevant file." },
    ...listed,
    ...(file ? read("read_file", { path: file.path, start: 1, end: 40 }, { path: file.path, lines: file.content.split("\n").length }) : []),
    {
      type: "message",
      text: target
        ? `**${target.title}** (${target.severity}) is the place to start: \`${target.filePath}\`.\n\n\`\`\`\n${snippet}\n\`\`\`\n\n${target.explanation.what} ${target.explanation.howToFix}\n\nAsk me to *propose a fix* and I'll show the diff for your approval.`
        : `${repo.name} has no open findings in its latest scan. Ask me about a file and I'll read it.`,
    },
  ];
}

// ── The one-shot fix (sample) ────────────────────────────────
// Mock mode builds a realistic change set from the sample repository's findings and their sample fixes, labelled as a
// sample everywhere; approving it or undoing it changes only these sample rows: nothing is read from or written to GitHub.

const mockChangeSets = new Map<string, ChangeSet>();
const pendingBuilds = new Map<string, () => AssistantEvent[]>(); // a Manual one-shot fix waiting for its approval
const SEV: Severity[] = ["critical", "high", "medium", "low", "info"];
const NOT_VERIFIED = "Not verified, because no rule speaks for this finding and the repository's tests can't run in CodeVision's sandbox yet.";

function sampleHunks(repoId: string, f: Finding, n: number): ChangeSetHunk[] | null {
  const fix = f.fix;
  const content = db.files[repoId]?.find((x) => x.path === f.filePath)?.content;
  if (!fix || fix.broader || !content || !fix.before || !content.includes(fix.before)) return null;
  const lines = content.split("\n");
  const first = content.slice(0, content.indexOf(fix.before)).split("\n").length; // the 1-based line the replaced text starts on
  const before = fix.before.split("\n");
  const after = fix.after.split("\n");
  const above = lines[first - 2];
  const below = lines[first - 1 + before.length];
  const body: ChangeSetHunk["lines"] = [
    ...(above !== undefined ? [[" ", above] as [" ", string]] : []),
    ...before.map((t) => ["-", t] as ["-", string]),
    ...after.map((t) => ["+", t] as ["+", string]),
    ...(below !== undefined ? [[" ", below] as [" ", string]] : []),
  ];
  return [{ id: `i${n}h1`, start: Math.max(1, first - 1), lines: body, added: after.length, removed: before.length, accepted: true }];
}

const countHunks = (items: ChangeSetItem[]) => ({ accepted: items.reduce((n, i) => n + i.hunks.filter((h) => h.accepted).length, 0), hunks: items.reduce((n, i) => n + i.hunks.length, 0) });

function sampleChangeSet(m: MockSession, scope: Severity): ChangeSet {
  const repo = repoOf(m.session.repoId);
  const inScope = db.findings
    .filter((f) => f.repoId === repo.id && f.status === "open" && SEV.indexOf(f.severity) <= SEV.indexOf(scope))
    .sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity));
  const lineOf = (f: Finding) => {
    const content = db.files[repo.id]?.find((x) => x.path === f.filePath)?.content ?? "";
    const at = f.anchor ? content.indexOf(f.anchor) : -1;
    return at < 0 ? 1 : content.slice(0, at).split("\n").length;
  };
  const entry = (f: Finding, extra: { why?: string; reason?: string } = {}) => ({ findingId: f.id, title: f.title, severity: f.severity, file: f.filePath, line: lineOf(f), ...extra });
  const items: ChangeSetItem[] = [];
  const skip: ChangeSet["dropped"] = [];
  const dropped: ChangeSet["dropped"] = [];
  for (const f of inScope) {
    if (f.fix?.broader) {
      skip.push(entry(f, { reason: "broader", why: f.fix.broader.reason }));
      continue;
    }
    const hunks = sampleHunks(repo.id, f, items.length + 1);
    if (!hunks) {
      dropped.push(entry(f, { reason: "No edit passed the checks after one retry: it rewrote the flagged line but kept the code the finding is about (sample)." }));
      continue;
    }
    items.push({
      ...entry(f),
      fixId: f.fix!.id,
      summary: f.fix!.summary,
      confidence: "high",
      checks: ["Edits to this one file only", "Adds no secrets or keys", "Keeps every bracket matched", "Passes git apply --check on a scratch copy"],
      // As on the server: a rule speaks for the finding when it is the finding's own or one that corroborated it.
      verification: f.ruleId || f.corroboratedBy?.length ? { state: "rule", text: `Rule ${f.ruleId ?? f.corroboratedBy![0].ruleId} no longer matches the patched copy.` } : { state: "unverified", text: NOT_VERIFIED },
      hunks,
    });
  }
  const files = [...new Set(items.map((i) => i.file))].sort();
  const cs: ChangeSet = {
    id: `cs_${Math.random().toString(36).slice(2, 10)}`,
    sessionId: m.session.id,
    repoId: repo.id,
    status: items.length ? "ready" : "empty",
    scope: scope === "info" ? "everything" : `${scope} and above`,
    plan: {
      fix: items.map((i) => entry(db.findings.find((f) => f.id === i.findingId)!)),
      skip,
      leftover: [],
      files,
      summary: `Fix ${items.length} finding${items.length === 1 ? "" : "s"} in ${files.length} file${files.length === 1 ? "" : "s"} (sample).`,
      source: "engine",
    },
    items,
    dropped,
    note: items.length ? null : "No edit passed CodeVision's checks, so there is nothing to review.",
    files,
    ...countHunks(items),
    branch: null,
    prUrl: null,
    prNumber: null,
    createdAt: new Date().toISOString(),
    sample: true,
  };
  mockChangeSets.set(cs.id, cs);
  return cs;
}

function oneShotEvents(m: MockSession, call: AssistantAction, scope: Severity, text: string): AssistantEvent[] {
  const cs = sampleChangeSet(m, scope);
  const growing = (k: number): ChangeSet => {
    const items = cs.items.slice(0, k);
    return { ...copy(cs), status: k < cs.items.length ? "building" : cs.status, items, files: [...new Set(items.map((i) => i.file))].sort(), ...countHunks(items) };
  };
  const progress = (phase: "reading" | "planning" | "editing" | "checking", message: string): AssistantEvent => ({ type: "progress", phase, message, changeSetId: cs.id });
  const usage = (n: number): AssistantEvent => ({ type: "usage", tokensUsed: Math.min(m.session.tokenBudget, m.session.tokensUsed + n), tokenBudget: m.session.tokenBudget, prsOpened: m.session.prsOpened, prCap: m.session.prCap });
  const done: AssistantAction = { ...call, status: "done", result: { ok: true, state: cs.status, changeSetId: cs.id, edits: cs.items.length, sample: true } };
  const left = [...cs.dropped.map((d) => `${d.title}: dropped (${d.reason})`), ...(cs.plan?.skip ?? []).map((x) => `${x.title}: needs a broader change`)];
  return [
    { type: "tool_call", action: { ...call, status: call.status === "proposed" ? "approved" : call.status } },
    progress("reading", `Reading the findings and the repository map for "${text.slice(0, 60)}"`),
    progress("planning", `Planning: ${cs.items.length + cs.dropped.length + (cs.plan?.skip.length ?? 0)} findings in ${cs.files.length} files`),
    { type: "changeset", changeSet: growing(0) },
    ...cs.items.flatMap((it, k): AssistantEvent[] => [progress("editing", `Editing ${it.file} for "${it.title}" (${k + 1} of ${cs.items.length})`), usage(1400 * (k + 2)), { type: "changeset", changeSet: growing(k + 1) }]),
    progress("checking", "Checking the change set"),
    { type: "changeset", changeSet: copy(cs) },
    { type: "tool_result", action: done },
    {
      type: "message",
      text: cs.items.length
        ? `The change set is ready (sample): ${cs.items.length} edit${cs.items.length === 1 ? "" : "s"} in ${cs.files.length} file${cs.files.length === 1 ? "" : "s"}. Review it and approve it once: nothing reaches GitHub before that.${left.length ? `\n\nNot in it:\n${left.map((x) => `- ${x}`).join("\n")}` : ""}`
        : "No edit passed CodeVision's checks, so there is nothing to review (sample).",
    },
  ];
}

const outcomeOf = (cs: ChangeSet, result: ChangeSetOutcome["result"], message: string, extra: Partial<ChangeSetOutcome> = {}): ChangeSetOutcome => ({ result, message, changeSet: copy(cs), sample: true, ...extra });

export async function getChangeSet(setId: string): Promise<ChangeSet> {
  if (live) return apiJson<ChangeSet>(`/agent/change-sets/${setId}`);
  await delay(80);
  return copy(must(mockChangeSets.get(setId), "Change set"));
}

/** Accept (true) or reject (false) hunks by id. */
export async function decideChangeSet(setId: string, hunks: Record<string, boolean>): Promise<ChangeSet> {
  if (live) return apiJson<ChangeSet>(`/agent/change-sets/${setId}/decisions`, { method: "PATCH", body: { hunks } });
  await delay(60);
  const cs = must(mockChangeSets.get(setId), "Change set");
  if (cs.status !== "ready") throw new Error("This change set can't be changed any more.");
  cs.items = cs.items.map((i) => ({ ...i, hunks: i.hunks.map((h) => (h.id in hunks ? { ...h, accepted: hunks[h.id] } : h)) }));
  Object.assign(cs, countHunks(cs.items));
  return copy(cs);
}

/** The one approval: one branch, one commit per finding, one pull request (sample: nothing is written to GitHub). */
export async function approveChangeSet(setId: string): Promise<ChangeSetOutcome> {
  if (live) {
    const r = await apiJson<ChangeSetOutcome>(`/agent/change-sets/${setId}/approve`, { method: "POST", body: { confirm: true, approvalId: await approvalFor("change_set", setId) } });
    wroteToGitHub();
    return r;
  }
  await delay(700);
  const cs = must(mockChangeSets.get(setId), "Change set");
  if (cs.status === "pr_opened") return outcomeOf(cs, "pr_opened", "Already opened.", { alreadyOpened: true, prNumber: cs.prNumber ?? undefined, branch: cs.branch ?? undefined });
  const kept = cs.items.filter((i) => i.hunks.some((h) => h.accepted));
  if (!kept.length) throw new Error("Every change in this set was rejected, so there is nothing to approve.");
  const n = 100 + (hash(cs.id) % 900);
  Object.assign(cs, { status: "pr_opened", prNumber: n, prUrl: null, branch: `codevision/fix-${cs.scope.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${cs.id.slice(3, 9)}` });
  return outcomeOf(cs, "pr_opened", `Sample: pull request #${n} with ${kept.length} commit${kept.length === 1 ? "" : "s"} on ${cs.branch}. Nothing was written to GitHub (mock mode).`, { prNumber: n, branch: cs.branch!, commits: kept.length });
}

/** Undo removes the whole pull request (or opens one revert pull request once merged). */
export async function undoChangeSet(setId: string): Promise<ChangeSetOutcome> {
  if (live) {
    const r = await apiJson<ChangeSetOutcome>(`/agent/change-sets/${setId}/undo`, { method: "POST", body: { confirm: true } });
    wroteToGitHub();
    return r;
  }
  await delay(500);
  const cs = must(mockChangeSets.get(setId), "Change set");
  if (cs.status === "undone") return outcomeOf(cs, "already_closed", `Pull request #${cs.prNumber} was already removed.`);
  const was = cs.status;
  cs.status = "undone";
  return was === "pr_opened"
    ? outcomeOf(cs, "closed", `Sample: PR #${cs.prNumber} was closed and branch ${cs.branch} deleted. Your default branch was not touched. Nothing was changed on GitHub (mock mode).`)
    : outcomeOf(cs, "discarded", "The change set was discarded. Nothing was created on GitHub.");
}

/** The accepted changes as one patch to apply by hand (live: the server's download). */
export const changeSetPatchUrl = (setId: string) => `${API_URL}/agent/change-sets/${setId}/patch`;

function proposeCard(f: Finding): AssistantAction {
  return sampleAction("propose_fix", { finding_id: f.id }, {
    status: "proposed",
    approvalRequired: true,
    card: { text: `Ask CodeVision's analysis engine for a fix for "${f.title}" (${f.filePath}). The change is checked and shown as a diff; uses model tokens; nothing is written to GitHub.` },
  });
}

// ── Usage and health (Settings → Usage) ──────────────────────
// Live: GET /usage and GET /healthz/details, the signed-in account's own stored numbers. Mock: sample numbers, marked
// `sample` so the section says so. Model tokens come by kind only (cloud or local), never a provider name.

/** Sample usage for mock mode: 30 days ending today, a fixed pattern (the same on every load). */
function sampleUsage(): UsageReport {
  const days = 30;
  const today = new Date();
  const day = (back: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - back)).toISOString().slice(0, 10);
  const scans = [0, 2, 1, 0, 3, 4, 1, 0, 0, 2, 5, 3, 1, 0, 2, 1, 0, 4, 2, 3, 0, 1, 2, 6, 3, 1, 0, 2, 4, 3];
  const cloud = [0, 9200, 4100, 0, 15800, 21400, 3900, 0, 0, 8800, 26100, 14200, 5100, 0, 9400, 4400, 0, 19900, 8700, 13100, 0, 4300, 9900, 30400, 12800, 4700, 0, 9100, 18300, 12500];
  const local = cloud.map((n, i) => (i % 4 === 1 && n ? Math.round(n * 0.6) : 0));
  const perDay = scans.map((count, i) => ({ day: day(days - 1 - i), count })).filter((d) => d.count > 0);
  const tokens = cloud.map((c, i) => ({ day: day(days - 1 - i), cloud: c, local: local[i] })).filter((d) => d.cloud || d.local);
  return {
    days,
    since: day(days - 1),
    scans: { perDay, total: 56, finished: 54, done: 47, failed: 4, cancelled: 3, failureRate: 4 / 54, cancelRate: 3 / 54, averageSeconds: 214.6 },
    queue: { queued: 1, running: 1 },
    findings: { repositories: 4, byTier: { deterministic: 9, ai_suggestion: 23, validated: 2 }, bySeverity: { critical: 2, high: 7, medium: 13, low: 9, info: 3 } },
    fixes: { byStatus: { suggested: 3, pr_opened: 2, merged: 4, rejected: 1, reverted: 1 } },
    tokens: { perDay: tokens, cloud: cloud.reduce((a, b) => a + b, 0), local: local.reduce((a, b) => a + b, 0), countedSince: day(days - 1) },
    keys: { cloud: { available: 2, total: 3 }, local: { available: 0, total: 0 } },
    limits: sampleLimits(),
    sample: true,
  };
}

/** Sample limits for mock mode. `?limits=100|20|10|0` puts every window at that percentage left (the page's states);
 * without it, a mix. Reset times are whole minutes from now, in UTC like the API's. */
// Read once, when the page loads: the Usage tab and the keyboard change the URL (router.replace drops the query), and a later fetch (the
// top bar's notice asks again on focus) must show the same state.
const limitsFlag = !LIVE && typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("limits") : null;

function sampleLimits(): UsageLimits {
  const want = limitsFlag;
  const forced = want !== null && /^(100|20|10|0)$/.test(want) ? Number(want) : null;
  const at = (minutes: number) => new Date(Math.ceil((Date.now() + minutes * 60_000) / 60_000) * 60_000).toISOString().slice(0, 16) + "Z";
  const win = (w: "5h" | "7d", limit: number, left: number): UsageWindow => {
    const pct = forced ?? left;
    const used = Math.round(limit * (1 - pct / 100));
    return { window: w, label: w === "5h" ? "5-hour" : "weekly", limit, used, remaining: limit - used, percentRemaining: pct, resetsAt: used ? at(w === "5h" ? 3 * 60 + 12 : 4 * 24 * 60 + 90) : null };
  };
  return {
    plan: "Free beta",
    lanes: [
      { lane: "scan", label: "Code review and security", windows: [win("5h", 400_000, 62), win("7d", 2_000_000, 81)] },
      { lane: "assistant", label: "Assistant", windows: [win("5h", 150_000, 100), win("7d", 600_000, 94)] },
    ],
    sample: true,
  };
}

// ── Feedback (Settings → Send feedback) ───────────────────────
// Live: GET /feedback/info and POST /feedback. Mock: nothing leaves the browser; `?feedback=fail` makes sending fail,
// `?feedback=limit` hit the hourly limit, `?feedback=smtp` pretend email is set up, `?feedback=admin` show the admin's note.

const feedbackFlag = () => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("feedback"));
const mockFeedback: (FeedbackInput & { id: string; at: string; email: string | null })[] = [];

export async function getFeedbackInfo(): Promise<FeedbackInfo> {
  if (live) return apiJson<FeedbackInfo>("/feedback/info");
  await delay(120);
  const flag = feedbackFlag();
  return { email: readSession()?.email ?? null, emailEnabled: flag === "smtp", admin: flag === "admin", perHour: 5, maxImages: 2, maxImageBytes: 5 * 1024 * 1024 };
}

export async function sendFeedback(body: FeedbackInput): Promise<FeedbackResult> {
  if (live) return apiJson<FeedbackResult>("/feedback", { method: "POST", body });
  await delay(500);
  const flag = feedbackFlag();
  if (flag === "fail") throw new Error("The CodeVision API returned 503.");
  if (flag === "limit") throw new Error(`You've sent 5 reports in the last hour. You can send another at ${new Date(Date.now() + 23 * 60_000).toISOString().slice(0, 16)}Z.`);
  if (!body.description.trim()) throw new Error("Describe the problem or idea");
  const id = `fb_${(hash(body.description + Date.now()) % 0xffffff).toString(16).padStart(6, "0")}`;
  mockFeedback.unshift({ ...copy(body), id, at: new Date().toISOString(), email: readSession()?.email ?? null });
  return { id, status: "new", email: flag === "smtp" ? "queued" : "not_configured", sample: true };
}

// ── Admin panel (/admin) ─────────────────────────────────────
// Live: /admin/*, which refuses anyone not in ADMIN_EMAILS (403). Mock: sample reports, users and audit rows for a session
// seeded with admin: true; the reports sent from this tab's feedback form join them. Nothing leaves the browser.

const mockAdmin = { notes: new Map<string, AdminFeedback["notes"]>(), status: new Map<string, FeedbackStatus>(), audit: [] as AdminAuditRow[], overrides: new Map<string, AdminUser["override"]>() };
const SAMPLE_REPORTS: (Omit<AdminFeedback, "notes" | "status" | "canReply" | "emailEnabled"> & { status: FeedbackStatus })[] = [
  { id: "fb_a1c2e3", type: "bug", status: "new", description: "The history chart stays empty after a scan finishes.", steps: "1. Scan docs-portal\n2. Open History", diagnostics: { appVersion: "development", browser: "Chrome 140", page: "/history", errors: ["GET /history answered 503"], requestIds: ["7F3A21C04B9E"] }, email: "sam@example.com", emailStatus: "not_configured", createdAt: "2026-10-28T09:12:00Z", updatedAt: "2026-10-28T09:12:00Z", user: { id: "usr_02", name: "Sam Rivera" }, attachments: [], sample: true },
  { id: "fb_b4d5f6", type: "feature", status: "planned", description: "Please let me export the security report as Markdown.", steps: null, diagnostics: null, email: "maya@example.com", emailStatus: "not_configured", createdAt: "2026-10-27T15:40:00Z", updatedAt: "2026-10-28T08:00:00Z", user: { id: "usr_01", name: "Maya Kowalski" }, attachments: [], sample: true },
  { id: "fb_c7e8a9", type: "account", status: "in_review", description: "Connecting Google says the account is already linked.", steps: null, diagnostics: null, email: "lee@example.com", emailStatus: "not_configured", createdAt: "2026-10-26T11:05:00Z", updatedAt: "2026-10-26T11:05:00Z", user: { id: "usr_03", name: "Lee Okafor" }, attachments: [], sample: true },
];

function mockAdminGate() {
  if (!readSession()?.admin) throw new Error("Admins only");
}

function mockAdminReports(): AdminFeedback[] {
  const sent: AdminFeedback[] = mockFeedback.map((f) => ({
    id: f.id, type: f.type, status: "new", description: f.description, steps: f.steps ?? null, diagnostics: (f.diagnostics as unknown as Record<string, unknown>) ?? null,
    email: f.email, emailStatus: "not_configured", createdAt: f.at, updatedAt: f.at, user: { id: readSession()?.id ?? "usr_01", name: readSession()?.name ?? null },
    attachments: f.attachments.map((a, i) => ({ id: `${f.id}_${i}`, contentType: a.data.slice(5, a.data.indexOf(";")), size: Math.round((a.data.length * 3) / 4), width: 0, height: 0, dataUrl: a.data })),
    notes: [], canReply: false, emailEnabled: false, sample: true,
  }));
  return [...sent, ...SAMPLE_REPORTS.map((r) => ({ ...r, notes: [], canReply: false, emailEnabled: false }))].map((r) => ({
    ...r, status: mockAdmin.status.get(r.id) ?? r.status, notes: mockAdmin.notes.get(r.id) ?? [],
  }));
}

function mockPage<T>(all: T[], page: number): Paged<T> {
  const perPage = 25;
  return { items: all.slice((page - 1) * perPage, page * perPage), page, perPage, total: all.length, pages: Math.max(1, Math.ceil(all.length / perPage)), sample: true };
}

function mockAudit(action: string, targetId: string, detail: Record<string, unknown> = {}) {
  mockAdmin.audit.unshift({ id: mockAdmin.audit.length + 1000, at: new Date().toISOString(), userId: readSession()?.id ?? null, action, targetId, requestId: `${(hash(action + Date.now()) % 0xffffff).toString(16)}`, origin: "http://localhost:3000", detail });
}

const qs = (params: Record<string, string | number | undefined>) => {
  const s = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)])).toString();
  return s ? `?${s}` : "";
};

export async function adminListFeedback(params: { type?: string; status?: string; q?: string; page?: number }): Promise<Paged<AdminFeedbackRow>> {
  if (live) return apiJson(`/admin/feedback${qs(params)}`);
  await delay(160);
  mockAdminGate();
  const q = params.q?.trim().toLowerCase();
  const rows = mockAdminReports()
    .filter((r) => (!params.type || r.type === params.type) && (!params.status || r.status === params.status) && (!q || `${r.description} ${r.email} ${r.steps ?? ""}`.toLowerCase().includes(q)))
    .map((r) => ({ id: r.id, type: r.type, status: r.status, excerpt: r.description.slice(0, 160), email: r.email, createdAt: r.createdAt, attachments: r.attachments.length, notes: r.notes.length }));
  return mockPage(rows, params.page ?? 1);
}

export async function adminGetFeedback(id: string): Promise<AdminFeedback> {
  if (live) return apiJson(`/admin/feedback/${encodeURIComponent(id)}`);
  await delay(140);
  mockAdminGate();
  mockAudit("admin.feedback.view", id);
  return copy(must(mockAdminReports().find((r) => r.id === id), "Report"));
}

export async function adminSetStatus(id: string, status: FeedbackStatus): Promise<AdminFeedback> {
  if (live) return apiJson(`/admin/feedback/${encodeURIComponent(id)}`, { method: "PATCH", body: { status } });
  await delay(160);
  mockAdminGate();
  const before = must(mockAdminReports().find((r) => r.id === id), "Report").status;
  mockAdmin.status.set(id, status);
  mockAudit("admin.feedback.status", id, { before, after: status });
  return copy(must(mockAdminReports().find((r) => r.id === id), "Report"));
}

export async function adminAddNote(id: string, text: string): Promise<AdminFeedback> {
  if (live) return apiJson(`/admin/feedback/${encodeURIComponent(id)}/notes`, { method: "POST", body: { text } });
  await delay(160);
  mockAdminGate();
  if (!text.trim()) throw new Error("Write the note first");
  mockAdmin.notes.set(id, [...(mockAdmin.notes.get(id) ?? []), { id: `note_${Date.now()}`, kind: "note", text: maskText(text.trim()), author: readSession()?.name ?? null, createdAt: new Date().toISOString() }]);
  mockAudit("admin.feedback.note", id);
  return copy(must(mockAdminReports().find((r) => r.id === id), "Report"));
}

export async function adminPreviewReply(id: string, text: string): Promise<ReplyPreview> {
  if (live) return apiJson(`/admin/feedback/${encodeURIComponent(id)}/reply/preview`, { method: "POST", body: { text } });
  await delay(120);
  mockAdminGate();
  const r = must(mockAdminReports().find((x) => x.id === id), "Report");
  const kind = { bug: "bug report", feature: "feature request", account: "account and sign-in", general: "general feedback" }[r.type];
  return { to: r.email, subject: `Re: your ${kind}`, body: `${maskText(text.trim())}\n\n— CodeVision.ai\n\nYou wrote:\n${r.description.slice(0, 600)}\n`, canSend: false };
}

export async function adminSendReply(id: string, text: string): Promise<AdminFeedback> {
  if (live) return apiJson(`/admin/feedback/${encodeURIComponent(id)}/reply`, { method: "POST", body: { text } });
  await delay(200);
  mockAdminGate();
  throw new Error(`Email isn't set up on this server, so no reply can be sent (report ${id}).`);
}

export async function adminListUsers(params: { q?: string; page?: number }): Promise<AdminUsers> {
  if (live) return apiJson(`/admin/users${qs(params)}`);
  await delay(160);
  mockAdminGate();
  const me = readSession();
  const all = ([
    { id: me?.id ?? "usr_01", name: me?.name ?? "Maya Kowalski", email: me?.email ?? null, signInMethods: ["github", "google"], githubLogin: me?.login ?? null, createdAt: "2026-09-02T08:00:00Z", lastActive: new Date().toISOString(), admin: true, usage: sampleLimits(), override: null },
    { id: "usr_02", name: "Sam Rivera", email: "sam@example.com", signInMethods: ["google"], githubLogin: null, createdAt: "2026-10-01T12:30:00Z", lastActive: "2026-10-28T09:12:00Z", admin: false, usage: sampleLimits(), override: null },
  ] as AdminUser[]).map((u) => ({ ...u, override: mockAdmin.overrides.get(u.id) ?? null }));
  const q = params.q?.trim().toLowerCase();
  const defaults = { scan: { "5h": 400_000, "7d": 2_000_000 }, assistant: { "5h": 150_000, "7d": 600_000 } };
  return { ...mockPage(all.filter((u) => !q || `${u.name} ${u.email} ${u.githubLogin}`.toLowerCase().includes(q)), params.page ?? 1), defaults };
}

export async function adminCloud(): Promise<AdminCloud> {
  if (live) return apiJson("/admin/cloud");
  await delay(160);
  mockAdminGate();
  const lane = (l: AdminCloudLane["lane"], label: string, share: number, used: number, state: AdminCloudLane["state"]): AdminCloudLane => ({
    lane: l, label, share, used, remaining: share - used, percentUsed: Math.round((1000 * used) / share) / 10, percentRemaining: Math.round((1000 * (share - used)) / share) / 10, state,
  });
  return {
    configured: true,
    lanes: [lane("scan", "Code review and security", 20_000_000, 17_000_000, "warning"), lane("assistant", "Assistant", 80_000_000, 12_400_000, "ok")],
    providers: [{ label: "Cloud provider 1", state: "ok", latencyMs: 840, errors: { rate_limit: 2 }, lastSuccess: new Date(Date.now() - 180_000).toISOString(), promptTokens: 91_000, cachedTokens: 40_000 }],
  };
}

export async function adminSetLimits(userId: string, values: LimitValues & { reason: string }): Promise<AdminUser> {
  if (live) return apiJson(`/admin/users/${encodeURIComponent(userId)}/limits`, { method: "PUT", body: values });
  await delay(160);
  mockAdminGate();
  if (!values.reason.trim()) throw new Error("Give a reason for the change");
  const { reason, ...limits } = values;
  const cleared = Object.values(limits).every((v) => v === null);
  mockAdmin.overrides.set(userId, cleared ? null : { ...limits, reason: maskText(reason.trim()), updatedAt: new Date().toISOString() });
  mockAudit("admin.limits.set", userId, { ...limits, reason: maskText(reason.trim()) });
  return must((await adminListUsers({})).items.find((u) => u.id === userId), "Account");
}

export async function adminAudit(params: { action?: string; user?: string; target?: string; page?: number }): Promise<Paged<AdminAuditRow>> {
  if (live) return apiJson(`/admin/audit${qs(params)}`);
  await delay(160);
  mockAdminGate();
  const base: AdminAuditRow[] = [
    { id: 3, at: "2026-10-28T08:00:00Z", userId: readSession()?.id ?? "usr_01", action: "admin.feedback.status", targetId: "fb_b4d5f6", requestId: "9C21AA", origin: "http://localhost:3000", detail: { before: "new", after: "planned" } },
    { id: 2, at: "2026-10-27T15:40:00Z", userId: "usr_01", action: "feedback.create", targetId: "fb_b4d5f6", requestId: "4B9E7F", origin: "http://localhost:3000", detail: { type: "feature", attachments: 0 } },
    { id: 1, at: "2026-10-20T10:00:00Z", userId: "usr_02", action: "repo.delete", targetId: "repo_old", requestId: "21C04B", origin: "http://localhost:3000", detail: { findings: 4 } },
  ];
  const rows = [...mockAdmin.audit, ...base].filter((r) => (!params.action || r.action.startsWith(params.action)) && (!params.user || r.userId === params.user) && (!params.target || r.targetId === params.target));
  return mockPage(rows, params.page ?? 1);
}

/** The usage limits alone (the status bar's notice). */
export async function getUsageLimits(): Promise<UsageLimits> {
  if (live) return apiJson<UsageLimits>("/usage/limits");
  await delay(80);
  return sampleLimits();
}

export async function getUsage(): Promise<UsageReport> {
  if (live) return apiJson<UsageReport>("/usage");
  await delay(240);
  await mockGate("getUsage");
  if (mockState() === "empty") {
    const empty = sampleUsage();
    return {
      ...empty,
      scans: { perDay: [], total: 0, finished: 0, done: 0, failed: 0, cancelled: 0, failureRate: null, cancelRate: null, averageSeconds: null },
      queue: { queued: 0, running: 0 },
      findings: { repositories: 0, byTier: { deterministic: 0, ai_suggestion: 0, validated: 0 }, bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 } },
      fixes: { byStatus: {} },
      tokens: { perDay: [], cloud: 0, local: 0, countedSince: null },
      // Nothing used: every limit whole, no reset time.
      limits: { ...empty.limits!, lanes: empty.limits!.lanes.map((l) => ({ ...l, windows: l.windows.map((w) => ({ ...w, used: 0, remaining: w.limit, percentRemaining: 100, resetsAt: null })) })) },
    };
  }
  return sampleUsage();
}

/** Whether the assistant can answer about a repository right now. Mock: available, or resting with `?ai=resting` /
 * unavailable with `?ai=unavailable` so the status bar's states can be tried. */
/** Mock switch: `?ai=assistant-allowance` (and the others here) shows an honest "used up" state. */
const MOCK_CLOUD_OUT: Record<string, string> = {
  "assistant-allowance": "Assistant allowance is used up",
  "scan-allowance": "Scanning allowance is used up",
  quota: "Cloud analysis quota is used up",
  private: "Cloud analysis for private repositories needs a provider approved for private code. Use Hybrid or Local mode",
};

function mockCloudOut(): string | null {
  const want = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("ai") : null;
  return (want && MOCK_CLOUD_OUT[want]) || null;
}

export async function getAiStatus(repoId: string): Promise<AiStatus> {
  if (live) return apiJson<AiStatus>(`/repos/${repoId}/ai-status`);
  const mode = db.repos.find((r) => r.id === repoId)?.privacyMode ?? "cloud";
  const want = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("ai") : null;
  const out = mockCloudOut();
  if (out) return { mode, state: "unavailable", until: null, message: out, sample: true };
  if (want === "resting") return { mode, state: "resting", until: new Date(Math.ceil((Date.now() + 25 * 60_000) / 60_000) * 60_000).toISOString().slice(0, 16) + "Z", message: "Every model endpoint is resting.", sample: true };
  if (want === "unavailable") return { mode, state: "unavailable", until: null, message: "Sample: no model endpoint can answer right now.", sample: true };
  return { mode, state: "available", until: null, message: "", sample: true };
}

export async function getHealthDetails(): Promise<HealthDetails> {
  if (live) return apiJson<HealthDetails>("/healthz/details");
  await delay(200);
  const sandbox = mockLocalFlag === "no-sandbox" ? "not used" : mockLocalFlag === "sandbox-down" ? "not available" : "available";
  return { database: "ok", redis: "ok", worker: { registered: 1, lastHeartbeatSeconds: 4, apiRunsScans: true }, docker: sandbox === "available" ? "ok" : "not installed", localModel: "not configured", engine: { killSwitch: false, sandbox }, sample: true };
}

export async function getAccount(): Promise<AccountInfo> {
  if (live) {
    // The signed-in user's real connections (from GET /auth/me), not the mock account.
    const user = must((await getSession()) ?? undefined, "Session");
    const scopes = [
      { name: "read:user", why: "Your name and avatar for your profile." },
      { name: "user:email", why: "Your verified email to sign you in." },
      ...(user.githubPrivateAccess ? [{ name: "repo", why: "Read the private repositories you add, and clone them for review." }] : []),
    ];
    // One cheap GitHub call (cached a minute by the API): a token GitHub rejects is never called "Connected".
    const status = user.githubConnected ? await apiJson<{ state: string; message?: string }>("/github/status").catch(() => ({ state: "unknown", message: undefined })) : null;
    const health = status ? (status.state === "connected" || status.state === "reconnect" ? status.state : "unknown") : undefined;
    return {
      version: "development",
      workspace: user.name,
      github: { connected: user.githubConnected, login: user.githubConnected ? user.login : "", orgs: [], connectedAt: null, scopes: user.githubConnected ? scopes : [], health, healthMessage: status?.message },
      google: { email: user.provider === "google" ? (user.email ?? "") : "", lastUsedAt: new Date().toISOString() },
      sessions: [],
    };
  }
  await delay(260);
  await mockGate("getAccount");
  const revoked = mockState() === "github-revoked"; // ?state=github-revoked: the reconnect state, for the e2e suite
  return copy({
    ...account,
    github: {
      ...account.github,
      connected: readSession()?.githubConnected ?? account.github.connected,
      health: revoked ? "reconnect" : "connected",
      healthMessage: revoked ? "GitHub rejected the access token. It was likely revoked or expired. Reconnect to grant access again." : undefined,
    },
  });
}

/** Settings are saved on the server per user in live mode (GET/PUT /settings), so they follow the account. Keys are the
 * settings registry's; a patch's `null` resets a key. The server refuses an unknown key or an invalid value (422). */
export type SavedSettings = Record<string, unknown>;

export async function loadSavedSettings(): Promise<SavedSettings> {
  if (live) return apiJson<SavedSettings>("/settings");
  return {}; // mock mode: this browser's localStorage is the only copy
}

export async function updateSettings(patch: SavedSettings): Promise<SavedSettings> {
  if (live) return apiJson<SavedSettings>("/settings", { method: "PUT", body: patch });
  await delay(180);
  savedSettings = Object.fromEntries(Object.entries({ ...savedSettings, ...patch }).filter(([, v]) => v !== null));
  return copy(savedSettings);
}

// ── Sign-in methods (one account per person) ─────────────────
// Live: GET /auth/identities; Connect is a full-page OAuth hand-off to /auth/{provider}/connect; Disconnect is
// DELETE /auth/identities/{provider}, which the API refuses for the last way to sign in.

export interface SignInMethod {
  provider: AuthProvider;
  email: string | null;
  login: string | null;
  linkedAt: string;
}

let mockMethods: SignInMethod[] | null = null;
function mockMethodList(): SignInMethod[] {
  if (!mockMethods) {
    const user = readSession();
    const at = seed.account.github.connectedAt ?? new Date().toISOString();
    mockMethods = [
      ...(user?.provider === "github" || user?.githubConnected ? [{ provider: "github" as const, email: user?.email ?? null, login: user?.login ?? null, linkedAt: at }] : []),
      { provider: "google", email: seed.account.google.email, login: null, linkedAt: seed.account.google.lastUsedAt },
    ];
  }
  return mockMethods;
}

export async function listSignInMethods(): Promise<SignInMethod[]> {
  if (live) return (await apiJson<{ methods: SignInMethod[] }>("/auth/identities")).methods;
  await delay(160);
  return copy(mockMethodList());
}

/** Adds GitHub or Google as a way to sign in to this account (live: the provider's consent screen, then back here). */
export async function connectSignIn(provider: AuthProvider): Promise<User> {
  if (live) {
    const back = encodeURIComponent(window.location.pathname + window.location.search.replace(/[?&](linked|link_error)=[^&]*/g, ""));
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- external API origin
    window.location.assign(`${API_URL}/auth/${provider}/connect?next=${back}`);
    return new Promise(() => {});
  }
  const user = provider === "github" ? await connectGitHub() : (await delay(600), must(readSession() ?? undefined, "Session"));
  const methods = mockMethodList();
  if (!methods.some((m) => m.provider === provider)) {
    methods.push({ provider, email: provider === "google" ? seed.account.google.email : (user.email ?? null), login: provider === "github" ? user.login : null, linkedAt: new Date().toISOString() });
  }
  return copy(user);
}

/** Removes a sign-in method. Refused for the last one; removing GitHub also drops its stored access to repositories. */
export async function disconnectSignIn(provider: AuthProvider): Promise<User> {
  if (live) {
    await apiJson(`/auth/identities/${provider}`, { method: "DELETE" });
    return must((await authCall("/auth/me")) ?? undefined, "Session");
  }
  await delay(350);
  const methods = mockMethodList();
  const user = must(readSession() ?? undefined, "Session");
  if (methods.length <= 1 && methods.some((m) => m.provider === provider)) {
    throw new Error(`${providerName[provider]} is your only way to sign in. Connect another sign-in method first.`);
  }
  mockMethods = methods.filter((m) => m.provider !== provider);
  if (provider !== "github") return copy(user);
  const next = { ...user, githubConnected: false };
  writeSession(next);
  account = { ...account, github: { ...account.github, connected: false, connectedAt: null } };
  return next;
}

// ── Your data ────────────────────────────────────────────────

/** Downloads everything stored about the signed-in user as JSON (live: GET /account/export; tokens never included). */
export async function exportMyData(): Promise<void> {
  const name = `codevision-my-data-${new Date().toISOString().slice(0, 10)}${live ? "" : "-sample"}.json`;
  let blob: Blob;
  if (live) {
    const res = await fetch(`${API_URL}/account/export`, { credentials: "include" }).catch(() => null);
    if (!res?.ok) throw new Error("Couldn't export your data. Nothing was changed; try again.");
    blob = await res.blob();
  } else {
    await delay(300);
    const user = readSession();
    const body = {
      note: "Sample data: this prototype has no server, so this is the sample workspace, not a real account.",
      account: user && { id: user.id, name: user.name, login: user.login, email: user.email ?? null, provider: user.provider, githubConnected: user.githubConnected },
      signInMethods: mockMethodList(),
      repositories: db.repos.map((r) => ({ fullName: r.fullName, url: r.url, isPrivate: r.isPrivate, privacyMode: r.privacyMode ?? "cloud" })),
      scans: db.queue.map((j) => ({ id: j.id, repoId: j.repoId, branch: j.branch, commit: j.commit, status: j.status, engines: j.engines })),
      findings: db.findings.map((f) => ({ id: f.id, repoId: f.repoId, title: f.title, file: f.filePath, severity: f.severity, evidence: f.evidence, status: f.status })),
    };
    blob = new Blob([JSON.stringify(body, null, 2)], { type: "application/json" });
  }
  const url = URL.createObjectURL(blob);
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Deletes the account and everything stored for it. Only the delete dialog calls this, after the user confirmed. */
export async function deleteAccount(): Promise<void> {
  const user = must(readSession() ?? undefined, "Session");
  if (live) await apiJson(`/account`, { method: "DELETE", headers: { "X-Confirm-Delete": `delete-account:${user.id}` } });
  else await delay(400);
  writeSession(null);
}

export async function revokeSession(sessionId: string): Promise<ActiveSession[]> {
  if (live) throw new Error("Session management isn't available yet.");
  await delay(240);
  account = { ...account, sessions: account.sessions.filter((s) => s.current || s.id !== sessionId) };
  return copy(account.sessions);
}

export async function revokeOtherSessions(): Promise<ActiveSession[]> {
  if (live) throw new Error("Session management isn't available yet.");
  await delay(300);
  account = { ...account, sessions: account.sessions.filter((s) => s.current) };
  return copy(account.sessions);
}

// ── History & notifications ──────────────────────────────────

/** GET /history: one finished scan. */
interface ApiHistoryEntry {
  id: string;
  repoId: string;
  repo: string;
  branch: string;
  commit: string;
  status: HistoryEntry["status"];
  trigger: "add" | "manual" | "rescan" | "update";
  engines: ("review" | "security")[];
  ranEngines: ("review" | "security")[];
  analysis: string | null;
  mode: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationSec: number | null;
  counts: SeverityCounts | null;
  openNow: SeverityCounts | null;
  health: { score: number; label: string } | null;
  resolved: number;
  fixes: Record<string, number>;
  error: string | null;
}

/**
 * Reviews, newest first: each repo's latest finished (or failed) scan, computed live so it
 * matches the reports, followed by past reviews. Scans still running aren't listed yet.
 */
export async function listHistory(): Promise<HistoryEntry[]> {
  if (live) {
    // Real scans from the database, newest first. A scan in which no engine ran has no counts or health score and is listed
    // as failed with the reason, never as a clean "Done".
    const { entries } = await apiJson<{ entries: ApiHistoryEntry[] }>("/history");
    return entries.map((e): HistoryEntry => {
      const unreviewed = e.status === "done" && e.counts === null;
      return {
        id: `hist_${e.id}`,
        scanId: e.id,
        repoId: e.repoId,
        repoFullName: e.repo,
        branch: e.branch,
        commit: e.commit,
        startedAt: e.startedAt ?? e.finishedAt ?? new Date(0).toISOString(),
        durationSec: e.durationSec,
        status: unreviewed ? "failed" : e.status,
        counts: e.counts ?? emptyCounts(),
        fixesApproved: (e.fixes.pr_opened ?? 0) + (e.fixes.merged ?? 0) + (e.fixes.reverted ?? 0),
        health: e.health?.score ?? null,
        trigger: e.trigger,
        mode: e.mode,
        engines: e.engines,
        ranEngines: e.ranEngines,
        analysis: e.analysis,
        openNow: e.openNow ? totalFindings(e.openNow) : null,
        resolved: e.resolved,
        ...(e.error ? { error: e.error } : {}),
      };
    });
  }
  await delay(300);
  await mockGate("listHistory");
  applyEmptyFlag();
  const latest: HistoryEntry[] = [];
  // Failed scans stay on record, even after a retry is queued.
  for (const job of db.queue.filter((j) => j.status === "failed")) {
    const repo = db.repos.find((r) => r.id === job.repoId);
    if (!repo) continue;
    const start = job.startedAt ?? job.queuedAt;
    latest.push({
      id: `hist_${job.id}`,
      repoId: repo.id,
      repoFullName: repo.fullName,
      branch: job.branch,
      commit: job.commit,
      startedAt: start,
      durationSec: Math.max(1, Math.round((new Date(job.finishedAt ?? start).getTime() - new Date(start).getTime()) / 1000)),
      status: "failed",
      counts: emptyCounts(),
      fixesApproved: 0,
      health: null,
      error: job.error,
    });
  }
  for (const repo of db.repos) {
    const job = db.queue.findLast((j) => j.repoId === repo.id);
    if (job && job.status !== "done") continue; // running, queued, cancelled or failed (above)
    const base = { repoId: repo.id, repoFullName: repo.fullName };
    ensureResults(repo);
    const meta = scanMeta(repo);
    const scan = db.findings.filter((f) => f.repoId === repo.id && !f.resolvedAt);
    if (!job && scan.length === 0) continue; // never scanned
    const counts = countFindings(scan);
    latest.push({
      ...base,
      id: `hist_${job?.id ?? repo.id}_latest`,
      branch: meta.branch,
      commit: meta.commit,
      startedAt: new Date(new Date(meta.finishedAt).getTime() - meta.durationSec * 1000).toISOString(),
      durationSec: meta.durationSec,
      status: "done",
      counts,
      fixesApproved: scan.filter((f) => f.fix?.status === "approved").length,
      health: healthScore(counts),
    });
  }
  const past = db.history.map((h) => ({ ...h, health: h.status === "done" ? healthScore(h.counts) : null }));
  return copy([...latest, ...past].sort((a, b) => b.startedAt.localeCompare(a.startedAt)));
}

export async function listNotifications(): Promise<AppNotification[]> {
  // Live: only notifications from real scan events in this session (see addNotification), not the mock ones.
  if (live) return copy(db.notifications.filter((n) => n.id.startsWith("ln_")));
  await delay(120);
  return copy(db.notifications);
}

export async function markNotificationRead(id: string): Promise<void> {
  await delay(60);
  const n = db.notifications.find((x) => x.id === id);
  if (n) n.read = true;
}

export async function markAllNotificationsRead(): Promise<void> {
  await delay(60);
  for (const n of db.notifications) n.read = true;
}

/** Mock of a server-pushed notification (e.g. a scan finishing). */
export async function addNotification(n: Omit<AppNotification, "id" | "createdAt" | "read">): Promise<AppNotification> {
  await delay(20);
  // Live ids carry their own prefix so listNotifications can tell real events from the mock seed ("n_1"…).
  const created: AppNotification = { ...n, id: `${live ? "ln" : "n"}_${Date.now()}`, createdAt: new Date().toISOString(), read: false };
  db.notifications.unshift(created);
  return copy(created);
}

/** Search across the repository (the Search view, Ctrl+Shift+F). Live: on the server, over the scanned copy the workspace
 * shows (masked), with its limits and a deadline that stops a catastrophic pattern. Mock: the same rules over the sample
 * files, marked as a sample; a pattern with nested repeats is refused with the same honest message. */
/** Lower-case words joined by hyphens, as many whole words as fit in 28 characters (as the API names fix branches): a word
 * is never cut in the middle. */
export function branchSlug(text: string, fallback: string): string {
  let out = "";
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    const next = out ? `${out}-${word}` : word;
    if (next.length > 28) break;
    out = next;
  }
  return out || fallback;
}

class SearchRefused extends Error {}

export async function searchRepository(repoId: string, options: SearchOptions): Promise<SearchResult> {
  if (live) return apiJson<SearchResult>(`/repos/${repoId}/search`, { method: "POST", body: options });
  await delay(140);
  const repo = repoOf(repoId);
  let rx: RegExp;
  try {
    const source = options.regex ? options.query : options.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (options.regex && /\([^)]*[+*][^)]*\)[+*{]/.test(source)) throw new SearchRefused("The search took longer than 5 seconds and was stopped. A regular expression with nested repeats, like (a+)+, can take exponentially long: simplify it, or narrow the files with include.");
    rx = new RegExp(options.wholeWord ? `\\b(?:${source})\\b` : source, options.matchCase ? "g" : "gi");
  } catch (e) {
    if (e instanceof SearchRefused) throw e;
    throw new SearchRefused(`That isn't a valid regular expression: ${e instanceof Error ? e.message.replace(/^Invalid regular expression: /, "") : "it can't be read"}.`);
  }
  const globRx = (g: string) => {
    let p = g.trim().replace(/^\/+|\/+$/g, "");
    if (!p.includes("/")) p = `**/${p}`;
    const body = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "\u0000").replace(/\*\*/g, "\u0001").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, "(?:.*/)?").replace(/\u0001/g, ".*");
    return new RegExp(`^${body}(?:/.*)?$`);
  };
  const globs = (t: string) => t.split(",").map((x) => x.trim()).filter(Boolean).map(globRx);
  const include = globs(options.include);
  const exclude = globs(options.exclude);
  const files: SearchResult["files"] = [];
  let total = 0;
  let searched = 0;
  for (const f of db.files[repoId] ?? []) {
    if ((include.length && !include.some((g) => g.test(f.path))) || exclude.some((g) => g.test(f.path))) continue;
    searched++;
    const matches: SearchMatch[] = [];
    f.content.split("\n").forEach((line, i) => {
      for (const m of line.matchAll(rx)) {
        if (!m[0] || total >= 2000) continue;
        const preview = line.length > 200 ? line.slice(0, 200) : line;
        matches.push({ line: i + 1, column: m.index + 1, length: m[0].length, preview, start: Math.min(m.index, preview.length), end: Math.min(m.index + m[0].length, preview.length) });
        total++;
      }
    });
    if (matches.length) files.push({ path: f.path, language: f.language, count: matches.length, matches });
  }
  return {
    files, total, truncated: total >= 2000, skipped: { binary: 0, vendored: 0, tooLarge: [], unreadable: 0 }, searched,
    branch: repo.viewedBranch ?? repo.defaultBranch, commit: repo.commit, limits: { maxResults: 2000, maxFileBytes: 512 * 1024, deadlineSeconds: 5 }, elapsedMs: 140, sample: true,
  };
}

/** Symbols across the repository (Go to symbol in repository). Live: the server's index of the scanned copy, built once
 * per commit. Mock: the same parser over the sample files. */
export async function repoSymbols(repoId: string, q: string): Promise<RepoSymbols> {
  if (live) return apiJson<RepoSymbols>(`/repos/${repoId}/symbols?q=${encodeURIComponent(q)}`);
  await delay(100);
  const repo = repoOf(repoId);
  const all = (db.files[repoId] ?? []).flatMap((f) => parseSymbols(f.path, f.content).map((s) => ({ ...s, path: f.path })));
  const lower = q.trim().toLowerCase();
  const hits = all
    .filter((s) => s.name.toLowerCase().includes(lower))
    .sort((a, b) => Number(a.name.toLowerCase() !== lower) - Number(b.name.toLowerCase() !== lower) || Number(!a.name.toLowerCase().startsWith(lower)) - Number(!b.name.toLowerCase().startsWith(lower)) || a.name.length - b.name.length);
  return { symbols: hits.slice(0, 200), total: all.length, files: (db.files[repoId] ?? []).length, skipped: 0, truncated: false, branch: repo.viewedBranch ?? repo.defaultBranch, commit: repo.commit, sample: true };
}

// ── GitHub workbench: pull requests panel, review comments, permissions ──
// Live: read from GitHub with the user's token (read-only towards everyone's pull requests). Mock: labelled samples built
// from the sample repository's files; nothing is written anywhere.

const samplePulls = new Map<string, PullList>();
const sampleReviews = new Map<string, number>();

function samplePullList(repoId: string): PullList {
  const known = samplePulls.get(repoId);
  if (known) return known;
  const repo = repoOf(repoId);
  const url = (n: number) => `${repo.url}/pull/${n}`;
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const pr = (p: Partial<PullRequestSummary> & Pick<PullRequestSummary, "number" | "title" | "head">): PullRequestSummary => ({
    url: url(p.number), state: "open", draft: false, author: "mkowalski", base: repo.defaultBranch, headSha: hash(p.head).toString(16).padStart(7, "0").slice(0, 7),
    updatedAt: at(30), closedAt: null, mergedAt: null, checks: [{ name: "tests", state: "success" }], checksState: "success", review: null, mergeable: "MERGEABLE", codevision: null, ...p,
  });
  const list: PullList = {
    defaultBranch: repo.defaultBranch,
    sample: true,
    open: [
      pr({ number: 7, title: "Fix: parameterise the invoice search query", head: "codevision/fix-invoice-search-sql-3f1", author: repo.fullName.split("/")[0], codevision: { kind: "fix", fixId: null }, updatedAt: at(12), review: "REVIEW_REQUIRED" }),
      pr({ number: 6, title: "Add CSV export for invoices", head: "feature/csv-export", author: "jnowak", updatedAt: at(95), review: "CHANGES_REQUESTED", mergeable: "CONFLICTING",
        checks: [{ name: "lint", state: "failure" }, { name: "tests", state: "pending" }, { name: "build", state: "success" }], checksState: "failure" }),
      pr({ number: 5, title: "Bump fastapi to 0.115", head: "deps/fastapi-0.115", author: "dependabot[bot]", draft: true, updatedAt: at(400), checks: [], checksState: null }),
    ],
    closed: [
      pr({ number: 4, title: "Fix: stop logging the database password", head: "codevision/fix-db-password-log-a21", state: "merged", mergedAt: at(1500), closedAt: at(1500), updatedAt: at(1500), review: "APPROVED", codevision: { kind: "fix", fixId: null } }),
      pr({ number: 3, title: "Try a different invoice number format", head: "feature/invoice-numbers", author: "jnowak", state: "closed", closedAt: at(3000), updatedAt: at(3000) }),
    ],
  };
  samplePulls.set(repoId, list);
  return list;
}

/** The line a sample finding points at in its sample file (mock findings carry an anchor, not a line). */
const sampleLine = (f: Finding) => f.line ?? locateAnchor(scannedText(f.repoId, f.filePath), f.anchor)?.startLine ?? 1;

/** A sample pull request's files: one-line changes on the lines the sample findings point at, so a review preview has
 * comments to show (and, for the files without one, a change elsewhere). */
function samplePullFiles(repoId: string, number: number): PullFile[] {
  const withFindings = new Set(db.findings.filter((f) => f.repoId === repoId).map((f) => f.filePath));
  const files = (seed.files[repoId] ?? []).filter((f) => f.language !== "markdown").sort((x, y) => Number(withFindings.has(y.path)) - Number(withFindings.has(x.path))).slice(0, number === 6 ? 3 : 2);
  return files.map((f) => {
    const lines = f.content.split("\n");
    const at = Math.min(lines.length, sampleLine(db.findings.find((x) => x.repoId === repoId && x.filePath === f.path) ?? ({ line: 2 } as Finding)));
    const patch = [`@@ -${at},1 +${at},1 @@`, `-${lines[at - 1] ?? ""}`, `+${(lines[at - 1] ?? "").trimEnd()}`].join("\n");
    return { path: f.path, status: "modified", additions: 1, deletions: 1, patch, clipped: false };
  });
}

export async function listPulls(repoId: string): Promise<PullList> {
  if (live) return apiJson<PullList>(`/repos/${repoId}/pulls`);
  await delay(260);
  return copy(samplePullList(repoId));
}

export async function pullFiles(repoId: string, number: number): Promise<{ number: number; files: PullFile[]; truncated: boolean }> {
  if (live) return apiJson(`/repos/${repoId}/pulls/${number}/files`);
  await delay(200);
  return { number, files: samplePullFiles(repoId, number), truncated: false };
}

/** Undo one of CodeVision's own pull requests (`confirm` false asks the server whether it can). */
export async function undoPull(repoId: string, number: number, confirm: boolean): Promise<PullUndo> {
  if (live) {
    const r = await apiJson<PullUndo>(`/repos/${repoId}/pulls/${number}/undo`, { method: "POST", body: { confirm } });
    findingsCache.delete(repoId);
    wroteToGitHub();
    return r;
  }
  await delay(400);
  const list = samplePullList(repoId);
  const i = list.open.findIndex((p) => p.number === number && p.codevision);
  if (i < 0) return { result: "merged", message: "Sample: this pull request is merged. Use Revert on GitHub to undo it." };
  if (!confirm) return { result: "confirm" };
  const [pr] = list.open.splice(i, 1);
  list.closed.unshift({ ...pr, state: "closed", closedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  return { result: "closed", message: `Sample: pull request #${number} is closed and its branch deleted. Nothing was written to GitHub (mock mode).` };
}

function sampleReviewPlan(repoId: string, number: number, findingIds: string[]): ReviewPlan {
  const changed = new Map(samplePullFiles(repoId, number).map((f) => [f.path, f]));
  const comments: ReviewPlan["comments"] = [];
  const skipped: ReviewPlan["skipped"] = [];
  for (const id of findingIds) {
    const f = must(db.findings.find((x) => x.id === id), "Finding");
    const file = changed.get(f.filePath);
    const added = new Set<number>();
    if (file?.patch) {
      let line = 0;
      for (const l of file.patch.split("\n")) {
        const m = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
        if (m) line = Number(m[1]);
        else if (l.startsWith("+")) added.add(line++);
        else if (!l.startsWith("-")) line++;
      }
    }
    const line = sampleLine(f);
    if (file && added.has(line)) {
      const tier = { deterministic: "Deterministic", ai: "AI suggestion", validated: "Validated" }[f.evidence];
      comments.push({ findingId: f.id, path: f.filePath, line, side: "RIGHT", body: `**CodeVision: ${f.title}** (${f.severity[0].toUpperCase()}${f.severity.slice(1)}, ${tier})\n\n${f.message}` });
    } else skipped.push({ findingId: f.id, title: f.title, path: f.filePath, line, reason: file ? `Line ${line} isn't a changed line in this pull request.` : "Its file isn't changed in this pull request." });
  }
  const body = `CodeVision found ${comments.length} issue${comments.length === 1 ? "" : "s"} on lines this pull request changes.`;
  return { number, headSha: null, event: "COMMENT", body, comments, skipped, digest: String(hash(JSON.stringify([number, body, comments]))), sample: true };
}

/** Every review comment exactly as it would be posted (masked), and the findings skipped because their line isn't changed. */
export async function previewReview(repoId: string, number: number, findingIds: string[]): Promise<ReviewPlan> {
  if (live) return apiJson<ReviewPlan>(`/repos/${repoId}/pulls/${number}/review/preview`, { method: "POST", body: { findingIds } });
  await delay(300);
  return sampleReviewPlan(repoId, number, findingIds);
}

/** Post the previewed comments as ONE review with event COMMENT (never approve or request changes). */
export async function postReview(repoId: string, number: number, findingIds: string[], digest: string): Promise<ReviewPosted> {
  if (live) return apiJson<ReviewPosted>(`/repos/${repoId}/pulls/${number}/review`, { method: "POST", body: { findingIds, digest } });
  await delay(500);
  const plan = sampleReviewPlan(repoId, number, findingIds);
  if (plan.digest !== digest) throw new Error("The comments changed since the preview. Preview them again.");
  if (!plan.comments.length) throw new Error("None of these findings is on a changed line of this pull request, so there is nothing to post.");
  const n = (sampleReviews.get(repoId) ?? 0) + 1;
  sampleReviews.set(repoId, n);
  return { result: "posted", url: null, posted: plan.comments.length, skipped: plan.skipped, sample: true };
}

/** What the GitHub connection allows, feature by feature, and why each permission is asked for. */
export async function getGitHubPermissions(): Promise<GitHubPermissions> {
  if (live) return apiJson<GitHubPermissions>("/github/permissions");
  await delay(120);
  const connected = Boolean(readSession()?.githubConnected);
  const features = SAMPLE_PERMISSIONS.map((f) => ({ ...f, granted: connected && (f.atSignIn || sampleGranted.has(f.id)) }));
  return { connected, login: connected ? "mkowalski" : null, granted: connected ? ["read:user", "repo", "user:email", ...[...sampleGranted].flatMap((id) => SAMPLE_PERMISSIONS.find((f) => f.id === id)?.scopes ?? [])] : [], features };
}

/** Mock: grant a feature's permission (live: the GitHub hand-off through connectGitHub(feature)). */
export async function grantSamplePermission(feature: string): Promise<void> {
  await delay(500);
  sampleGranted.add(feature);
}

const sampleGranted = new Set<string>();
const SAMPLE_PERMISSIONS: Omit<GitHubPermissions["features"][number], "granted">[] = [
  { id: "sign_in", scopes: ["read:user"], why: "Your GitHub name and avatar, so you can sign in with GitHub.", atSignIn: true },
  { id: "email", scopes: ["user:email"], why: "Your verified email address, so your account can be found and recovered.", atSignIn: true },
  {
    id: "public_write",
    scopes: ["public_repo"],
    why: "Only after you approve each one, create codevision/fix-* branches, pull requests, issues and pull request review comments on public repositories. CodeVision never pushes to a default branch, merges, approves or closes anyone's pull request. Asked the first time you open one.",
    atSignIn: false,
  },
  {
    id: "repositories",
    scopes: ["repo"],
    why: "Read your repositories, including private ones (clone them to scan, and show pull requests, branches, blame and line history), and, only after you approve each one, create codevision/fix-* branches, pull requests, issues and pull request review comments. CodeVision never pushes to a default branch, merges, approves or closes anyone's pull request.",
    atSignIn: true,
  },
  { id: "code_scanning", scopes: ["security_events"], why: "Upload CodeVision's findings to your repository's code scanning alerts (the Security tab on GitHub), and read back whether GitHub processed them. Asked only the first time you upload.", atSignIn: false },
];

// ── Blame and line history ──
// Live: GitHub at the scanned commit (cached per commit on the server). Mock: three sample commits over the sample file.

function sampleCommits(repoId: string): BlameCommit[] {
  const repo = repoOf(repoId);
  const day = (n: number) => new Date(Date.UTC(2026, 8, 1 + n, 9 + n, 15)).toISOString();
  return [
    { sha: "5e1d0a4c9b7f2e3a1d0c9b8a7f6e5d4c3b2a1f0e", short: "5e1d0a4", author: "mkowalski", date: day(0), message: "Create the service skeleton", url: `${repo.url}/commit/5e1d0a4` },
    { sha: "9b3c7e1f2a4d6c8e0b1a3c5e7d9f1b3d5f7a9c1e", short: "9b3c7e1", author: "jnowak", date: day(9), message: "Add invoice search\n\nSearch by customer name.", url: `${repo.url}/commit/9b3c7e1` },
    { sha: "a3f9c21d4e6f8a0b2c4d6e8f0a2b4c6d8e0f2a4b", short: "a3f9c21", author: "mkowalski", date: day(20), message: "Tidy logging", url: `${repo.url}/commit/a3f9c21` },
  ];
}

export async function getBlame(repoId: string, path: string): Promise<BlameResult> {
  if (live) return apiJson<BlameResult>(`/repos/${repoId}/blame?path=${encodeURIComponent(path)}`);
  await delay(160);
  const lines = scannedText(repoId, path).split("\n").length;
  const commits = sampleCommits(repoId);
  const ranges: BlameResult["ranges"] = [];
  for (let start = 1, i = 0; start <= lines; i++) {
    const end = Math.min(lines, start + 3 + ((i * 5) % 9));
    ranges.push({ start, end, commit: commits[i % commits.length] });
    start = end + 1;
  }
  return { commit: repoOf(repoId).commit, path, available: true, ranges, sample: true };
}

export async function getLineHistory(repoId: string, path: string, start: number, end: number): Promise<LineHistory> {
  if (live) return apiJson<LineHistory>(`/repos/${repoId}/line-history?path=${encodeURIComponent(path)}&start=${start}&end=${end}`);
  await delay(220);
  const commits = sampleCommits(repoId).reverse();
  return { commit: repoOf(repoId).commit, path, start, end, commits: commits.slice(0, 2 + ((start + end) % 2)), limited: false, ended: "created", sample: true };
}

export async function getCommitDiff(repoId: string, sha: string, path?: string): Promise<CommitDiff> {
  if (live) return apiJson<CommitDiff>(`/repos/${repoId}/commits/${sha}`);
  await delay(160);
  const c = must(sampleCommits(repoId).find((x) => x.sha === sha), "Commit");
  const text = path ? scannedText(repoId, path).split("\n") : [];
  const at = 1 + (hash(sha) % Math.max(1, text.length - 2));
  const patch = path ? [`@@ -${at},1 +${at},2 @@`, `-${text[at - 1] ?? ""}`, `+${text[at - 1] ?? ""}`, `+${text[at] ?? ""}`].join("\n") : null;
  return { ...c, files: path ? [{ path, status: "modified", additions: 2, deletions: 1, patch, clipped: false }] : [], sample: true };
}

// ── Branch switcher ──
// Live: the branches GitHub lists, and which have a scan here; switching shows that scan. Mock: the sample repository's
// branches, of which only the default branch (and any branch scanned in this tab) has a scan.

const sampleViewed = new Map<string, string>();

export async function listRepoBranches(repoId: string): Promise<BranchList> {
  if (live) return apiJson<BranchList>(`/repos/${repoId}/branches`);
  await delay(180);
  const repo = repoOf(repoId);
  const viewing = sampleViewed.get(repoId) ?? repo.defaultBranch;
  const scannedOn = new Set(db.queue.filter((j) => j.repoId === repoId && j.status === "done").map((j) => j.branch));
  scannedOn.add(repo.defaultBranch);
  const names = [...new Set([repo.defaultBranch, ...repo.branches, "codevision/fix-invoice-search-sql-3f1"])];
  const branches = names
    .map((name) => ({
      name, sha: hash(name).toString(16).padStart(7, "0").slice(0, 7), protected: name === repo.defaultBranch, default: name === repo.defaultBranch, fix: name.startsWith("codevision/fix-"),
      viewing: name === viewing, scanned: scannedOn.has(name) ? { jobId: `job_${repoId}_${name}`, commit: name === repo.defaultBranch ? repo.commit : hash(`${name}:scan`).toString(16).slice(0, 7), finishedAt: null } : null,
    }))
    .sort((x, y) => Number(!x.default) - Number(!y.default) || Number(x.fix) - Number(y.fix) || x.name.localeCompare(y.name));
  return { defaultBranch: repo.defaultBranch, viewing, branches, truncated: false, sample: true };
}

export async function viewBranch(repoId: string, branch: string): Promise<ViewBranchResult> {
  if (live) {
    const r = await apiJson<ViewBranchResult>(`/repos/${repoId}/view-branch`, { method: "POST", body: { branch } });
    if (r.result === "viewing") findingsCache.delete(repoId);
    return r;
  }
  await delay(200);
  const list = await listRepoBranches(repoId);
  const b = list.branches.find((x) => x.name === branch);
  if (!b?.scanned) return { result: "not_scanned", branch, message: `${branch} hasn't been scanned here yet. Scan it to see its files and findings.` };
  sampleViewed.set(repoId, branch);
  must(db.repos.find((r) => r.id === repoId), "Repository").viewedBranch = branch;
  return { result: "viewing", branch, commit: b.scanned.commit, scanId: b.scanned.jobId };
}

// ── Issues from findings ──
// Live: previewed on the server (masked, with a permalink at the scanned commit), opened with the preview's digest, one per
// finding fingerprint. Mock: a labelled sample; nothing is written to GitHub.

const sampleIssues = new Map<string, { number: number; url: string }>();

function sampleIssueDraft(f: Finding): Required<Omit<IssuePreview, "existing" | "sample">> {
  const repo = repoOf(f.repoId);
  const line = sampleLine(f);
  const permalink = `${repo.url}/blob/${repo.commit}/${f.filePath}#L${line}`;
  const tier = { deterministic: "Deterministic", ai: "AI suggestion", validated: "Validated" }[f.evidence];
  const what = [f.explanation.what, f.explanation.why, f.explanation.impact].filter(Boolean).join(" ") || f.message;
  const body = [
    `**${f.title}**`,
    "",
    `- Severity: ${f.severity[0].toUpperCase()}${f.severity.slice(1)}`,
    `- Evidence: ${tier}`,
    `- Where: [${f.filePath}#L${line}](${permalink}) at commit \`${repo.commit}\``,
    ...(f.ruleId ? [`- Rule: \`${f.ruleId}\``] : []),
    "",
    "### What and why",
    what,
    ...(f.explanation.howToFix ? ["", "### How to fix", f.explanation.howToFix] : []),
    "",
    "_Opened from CodeVision. The explanation is the finding's own text, with any secret masked._",
  ].join("\n");
  const title = `[CodeVision] ${f.severity[0].toUpperCase()}${f.severity.slice(1)}: ${f.title}`;
  return { title, body, permalink, digest: String(hash(title + body)) };
}

export async function previewIssue(findingId: string): Promise<IssuePreview> {
  if (live) return apiJson<IssuePreview>(`/findings/${findingId}/issue/preview`, { method: "POST" });
  await delay(200);
  const f = must(db.findings.find((x) => x.id === findingId), "Finding");
  const existing = sampleIssues.get(f.id) ?? null;
  return existing ? { existing, sample: true } : { existing: null, ...sampleIssueDraft(f), sample: true };
}

export async function openIssue(repoId: string, findingId: string, digest: string): Promise<IssueOpened> {
  if (live) {
    const r = await apiJson<IssueOpened>(`/findings/${findingId}/issue`, { method: "POST", body: { digest } });
    findingsCache.delete(repoId); // the finding now carries the issue's link
    return r;
  }
  await delay(400);
  const f = must(db.findings.find((x) => x.id === findingId), "Finding");
  const known = sampleIssues.get(f.id);
  if (known) return { result: "exists", ...known, sample: true };
  if (sampleIssueDraft(f).digest !== digest) throw new Error("The issue's text changed since the preview. Preview it again.");
  const number = 40 + sampleIssues.size;
  const issue = { number, url: `${repoOf(f.repoId).url}/issues/${number}` };
  sampleIssues.set(f.id, issue);
  f.issue = issue;
  return { result: "created", ...issue, sample: true };
}

// ── GitHub code scanning ──
// Live: the scan's open findings as SARIF to GitHub, after the developer confirmed what becomes visible; then GitHub's
// processing status. Mock: a labelled sample that "processes" on the first status read; nothing reaches GitHub.

const sampleUploads = new Map<string, CodeScanningUpload>();

export async function getCodeScanning(repoId: string): Promise<CodeScanningPreview> {
  if (live) return apiJson<CodeScanningPreview>(`/repos/${repoId}/code-scanning`);
  await delay(160);
  const repo = repoOf(repoId);
  const feature = repo.isPrivate ? "code_scanning" : "repositories";
  return {
    repository: repo.fullName, private: repo.isPrivate, commit: repo.commit, ref: `refs/heads/${repo.viewedBranch ?? repo.defaultBranch}`,
    results: db.findings.filter((f) => f.repoId === repoId && f.status === "open").length,
    visibleTo: `The open findings of this scan become code scanning alerts in ${repo.fullName} on GitHub (Security, then Code scanning): their titles, severities, rule names, files, lines and masked explanations. GitHub shows those alerts to everyone it lets see this repository's security alerts, and keeps them until they are fixed or dismissed there.`,
    permitted: Boolean(readSession()?.githubConnected) && (!repo.isPrivate || sampleGranted.has("code_scanning")),
    feature, last: sampleUploads.get(repoId) ?? null, sample: true,
  };
}

export async function uploadToCodeScanning(repoId: string): Promise<CodeScanningUpload> {
  if (live) return apiJson<CodeScanningUpload>(`/repos/${repoId}/code-scanning/uploads`, { method: "POST", body: { confirm: true } });
  await delay(500);
  const pre = await getCodeScanning(repoId);
  if (!pre.permitted) throw new Error("Uploading to code scanning needs GitHub's security events permission for this repository. Reconnect GitHub to grant it.");
  const now = new Date().toISOString();
  const up: CodeScanningUpload = { id: `upload_${repoId}_${Date.now()}`, status: "pending", commit: pre.commit, ref: pre.ref, results: pre.results, errors: [], createdAt: now, updatedAt: now };
  sampleUploads.set(repoId, up);
  return copy(up);
}

export async function codeScanningStatus(repoId: string, uploadId: string): Promise<CodeScanningUpload> {
  if (live) return apiJson<CodeScanningUpload>(`/repos/${repoId}/code-scanning/uploads/${uploadId}`);
  await delay(300);
  const up = must(sampleUploads.get(repoId), "Upload");
  Object.assign(up, { status: "complete", updatedAt: new Date().toISOString() });
  return copy(up);
}
