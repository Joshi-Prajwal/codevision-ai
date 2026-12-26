"use client";

import { useMemo, useState } from "react";
import { GitCompare } from "lucide-react";
import { Badge, Button, EngineBadge, Skeleton, severityMeta } from "@/components/ui";
import * as api from "@/services/api";
import { totalFindings } from "@/lib/format";
import type { CompareItem, CompareResult, HistoryEntry, Severity } from "@/lib/types";
import { cn } from "@/lib/cn";

const SEVS: Severity[] = ["critical", "high", "medium", "low", "info"];
const FILL: Record<Severity, string> = { critical: "var(--sev-critical)", high: "var(--sev-high)", medium: "var(--sev-medium)", low: "var(--sev-low)", info: "var(--sev-info)" };
const MAX_BARS = 20;

const stamp = (e: HistoryEntry) => `${e.startedAt.slice(0, 10)} · ${e.commit}`;
const scanKey = (e: HistoryEntry) => e.scanId ?? e.id;

/** What each scan of one repository reported, oldest to newest, by severity. Scans that produced no results are not plotted. */
export function TrendPanel({ entries, repoName }: { entries: HistoryEntry[]; repoName: string }) {
  const scans = useMemo(() => entries.filter((e) => e.status === "done").toSorted((a, b) => a.startedAt.localeCompare(b.startedAt)).slice(-MAX_BARS), [entries]);
  const max = Math.max(1, ...scans.map((e) => totalFindings(e.counts)));
  const W = 640;
  const H = 150;
  const gap = 6;
  const bar = Math.min(34, (W - gap * (scans.length - 1)) / Math.max(1, scans.length));
  const left = (W - (bar * scans.length + gap * (scans.length - 1))) / 2;
  const first = scans[0];
  const last = scans.at(-1);
  const label = scans.length
    ? `Open findings per scan for ${repoName}: ${totalFindings(first.counts)} on ${first.startedAt.slice(0, 10)} to ${totalFindings(last!.counts)} on ${last!.startedAt.slice(0, 10)}, across ${scans.length} scans.`
    : `No scans of ${repoName} with results yet.`;
  return (
    <section aria-labelledby="trend-title" className="flex flex-col gap-3 rounded-md border border-border bg-surface px-5 py-4.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="trend-title" className="text-body leading-none font-semibold">
          Severity trend
        </h2>
        <span className="text-callout text-dim">Findings each scan reported when it finished · {scans.length} {scans.length === 1 ? "scan" : "scans"}</span>
      </div>
      {scans.length === 0 ? (
        <p className="py-6 text-center text-body text-muted">No finished scan of this repository produced results yet, so there is nothing to plot.</p>
      ) : (
        <>
          <svg role="img" aria-label={label} viewBox={`0 0 ${W} ${H + 18}`} className="h-auto w-full max-w-3xl">
            <line x1="0" x2={W} y1={H} y2={H} stroke="var(--border)" />
            {scans.map((e, i) => {
              const x = left + i * (bar + gap);
              let y = H;
              return (
                <g key={e.id}>
                  <title>{`${stamp(e)}: ${totalFindings(e.counts)} findings${e.mode ? ` (${e.mode})` : ""}`}</title>
                  {SEVS.map((s) => {
                    const h = (e.counts[s] / max) * (H - 8);
                    y -= h;
                    return h > 0 ? <rect key={s} x={x} y={y} width={bar} height={h} fill={FILL[s]} rx="1.5" /> : null;
                  })}
                </g>
              );
            })}
            <text x={left} y={H + 14} fontSize="10" fill="var(--color-dim)">
              {first.startedAt.slice(0, 10)}
            </text>
            <text x={W - left} y={H + 14} fontSize="10" fill="var(--color-dim)" textAnchor="end">
              {last!.startedAt.slice(0, 10)}
            </text>
          </svg>
          <ul aria-label="Severity key" className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-muted">
            {SEVS.map((s) => (
              <li key={s} className="flex items-center gap-1.5">
                <span className={cn("size-1.75 rounded-full", severityMeta[s].dot)} aria-hidden />
                {severityMeta[s].label}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

type Bucket = "new" | "fixed" | "unchanged" | "reopened";
const BUCKETS: { id: Bucket; label: string; hint: string }[] = [
  { id: "new", label: "New", hint: "in the newer scan only" },
  { id: "fixed", label: "Fixed", hint: "gone from the newer scan" },
  { id: "unchanged", label: "Unchanged", hint: "in both" },
  { id: "reopened", label: "Reopened", hint: "Resolved earlier, reported again" },
];

/** Two scans of one repository side by side by fingerprint: New, Fixed, Unchanged, Reopened. */
export function ComparePanel({ repoId, entries }: { repoId: string; entries: HistoryEntry[] }) {
  const scans = useMemo(() => entries.filter((e) => e.status === "done").toSorted((a, b) => b.startedAt.localeCompare(a.startedAt)), [entries]);
  const [base, setBase] = useState<string>(() => (scans[1] ? scanKey(scans[1]) : ""));
  const [head, setHead] = useState<string>(() => (scans[0] ? scanKey(scans[0]) : ""));
  const [state, setState] = useState<{ phase: "idle" } | { phase: "working" } | { phase: "error"; message: string } | { phase: "done"; result: CompareResult }>({ phase: "idle" });
  const [bucket, setBucket] = useState<Bucket>("new");
  // A different repository (or a new scan arriving) starts over from its two newest scans.
  const [seen, setSeen] = useState(`${repoId}:${scans.length}`);
  if (seen !== `${repoId}:${scans.length}`) {
    setSeen(`${repoId}:${scans.length}`);
    setBase(scans[1] ? scanKey(scans[1]) : "");
    setHead(scans[0] ? scanKey(scans[0]) : "");
    setState({ phase: "idle" });
  }

  const run = async () => {
    setState({ phase: "working" });
    try {
      const result = await api.compareScans(repoId, base, head);
      setState({ phase: "done", result });
      setBucket(result.counts.new ? "new" : result.counts.fixed ? "fixed" : result.counts.reopened ? "reopened" : "unchanged");
    } catch (e) {
      setState({ phase: "error", message: e instanceof Error ? e.message : "Couldn't compare these scans." });
    }
  };
  const select = "h-8 min-w-0 rounded-field border border-border bg-bg px-2 text-body outline-none focus:border-focus";
  const result = state.phase === "done" ? state.result : null;
  const items: CompareItem[] = result ? result[bucket] : [];
  return (
    <section aria-labelledby="compare-title" className="flex flex-col gap-3 rounded-md border border-border bg-surface px-5 py-4.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="compare-title" className="flex items-center gap-2 text-body leading-none font-semibold">
          <GitCompare size={14} className="text-muted" aria-hidden />
          Compare scans
        </h2>
        <span className="text-callout text-dim">By fingerprint: the same code and kind of issue, wherever it moved</span>
      </div>
      {scans.length < 2 ? (
        <p className="text-body text-muted">Compare needs two finished scans of this repository with results.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex min-w-0 flex-col gap-1 text-callout text-muted">
              Older scan
              <select value={base} onChange={(e) => setBase(e.target.value)} className={select} aria-label="Older scan">
                {scans.map((e) => (
                  <option key={e.id} value={scanKey(e)}>
                    {stamp(e)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 flex-col gap-1 text-callout text-muted">
              Newer scan
              <select value={head} onChange={(e) => setHead(e.target.value)} className={select} aria-label="Newer scan">
                {scans.map((e) => (
                  <option key={e.id} value={scanKey(e)}>
                    {stamp(e)}
                  </option>
                ))}
              </select>
            </label>
            <Button variant="primary" size="md" loading={state.phase === "working"} disabled={!base || !head || base === head} onClick={() => void run()}>
              Compare
            </Button>
          </div>
          {state.phase === "error" && (
            <p role="alert" className="rounded-sm border border-warning/30 bg-warning/8 px-2.5 py-1.5 text-callout text-text">
              {state.message}
            </p>
          )}
          {state.phase === "working" && <Skeleton className="h-16" />}
          {result && (
            <div className="flex flex-col gap-3">
              {!LIVE && result.sample && <p className="text-caption text-dim">Sample data (mock mode): these lists are not from a real comparison.</p>}
              {result.note && <p className="text-callout text-muted">{result.note}</p>}
              <div role="group" aria-label="Comparison" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {BUCKETS.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    aria-pressed={bucket === b.id}
                    onClick={() => setBucket(b.id)}
                    className={cn("flex flex-col gap-1 rounded-md border px-3 py-2.5 text-left transition-colors", bucket === b.id ? "border-accent bg-accent/10" : "border-border hover:bg-hover")}
                  >
                    <span className="text-caption text-muted">{b.label}</span>
                    <span className="font-mono text-title-1 leading-none font-medium">{result.counts[b.id]}</span>
                    <span className="text-caption text-dim">{b.hint}</span>
                  </button>
                ))}
              </div>
              {items.length === 0 ? (
                <p className="py-3 text-body text-muted">No findings in this group.</p>
              ) : (
                <ul aria-label={`${bucket} findings`} className="flex flex-col divide-y divide-hover rounded-md border border-border">
                  {items.map((f) => (
                    <li key={f.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-body">
                      <span className={cn("size-1.75 shrink-0 rounded-full", severityMeta[f.severity].dot)} aria-hidden />
                      <span className="min-w-0 flex-1 truncate" title={f.title}>
                        {f.title}
                      </span>
                      <span className="font-mono text-caption text-dim">
                        {f.file}:{f.line}
                      </span>
                      <EngineBadge engine={f.engine} />
                      {f.tier === "validated" && <Badge tone="success">Validated</Badge>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
