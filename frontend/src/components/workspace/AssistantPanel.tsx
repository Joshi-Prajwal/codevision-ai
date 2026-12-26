"use client";

// The chat assistant (Beta), inside the chat panel: a header with the privacy mode, the approval mode, the token meter, the
// pull-request counter and Stop; the conversation as turns (thoughts, a plan checklist, a terminal-style tool log, approval
// cards and the answer); and the composer. It shows only what the server reported: a pull request, an undo or a re-check
// appears as done only once the result says so.

import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Clock,
  Copy,
  Download,
  Ellipsis,
  FileInput,
  Pencil,
  Plus,
  Settings2,
  Trash2,
  Ban,
  Check,
  CircleAlert,
  CircleCheck,
  Circle,
  CircleDashed,
  CircleSlash,
  ExternalLink,
  GitPullRequest,
  ListChecks,
  Loader,
  MessageSquareWarning,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
  X,
  Info,
} from "lucide-react";
import { Badge, Button, Dropdown, EmptyState, ErrorState, IconButton, Modal, ProgressBar, toast, type DropdownItem } from "@/components/ui";
import { ACTIONS, Composer, withReferences, type Action, type Ref } from "@/components/assistant/Composer";
import { History } from "@/components/assistant/History";
import { useBindingHint } from "@/components/shell/shortcuts";
import * as api from "@/services/api";
import { IssueControl } from "./IssueControl";
import { cn } from "@/lib/cn";
import type { AssistantAction, AssistantApprovalMode, AssistantEffort, AssistantPlanStep, AssistantPrivacyMode } from "@/lib/types";
import { useApp } from "@/store/app";
import { useAssistant, type Turn, type TurnItem } from "@/store/assistant";
import { useOneShot } from "@/store/oneShot";
import { useSettings } from "@/store/settings";
import { useWorkspace } from "@/store/workspace";
import { ChangeSetCard } from "./ChangeSet";
import { RichText } from "./FindingsPanel";

const APPROVAL_LABEL: Record<AssistantApprovalMode, string> = { manual: "Manual", assisted: "Assisted auto", full: "Full auto" };
const compact = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

// ── Markdown (headings, paragraphs, lists, bold, inline and fenced code) ─────

function Inline({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\*\*[^*]+\*\*)/).map((part, i) =>
        part.startsWith("**") && part.endsWith("**") ? (
          <strong key={i} className="font-semibold text-text">
            {part.slice(2, -2)}
          </strong>
        ) : (
          <RichText key={i} text={part} />
        ),
      )}
    </>
  );
}

/** Put a code block into the open file, as an unsaved edit: over the selected lines, else after the cursor's line. It goes
 * through Source Control like any edit, and a pull request still needs the developer's approval. */
function applyToEditor(code: string) {
  const s = useWorkspace.getState();
  const key = s.activeTab;
  const buffer = key ? s.buffers[key] : undefined;
  if (!key || !buffer) return toast("Open the file to apply it to", { description: "Nothing was changed." });
  const lines = buffer.content.split("\n");
  const sel = s.selection;
  const at = sel ? sel.startLine - 1 : (s.cursor?.line ?? lines.length);
  lines.splice(at, sel ? sel.endLine - sel.startLine + 1 : 0, ...code.replace(/\n$/, "").split("\n"));
  s.editBuffer(key, lines.join("\n"));
  toast(`Applied to ${buffer.path.split("/").pop()} (not saved)`, { description: "Review it, save it, then commit it in Source Control. A pull request still needs your approval." });
}

function CodeBlock({ code, actions }: { code: string; actions: boolean }) {
  return (
    <div className="group/code relative">
      {/* A focusable scroll area: a long line can be scrolled by keyboard too. */}
      <pre tabIndex={0} aria-label="Code" className="overflow-x-auto rounded-md border border-border bg-bg px-3 py-2 font-mono text-callout leading-[19px] text-text outline-none focus-visible:ring-2 focus-visible:ring-focus">
        <code>{code}</code>
      </pre>
      {actions && (
        <div className="mt-1 flex gap-1">
          <Button
            size="sm"
            variant="ghost"
            icon={Copy}
            onClick={() => void navigator.clipboard?.writeText(code).then(() => toast("Copied"), () => toast("Copying isn't allowed here"))}
          >
            Copy
          </Button>
          <Button size="sm" variant="ghost" icon={FileInput} onClick={() => applyToEditor(code)}>
            Apply to editor
          </Button>
        </div>
      )}
    </div>
  );
}

export function Markdown({ text, codeActions = false }: { text: string; codeActions?: boolean }) {
  const parts = text.split(/```[a-zA-Z0-9_-]*\n?/);
  return (
    <div className="flex flex-col gap-2.5 text-body leading-relaxed">
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <CodeBlock key={i} code={part.replace(/\n$/, "")} actions={codeActions} />
        ) : (
          part
            .replace(/^#{1,6} +(.+)$/gm, "\n\n\u0001$1\n\n") // a heading becomes its own paragraph, marked by \u0001
            .split(/\n{2,}/)
            .filter((p) => p.trim())
            .map((p, j) => {
              if (p.startsWith("\u0001"))
                return (
                  <p key={`${i}-${j}`} className="font-semibold text-text">
                    <Inline text={p.slice(1)} />
                  </p>
                );
              const lines = p.split("\n");
              if (lines.every((l) => /^\s*[-*] /.test(l))) {
                return (
                  <ul key={`${i}-${j}`} className="flex list-disc flex-col gap-1 pl-5 text-text">
                    {lines.map((l, k) => (
                      <li key={k}>
                        <Inline text={l.replace(/^\s*[-*] /, "")} />
                      </li>
                    ))}
                  </ul>
                );
              }
              return (
                <p key={`${i}-${j}`} className="text-pretty whitespace-pre-wrap text-text">
                  <Inline text={p} />
                </p>
              );
            })
        ),
      )}
    </div>
  );
}

// ── Tool log ─────────────────────────────────────────────────────────────────

function command(a: AssistantAction): string {
  const v = a.args;
  const short = (x: unknown) => String(x ?? "").slice(0, 8);
  switch (a.tool) {
    case "read_file":
      return `read_file ${v.path}${v.start || v.end ? ` ${v.start ?? 1}-${v.end ?? ""}` : ""}`;
    case "search_repo":
      return `search_repo "${v.pattern}"`;
    case "list_findings":
      return `list_findings${Object.entries(v).map(([k, x]) => ` ${k}=${x}`).join("")}`;
    case "get_finding":
    case "recheck_finding":
      return `${a.tool} ${short(v.id)}`;
    case "propose_fix":
      return `propose_fix ${short(v.finding_id)}`;
    case "fix_findings":
      return `fix_findings${Object.entries(v).map(([k, x]) => ` ${k}=${Array.isArray(x) ? `[${x.length}]` : x}`).join("")}`;
    case "open_pull_request":
    case "undo_fix":
      return `${a.tool} ${short(v.fix_id)}`;
    default:
      return `${a.tool} ${JSON.stringify(v).slice(0, 60)}`;
  }
}

function outcome(a: AssistantAction): { tone: string; text: string } {
  const r = (a.result ?? {}) as Record<string, unknown>;
  if (a.status === "running" || a.status === "auto_approved" || a.status === "approved") return { tone: "text-muted", text: "running…" };
  if (a.status === "proposed") return { tone: "text-warning", text: "waiting for your approval" };
  if (a.status === "rejected") return { tone: "text-dim", text: "not run (rejected or stopped)" };
  if (a.status === "failed") return { tone: "text-error", text: `failed: ${String(r.error ?? r.message ?? r.result ?? "no result")}` };
  if (a.tool === "open_pull_request" && r.result === "pr_opened") return { tone: "text-success", text: `pull request #${r.prNumber} opened${!LIVE && r.sample ? " (sample)" : ""}` };
  if (a.tool === "propose_fix" && r.state === "ready") return { tone: "text-success", text: `fix ready · ${r.confidence ?? "?"} confidence` };
  if (a.tool === "fix_findings" && r.changeSetId) return { tone: r.state === "ready" ? "text-success" : "text-muted", text: r.state === "ready" ? `change set ready · ${r.edits} edit${r.edits === 1 ? "" : "s"}, waiting for your review` : String(r.message ?? r.state) };
  if (typeof r.total === "number") return { tone: "text-muted", text: `${r.total} findings` };
  if (Array.isArray(r.matches)) return { tone: "text-muted", text: `${r.matches.length} matches` };
  if (typeof r.lines === "number") return { tone: "text-muted", text: `${r.lines} lines` };
  return { tone: "text-muted", text: String(r.result ?? r.state ?? "done") };
}

function ToolLog({ actions }: { actions: AssistantAction[] }) {
  if (!actions.length) return null;
  return (
    <details className="group rounded-sm border border-border bg-sunken" open>
      <summary className="flex cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-caption font-medium tracking-[.06em] text-dim uppercase select-none hover:text-text">
        <SquareTerminal size={12} aria-hidden />
        Tool log
        <span className="font-normal tracking-normal normal-case">· a record of the steps, not a shell</span>
      </summary>
      <ol aria-label="Tool log" className="flex flex-col gap-1 border-t border-border px-2.5 py-2 font-mono text-caption leading-[17px]">
        {actions.map((a) => {
          const o = outcome(a);
          return (
            <li key={a.id} className="flex flex-col">
              <span className="break-all text-text">
                <span className="text-dim select-none">$ </span>
                {command(a)}
                {a.auto && <span className="ml-2 rounded-xs border border-ai/35 px-1 text-caption text-ai">auto-approved</span>}
              </span>
              <span className={cn("pl-3 break-words", o.tone)}>{o.text}</span>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

// ── Plan ─────────────────────────────────────────────────────────────────────

const STEP_ICON: Record<AssistantPlanStep["status"], typeof Circle> = { pending: Circle, running: Loader, done: CircleCheck, skipped: CircleSlash, failed: CircleAlert };

function Plan({ steps }: { steps: AssistantPlanStep[] }) {
  return (
    <section aria-label="Plan" className="flex flex-col gap-1.5 rounded-md border border-border bg-surface px-3 py-2.5">
      <h4 className="flex items-center gap-1.5 text-caption font-semibold tracking-[.06em] text-muted uppercase">
        <ListChecks size={13} aria-hidden /> Plan
      </h4>
      <ol className="flex flex-col gap-1">
        {steps.map((s, i) => {
          const Icon = STEP_ICON[s.status];
          return (
            <li key={i} className="flex items-start gap-2 text-callout">
              <Icon size={13} className={cn("mt-0.5 shrink-0", s.status === "done" ? "text-success" : s.status === "failed" ? "text-error" : s.status === "running" ? "animate-spin text-ai" : "text-dim")} aria-hidden />
              <span className={cn("min-w-0", s.status === "skipped" && "text-muted")}>
                {s.title.replace(/^\[[0-9a-z_-]+\]\s*/i, "")}
                <span className="sr-only"> ({s.status})</span>
                {s.note && <span className="text-muted"> · {s.note}</span>}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

// ── Approval card ────────────────────────────────────────────────────────────

function DiffView({ diff }: { diff: string }) {
  const lines = diff.split("\n").filter((l) => !l.startsWith("--- ") && !l.startsWith("+++ "));
  return (
    <pre aria-label="Diff" className="max-h-64 overflow-auto rounded-sm border border-border bg-bg py-1.5 font-mono text-caption leading-[18px]">
      {lines.map((l, i) => (
        <div key={i} className={cn("px-2.5 whitespace-pre", l.startsWith("+") && "bg-success/10 text-success", l.startsWith("-") && "bg-error/10 text-error", l.startsWith("@@") && "text-dim")}>
          {l || " "}
        </div>
      ))}
    </pre>
  );
}

function ApprovalCard({ action, reason, repoId }: { action: AssistantAction; reason: string; repoId: string }) {
  const decide = useAssistant((s) => s.decide);
  const busy = useAssistant((s) => s.of(repoId).busy);
  const [pending, setPending] = useState<"approve" | "reject" | null>(null);
  const card = action.card;
  const r = (action.result ?? {}) as Record<string, unknown>;
  const titles: Record<string, string> = { propose_fix: "Propose a fix?", open_pull_request: "Open a pull request?", undo_fix: "Undo this fix?", recheck_finding: "Re-check this finding?", fix_findings: "Plan a change set?" };
  const go = async (d: "approve" | "reject") => {
    setPending(d);
    await decide(repoId, action.id, d);
    setPending(null);
  };
  return (
    <section aria-label={titles[action.tool] ?? "Approval needed"} className="flex flex-col gap-2.5 rounded-md border border-warning/40 bg-warning/6 p-3">
      <h4 className="flex items-center gap-1.5 text-callout font-semibold">
        {action.tool === "open_pull_request" ? <GitPullRequest size={14} className="text-warning" aria-hidden /> : <ShieldCheck size={14} className="text-warning" aria-hidden />}
        {titles[action.tool] ?? "Approval needed"}
      </h4>
      <p className="text-callout leading-relaxed text-text">{card?.text ?? action.summary}</p>
      {reason && action.status === "proposed" && <p className="text-caption text-muted">{reason}.</p>}
      {card?.branch && (
        <p className="font-mono text-caption text-muted">
          {card.base} ← {card.branch}
          {card.confidence && <span> · {card.confidence} confidence</span>}
        </p>
      )}
      {card?.diff && <DiffView diff={card.diff} />}
      {action.status === "proposed" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" icon={action.tool === "open_pull_request" ? GitPullRequest : Check} disabled={pending !== null || busy} onClick={() => go("approve")}>
            {pending === "approve" ? "Working…" : action.tool === "open_pull_request" ? "Approve and open pull request" : "Approve"}
          </Button>
          <Button size="sm" variant="secondary" icon={X} disabled={pending !== null || busy} onClick={() => go("reject")}>
            Reject
          </Button>
        </div>
      ) : (
        <p role="status" className={cn("flex flex-wrap items-center gap-1.5 text-callout", action.status === "done" ? "text-success" : action.status === "failed" ? "text-error" : "text-muted")}>
          {action.status === "done" ? <CircleCheck size={13} aria-hidden /> : action.status === "failed" ? <CircleAlert size={13} aria-hidden /> : <Ban size={13} aria-hidden />}
          {action.status === "rejected" && "Not run: rejected or stopped."}
          {action.status === "running" || action.status === "approved" ? (action.tool === "fix_findings" ? "Approved: building the change set…" : "Running…") : null}
          {action.status === "failed" && `Failed: ${String(r.message ?? r.error ?? r.result ?? "no result")}`}
          {action.status === "done" &&
            (r.result === "pr_opened" ? (
              r.prUrl ? (
                <a href={String(r.prUrl)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">
                  Pull request #{String(r.prNumber)} opened on {String(r.branch)} <ExternalLink size={12} aria-hidden />
                </a>
              ) : (
                <span>Pull request #{String(r.prNumber)} opened{!LIVE && r.sample ? " (sample: nothing was written to GitHub)" : ""}.</span>
              )
            ) : r.state === "ready" ? (
              <span>Fix ready ({String(r.confidence)} confidence).</span>
            ) : (
              <span>{String(r.message ?? r.result ?? r.state ?? "Done.")}</span>
            ))}
        </p>
      )}
    </section>
  );
}

// ── Turns ────────────────────────────────────────────────────────────────────

const STATE_TONE: Partial<Record<string, string>> = { stopped: "border-border text-muted", step_cap: "border-warning/40 text-warning", budget: "border-warning/40 text-warning", pr_cap: "border-warning/40 text-warning" };

function TurnView({ turn, repoId, name }: { turn: Turn; repoId: string; name: string }) {
  const reload = useAssistant((s) => s.reload);
  const tools = turn.items.filter((i): i is Extract<TurnItem, { kind: "tool" }> => i.kind === "tool").map((i) => i.action);
  return (
    <div className="flex flex-col gap-3">
      {turn.user && (
        <div className="flex flex-col gap-1 self-end rounded-lg bg-surface px-3 py-2 sm:max-w-[85%]">
          <span className="sr-only">{name}:</span>
          <p className="text-body leading-normal break-words whitespace-pre-wrap">{turn.user.split("\n\nReferences (from the scanned copy):")[0]}</p>
          {turn.user.includes("\n\nReferences (from the scanned copy):") && <span className="text-caption text-muted">with references to the scanned copy</span>}
        </div>
      )}
      <div className="flex flex-col gap-2.5">
        {turn.items
          .filter((i) => i.kind === "thought")
          .map((i, k) => (
            <p key={`t${k}`} className="text-callout text-muted italic">
              {(i as { text: string }).text}
            </p>
          ))}
        <ToolLog actions={tools} />
        {turn.items.map((item, k) => {
          if (item.kind === "approval") return <ApprovalCard key={item.action.id} action={item.action} reason={item.reason} repoId={repoId} />;
          if (item.kind === "changeset") return <ChangeSetCard key={`c${item.id}`} id={item.id} repoId={repoId} />;
          if (item.kind === "message")
            return (
              <div key={`m${k}`}>
                <Markdown text={item.text} codeActions />
              </div>
            );
          if (item.kind === "notice")
            return (
              <p key={`n${k}`} role="status" className="flex items-start gap-1.5 text-callout text-muted">
                <Info size={13} className="mt-0.5 shrink-0" aria-hidden />
                {item.message}
              </p>
            );
          if (item.kind === "state")
            return (
              <p key={`s${k}`} role="status" className={cn("flex items-start gap-1.5 rounded-sm border px-2.5 py-2 text-callout", STATE_TONE[item.state] ?? "border-error/35 text-error")}>
                <MessageSquareWarning size={13} className="mt-0.5 shrink-0" aria-hidden />
                {item.message}
              </p>
            );
          if (item.kind === "lost")
            return (
              <div key={`l${k}`} role="alert" className="flex flex-col items-start gap-2 rounded-sm border border-warning/40 bg-warning/6 px-2.5 py-2 text-callout">
                <span className="flex items-start gap-1.5">
                  <MessageSquareWarning size={13} className="mt-0.5 shrink-0 text-warning" aria-hidden />
                  {item.message}
                </span>
                <Button size="sm" variant="secondary" icon={RotateCcw} onClick={() => void reload(repoId)}>
                  Reload conversation
                </Button>
              </div>
            );
          if (item.kind === "error")
            return (
              <p key={`e${k}`} role="alert" className="flex items-start gap-1.5 rounded-sm border border-error/35 px-2.5 py-2 text-callout text-error">
                <CircleAlert size={13} className="mt-0.5 shrink-0" aria-hidden />
                {item.message}
              </p>
            );
          return <Fragment key={`x${k}`} />;
        })}
      </div>
    </div>
  );
}

// ── Approval mode dialog ─────────────────────────────────────────────────────

/** What each auto mode allows, in two lines; the full statement and the hard limits are one click away. */
const MODE_SUMMARY: Record<"assisted" | "full", [string, string]> = {
  assisted: ["Reads the repository, re-checks findings and plans and builds fixes without asking.", "Asks before every pull request and every undo."],
  full: ["Everything Assisted auto does, and works through a fix-all plan, preparing a pull request for each checked fix.", "Each pull request waits as a one-click card: it never opens one without your approval, and never merges or undoes."],
};

function ModeDialog({ mode, confirmation, ceilings, prCapMax, prCap, onClose, onConfirm }: {
  mode: AssistantApprovalMode | null;
  confirmation: string | null;
  ceilings: string[];
  prCapMax: number;
  prCap: number;
  onClose: () => void;
  onConfirm: (cap: number) => Promise<string | null>;
}) {
  const [cap, setCap] = useState(prCap);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const capId = useId();
  const formId = useId();
  const allowed = confirmation?.split(" It can never: ")[0] ?? "";
  const summary = mode && mode !== "manual" ? MODE_SUMMARY[mode] : null;
  const submit = async () => {
    if (saving) return;
    setSaving(true);
    const why = await onConfirm(cap);
    setSaving(false);
    if (why) setError(why);
    else onClose();
  };
  return (
    <Modal
      open={mode !== null}
      onClose={onClose}
      title={mode ? `Turn on ${APPROVAL_LABEL[mode]}?` : ""}
      description="For this session only. A new session starts in Manual again."
      icon={ShieldCheck}
      width={480}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} className="ml-auto">
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={saving} data-autofocus>
            Allow for this session
          </Button>
        </>
      }
    >
      {/* Enter confirms (the form submits), Esc cancels (the dialog closes); focus stays in the dialog and returns to the trigger. */}
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="flex flex-col gap-3 text-body leading-relaxed"
      >
        {summary && (
          <p className="flex flex-col gap-0.5">
            <span>{summary[0]}</span>
            <span className="text-muted">{summary[1]}</span>
          </p>
        )}
        {mode === "full" && (
          <label htmlFor={capId} className="flex items-center justify-between gap-3">
            <span>Pull requests it may open in this session</span>
            <input
              id={capId}
              type="number"
              min={1}
              max={prCapMax}
              value={cap}
              onChange={(e) => setCap(Math.max(1, Math.min(prCapMax, Number(e.target.value) || 1)))}
              className="h-8 w-20 rounded-sm border border-border bg-bg px-2 font-mono text-body outline-none focus-visible:border-focus"
            />
          </label>
        )}
        <details className="group rounded-sm border border-border bg-bg/50">
          <summary className="cursor-pointer px-3 py-2 text-callout font-medium select-none">What it never does</summary>
          <div className="flex flex-col gap-2 border-t border-border px-3 py-2.5 text-callout text-muted">
            <p>{allowed}</p>
            <p className="font-medium text-text">It can never, in any mode:</p>
            <ul className="flex list-disc flex-col gap-0.5 pl-5">
              {ceilings.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </div>
        </details>
        {error && (
          <p role="alert" className="text-callout text-error">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

// ── Panel ────────────────────────────────────────────────────────────────────

const NO_PICKS: string[] = [];

/** The conversation as Markdown (More → Export as Markdown): what was said and done, never a key or a hidden prompt. */
export function conversationMarkdown(title: string, turns: Turn[], name: string): string {
  const out = [`# ${title}`, ""];
  for (const t of turns) {
    if (t.user) out.push(`**${name}:** ${t.user}`, "");
    for (const i of t.items) {
      if (i.kind === "message") out.push(i.text, "");
      else if (i.kind === "tool" || i.kind === "approval") out.push(`- \`${command(i.action)}\` (${outcome(i.action).text})`);
      else if (i.kind === "state" || i.kind === "error" || i.kind === "lost") out.push(`> ${i.message}`, "");
    }
    out.push("");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AssistantPanel() {
  const router = useRouter();
  const user = useApp((s) => s.user);
  const repos = useApp((s) => s.repos);
  const setPanel = useApp((s) => s.setPanel);
  const repoId = useWorkspace((s) => s.repoId);
  const chatContext = useWorkspace((s) => s.chatContext);
  const selectedFindingId = useWorkspace((s) => s.selectedFindingId);
  const activeTab = useWorkspace((s) => s.activeTab);
  const chatHidden = useWorkspace((s) => s.chatHidden);
  const findings = useWorkspace((s) => s.findings);
  const buffers = useWorkspace((s) => s.buffers);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- recompute when any input changes
  const ctx = useMemo(() => chatContext(), [chatContext, selectedFindingId, activeTab, chatHidden, repoId]);
  const info = useAssistant((s) => s.info);
  const infoError = useAssistant((s) => s.infoError);
  const loadInfo = useAssistant((s) => s.loadInfo);
  const state = useAssistant((s) => (repoId ? s.of(repoId) : null));
  const start = useAssistant((s) => s.start);
  const open = useAssistant((s) => s.open);
  const reopen = useAssistant((s) => s.reopen);
  const send = useAssistant((s) => s.send);
  const setApproval = useAssistant((s) => s.setApproval);
  const stop = useAssistant((s) => s.stop);
  const [dialog, setDialog] = useState<AssistantApprovalMode | null>(null);
  const [view, setView] = useState<"chat" | "history">("chat");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [issueSignal, setIssueSignal] = useState(0);
  const [focusSignal, setFocusSignal] = useState(0);
  // The editor's context menu can put a question here (it is never sent by itself: the developer sends it).
  const prefill = useWorkspace((s) => (s.composerPrefill?.target === "assistant" ? s.composerPrefill : null));
  const [prefilled, setPrefilled] = useState<{ nonce: number; text: string } | null>(null);
  if (prefill && prefill.nonce !== prefilled?.nonce) setPrefilled({ nonce: prefill.nonce, text: prefill.text });
  const hintNew = useBindingHint("assistant-new");
  const hintHistory = useBindingHint("assistant-history");
  const hintClose = useBindingHint("toggle-ai");
  const threadRef = useRef<HTMLDivElement>(null);
  const repo = repos.find((r) => r.id === repoId);
  const session = state?.session ?? null;
  const defaultMode = useSettings((s) => s["assistant.defaultApprovalMode"]);
  const picks = useOneShot((s) => (repoId ? (s.picks[repoId] ?? NO_PICKS) : NO_PICKS));
  const [offeredFor, setOfferedFor] = useState<string | null>(null);
  if (session && session.id !== offeredFor) {
    setOfferedFor(session.id);
    if (defaultMode !== "manual" && session.autoAllowed && session.approvalMode === "manual" && session.tokensUsed === 0) setDialog(defaultMode);
  }

  useEffect(() => {
    void loadInfo(); // on every mount: the switches in Settings may have changed
  }, [loadInfo]);
  useEffect(() => {
    // This tab's session for the repository, if there is one (after a reload), else a new one.
    if (repoId && info?.enabled && state && !state.session && !state.starting && !state.error) void open(repoId, { findingId: ctx?.findingId ?? null });
  }, [repoId, info?.enabled, state, open, ctx?.findingId]);
  useEffect(() => {
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [state?.turns]);
  // The panel's own shortcuts (Settings → Keyboard shortcuts): focus the input, a new conversation, History.
  useEffect(() => {
    const onCommand = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id === "assistant-focus") {
        setView("chat");
        setFocusSignal((n) => n + 1);
      }
      if (id === "assistant-history") setView((v) => (v === "history" ? "chat" : "history"));
      if (id === "assistant-new" && repoId && !state?.busy) void (setView("chat"), start(repoId, { findingId: ctx?.findingId ?? null, mode: session?.mode, effort: session?.effort })); // from History too, like the + button
    };
    window.addEventListener("cv-assistant-command", onCommand);
    return () => window.removeEventListener("cv-assistant-command", onCommand);
  }, [repoId, state?.busy, start, ctx?.findingId, session?.mode, session?.effort]);
  useEffect(() => {
    if (prefilled) useWorkspace.setState({ composerPrefill: null }); // used once
  }, [prefilled]);

  if (!repoId || !repo) return <EmptyState icon={Sparkles} title="Open a repository to use the assistant" description="The assistant works on one repository at a time: its scanned copy, findings and fixes." />;
  if (infoError) return <ErrorState title="The assistant couldn't be reached" description={infoError} onRetry={() => void loadInfo()} />;
  if (!info || !state) return <p role="status" className="px-4 py-6 text-body text-muted">Loading the assistant…</p>;
  if (!info.enabled)
    return (
      <EmptyState
        icon={CircleSlash}
        title="The assistant is turned off"
        description={info.serverEnabled ? "Turn it on in Settings → Analysis." : "It isn't available on this server."}
        action={info.serverEnabled ? <Link href="/settings?section=analysis" className="text-body text-link underline underline-offset-2">Open Settings</Link> : undefined}
      />
    );

  const repoMode = (repo.privacyMode ?? "cloud") as AssistantPrivacyMode;
  const busy = state.busy;
  const waiting = state.turns.some((t) => t.items.some((i) => i.kind === "approval" && i.action.status === "proposed"));
  const lastTurn = state.turns[state.turns.length - 1];
  const runningTool = lastTurn?.items.findLast((i) => i.kind === "tool" && (i.action.status === "running" || i.action.status === "auto_approved"));
  const auto = session && session.autoAllowed && session.approvalMode !== "manual";
  const status = !session
    ? "Starting a session…"
    : busy
      ? (state.progress ? `${state.progress.phase[0].toUpperCase()}${state.progress.phase.slice(1)}: ${state.progress.message}` : (state.status ?? (runningTool && runningTool.kind === "tool" ? `Running ${runningTool.action.tool}…` : auto ? "Auto-running…" : "Generating…")))
      : waiting
        ? "Waiting for your approval"
        : null;
  const budgetLeft = session ? session.tokenBudget - session.tokensUsed : 0;
  const finding = findings.find((f) => f.id === (ctx?.findingId ?? selectedFindingId)) ?? null;
  const openPath = activeTab ? buffers[activeTab]?.path : undefined;
  const title = session?.title || state.turns.find((t) => t.user)?.user?.split("\n")[0].slice(0, 80) || "New conversation";
  const empty = state.turns.length === 0 && !state.plan;

  const send_ = (text: string, refs: Ref[] = [], extra: { findingId?: string; path?: string } = {}) => {
    if (!text.trim() || busy || !session || budgetLeft <= 0) return;
    const finding_ = refs.find((r) => r.kind === "finding");
    const file = refs.find((r) => r.kind === "file");
    const findingId = extra.findingId ?? (finding_ ? /finding ([\w-]+)\)$/.exec(finding_.value)?.[1] : undefined) ?? ctx?.findingId ?? undefined;
    const path = extra.path ?? file?.value ?? ctx?.filePath ?? undefined;
    void send(repoId, withReferences(text.trim(), refs), { ...(findingId && { findingId }), ...(path && { path }) });
  };
  const restart = (opts: { mode?: AssistantPrivacyMode; effort?: AssistantEffort } = {}) =>
    void start(repoId, { findingId: ctx?.findingId ?? null, mode: opts.mode ?? session?.mode, effort: opts.effort ?? session?.effort });
  const describe = (f: { title: string; filePath: string; line?: number; id: string }) => `${f.title} (${f.filePath}${f.line ? `:${f.line}` : ""}, finding ${f.id})`;
  const act = (a: Action) => {
    if (a.id === "clear") return restart();
    if (a.id === "issue") return finding && setIssueSignal((n) => n + 1);
    if (a.id === "fix-high") return send_("Fix everything high and above.");
    if (a.id === "summary") return send_("Summarise this repository's latest scan: what was found, by severity and evidence tier, and what to fix first.");
    if (a.id === "review-file" && openPath) return send_(`Review ${openPath}: point out bugs and security issues, with the lines.`, [], { path: openPath });
    if (!finding) return;
    if (a.id === "explain") return send_(`Explain this finding: ${describe(finding)}.`, [], { findingId: finding.id });
    if (a.id === "fix") return send_(`Propose a fix for this finding: ${describe(finding)}.`, [], { findingId: finding.id });
  };
  // Findings picked with the editor's lightbulb ("Add to the one-shot fix"): asked for by name and id, as one change set.
  const fixPicked = () => {
    const all = useWorkspace.getState().findings;
    const named = picks.map((id) => all.find((f) => f.id === id)).filter((f): f is NonNullable<typeof f> => !!f);
    if (!named.length) return useOneShot.getState().clear(repoId);
    send_(`Fix these findings as one change set: ${named.map(describe).join("; ")}.`);
    useOneShot.getState().clear(repoId);
  };
  const confirmation = (m: AssistantApprovalMode) => info.approvalModes.find((x) => x.id === m)?.confirmation ?? null;
  const highOpen = findings.some((f) => f.status === "open" && (f.severity === "critical" || f.severity === "high"));
  // Suggestions are real actions on this repository only (never sample prompts).
  const suggestions: { label: string; action: Action }[] = [
    ...(finding ? [{ label: "Explain the selected finding", action: ACTIONS.find((a) => a.id === "explain")! }] : []),
    ...(highOpen ? [{ label: "Fix everything high and above", action: ACTIONS.find((a) => a.id === "fix-high")! }] : []),
    ...(openPath ? [{ label: "Review the open file", action: ACTIONS.find((a) => a.id === "review-file")! }] : []),
  ].slice(0, 3);
  const disabledReason = !session ? "Starting a session…" : budgetLeft <= 0 ? "Token budget used up: start a new conversation" : null;

  // Findings picked with the editor's lightbulb: shown above the input in an empty conversation too (the pick is made before any message).
  const oneShot =
    picks.length > 0 ? (
      <div role="group" aria-label="One-shot fix" className="flex w-full flex-wrap items-center gap-2 rounded-md border border-ai/30 bg-ai/5 px-3 py-2 text-callout">
        <span className="min-w-0 flex-1">One-shot fix: {picks.length === 1 ? "1 finding" : `${picks.length} findings`} picked</span>
        <Button size="sm" variant="ai" disabled={busy || !session || budgetLeft <= 0} onClick={fixPicked}>
          Fix these
        </Button>
        <Button size="sm" variant="ghost" onClick={() => useOneShot.getState().clear(repoId)}>
          Clear
        </Button>
      </div>
    ) : null;

  const composer = (
    <Composer
      key={`-`}
      autoFocus={focusSignal > 0 || !!prefilled}
      prefill={prefilled?.text}
      repoId={repoId}
      repoMode={repoMode}
      session={session}
      info={info}
      busy={busy}
      disabledReason={disabledReason}
      finding={finding}
      onSend={(text, refs) => send_(text, refs)}
      onStop={() => void stop(repoId)}
      onRestart={restart}
      onApproval={(m) => (m === "manual" ? void setApproval(repoId, "manual", null) : setDialog(m))}
      onAction={act}
    />
  );

  const moreItems: DropdownItem[] = [
    { label: "Rename", icon: Pencil, onSelect: () => session && setRenaming(session.title ?? "") },
    { label: "Export as Markdown", icon: Download, onSelect: () => download(`${title.replace(/[^\w-]+/g, "-").slice(0, 60) || "conversation"}.md`, conversationMarkdown(title, state.turns, user?.name ?? "You")) },
    { label: "Delete…", icon: Trash2, danger: true, onSelect: () => setDeleting(true) },
    { type: "separator" },
    { label: "Assistant settings", icon: Settings2, onSelect: () => router.push("/settings?section=all") },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-10 shrink-0 items-center gap-1 border-b border-border pr-1.5 pl-4">
        <h3 className="text-body font-semibold">Assistant</h3>
        <Badge tone="ai">Beta</Badge>
        {(session?.sample || info.sample) && <Badge tone="warning">Sample</Badge>}
        <span className="ml-auto flex items-center gap-0.5">
          <IconButton icon={Plus} label="New conversation" shortcut={hintNew} size="sm" disabled={busy || state.starting} onClick={() => (setView("chat"), restart())} />
          <IconButton icon={Clock} label="History" shortcut={hintHistory} size="sm" active={view === "history"} onClick={() => setView(view === "history" ? "chat" : "history")} />
          <Dropdown label="More" align="end" triggerClassName="relative size-7 justify-center text-muted after:absolute after:-inset-1 hover:text-text" trigger={<Ellipsis size={15} aria-hidden />} items={moreItems} />
          <IconButton icon={X} label="Close" shortcut={hintClose} size="sm" tooltipSide="left" onClick={() => setPanel("ai", false)} />
        </span>
      </header>

      {view === "history" ? (
        <History
          repoId={repoId}
          currentId={session?.id ?? null}
          onOpen={(id) => {
            setView("chat");
            if (id !== session?.id) void reopen(repoId, id);
          }}
        />
      ) : (
        <>
          <div ref={threadRef} className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-4 py-4" aria-label="Assistant conversation" aria-live="polite" aria-busy={busy}>
            {state.error && <ErrorState title="The assistant couldn't start" description={state.error} onRetry={() => restart()} />}
            {empty && !state.error ? (
              <div className="m-auto flex w-full max-w-[520px] flex-col items-center gap-5 py-6">
                <h2 className="text-title-2 font-semibold tracking-[-0.01em]">CodeVision</h2>
                {oneShot}
                <div className="w-full">{composer}</div>
                {suggestions.length > 0 && (
                  <ul aria-label="Suggestions" className="flex flex-wrap justify-center gap-2">
                    {suggestions.map((s) => (
                      <li key={s.label}>
                        <button
                          type="button"
                          disabled={busy || !session}
                          onClick={() => act(s.action)}
                          className="h-7 rounded-full border border-border px-3 text-callout text-muted transition-colors hover:border-border-strong hover:text-text disabled:opacity-50"
                        >
                          {s.label}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <>
                {state.session?.summarised && <p className="text-caption text-muted">Earlier messages summarised</p>}
                {state.plan && <Plan steps={state.plan} />}
                {state.turns.map((t) => (
                  <TurnView key={t.id} turn={t} repoId={repoId} name={user?.name ?? "You"} />
                ))}
                {state.streaming && (
                  <div aria-live="off" data-testid="assistant-streaming">
                    <Markdown text={state.streaming} />
                  </div>
                )}
                {status && (
                  <p role="status" className="flex items-center gap-2 text-callout text-muted">
                    <CircleDashed size={13} className={cn("text-ai", busy && "animate-spin motion-reduce:animate-none")} aria-hidden />
                    {status}
                    {busy && <span aria-hidden className="inline-block h-3.5 w-1.5 animate-pulse rounded-[1px] bg-text/70 motion-reduce:animate-none" />}
                  </p>
                )}
              </>
            )}
          </div>

          {!empty && (
            <div className="flex shrink-0 flex-col gap-2 px-3 pt-2 pb-3">
              {oneShot}
              {session && session.tokensUsed > 0 && (
                <div className="flex items-center gap-2 text-caption text-dim" title="This conversation's model tokens and pull requests, of its limits">
                  <span className="w-10">
                    <ProgressBar label="Token budget used" value={Math.min(100, Math.round((session.tokensUsed / session.tokenBudget) * 100))} size={2} />
                  </span>
                  {compact(session.tokensUsed)} of {compact(session.tokenBudget)} tokens · {session.prsOpened} of {session.prCap} pull requests
                </div>
              )}
              {composer}
            </div>
          )}
          {!LIVE && <p className="pb-2 text-center text-caption text-dim">Sample conversation (mock mode): nothing is read from or written to GitHub.</p>}
        </>
      )}

      <p role="status" className="sr-only">
        {notice ?? ""}
      </p>
      {finding && <IssueControl finding={finding} startSignal={issueSignal} trigger={false} />}
      <RenameDialog
        value={renaming}
        onClose={() => setRenaming(null)}
        onSave={async (name) => {
          if (!session) return;
          const out = await api.renameAssistantSession(session.id, name);
          useAssistant.setState((s) => ({ byRepo: { ...s.byRepo, [repoId]: { ...s.of(repoId), session: { ...session, title: out.named ? out.title : null } } } }));
          setNotice(`Renamed to “${out.title}”.`);
        }}
      />
      <Modal
        open={deleting}
        onClose={() => setDeleting(false)}
        title="Delete this conversation?"
        description={`“${title}” and everything in it are deleted. This can't be undone.`}
        icon={Trash2}
        width={420}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(false)} className="ml-auto">
              Cancel
            </Button>
            <Button
              variant="danger"
              data-autofocus
              onClick={async () => {
                setDeleting(false);
                if (!session) return;
                try {
                  await api.deleteAssistantSession(session.id);
                  setNotice("The conversation was deleted.");
                  restart();
                } catch (e) {
                  setNotice(e instanceof Error ? e.message : "It couldn't be deleted.");
                  toast("Not deleted", { description: e instanceof Error ? e.message : undefined });
                }
              }}
            >
              Delete
            </Button>
          </>
        }
      >
        <p className="text-callout text-muted">A conversation that opened a pull request is kept, so the pull request can still be undone from it.</p>
      </Modal>
      <ModeDialog
        key={dialog ?? "closed"}
        mode={dialog}
        confirmation={dialog ? confirmation(dialog) : null}
        ceilings={info.ceilings}
        prCapMax={info.limits.prCapMax}
        prCap={session?.prCap ?? info.limits.prCap}
        onClose={() => setDialog(null)}
        onConfirm={(cap) => setApproval(repoId, dialog!, confirmation(dialog!), dialog === "full" ? cap : undefined)}
      />
    </div>
  );
}

function RenameDialog({ value, onClose, onSave }: { value: string | null; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const id = useId();
  const [name, setName] = useState(value ?? "");
  const [last, setLast] = useState(value);
  const [error, setError] = useState<string | null>(null);
  if (value !== last) {
    setLast(value);
    setName(value ?? "");
    setError(null);
  }
  return (
    <Modal
      open={value !== null}
      onClose={onClose}
      title="Rename conversation"
      description="A blank name goes back to its first message."
      icon={Pencil}
      width={420}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} className="ml-auto">
            Cancel
          </Button>
          <Button type="submit" form={`${id}-form`} variant="primary">
            Save
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await onSave(name);
            onClose();
          } catch (err) {
            setError(err instanceof Error ? err.message : "It couldn't be renamed.");
          }
        }}
        className="flex flex-col gap-2"
      >
        <label htmlFor={`${id}-name`} className="text-callout font-medium">
          Name
        </label>
        <input id={`${id}-name`} data-autofocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} className="h-8.5 rounded-field border border-border bg-bg px-3 text-body text-text outline-none focus-visible:border-focus" />
        {error && (
          <p role="alert" className="text-callout text-error">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

export function ChatViewSwitch() {
  const view = useAssistant((s) => s.view);
  const setView = useAssistant((s) => s.setView);
  const item = (v: "chat" | "assistant", label: ReactNode) => (
    <button
      type="button"
      aria-pressed={view === v}
      onClick={() => setView(v)}
      className={cn("flex h-6 items-center gap-1.5 rounded-xs px-2.5 text-callout font-medium transition-colors", view === v ? "bg-active text-text shadow-sm" : "text-muted hover:text-text")}
    >
      {label}
    </button>
  );
  return (
    <div role="group" aria-label="Chat or assistant" className="mx-4 mt-2.5 flex shrink-0 self-start rounded-sm border border-border bg-bg p-0.5">
      {item("chat", "Ask")}
      {item(
        "assistant",
        <>
          Assistant <span className="rounded-xs border border-ai/35 px-1 text-caption text-ai">Beta</span>
        </>,
      )}
    </div>
  );
}
