"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, Cloud, Eye, MessageSquare, Paperclip, ScrollText, Search, Send, ShieldAlert, Users } from "lucide-react";
import { Badge, Button, ErrorState, Skeleton } from "@/components/ui";
import * as api from "@/services/api";
import { cn } from "@/lib/cn";
import { useFlip } from "@/lib/flip";
import { formatCount, localizeTimes } from "@/lib/format";
import { useApp } from "@/store/app";
import type { AdminCloudLane, AdminCloudProvider, AdminAuditRow, AdminFeedback, AdminFeedbackRow, AdminUser, AdminUsers, FeedbackStatus, FeedbackType, LimitValues, Paged, ReplyPreview } from "@/lib/types";

// The admin panel: feedback (filter, search, open, change status, notes, reply by email), users (sign-in methods, activity,
// usage per lane and window, limit overrides with a reason), the cloud allowance per lane with each provider's health (never a
// name) and the audit log (read-only). Only for accounts in the server's
// ADMIN_EMAILS: the server refuses everyone else (403) whatever this page shows. Times are the viewer's local time.

type Tab = "feedback" | "users" | "cloud" | "audit";
const TABS: { id: Tab; label: string; icon: typeof Users }[] = [
  { id: "feedback", label: "Feedback", icon: MessageSquare },
  { id: "users", label: "Users", icon: Users },
  { id: "cloud", label: "Cloud", icon: Cloud },
  { id: "audit", label: "Audit log", icon: ScrollText },
];
const TYPE_LABEL: Record<FeedbackType, string> = { bug: "Bug report", feature: "Feature request", account: "Account and sign-in", general: "General feedback" };
const STATUS: Record<FeedbackStatus, { label: string; tone: "info" | "warning" | "neutral" | "success" }> = {
  new: { label: "New", tone: "info" },
  in_review: { label: "In review", tone: "warning" },
  planned: { label: "Planned", tone: "neutral" },
  done: { label: "Done", tone: "success" },
  closed: { label: "Closed", tone: "neutral" },
};
const EMAIL_STATUS: Record<AdminFeedback["emailStatus"], string> = {
  not_configured: "No email sent (this server doesn't send email)",
  queued: "Emails queued",
  sent: "Notification and confirmation sent",
  failed: "Email failed",
};
const when = (iso: string | null) => (iso ? localizeTimes(iso) : "—");
const input = "h-8.5 rounded-field border border-border bg-bg px-3 text-body text-text outline-none placeholder:text-dim hover:border-border-strong focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus";
const area = "w-full resize-y rounded-md border border-border bg-bg px-3 py-2 text-body leading-relaxed text-text outline-none placeholder:text-dim hover:border-border-strong focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus";

function Card({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <section aria-label={label} className={cn("animate-rise rounded-md border border-border bg-surface", className)}>
      {children}
    </section>
  );
}

function Pager({ data, onPage, what }: { data: Paged<unknown>; onPage: (p: number) => void; what: string }) {
  return (
    <nav aria-label={`${what} pages`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
      <span className="text-callout text-muted">
        {formatCount(data.total)} {what.toLowerCase()} · page {data.page} of {data.pages}
      </span>
      <span className="flex gap-2">
        <Button size="sm" icon={ChevronLeft} disabled={data.page <= 1} onClick={() => onPage(data.page - 1)}>
          Previous
        </Button>
        <Button size="sm" iconRight={ChevronRight} disabled={data.page >= data.pages} onClick={() => onPage(data.page + 1)}>
          Next
        </Button>
      </span>
    </nav>
  );
}

/** Loads `load()` whenever `key` changes; `null` while loading, an Error when it failed. */
function useLoad<T>(load: () => Promise<T>, key: string): [T | Error | null, (v: T) => void, () => void] {
  const [value, setValue] = useState<{ key: string; v: T | Error } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    load().then(
      (v) => live && setValue({ key, v }),
      (e) => live && setValue({ key, v: e instanceof Error ? e : new Error(String(e)) }),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` says when to load again
  }, [key, attempt]);
  return [value && value.key === key ? value.v : null, (v) => setValue({ key, v }), () => setAttempt((n) => n + 1)];
}

export function AdminPage({ initialTab, initialFeedback }: { initialTab?: string; initialFeedback?: string }) {
  const router = useRouter();
  const user = useApp((s) => s.user);
  const [tab, setTab] = useState<Tab>(TABS.some((t) => t.id === initialTab) ? (initialTab as Tab) : "feedback");
  const refs = useRef<(HTMLButtonElement | null)[]>([]);

  if (!user) return null;
  if (!user.admin)
    return (
      <div className="flex flex-col gap-6 px-4 py-6 sm:px-10 sm:py-8">
        <h1 className="text-title-1 font-semibold tracking-[-0.01em]">Admin</h1>
        <Card className="flex max-w-xl flex-col items-start gap-2 px-5 py-5">
          <ShieldAlert size={20} className="text-muted" aria-hidden />
          <p className="text-body font-medium">This page is for admins</p>
          <p className="text-callout text-muted">Your account isn&apos;t in this server&apos;s admin list, so nothing here is shown and the server refuses its API.</p>
        </Card>
      </div>
    );

  const go = (id: Tab) => {
    setTab(id);
    router.replace(`/admin?tab=${id}`, { scroll: false });
  };
  const onKey = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    const to = e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : d ? (i + d + TABS.length) % TABS.length : -1;
    if (to < 0) return;
    e.preventDefault();
    go(TABS[to].id);
    refs.current[to]?.focus();
  };

  return (
    <div className="flex flex-col gap-5 px-4 py-6 sm:px-10 sm:py-8">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-title-1 font-semibold tracking-[-0.01em]">Admin</h1>
        <p className="text-body text-muted">Feedback, accounts and the audit log. Every change here is written to the audit log.</p>
      </header>
      <div role="tablist" aria-label="Admin sections" className="flex gap-1 overflow-x-auto border-b border-border pb-2 [scrollbar-width:none]">
        {TABS.map((t, i) => (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            id={`admin-tab-${t.id}`}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            aria-controls={`admin-panel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => go(t.id)}
            onKeyDown={(e) => onKey(e, i)}
            className={cn(
              "flex h-9 shrink-0 items-center gap-2 rounded-md px-3 text-body whitespace-nowrap transition-colors",
              tab === t.id ? "bg-accent/12 font-medium text-text" : "text-muted hover:bg-hover hover:text-text",
            )}
          >
            <t.icon size={15} className={tab === t.id ? "text-link" : undefined} aria-hidden />
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`admin-panel-${tab}`} aria-labelledby={`admin-tab-${tab}`} tabIndex={-1} className="flex min-w-0 animate-fade flex-col gap-5 outline-none">
        {tab === "feedback" && <FeedbackTab initial={initialFeedback} />}
        {tab === "users" && <UsersTab />}
        {tab === "cloud" && <CloudTab />}
        {tab === "audit" && <AuditTab />}
      </div>
    </div>
  );
}

// ── Feedback ─────────────────────────────────────────────────

function FeedbackTab({ initial }: { initial?: string }) {
  const ids = useId();
  const [filters, setFilters] = useState({ type: "", status: "", q: "", page: 1 });
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<string | null>(initial ?? null);
  const [list, , retry] = useLoad(() => api.adminListFeedback(filters), JSON.stringify(filters));
  const set = (k: "type" | "status", v: string) => setFilters({ ...filters, [k]: v, page: 1 });
  // When the list changes (a filter, a status changed in the detail), rows that stay slide to their new place.
  const listRef = useRef<HTMLUListElement>(null);
  useFlip(listRef, list && !(list instanceof Error) ? list.items.map((f: AdminFeedbackRow) => f.id).join(",") : "");

  return (
    <>
      <form
        role="search"
        aria-label="Filter feedback"
        onSubmit={(e) => {
          e.preventDefault();
          setFilters({ ...filters, q: search, page: 1 });
        }}
        className="flex flex-wrap items-end gap-3"
      >
        <label className="flex flex-col gap-1 text-callout text-muted">
          Type
          <select value={filters.type} onChange={(e) => set("type", e.target.value)} className={cn(input, "pr-8")}>
            <option value="">All types</option>
            {Object.entries(TYPE_LABEL).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-callout text-muted">
          Status
          <select value={filters.status} onChange={(e) => set("status", e.target.value)} className={cn(input, "pr-8")}>
            <option value="">All statuses</option>
            {Object.entries(STATUS).map(([v, s]) => (
              <option key={v} value={v}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor={`${ids}-q`} className="sr-only">
          Search feedback
        </label>
        <span className="flex min-w-0 flex-1 gap-2 basis-64">
          <input id={`${ids}-q`} type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search text or email" className={cn(input, "min-w-0 flex-1")} />
          <Button type="submit" size="sm" icon={Search} className="h-8.5">
            Search
          </Button>
        </span>
      </form>

      <Card label="Feedback list">
        {list === null ? (
          <div role="status" aria-busy="true" aria-label="Loading feedback" className="flex flex-col gap-2 p-5">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : list instanceof Error ? (
          <ErrorState title="Couldn't load feedback" description={list.message} onRetry={retry} reportable={false} />
        ) : list.items.length === 0 ? (
          <p className="px-5 py-6 text-body text-muted">{filters.q || filters.type || filters.status ? "No feedback matches these filters." : "No feedback yet."}</p>
        ) : (
          <>
            <ul ref={listRef} className="divide-y divide-border">
              {list.items.map((f: AdminFeedbackRow) => (
                <li key={f.id} data-flip={f.id}>
                  <button
                    type="button"
                    aria-current={open === f.id || undefined}
                    onClick={() => setOpen(f.id)}
                    className={cn("flex w-full flex-col gap-1 px-5 py-3 text-left transition-colors hover:bg-hover", open === f.id && "bg-accent/8")}
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <Badge tone={STATUS[f.status].tone}>{STATUS[f.status].label}</Badge>
                      <span className="text-callout font-medium">{TYPE_LABEL[f.type]}</span>
                      <span className="text-caption text-dim">
                        {when(f.createdAt)} · {f.email ?? "no email"}
                      </span>
                      {f.attachments > 0 && (
                        <span className="flex items-center gap-1 text-caption text-dim">
                          <Paperclip size={12} aria-hidden />
                          {f.attachments} screenshot{f.attachments === 1 ? "" : "s"}
                        </span>
                      )}
                    </span>
                    <span className="line-clamp-2 text-body text-text">{f.excerpt}</span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="border-t border-border">
              <Pager data={list} what="Reports" onPage={(p) => setFilters({ ...filters, page: p })} />
            </div>
          </>
        )}
      </Card>

      {open && <FeedbackDetail key={open} id={open} onChanged={retry} />}
    </>
  );
}

function FeedbackDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const ids = useId();
  const [data, setData, retry] = useLoad(() => api.adminGetFeedback(id), id);
  const [note, setNote] = useState("");
  const [reply, setReply] = useState("");
  const [preview, setPreview] = useState<ReplyPreview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const headRef = useRef<HTMLHeadingElement>(null);
  const shown = data !== null && !(data instanceof Error);

  useEffect(() => {
    if (shown) headRef.current?.focus(); // once, when the report opens: not after each change made in it
  }, [shown]);

  if (data === null)
    return (
      <Card className="p-5" label="Report">
        <div role="status" aria-busy="true" aria-label="Loading the report">
          <Skeleton className="h-40" />
        </div>
      </Card>
    );
  if (data instanceof Error) return <ErrorState title="Couldn't open the report" description={data.message} onRetry={retry} reportable={false} className="rounded-md border border-border bg-surface" />;

  const act = async (what: string, run: () => Promise<AdminFeedback>, ok: string) => {
    setBusy(what);
    setMessage(null);
    try {
      setData(await run());
      setMessage({ ok: true, text: ok });
      onChanged();
      return true;
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : "That didn't work." });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const d = data;
  return (
    <Card label={`Report ${d.id}`} className="divide-y divide-border">
      <div className="flex flex-col gap-2 px-5 py-4">
        <h2 ref={headRef} tabIndex={-1} className="text-title-3 font-semibold outline-none">
          {TYPE_LABEL[d.type]} · <span className="font-mono text-callout font-normal text-muted">{d.id}</span>
        </h2>
        <p className="text-callout text-muted">
          From {d.user.name ?? "a deleted account"} ({d.email ?? "no email"}) · received {when(d.createdAt)} · {EMAIL_STATUS[d.emailStatus]}
        </p>
        <label className="flex flex-wrap items-center gap-2 text-callout text-muted">
          Status
          <select
            value={d.status}
            disabled={busy !== null}
            onChange={(e) => void act("status", () => api.adminSetStatus(d.id, e.target.value as FeedbackStatus), `Status set to ${STATUS[e.target.value as FeedbackStatus].label}.`)}
            className={cn(input, "pr-8")}
          >
            {Object.entries(STATUS).map(([v, s]) => (
              <option key={v} value={v}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <p role="status" className={cn("text-callout", message?.ok ? "text-success" : "text-error", !message && "sr-only")}>
          {message?.text ?? ""}
        </p>
      </div>

      <div className="flex flex-col gap-2 px-5 py-4">
        <h3 className="text-body font-medium">Description</h3>
        <p className="text-body whitespace-pre-wrap break-words">{d.description}</p>
        {d.steps && (
          <>
            <h3 className="mt-2 text-body font-medium">Steps to reproduce</h3>
            <p className="text-body whitespace-pre-wrap break-words">{d.steps}</p>
          </>
        )}
      </div>

      {d.attachments.length > 0 && (
        <div className="flex flex-col gap-2 px-5 py-4">
          <h3 className="text-body font-medium">Screenshots</h3>
          <ul className="flex flex-wrap gap-3">
            {d.attachments.map((a, i) => (
              <li key={a.id} className="flex max-w-full flex-col gap-1">
                {/* eslint-disable-next-line @next/next/no-img-element -- a stored screenshot as a data URL */}
                <img src={a.dataUrl} alt={`Screenshot ${i + 1} of the report`} className="max-h-72 max-w-full rounded-sm border border-border object-contain" />
                <span className="text-caption text-dim">
                  {a.contentType.replace("image/", "").toUpperCase()} · {Math.max(1, Math.round(a.size / 1024))} KB{a.width ? ` · ${a.width}×${a.height}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-col gap-2 px-5 py-4">
        <h3 className="text-body font-medium">Diagnostics</h3>
        {d.diagnostics ? (
          <pre className="max-h-64 overflow-auto rounded-md border border-border bg-sunken p-3 font-mono text-caption whitespace-pre-wrap break-all text-muted">{JSON.stringify(d.diagnostics, null, 2)}</pre>
        ) : (
          <p className="text-callout text-muted">None attached.</p>
        )}
      </div>

      <div className="flex flex-col gap-3 px-5 py-4">
        <h3 className="text-body font-medium">Notes and replies</h3>
        {d.notes.length === 0 ? (
          <p className="text-callout text-muted">No notes yet. Notes are internal: the sender never sees them.</p>
        ) : (
          <ol className="flex flex-col gap-2">
            {d.notes.map((n) => (
              <li key={n.id} className="rounded-md border border-border bg-bg px-3 py-2">
                <p className="text-caption text-dim">
                  {n.kind === "reply" ? "Reply emailed" : "Internal note"} · {n.author ?? "a former admin"} · {when(n.createdAt)}
                </p>
                <p className="text-body whitespace-pre-wrap break-words">{n.text}</p>
              </li>
            ))}
          </ol>
        )}
        <label htmlFor={`${ids}-note`} className="text-callout font-medium">
          Add an internal note
        </label>
        <textarea id={`${ids}-note`} value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={4000} className={area} />
        <div>
          <Button
            size="sm"
            loading={busy === "note"}
            disabled={!note.trim() || busy !== null}
            onClick={async () => (await act("note", () => api.adminAddNote(d.id, note), "Note added.")) && setNote("")}
          >
            Add note
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-3 px-5 py-4">
        <h3 className="text-body font-medium">Reply by email</h3>
        {!d.emailEnabled ? (
          <p className="text-callout text-muted">Email isn&apos;t set up on this server (SMTP_HOST and SMTP_FROM), so replies can&apos;t be sent. You can still preview one.</p>
        ) : !d.email ? (
          <p className="text-callout text-muted">This report has no email address to reply to.</p>
        ) : null}
        <label htmlFor={`${ids}-reply`} className="text-callout font-medium">
          Reply to {d.email ?? "the sender"}
        </label>
        <textarea
          id={`${ids}-reply`}
          value={reply}
          onChange={(e) => {
            setReply(e.target.value);
            setPreview(null);
          }}
          rows={4}
          maxLength={4000}
          className={area}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            icon={Eye}
            loading={busy === "preview"}
            disabled={!reply.trim() || busy !== null}
            onClick={async () => {
              setBusy("preview");
              setMessage(null);
              try {
                setPreview(await api.adminPreviewReply(d.id, reply));
              } catch (e) {
                setMessage({ ok: false, text: e instanceof Error ? e.message : "The preview failed." });
              } finally {
                setBusy(null);
              }
            }}
          >
            Preview reply
          </Button>
        </div>
        {preview && (
          <section aria-label="Reply preview" className="flex flex-col gap-2 rounded-md border border-border bg-bg px-4 py-3">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-callout">
              <dt className="text-muted">To</dt>
              <dd className="break-all">{preview.to ?? "—"}</dd>
              <dt className="text-muted">Subject</dt>
              <dd>{preview.subject}</dd>
            </dl>
            <pre className="max-h-64 overflow-auto font-sans text-body whitespace-pre-wrap break-words">{preview.body}</pre>
            <div>
              <Button
                size="sm"
                variant="primary"
                icon={Send}
                loading={busy === "reply"}
                disabled={!preview.canSend || busy !== null}
                onClick={async () => (await act("reply", () => api.adminSendReply(d.id, reply), `Reply sent to ${preview.to}.`)) && (setReply(""), setPreview(null))}
              >
                Send reply
              </Button>
              {!preview.canSend && <p className="mt-2 text-callout text-muted">Sending is off: this server doesn&apos;t send email, or the report has no address.</p>}
            </div>
          </section>
        )}
      </div>
    </Card>
  );
}

// ── Users ────────────────────────────────────────────────────

const LANE_SHORT: Record<string, string> = { scan: "Code review and security", assistant: "Assistant" };
const LIMIT_KEYS: (keyof LimitValues)[] = ["scan_5h", "scan_7d", "assistant_5h", "assistant_7d"];
const LIMIT_LABEL: Record<keyof LimitValues, string> = { scan_5h: "Code review and security, 5-hour", scan_7d: "Code review and security, weekly", assistant_5h: "Assistant, 5-hour", assistant_7d: "Assistant, weekly" };

function UsersTab() {
  const ids = useId();
  const [query, setQuery] = useState({ q: "", page: 1 });
  const [search, setSearch] = useState("");
  const [data, setData, retry] = useLoad(() => api.adminListUsers(query), JSON.stringify(query));
  const replace = useCallback(
    (u: AdminUser) => {
      if (data && !(data instanceof Error)) setData({ ...data, items: data.items.map((x) => (x.id === u.id ? u : x)) });
    },
    [data, setData],
  );

  return (
    <>
      <form
        role="search"
        aria-label="Find an account"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery({ q: search, page: 1 });
        }}
        className="flex gap-2"
      >
        <label htmlFor={`${ids}-q`} className="sr-only">
          Search accounts
        </label>
        <input id={`${ids}-q`} type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, email or GitHub login" className={cn(input, "min-w-0 flex-1 sm:max-w-sm")} />
        <Button type="submit" size="sm" icon={Search} className="h-8.5">
          Search
        </Button>
      </form>
      {data === null ? (
        <div role="status" aria-busy="true" aria-label="Loading accounts">
          <Skeleton className="h-32 rounded-md" />
        </div>
      ) : data instanceof Error ? (
        <ErrorState title="Couldn't load accounts" description={data.message} onRetry={retry} reportable={false} className="rounded-md border border-border bg-surface" />
      ) : data.items.length === 0 ? (
        <p className="text-body text-muted">No account matches.</p>
      ) : (
        <>
          <ul className="flex flex-col gap-4">
            {data.items.map((u) => (
              <li key={u.id}>
                <UserCard user={u} defaults={data.defaults} onSaved={replace} />
              </li>
            ))}
          </ul>
          <Card>
            <Pager data={data} what="Accounts" onPage={(p) => setQuery({ ...query, page: p })} />
          </Card>
        </>
      )}
    </>
  );
}

function UserCard({ user: u, defaults, onSaved }: { user: AdminUser; defaults: AdminUsers["defaults"]; onSaved: (u: AdminUser) => void }) {
  const ids = useId();
  const [values, setValues] = useState<Record<keyof LimitValues, string>>(() => Object.fromEntries(LIMIT_KEYS.map((k) => [k, u.override?.[k] != null ? String(u.override[k]) : ""])) as Record<keyof LimitValues, string>);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const save = async (clear: boolean) => {
    if (!reason.trim()) {
      setMessage({ ok: false, text: "Give a reason for the change." });
      return;
    }
    const parsed = Object.fromEntries(LIMIT_KEYS.map((k) => [k, clear || values[k].trim() === "" ? null : Number(values[k])])) as LimitValues;
    if (Object.values(parsed).some((v) => v !== null && (!Number.isInteger(v) || v < 0))) {
      setMessage({ ok: false, text: "Limits are whole numbers of tokens, 0 or more." });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const saved = await api.adminSetLimits(u.id, { ...parsed, reason });
      onSaved(saved);
      if (clear) setValues({ scan_5h: "", scan_7d: "", assistant_5h: "", assistant_7d: "" });
      setReason("");
      setMessage({ ok: true, text: clear ? "Limits are back to the server defaults." : "Limits saved; they apply to the next model call." });
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : "Saving failed." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card label={u.name} className="divide-y divide-border">
      <div className="flex flex-col gap-1 px-5 py-4">
        <p className="flex flex-wrap items-center gap-2">
          <span className="text-body font-medium">{u.name}</span>
          {u.admin && <Badge tone="info">Admin</Badge>}
          {u.signInMethods.map((m) => (
            <Badge key={m} tone="neutral">
              {m === "github" ? "GitHub" : "Google"}
            </Badge>
          ))}
        </p>
        <p className="text-callout break-all text-muted">{u.email ?? "No email"}{u.githubLogin ? ` · @${u.githubLogin}` : ""}</p>
        <p className="text-caption text-dim">
          Created {when(u.createdAt)} · last active {when(u.lastActive)}
        </p>
      </div>
      <div className="grid gap-x-6 gap-y-1 px-5 py-3 sm:grid-cols-2">
        {u.usage.lanes.flatMap((lane) =>
          lane.windows.map((w) => (
            <p key={`${lane.lane}-${w.window}`} className="text-callout">
              <span className="text-muted">
                {LANE_SHORT[lane.lane]}, {w.label}:
              </span>{" "}
              <span className="font-mono tabular-nums">
                {formatCount(w.used)} / {formatCount(w.limit)}
              </span>{" "}
              <span className={cn(w.percentRemaining <= 10 ? "text-error" : w.percentRemaining <= 20 ? "text-warning" : "text-muted")}>({w.percentRemaining}% left)</span>
            </p>
          )),
        )}
      </div>
      <details className="px-5 py-3">
        <summary className="cursor-pointer text-callout text-muted hover:text-text">
          {u.override ? `Limits set by an admin: ${u.override.reason}` : "Change limits (server defaults now)"}
        </summary>
        <div className="mt-3 flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            {LIMIT_KEYS.map((k) => {
              const [lane, w] = k.split("_") as ["scan" | "assistant", "5h" | "7d"];
              return (
                <label key={k} className="flex flex-col gap-1 text-callout text-muted">
                  {LIMIT_LABEL[k]} (tokens)
                  <input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    step={1000}
                    value={values[k]}
                    placeholder={`Default ${formatCount(defaults[lane][w])}`}
                    onChange={(e) => setValues({ ...values, [k]: e.target.value })}
                    className={cn(input, "font-mono")}
                  />
                </label>
              );
            })}
          </div>
          <label htmlFor={`${ids}-reason`} className="text-callout font-medium">
            Reason <span className="font-normal text-muted">(required; kept with the change and in the audit log)</span>
          </label>
          <input id={`${ids}-reason`} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} className={input} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" loading={busy} disabled={busy} onClick={() => void save(false)}>
              Save limits
            </Button>
            {u.override && (
              <Button size="sm" disabled={busy} onClick={() => void save(true)}>
                Back to defaults
              </Button>
            )}
          </div>
          <p role="status" className={cn("text-callout", message?.ok ? "text-success" : "text-error", !message && "sr-only")}>
            {message?.text ?? ""}
          </p>
        </div>
      </details>
    </Card>
  );
}

// ── Audit log ────────────────────────────────────────────────

const LANE_STATE: Record<AdminCloudLane["state"], { label: string; tone: "success" | "warning" | "error" }> = {
  ok: { label: "Within its share", tone: "success" },
  warning: { label: "Running low", tone: "warning" },
  stopped: { label: "New work stopped", tone: "error" },
};
const CLOUD_STATE: Record<AdminCloudProvider["state"], { label: string; tone: "success" | "warning" | "error" | "neutral" }> = {
  ok: { label: "Working", tone: "success" },
  not_used_yet: { label: "Not used yet", tone: "neutral" },
  resting: { label: "Resting", tone: "warning" },
  quota: { label: "Quota used up", tone: "error" },
  key_rejected: { label: "Cloud key rejected", tone: "error" },
  needs_configuration: { label: "Needs configuration", tone: "error" },
};
const ERROR_WORD: Record<string, string> = { rate_limit: "rate limits", outage: "outages", auth: "rejected keys", quota: "quota", model: "configuration" };

function CloudTab() {
  const [data, , retry] = useLoad(() => api.adminCloud(), "cloud");
  if (data === null) return <Skeleton className="h-40" />;
  if (data instanceof Error) return <ErrorState title="Couldn't load the cloud status" description={data.message} onRetry={retry} reportable={false} />;
  return (
    <>
      {data.configured ? (
        <div className="grid gap-4 md:grid-cols-2">
          {data.lanes.map((l) => (
            <Card key={l.lane} label={`${l.label} allowance`} className="flex min-w-0 flex-col gap-2.5 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-headline font-semibold">{l.label}</h2>
                <Badge tone={LANE_STATE[l.state].tone}>{LANE_STATE[l.state].label}</Badge>
              </div>
              <div role="meter" aria-label={`${l.label}: share used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, l.percentUsed)} className="h-1.5 overflow-hidden rounded-full bg-hover">
                <div className={cn("h-full rounded-full", l.state === "ok" ? "bg-accent" : l.state === "warning" ? "bg-warning" : "bg-error")} style={{ width: `${Math.min(100, l.percentUsed)}%` }} />
              </div>
              <p className="text-callout text-muted">
                {l.percentUsed}% used · {l.percentRemaining}% left
              </p>
              <p className="text-callout text-muted">
                {formatCount(l.used)} of {formatCount(l.share)} tokens · {formatCount(l.remaining)} left
              </p>
            </Card>
          ))}
        </div>
      ) : (
        <Card label="Cloud allowance" className="p-5">
          <p className="text-body text-muted">No cloud allowance is set on this server, so no lane share applies.</p>
        </Card>
      )}
      {data.providers.map((p) => (
        <Card key={p.label} label={`${p.label} health`} className="flex min-w-0 flex-col gap-2 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-headline font-semibold">{p.label}</h2>
            <Badge tone={CLOUD_STATE[p.state].tone}>{CLOUD_STATE[p.state].label}</Badge>
          </div>
          <p className="text-callout text-muted">
            {p.latencyMs === null ? "No answer measured yet" : `Last answer took ${formatCount(p.latencyMs)} ms`} · last success {when(p.lastSuccess)}
          </p>
          <p className="text-callout text-muted">
            Errors since this server started:{" "}
            {Object.keys(p.errors).length
              ? Object.entries(p.errors)
                  .map(([k, n]) => `${formatCount(n)} ${ERROR_WORD[k] ?? "other"}`)
                  .join(" · ")
              : "none"}
          </p>
        </Card>
      ))}
    </>
  );
}

function AuditTab() {
  const ids = useId();
  const [query, setQuery] = useState({ action: "", user: "", page: 1 });
  const [draft, setDraft] = useState({ action: "", user: "" });
  const [data, , retry] = useLoad(() => api.adminAudit(query), JSON.stringify(query));

  return (
    <>
      <form
        role="search"
        aria-label="Filter the audit log"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery({ ...draft, page: 1 });
        }}
        className="flex flex-wrap items-end gap-3"
      >
        <label htmlFor={`${ids}-action`} className="flex flex-col gap-1 text-callout text-muted">
          Action starts with
          <input id={`${ids}-action`} value={draft.action} onChange={(e) => setDraft({ ...draft, action: e.target.value })} placeholder="admin." className={cn(input, "font-mono")} />
        </label>
        <label htmlFor={`${ids}-user`} className="flex flex-col gap-1 text-callout text-muted">
          Account id
          <input id={`${ids}-user`} value={draft.user} onChange={(e) => setDraft({ ...draft, user: e.target.value })} className={cn(input, "font-mono")} />
        </label>
        <Button type="submit" size="sm" icon={Search} className="h-8.5">
          Apply
        </Button>
      </form>
      <Card label="Audit log">
        {data === null ? (
          <div role="status" aria-busy="true" aria-label="Loading the audit log" className="p-5">
            <Skeleton className="h-32" />
          </div>
        ) : data instanceof Error ? (
          <ErrorState title="Couldn't load the audit log" description={data.message} onRetry={retry} reportable={false} />
        ) : data.items.length === 0 ? (
          <p className="px-5 py-6 text-body text-muted">No entries match.</p>
        ) : (
          <>
            <ol className="divide-y divide-border">
              {data.items.map((r: AdminAuditRow) => (
                <li key={r.id} className="flex flex-col gap-1 px-5 py-3">
                  <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className="font-mono text-callout font-medium break-all">{r.action}</span>
                    <span className="text-caption text-dim">{when(r.at)}</span>
                  </p>
                  <p className="font-mono text-caption break-all text-muted">
                    account {r.userId ?? "—"} · target {r.targetId ?? "—"} · request {r.requestId ?? "—"}
                  </p>
                  {r.detail && Object.keys(r.detail).length > 0 && <p className="font-mono text-caption break-all text-muted">{JSON.stringify(r.detail)}</p>}
                </li>
              ))}
            </ol>
            <div className="border-t border-border">
              <Pager data={data} what="Entries" onPage={(p) => setQuery({ ...query, page: p })} />
            </div>
          </>
        )}
      </Card>
    </>
  );
}
