"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, ChevronDown, Circle, CircleCheck, CircleSlash, Copy, SquareTerminal } from "lucide-react";
import type { Finding, SecurityRow } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { useWorkspace } from "@/store/workspace";

/** Opens a finding in the workspace: repo, file, selection and the findings panel. */
export function useOpenFinding() {
  const router = useRouter();
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  const setPanel = useApp((s) => s.setPanel);
  const openFile = useWorkspace((s) => s.openFile);
  return (f: Finding) => {
    setActiveRepo(f.repoId);
    void openFile(f.repoId, f.filePath);
    useWorkspace.setState({ selectedFindingId: f.id, aiTab: "findings" });
    setPanel("ai", true);
    router.push("/workspace");
  };
}

export const locationOf = (r: SecurityRow) => `${r.finding.filePath}${r.line ? `:${r.line}` : ""}`;

const statusMark = {
  open: { icon: Circle, label: "Open", className: "text-text" },
  fixed: { icon: CircleCheck, label: "Fixed", className: "text-success" },
  resolved: { icon: CircleCheck, label: "Resolved", className: "text-success" },
  dismissed: { icon: CircleSlash, label: "Dismissed", className: "text-dim" },
};

export function StatusMark({ status }: { status: Finding["status"] }) {
  const m = statusMark[status];
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-callout", m.className)}>
      <m.icon size={12} aria-hidden />
      {m.label}
    </span>
  );
}

/**
 * Sandbox transcript. Lines starting "$ " are commands; "# …" is commentary; the
 * rest is what the isolated app answered.
 */
export function ProofOfConcept({ artifact, runtime, sandboxId }: { artifact: string; runtime: string; sandboxId?: string }) {
  const [open, setOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard?.writeText(artifact).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };
  return (
    <div className="overflow-hidden rounded-md border border-border bg-bg print:border-border-strong">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.75 font-mono text-caption">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 items-center gap-2 rounded-xs text-muted hover:text-text"
        >
          <SquareTerminal size={13} aria-hidden />
          <span className="text-text">Proof of concept</span>
          <ChevronDown size={12} className={cn("transition-transform duration-180 print:hidden", !open && "-rotate-90")} aria-hidden />
        </button>
        <span className="min-w-0 truncate text-dim">
          · {runtime === "container" ? "ran in the security engine's sandbox container" : `sandbox ${runtime} · net=isolated`}
          {sandboxId ? ` · ${sandboxId}` : ""}
        </span>
        <button
          type="button"
          onClick={copy}
          aria-label="Copy proof of concept"
          className="ml-auto flex shrink-0 items-center gap-1.25 rounded-xs text-muted hover:text-text print:hidden"
        >
          {copied ? <Check size={12} className="check-in text-success" aria-hidden /> : <Copy size={12} aria-hidden />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {/* Collapsed, the code is clipped and also hidden from assistive technology; visibility changes after the height. */}
      <div className={cn("grid transition-[grid-template-rows,visibility] duration-220 ease-out print:visible print:grid-rows-[1fr]", open ? "grid-rows-[1fr]" : "invisible grid-rows-[0fr]")}>
        <div className="min-h-0 overflow-hidden">
          <pre className="overflow-x-auto px-3.5 py-3 font-mono text-callout leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {artifact.split("\n").map((line, i) => {
              if (line.startsWith("$ "))
                return (
                  <div key={i}>
                    <span className="text-dim">$ </span>
                    <span className="text-text">{line.slice(2)}</span>
                  </div>
                );
              const hash = line.indexOf("#");
              const out = hash >= 0 ? line.slice(0, hash) : line;
              return (
                <div key={i}>
                  {out && <span className="text-sev-high">{out}</span>}
                  {hash >= 0 && <span className="text-dim">{line.slice(hash)}</span>}
                </div>
              );
            })}
          </pre>
          <p className="border-t border-border px-3.5 py-2 text-caption text-success">Ran in the sandbox against a copy of the source — no deployed system was targeted.</p>
        </div>
      </div>
    </div>
  );
}
