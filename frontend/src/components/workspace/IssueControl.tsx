"use client";

// "Open an issue" on a finding: a preview of exactly what would be opened on GitHub (masked explanation, a permalink to the
// file and lines at the scanned commit, severity, evidence tier, how to fix it), then the developer's click opens it. A
// finding that already has one (this finding, or the same one in an earlier scan) shows its link instead.

import { useEffect, useRef, useState } from "react";
import { CircleDot, ExternalLink } from "lucide-react";
import { Button, Modal, Skeleton } from "@/components/ui";
import type { Finding, IssuePreview } from "@/lib/types";
import * as api from "@/services/api";
import { useWorkspace } from "@/store/workspace";
import { GitHubTrouble } from "./GitHubTrouble";

function setIssue(findingId: string, issue: { number: number; url: string }) {
  useWorkspace.setState((s) => ({ findings: s.findings.map((f) => (f.id === findingId ? { ...f, issue } : f)) }));
}

/** `startSignal`: open the preview when it changes (the editor's lightbulb); `trigger={false}`: no button of its own. */
export function IssueControl({ finding, startSignal, trigger = true }: { finding: Finding; startSignal?: number; trigger?: boolean }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<IssuePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  // The dialog's buttons change under the focus (the confirm button waits for the preview; Done replaces it): each step
  // gives its own button the focus.
  const confirmRef = useRef<HTMLButtonElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (done) doneRef.current?.focus();
    else if (draft?.digest) confirmRef.current?.focus();
  }, [draft, done]);
  const start = () => {
    setOpen(true);
    setDraft(null);
    setError(null);
    setDone(null);
    api.previewIssue(finding.id).then((d) => {
      if (d.existing) {
        setIssue(finding.id, d.existing);
        setOpen(false);
      } else setDraft(d);
    }, setError);
  };
  // (adjusting state while rendering, when the lightbulb asks for the preview)
  const [lastSignal, setLastSignal] = useState(startSignal);
  if (startSignal !== lastSignal) {
    setLastSignal(startSignal);
    if (startSignal) start();
  }
  const create = async () => {
    if (!draft?.digest) return;
    setBusy(true);
    setError(null);
    try {
      const out = await api.openIssue(finding.repoId, finding.id, draft.digest);
      const what = out.result === "exists" ? "This finding already had" : "Opened";
      setDone(`${!LIVE && out.sample ? "Sample: " : ""}${what} issue #${out.number}.${!LIVE && out.sample ? " Nothing was written to GitHub (mock mode)." : ""}`);
      setIssue(finding.id, { number: out.number, url: out.url });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {!trigger ? null : finding.issue ? (
        <a
          href={finding.issue.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border-strong px-3.5 text-body font-medium hover:bg-hover"
        >
          <CircleDot size={15} className="text-success" aria-hidden />
          Issue #{finding.issue.number}
          <ExternalLink size={12} aria-hidden />
        </a>
      ) : (
        <Button variant="outline" size="md" icon={CircleDot} onClick={start}>
          Open an issue
        </Button>
      )}
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Open a GitHub issue for this finding?"
        icon={CircleDot}
        width={600}
        footer={
          done ? (
            <Button ref={doneRef} variant="primary" className="ml-auto" onClick={() => setOpen(false)}>
              Done
            </Button>
          ) : (
            <>
              <Button variant="ghost" className="ml-auto" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button ref={confirmRef} variant="primary" icon={CircleDot} loading={busy} disabled={!draft?.digest} onClick={() => void create()}>
                Open issue on GitHub
              </Button>
            </>
          )
        }
      >
        <div className="flex flex-col gap-2.5 text-body leading-relaxed text-muted">
          {done ? (
            <p role="status" className="text-text">
              {done}
            </p>
          ) : draft ? (
            <>
              <p>The issue is opened exactly as shown. Secrets are masked; the link points at the scanned commit.{!LIVE && draft.sample ? " Sample (mock mode)." : ""}</p>
              <p className="font-medium break-words text-text">{draft.title}</p>
              <pre tabIndex={0} aria-label="Issue text" className="max-h-72 overflow-auto rounded-sm border border-border bg-bg p-2.5 font-sans text-callout break-words whitespace-pre-wrap text-text">{draft.body}</pre>
            </>
          ) : error === null ? (
            <Skeleton className="h-32" />
          ) : null}
          {error !== null && <GitHubTrouble error={error} feature="repositories" />}
        </div>
      </Modal>
    </>
  );
}
