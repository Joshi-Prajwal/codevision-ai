"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Search, SquareTerminal, Trash2, TriangleAlert, X } from "lucide-react";
import { ConfirmedByRuleBadge, EmptyState, EngineBadge, EvidenceBadge, IconButton, Skeleton, TabPanel, Tabs, severityMeta, type TabItem } from "@/components/ui";
import { locateAnchor } from "@/lib/anchor";
import type { AgentStatus, Engine, Finding, LogLevel, LogTone, SessionChannel, Severity } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp, type BottomTab } from "@/store/app";
import { agentStates, formatClock, useSession } from "@/store/session";
import { useModKey } from "@/components/shell/shortcuts";
import { fileKey, sortFindings, useWorkspace } from "@/store/workspace";
import { CleanScan, FindingsFailed, FindingsLoading, NotScanned, useScanFiles } from "@/components/states";
import { FileIcon } from "./FileIcon";
import { clockSeconds } from "@/lib/format";
import { FixChip } from "./FixChip";
import dynamic from "next/dynamic";

// xterm (and its stylesheet) load only when the Terminal tab is shown.
const Terminal = dynamic(() => import("./Terminal").then((m) => m.Terminal), { ssr: false });

const toneClass: Record<LogTone, string> = {
  text: "text-text",
  muted: "text-muted",
  dim: "text-dim",
  accent: "text-info",
  success: "text-success",
  warning: "text-warning",
  error: "text-error",
  critical: "text-sev-critical",
  high: "text-sev-high",
  medium: "text-sev-medium",
  low: "text-sev-low",
};

const select =
  "h-6.5 rounded-sm border border-border bg-bg px-1.5 text-callout text-muted outline-none hover:text-text focus-visible:border-focus";

// ── Problems ─────────────────────────────────────────────────

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];

function Problems() {
  const findings = useWorkspace((s) => s.findings);
  const status = useWorkspace((s) => s.status);
  const repoId = useWorkspace((s) => s.repoId);
  const scanFiles = useScanFiles(repoId);
  const buffers = useWorkspace((s) => s.buffers);
  const selectedFindingId = useWorkspace((s) => s.selectedFindingId);
  const selectFinding = useWorkspace((s) => s.selectFinding);
  const [query, setQuery] = useState("");
  const [severity, setSeverity] = useState<Severity | "all">("all");
  const [engine, setEngine] = useState<Engine | "all">("all");
  const [category, setCategory] = useState("all");
  const [file, setFile] = useState("all");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const open = useMemo(() => sortFindings(findings.filter((f) => f.status === "open"), buffers), [findings, buffers]);
  const categories = useMemo(() => [...new Set(open.map((f) => f.category))].sort(), [open]);
  const files = useMemo(() => [...new Set(open.map((f) => f.filePath))].sort(), [open]);
  const q = query.trim().toLowerCase();
  // Every filter except severity — the severity chips show counts within the other filters.
  const scoped = open.filter(
    (f) =>
      (engine === "all" || f.engine === engine) &&
      (category === "all" || f.category === category) &&
      (file === "all" || f.filePath === file) &&
      (!q || `${f.title} ${f.filePath} ${f.category} ${f.ruleId ?? ""}`.toLowerCase().includes(q)),
  );
  const list = severity === "all" ? scoped : scoped.filter((f) => f.severity === severity);
  const groups = useMemo(() => {
    const m = new Map<string, Finding[]>();
    for (const f of list) m.set(f.filePath, [...(m.get(f.filePath) ?? []), f]);
    return [...m.entries()];
  }, [list]);
  const filtered = severity !== "all" || engine !== "all" || category !== "all" || file !== "all" || !!q;
  const pos = (f: Finding) => {
    const b = buffers[fileKey(f.repoId, f.filePath)];
    const r = b ? locateAnchor(b.content, f.anchor) : null;
    return r ? `:${r.startLine}:${r.startCol + (f.anchor.length - f.anchor.trimStart().length)}` : "";
  };
  const reset = () => {
    setQuery("");
    setSeverity("all");
    setEngine("all");
    setCategory("all");
    setFile("all");
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-1.5">
        <div className="flex h-6.5 w-52 items-center gap-1.5 rounded-sm border border-border bg-bg px-2 focus-within:border-focus">
          <Search size={12} className="text-dim" aria-hidden />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter problems…"
            aria-label="Filter problems"
            className="min-w-0 flex-1 bg-transparent text-callout outline-none placeholder:text-dim"
          />
          {query && (
            <button type="button" aria-label="Clear filter" onClick={() => setQuery("")} className="text-dim hover:text-text">
              <X size={11} aria-hidden />
            </button>
          )}
        </div>
        <div role="radiogroup" aria-label="Severity" className="flex items-center gap-1">
          {(["all", ...SEVERITIES] as const).map((s) => {
            const n = s === "all" ? scoped.length : scoped.filter((f) => f.severity === s).length;
            if (s !== "all" && n === 0 && severity !== s) return null;
            return (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={severity === s}
                onClick={() => setSeverity(s)}
                className={cn(
                  "flex h-6.5 items-center gap-1.5 rounded-sm px-2 text-callout transition-colors",
                  severity === s ? "bg-active text-text" : "text-muted hover:bg-hover hover:text-text",
                )}
              >
                {s !== "all" && <span className={cn("size-1.75 rounded-full", severityMeta[s].dot)} aria-hidden />}
                {s === "all" ? "All" : severityMeta[s].label}
                <span className="font-mono text-caption text-muted">{n}</span>
              </button>
            );
          })}
        </div>
        <select aria-label="Engine" value={engine} onChange={(e) => setEngine(e.target.value as Engine | "all")} className={select}>
          <option value="all">All engines</option>
          <option value="review">Review engine</option>
          <option value="security">Security engine</option>
        </select>
        <select aria-label="Category" value={category} onChange={(e) => setCategory(e.target.value)} className={select}>
          <option value="all">All categories</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <select aria-label="File" value={file} onChange={(e) => setFile(e.target.value)} className={cn(select, "max-w-56")}>
          <option value="all">All files</option>
          {files.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        {filtered && (
          <button type="button" onClick={reset} className="h-6.5 rounded-sm px-2 text-callout text-link hover:underline">
            Clear filters
          </button>
        )}
        <span className="ml-auto font-mono text-caption text-dim" aria-live="polite">
          {list.length === open.length ? `${open.length} problems` : `${list.length} of ${open.length}`}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto pb-1.5">
        {status === "unscanned" ? (
          <NotScanned repoId={repoId} className="py-6" />
        ) : status === "error" ? (
          <FindingsFailed repoId={repoId} className="py-6" />
        ) : status !== "ready" || !repoId ? (
          <FindingsLoading files={scanFiles} rows={4} compact />
        ) : findings.length === 0 ? (
          <CleanScan repoId={repoId} className="py-6" />
        ) : list.length === 0 ? (
          <EmptyState icon={TriangleAlert} title="No problems" description={filtered ? "Nothing matches the current filters." : "No open findings in this repository."} className="py-6" />
        ) : (
          <ul aria-label="Problems">
            {groups.map(([path, items]) => {
              const isCollapsed = collapsed.has(path);
              return (
                <li key={path}>
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() =>
                      setCollapsed((prev) => {
                        const next = new Set(prev);
                        if (next.has(path)) next.delete(path);
                        else next.add(path);
                        return next;
                      })
                    }
                    className="flex h-6.5 w-full items-center gap-1.5 px-3 text-left text-callout text-muted hover:bg-hover"
                  >
                    {isCollapsed ? <ChevronRight size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
                    <FileIcon name={path} size={13} />
                    <span className="font-mono text-text">{path}</span>
                    <span className="rounded-full bg-border px-1.5 font-mono text-caption leading-4">{items.length}</span>
                  </button>
                  {!isCollapsed && (
                    <ul>
                      {items.map((f) => (
                        <li key={f.id}>
                          <button
                            type="button"
                            onClick={() => selectFinding(f.id, true)}
                            aria-current={f.id === selectedFindingId || undefined}
                            className={cn(
                              "grid h-7 w-full grid-cols-[14px_minmax(0,1fr)_minmax(0,190px)_76px_104px] items-center gap-2.5 pr-4 pl-8 text-left text-callout transition-colors",
                              f.id === selectedFindingId ? "bg-active" : "hover:bg-elevated",
                            )}
                          >
                            <span className={cn("size-1.75 rounded-full", severityMeta[f.severity].dot)} role="img" aria-label={severityMeta[f.severity].label} />
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="truncate text-callout text-text">{f.title}</span>
                              {(f.fix || f.afterMerge) && <FixChip status={f.fix?.status ?? "merged"} broader={!!f.fix?.broader} afterMerge={f.afterMerge?.state} className="h-4.5 shrink-0" />}
                              {!!f.corroboratedBy?.length && <ConfirmedByRuleBadge rules={f.corroboratedBy} className="h-4.5 shrink-0" />}
                            </span>
                            <span className="truncate font-mono text-muted">
                              {f.filePath.slice(f.filePath.lastIndexOf("/") + 1)}
                              <span className="text-dim">{pos(f)}</span>
                            </span>
                            <EngineBadge engine={f.engine} className="h-4.5 justify-self-start" />
                            <EvidenceBadge evidence={f.evidence} className="h-4.5 justify-self-start" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

// ── Engine logs (streamed) ───────────────────────────────────

const levelStyle: Record<LogLevel, string> = {
  info: "text-dim",
  match: "text-info",
  comment: "text-text",
  reflect: "text-ai",
  done: "text-success",
  sandbox: "text-info",
  plan: "text-info",
  trace: "text-info",
  fuzz: "text-sev-medium",
  warn: "text-sev-high",
  valid: "text-success",
};

const clockMs = (ms: number) => `${clockSeconds(ms)}.${String(new Date(ms).getMilliseconds()).padStart(3, "0")}`;

/** Keeps a scroll container pinned to the bottom unless the user scrolled up. */
function useStickToBottom(dep: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    if (stick.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [dep]);
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };
  return { ref, onScroll };
}

function EngineLog({ channel }: { channel: Exclude<SessionChannel, "terminal"> }) {
  const session = useSession((s) => s.session);
  const revealed = useSession((s) => s.revealed);
  // Lines already there when the tab opened show instantly; new ones fade in.
  const [shownAtMount] = useState(revealed);
  const lines = useMemo(
    () => (session ? session.events.slice(0, revealed).map((e, i) => ({ e, i })).filter(({ e }) => e.channel === channel) : []),
    [session, revealed, channel],
  );
  // Fix validation runs (opened from the Validation drawer's "View logs") append here.
  const validation = useWorkspace((s) => (channel === "security" ? s.validation : null));
  const { ref, onScroll } = useStickToBottom(lines.length + (validation?.states.join() ?? ""));
  const label = channel === "review" ? "Review engine log" : "Security engine log";

  if (!session) {
    return (
      <div className="flex flex-col gap-2 px-4 py-3" role="status" aria-busy="true" aria-label={`Loading ${label}`}>
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-3 w-2/3" />
        ))}
      </div>
    );
  }
  const base = new Date(session.startedAt).getTime();

  return (
    <div ref={ref} onScroll={onScroll} role="log" aria-label={label} className="h-full overflow-auto px-4 py-2 font-mono text-callout leading-5">
      {/* Live scans don't claim a sandbox until the security engine is connected. */}
      {channel === "security" && !LIVE && (
        <p className="mb-1 text-dim">
          # all activity below runs inside isolated sandbox {session.id} · network disabled · no live targets
        </p>
      )}
      {lines.length === 0 && <p className="text-dim">waiting for the {channel === "review" ? "review" : "security"} engine…</p>}
      {lines.map(({ e, i }) => (
        <div key={i} className={cn("flex gap-3 whitespace-pre", i >= shownAtMount && "animate-log")}>
          <span className="shrink-0 text-dim">{clockMs(base + e.at)}</span>
          <span className={cn("w-16 shrink-0 uppercase", levelStyle[e.level ?? "info"])}>{e.level ?? "info"}</span>
          <span className="min-w-0 truncate">
            {e.spans.map((s, k) => (
              <span key={k} className={toneClass[s.tone ?? "muted"]}>
                {s.text}
              </span>
            ))}
          </span>
        </div>
      ))}
      {validation?.plan.steps.map((step, i) => {
        const st = validation.states[i];
        if (st === "waiting") return null;
        return (
          <div key={`v-${step.id}`} className="flex animate-log gap-3 whitespace-pre">
            <span className="shrink-0 text-dim">{clockMs(validation.stepTimes[i])}</span>
            <span className={cn("w-16 shrink-0 uppercase", st === "passed" ? "text-success" : st === "running" ? "text-warning" : "text-dim")}>valid</span>
            <span className="min-w-0 truncate">
              <span className="text-text">fix #{validation.plan.fixNumber} · {step.title}</span>
              <span className="text-dim"> · {st === "passed" ? step.result : st === "running" ? `${step.command} …` : st} · {validation.plan.sandboxId}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

// ── Agents ───────────────────────────────────────────────────

const statusStyle: Record<AgentStatus, { dot: string; text: string }> = {
  running: { dot: "bg-warning", text: "text-warning" },
  done: { dot: "bg-success", text: "text-success" },
  waiting: { dot: "bg-dim", text: "text-dim" },
};

function Agents() {
  const session = useSession((s) => s.session);
  const agentsRevealed = useSession((s) => s.agentsRevealed);
  const clock = useSession((s) => s.clockSec);
  if (!session) return <EmptyState icon={SquareTerminal} title="Starting session…" description="Connecting to the sandbox." className="py-6" />;
  if (LIVE && session.agents.length === 0) {
    return (
      <EmptyState
        icon={SquareTerminal}
        title="No specialist agents to show"
        description="The security engine's specialist agents are announced in the Security Log as it starts them."
        className="py-6"
      />
    );
  }
  const states = agentStates(session, agentsRevealed);
  const tally = (st: AgentStatus) => [...states.values()].filter((x) => x.status === st).length;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-3 px-4 py-1.5 text-callout">
        <span className="text-muted">Security agents</span>
        <span className="text-warning">{tally("running")} running</span>
        <span className="text-success">{tally("done")} done</span>
        <span className="text-dim">{tally("waiting")} waiting</span>
        <span className="ml-auto font-mono text-caption text-dim">
          {session.id} · {formatClock(clock)}
        </span>
      </div>
      <ol aria-label="Security agents" className="min-h-0 flex-1 overflow-auto px-4 pb-2">
        {session.agents.map((a, i) => {
          const st = states.get(a.id)!;
          const progress = st.detail && /^(\d+)\/(\d+)/.exec(st.detail);
          const last = i === session.agents.length - 1;
          return (
            <li key={a.id} className="grid grid-cols-[14px_minmax(0,240px)_minmax(0,1fr)_64px] items-start gap-x-3">
              {/* Pipeline rail: agents hand work down the chain. */}
              <div className="flex h-full flex-col items-center pt-2">
                <span className="relative flex size-2.5 items-center justify-center">
                  {st.status === "running" && <span className="absolute inset-0 rounded-full bg-warning/40 motion-safe:animate-pulse" aria-hidden />}
                  <span className={cn("size-1.75 rounded-full", statusStyle[st.status].dot)} aria-hidden />
                </span>
                {!last && <span className={cn("mt-1 w-px flex-1", st.status === "done" ? "bg-success/40" : "bg-border")} aria-hidden />}
              </div>
              <div className="flex min-w-0 flex-col py-1.25">
                <span className="font-mono text-callout font-medium text-text">{a.name}</span>
                <span className="truncate text-callout text-muted">{a.role}</span>
              </div>
              <div className="flex min-w-0 items-center gap-2.5 self-center">
                {progress && (
                  <span className="h-1 w-28 shrink-0 overflow-hidden rounded-full bg-border" aria-hidden>
                    <span
                      className="block h-full w-full origin-left rounded-full bg-muted transition-transform duration-220"
                      style={{ transform: `scaleX(${Number(progress[1]) / Number(progress[2])})` }}
                    />
                  </span>
                )}
                <span className="truncate font-mono text-callout text-dim">{st.detail ?? (st.status === "waiting" ? "queued" : "")}</span>
              </div>
              <span className={cn("self-center text-right font-mono text-caption", statusStyle[st.status].text)}>{st.status}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// ── Panel ────────────────────────────────────────────────────

export function BottomPanel() {
  const tab = useApp((s) => s.bottomTab);
  const setTab = useApp((s) => s.setBottomTab);
  const setPanel = useApp((s) => s.setPanel);
  const repoName = useApp((s) => s.repos.find((r) => r.id === s.activeRepoId)?.name);
  const count = useWorkspace((s) => s.findings.filter((f) => f.status === "open").length);
  const session = useSession((s) => s.session);
  const agentsRevealed = useSession((s) => s.agentsRevealed);
  const clock = useSession((s) => s.clockSec);
  const clearTerminal = useSession((s) => s.clearTerminal);
  const mod = useModKey();
  const running = session ? [...agentStates(session, agentsRevealed).values()].filter((a) => a.status === "running").length : 0;

  const tabs: TabItem<BottomTab>[] = [
    { id: "terminal", label: "Terminal" },
    { id: "problems", label: "Problems", count },
    { id: "review", label: "Review Log" },
    { id: "security", label: "Security Log" },
    { id: "agents", label: "Agents", dot: running ? { label: `${running} running` } : undefined },
  ];
  return (
    <section aria-label="Panel" className="@container/panel flex h-full flex-col border-t border-border">
      <div className="glass-base flex h-8.5 shrink-0 items-center gap-1.5 border-b border-border pr-2 pl-2">
        <Tabs idPrefix="bottom" label="Panel" tabs={tabs} value={tab} onChange={setTab} size="sm" caps className="min-w-0 flex-1 overflow-hidden" />
        {tab === "terminal" && session && (
          <>
            <span className="hidden shrink-0 font-mono text-caption whitespace-nowrap text-dim @4xl/panel:inline">
              {session.id} · {formatClock(clock)}
            </span>
            <span className="hidden h-6 max-w-52 shrink-0 items-center @2xl/panel:flex gap-1.5 rounded-sm border border-border bg-bg px-2 font-mono text-caption whitespace-nowrap text-muted">
              <SquareTerminal size={12} className="shrink-0" aria-hidden />
              <span className="truncate">
                {session.shell} · {repoName}
              </span>
            </span>
            <IconButton icon={Trash2} label="Clear terminal" size="sm" className="shrink-0" onClick={clearTerminal} />
          </>
        )}
        <IconButton icon={X} label="Close panel" shortcut={`${mod}+J`} size="sm" className="shrink-0" tooltipSide="left" onClick={() => setPanel("bottom", false)} />
      </div>
      <TabPanel idPrefix="bottom" id={tab} className="min-h-0 flex-1 bg-surface -outline-offset-2">
        {tab === "problems" ? (
          <Problems />
        ) : tab === "terminal" ? (
          <Terminal />
        ) : tab === "agents" ? (
          <Agents />
        ) : (
          <EngineLog key={tab} channel={tab} />
        )}
      </TabPanel>
    </section>
  );
}
