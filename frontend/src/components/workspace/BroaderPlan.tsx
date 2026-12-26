"use client";

import { Copy, Waypoints } from "lucide-react";
import { Button, toast } from "@/components/ui";
import type { BroaderChange } from "@/lib/types";

/** The plan as plain text, for the clipboard. */
export function planText(b: BroaderChange): string {
  return [`Needs a broader change: ${b.reason}`, "", ...b.plan.map((s, i) => `${i + 1}. ${s}`), "", "Files involved:", ...b.files.map((f) => `- ${f}`)].join("\n");
}

/**
 * A finding no edit in its one file can fix: why, a short numbered plan and the files involved, with Copy plan. There is
 * no diff and nothing to approve: the developer carries the plan out.
 */
export function BroaderPlan({ broader, sample }: { broader: BroaderChange; sample?: boolean }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(planText(broader));
      toast("Plan copied", { tone: "success" });
    } catch {
      toast("Couldn't copy the plan", { tone: "error", description: "The browser didn't allow it. Select the plan and copy it by hand." });
    }
  };
  return (
    <section aria-label="Needs a broader change" className="flex flex-col gap-3 rounded-md border border-warning/35 bg-warning/6 px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <Waypoints size={15} className="text-warning" aria-hidden />
        <h4 className="text-body font-semibold text-text">Needs a broader change</h4>
        {!LIVE && sample && <span className="rounded-sm border border-border px-1.5 py-0.5 text-caption text-muted">Sample data</span>}
        <span className="text-caption text-muted">{broader.source === "rules" ? "Decided by CodeVision's rules" : "The review engine's assessment: check it against the code"}</span>
      </div>
      <p className="text-body leading-relaxed text-pretty text-text">{broader.reason}</p>
      <ol aria-label="Remediation plan" className="flex list-decimal flex-col gap-1.5 pl-5 text-body leading-snug text-text marker:text-muted">
        {broader.plan.map((step, i) => (
          <li key={i}>{step}</li>
        ))}
      </ol>
      <div className="flex flex-col gap-1">
        <span className="text-caption font-medium tracking-wide text-muted uppercase">Files involved</span>
        <ul aria-label="Files involved" className="flex flex-wrap gap-1.5">
          {broader.files.map((f) => (
            <li key={f} className="rounded-sm border border-border bg-bg/60 px-1.5 py-0.5 font-mono text-caption text-text">
              {f}
            </li>
          ))}
        </ul>
      </div>
      <p className="text-callout leading-snug text-muted">No change is offered to approve: a one-file edit would only hide the problem.</p>
      <div>
        <Button variant="outline" size="sm" icon={Copy} onClick={copy}>
          Copy plan
        </Button>
      </div>
    </section>
  );
}
