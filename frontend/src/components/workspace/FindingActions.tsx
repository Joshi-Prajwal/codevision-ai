"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BookOpen, CircleDot, EyeOff, Layers, Lightbulb, Wand2, type LucideIcon } from "lucide-react";
import { Button, Modal, toast } from "@/components/ui";
import type { DismissReason, Finding } from "@/lib/types";
import { useApp } from "@/store/app";
import { useOneShot } from "@/store/oneShot";
import { useWorkspace } from "@/store/workspace";
import { IssueControl } from "./IssueControl";

// The editor's lightbulb (Ctrl+.) on a finding's line: Explain, Suggest fix, Add to the one-shot fix, Create issue, and
// Ignore with reason. Every action is the same one the Findings panel offers; a fix still goes through its review and
// approval, and an issue opens only after its preview and the developer's click.

const REASONS: { reason: DismissReason; label: string }[] = [
  { reason: "ignore", label: "Ignore (accepted risk, not relevant here)" },
  { reason: "false_positive", label: "False positive" },
];

export function FindingActions({ finding, top, left, onClose }: { finding: Finding; top: number; left: number; onClose: (refocus: boolean) => void }) {
  const router = useRouter();
  const menuRef = useRef<HTMLDivElement>(null);
  const [issueSignal, setIssueSignal] = useState(0);
  const [ignoring, setIgnoring] = useState(false);
  const [menuOpen, setMenuOpen] = useState(true);
  const picked = useOneShot((s) => (s.picks[finding.repoId] ?? []).includes(finding.id));

  useEffect(() => {
    if (menuOpen) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [menuOpen]);

  const done = (refocus = true) => {
    setMenuOpen(false);
    onClose(refocus);
  };
  const ws = useWorkspace.getState;
  const items: { label: string; icon: LucideIcon; run: () => void; hint?: string }[] = [
    {
      label: "Explain",
      icon: BookOpen,
      run: () => {
        useApp.getState().setPanel("ai", true);
        useWorkspace.setState({ aiTab: "findings" });
        void ws().selectFinding(finding.id);
        void ws().explainFinding(finding.id).then(
          (r) => r.state !== "ready" && toast("Couldn't explain this finding", { tone: "info", description: r.message }),
          (e: unknown) => toast("Couldn't explain this finding", { tone: "error", description: e instanceof Error ? e.message : undefined }),
        );
        done();
      },
    },
    {
      label: "Suggest fix",
      icon: Wand2,
      hint: "You review and approve it before anything is written",
      run: () => {
        void ws().suggestFix(finding.id).then(
          (r) => {
            if (r.state === "ready") router.push(`/workspace/fix/${finding.id}`);
            else toast(r.state === "no_fix" ? "No automatic fix for this finding" : "Couldn't suggest a fix", { tone: "info", description: r.state === "no_fix" ? (r.fix.error ?? undefined) : r.message });
          },
          (e: unknown) => toast("Couldn't suggest a fix", { tone: "error", description: e instanceof Error ? e.message : undefined }),
        );
        done();
      },
    },
    {
      label: picked ? "Remove from the one-shot fix" : "Add to the one-shot fix",
      icon: Layers,
      run: () => {
        if (picked) {
          useOneShot.getState().remove(finding.repoId, finding.id);
          toast("Removed from the one-shot fix", { description: finding.title });
        } else {
          const n = useOneShot.getState().add(finding.repoId, finding.id);
          toast(`Added to the one-shot fix (${n})`, { description: "Assistant → Fix these builds them as one change set, after your approval." });
        }
        done();
      },
    },
    {
      label: finding.issue ? `Open issue #${finding.issue.number}` : "Create issue",
      icon: CircleDot,
      run: () => {
        if (finding.issue) window.open(finding.issue.url, "_blank", "noopener,noreferrer");
        else setIssueSignal((n) => n + 1);
        setMenuOpen(false);
        if (finding.issue) onClose(true);
      },
    },
    { label: "Ignore with reason…", icon: EyeOff, run: () => (setMenuOpen(false), setIgnoring(true)) },
  ];

  const onKeyDown = (e: React.KeyboardEvent) => {
    const all = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = all.indexOf(document.activeElement as HTMLElement);
    const to = e.key === "ArrowDown" ? (i + 1) % all.length : e.key === "ArrowUp" ? (i - 1 + all.length) % all.length : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : -1;
    if (to >= 0) {
      e.preventDefault();
      all[to]?.focus();
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      done();
    }
  };

  return (
    <>
      {menuOpen && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={`Actions for: ${finding.title}`}
          onKeyDown={onKeyDown}
          onBlur={(e) => !menuRef.current?.contains(e.relatedTarget as Node | null) && done(false)}
          style={{ top, left }}
          className="absolute z-30 flex w-72 origin-top-left animate-menu glass-popover flex-col rounded-field border border-border py-1"
        >
          <p className="flex items-center gap-1.5 truncate px-3 pt-1 pb-1.5 text-caption text-muted">
            <Lightbulb size={12} className="shrink-0 text-warning" aria-hidden />
            <span className="truncate">{finding.title}</span>
          </p>
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={it.run}
              title={it.hint}
              className="flex h-8 items-center gap-2.5 px-3 text-left text-body text-text outline-none hover:bg-hover focus-visible:bg-active"
            >
              <it.icon size={14} className="shrink-0 text-muted" aria-hidden />
              {it.label}
            </button>
          ))}
        </div>
      )}
      <IssueControl finding={finding} startSignal={issueSignal} trigger={false} />
      <IgnoreDialog finding={finding} open={ignoring} onClose={() => (setIgnoring(false), onClose(true))} />
    </>
  );
}

/** Ignore with reason: the reason and, in the developer's own words, why (kept with the finding and shown in reports). */
export function IgnoreDialog({ finding, open, onClose }: { finding: Finding; open: boolean; onClose: () => void }) {
  const [reason, setReason] = useState<DismissReason>("ignore");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteId = useId();
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await useWorkspace.getState().dismissFinding(finding.id, reason, note);
      toast(reason === "false_positive" ? "Marked as a false positive" : "Ignored", { description: note.trim() ? `${finding.title}: ${note.trim()}` : finding.title });
      setNote("");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save it.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={EyeOff}
      title="Ignore this finding?"
      description={finding.title}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={EyeOff} loading={busy} onClick={() => void save()}>
            Ignore
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1 text-body font-medium">Reason</legend>
          {REASONS.map((r) => (
            <label key={r.reason} className="flex items-center gap-2 text-body">
              <input type="radio" name="ignore-reason" checked={reason === r.reason} onChange={() => setReason(r.reason)} className="accent-(--accent)" />
              {r.label}
            </label>
          ))}
        </fieldset>
        <label htmlFor={noteId} className="flex flex-col gap-1 text-body font-medium">
          Why (optional, shown in reports and exports)
          <textarea
            id={noteId}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            rows={3}
            placeholder="For example: test fixture only, never deployed"
            className="rounded-field border border-border bg-bg px-3 py-2 text-body font-normal text-text outline-none placeholder:text-dim focus-visible:border-focus"
          />
        </label>
        <p className="text-callout text-muted">It stays ignored on later scans of the same code. Secrets in the note are masked.</p>
        {error && (
          <p role="alert" className="text-callout text-error">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
