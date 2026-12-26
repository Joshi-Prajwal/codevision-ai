"use client";

import { useState } from "react";
import { Bookmark, BookmarkX, CircleCheck } from "lucide-react";
import { Button, severityMeta, toast } from "@/components/ui";
import * as api from "@/services/api";
import { timeAgo } from "@/lib/format";
import type { BaselineInfo, ScanOverview } from "@/lib/types";
import { cn } from "@/lib/cn";
import { PanelTitle } from "./panels";

/** Findings a re-check confirmed Resolved: counted on their own, never in the totals next to them. */
export function ResolvedPanel({ resolved, reopened }: { resolved: NonNullable<ScanOverview["resolved"]>; reopened?: number }) {
  return (
    <section aria-labelledby="resolved-title" className="flex flex-col gap-3 rounded-md border border-border bg-surface px-5 py-4.5">
      <PanelTitle id="resolved-title" title="Resolved" aside={<span className="font-mono text-callout leading-none text-dim">{resolved.count} confirmed</span>} />
      {resolved.count === 0 ? (
        <p className="text-callout leading-normal text-muted">Nothing is Resolved yet. A finding becomes Resolved only when a re-check of the default branch no longer finds it.</p>
      ) : (
        <ul aria-label="Resolved findings" className="flex flex-col gap-2">
          {resolved.items.slice(0, 5).map((f) => (
            <li key={f.id} className="flex items-start gap-2 text-callout leading-snug">
              <CircleCheck size={13} className="mt-0.5 shrink-0 text-success" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className={cn("size-1.5 shrink-0 rounded-full", severityMeta[f.severity].dot)} aria-hidden />
                  <span className="truncate" title={f.title}>
                    {f.title}
                  </span>
                </span>
                <span className="block truncate font-mono text-caption text-dim">
                  {f.filePath}
                  {f.resolvedAt ? ` · re-checked ${timeAgo(f.resolvedAt)}` : ""}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {resolved.count > 5 && <p className="text-callout text-dim">and {resolved.count - 5} more</p>}
      {!!reopened && (
        <p role="status" className="rounded-sm border border-warning/30 bg-warning/8 px-2.5 py-1.5 text-caption leading-snug text-muted">
          {reopened} previously Resolved {reopened === 1 ? "finding is" : "findings are"} open again: the same code was reported again, or the fix was reverted. Each one says why in Problems.
        </p>
      )}
      <p className="text-caption leading-normal text-dim">Resolved findings never count in the totals above. One is reopened only if a scan reports the same code again or GitHub confirms a revert of its fix was merged.</p>
    </section>
  );
}

/** Mark the current open findings as known so the findings views and the report can show only what is new. Reversible. */
export function BaselinePanel({ repoId, baseline, onChange }: { repoId: string; baseline: BaselineInfo | null; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast(done, { tone: "success" });
      onChange();
    } catch (e) {
      toast("Couldn't change the baseline", { tone: "error", description: e instanceof Error ? e.message : undefined });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby="baseline-title" className="flex flex-col gap-3 rounded-md border border-border bg-surface px-5 py-4.5">
      <PanelTitle id="baseline-title" title="Baseline" aside={baseline && <span className="font-mono text-callout leading-none text-dim">{baseline.count} known</span>} />
      <p className="text-callout leading-normal text-muted">
        {baseline
          ? `Set ${timeAgo(baseline.setAt)}${baseline.commit ? ` at ${baseline.commit}` : ""}. The findings list and the report can show only what is new since.`
          : "Mark today's open findings as known, then see only what is new. Nothing is hidden or changed, and you can clear it at any time."}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" icon={Bookmark} loading={busy} onClick={() => void run(() => api.setBaseline(repoId), baseline ? "Baseline replaced" : "Baseline set")}>
          {baseline ? "Replace baseline" : "Set baseline"}
        </Button>
        {baseline && (
          <Button size="sm" variant="ghost" icon={BookmarkX} disabled={busy} onClick={() => void run(() => api.clearBaseline(repoId), "Baseline cleared")}>
            Clear baseline
          </Button>
        )}
      </div>
    </section>
  );
}
