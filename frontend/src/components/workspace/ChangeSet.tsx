"use client";

// The assistant's one-shot fix: the change set's card in the conversation (its plan, what it fixes, what it won't and why,
// what is left for a second run) and the review screen (per-file and per-hunk Accept / Reject, Accept all, Reject all, what
// each change fixes and how it was verified). Approving it is the one approval, in every mode: only then is anything
// written to GitHub (one branch, one commit per finding, one pull request). Undo removes the whole pull request.

import { useState } from "react";
import { Check, CircleAlert, CircleCheck, CircleSlash, Download, ExternalLink, FileCode2, GitPullRequest, ListChecks, Loader, ShieldCheck, Undo2, X } from "lucide-react";
import { Badge, Button, Modal, severityMeta } from "@/components/ui";
import { cn } from "@/lib/cn";
import { ReconnectGitHub } from "@/components/workspace/GitHubTrouble";
import type { ChangeSet, ChangeSetHunk, ChangeSetItem, ChangeSetOutcome } from "@/lib/types";
import * as api from "@/services/api";
import { useAssistant } from "@/store/assistant";

const VERIFIED: Record<ChangeSetItem["verification"]["state"], { label: string; tone: "success" | "warning" }> = {
  rule: { label: "Rule no longer matches", tone: "success" },
  tests: { label: "Tests passed", tone: "success" },
  unverified: { label: "Not verified", tone: "warning" },
};

function Dot({ severity }: { severity: ChangeSetItem["severity"] }) {
  return <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", severityMeta[severity].dot)} aria-hidden />;
}

/** One hunk: removed and added lines in place, with Accept and Reject. `enter`: it rises in as the review opens (the first few). */
export function HunkView({ hunk, onDecide, disabled, enter }: { hunk: ChangeSetHunk; onDecide?: (accepted: boolean) => void; disabled?: boolean; enter?: boolean }) {
  return (
    // (backwards fill: once it has entered, a rejected hunk's dimming is its own again)
    <div className={cn("glass-solid overflow-hidden rounded-sm border", hunk.accepted ? "border-border" : "border-dashed border-border opacity-70", enter && "animate-[rise_220ms_var(--ease-out)_backwards]")}>
      <pre aria-label={`Change: ${hunk.removed} lines removed, ${hunk.added} added`} className="max-h-72 overflow-auto bg-bg py-1 font-mono text-caption leading-[18px]">
        {hunk.lines.map(([op, text], i) => (
          <div key={i} className={cn("px-2.5 break-all whitespace-pre-wrap", op === "+" && "bg-success/10 text-success", op === "-" && "bg-error/10 text-error")}>
            <span className="text-dim select-none">{op === " " ? " " : op} </span>
            {op !== " " && <span className="sr-only">{op === "+" ? "added: " : "removed: "}</span>}
            {text || " "}
          </div>
        ))}
      </pre>
      {onDecide && (
        <div className="flex items-center gap-2 border-t border-border bg-surface px-2.5 py-1.5">
          <span className="mr-auto text-caption text-muted">{hunk.accepted ? "Accepted" : "Rejected: left out of the pull request"}</span>
          <Button size="sm" variant={hunk.accepted ? "secondary" : "outline"} icon={Check} aria-pressed={hunk.accepted} disabled={disabled} onClick={() => onDecide(true)}>
            Accept
          </Button>
          <Button size="sm" variant={hunk.accepted ? "outline" : "secondary"} icon={X} aria-pressed={!hunk.accepted} disabled={disabled} onClick={() => onDecide(false)}>
            Reject
          </Button>
        </div>
      )}
    </div>
  );
}

function Verification({ item }: { item: ChangeSetItem }) {
  const partial = item.hunks.some((h) => !h.accepted) && item.hunks.some((h) => h.accepted);
  const v = partial ? { label: "Not verified", tone: "warning" as const } : VERIFIED[item.verification.state];
  return (
    <p className="flex flex-wrap items-center gap-1.5 text-callout text-muted">
      <Badge tone={v.tone} icon={v.tone === "success" ? ShieldCheck : CircleAlert}>
        {v.label}
      </Badge>
      <span>{partial ? "Not verified, because part of this change is rejected." : item.verification.text}</span>
    </p>
  );
}

/** The review screen: every file, every finding's change as hunks, Accept / Reject per hunk and per file, all at once. */
function ReviewDialog({ cs, open, onClose, onApprove }: { cs: ChangeSet; open: boolean; onClose: () => void; onApprove: () => void }) {
  const decideHunks = useAssistant((s) => s.decideHunks);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editable = cs.status === "ready";
  const decide = async (hunks: Record<string, boolean>) => {
    setSaving(true);
    setError(await decideHunks(cs.repoId, cs.id, hunks));
    setSaving(false);
  };
  const all = (accepted: boolean) => decide(Object.fromEntries(cs.items.flatMap((i) => i.hunks.map((h) => [h.id, accepted]))));
  const files = [...new Set(cs.items.map((i) => i.file))];
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Review the change set"
      description={`${cs.items.length} change${cs.items.length === 1 ? "" : "s"} in ${files.length} file${files.length === 1 ? "" : "s"}. Nothing reaches GitHub until you approve it.${!LIVE && cs.sample ? " Sample (mock mode)." : ""}`}
      icon={ListChecks}
      width={1000}
      bleed
      footer={
        <>
          <span className="mr-auto text-callout text-muted" role="status">
            {cs.accepted} of {cs.hunks} changes accepted
          </span>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          {editable && (
            <Button variant="success" icon={GitPullRequest} disabled={cs.accepted === 0 || saving} onClick={onApprove} data-autofocus>
              Approve and open pull request
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col">
        {editable && (
          <div className="flex flex-wrap items-center gap-2 border-y border-glass-border px-6 py-2.5">
            <Button size="sm" variant="outline" icon={Check} disabled={saving} onClick={() => void all(true)}>
              Accept all
            </Button>
            <Button size="sm" variant="outline" icon={X} disabled={saving} onClick={() => void all(false)}>
              Reject all
            </Button>
            {error && (
              <span role="alert" className="text-callout text-error">
                {error}
              </span>
            )}
          </div>
        )}
        <div className="flex flex-col gap-6 px-6 py-4">
          {/* Only the first 6 hunks of the review enter with motion: a first look, not a show for a long change. */}
          {(() => {
            let entering = 0;
            return files.map((file) => {
            const items = cs.items.filter((i) => i.file === file);
            const hunks = items.flatMap((i) => i.hunks);
            return (
              <section key={file} aria-label={`Changes in ${file}`} className="flex flex-col gap-3">
                <h3 className="flex flex-wrap items-center gap-2 font-mono text-callout">
                  <FileCode2 size={14} className="text-muted" aria-hidden />
                  <span className="break-all">{file}</span>
                  <span className="font-sans text-caption text-dim">
                    {hunks.filter((h) => h.accepted).length} of {hunks.length} accepted
                  </span>
                  {editable && (
                    <span className="ml-auto flex gap-1.5 font-sans">
                      <Button size="sm" variant="ghost" disabled={saving} onClick={() => void decide(Object.fromEntries(hunks.map((h) => [h.id, true])))} aria-label={`Accept every change in ${file}`}>
                        Accept file
                      </Button>
                      <Button size="sm" variant="ghost" disabled={saving} onClick={() => void decide(Object.fromEntries(hunks.map((h) => [h.id, false])))} aria-label={`Reject every change in ${file}`}>
                        Reject file
                      </Button>
                    </span>
                  )}
                </h3>
                {items.map((item) => (
                  <article key={item.fixId} aria-label={`Fix: ${item.title}`} className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3">
                    <p className="flex items-start gap-2 text-body font-medium">
                      <Dot severity={item.severity} />
                      <span>
                        {item.title} <span className="font-normal text-dim">· {severityMeta[item.severity].label} · line {item.line}</span>
                      </span>
                    </p>
                    <p className="text-callout text-muted">{item.summary}</p>
                    <Verification item={item} />
                    {!!item.flags?.length && <p className="text-callout text-warning">Check before merging: {item.flags.join("; ")}</p>}
                    {item.hunks.map((h) => (
                      <HunkView key={h.id} hunk={h} enter={entering++ < 6} disabled={!editable || saving} onDecide={editable ? (accepted) => void decide({ [h.id]: accepted }) : undefined} />
                    ))}
                  </article>
                ))}
              </section>
            );
            });
          })()}
        </div>
      </div>
    </Modal>
  );
}

function Entries({ title, rows, icon: Icon, tone }: { title: string; rows: ChangeSet["dropped"]; icon: typeof CircleSlash; tone: string }) {
  if (!rows.length) return null;
  return (
    <div className="flex flex-col gap-1">
      <p className="text-caption font-semibold tracking-[.04em] text-muted uppercase">{title}</p>
      <ul className="flex flex-col gap-1">
        {rows.map((r) => (
          <li key={r.findingId} className="flex items-start gap-2 text-callout">
            <Icon size={13} className={cn("mt-0.5 shrink-0", tone)} aria-hidden />
            <span className="min-w-0">
              {r.title} <span className="font-mono text-caption break-all text-muted">{r.file}</span>
              {(r.why || r.reason) && <span className="text-muted"> · {r.why ?? r.reason}</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The change set in the conversation: building, ready (review and approve once), opened, or undone. */
export function ChangeSetCard({ id, repoId }: { id: string; repoId: string }) {
  const cs = useAssistant((s) => s.of(repoId).changeSets[id]);
  const progress = useAssistant((s) => s.of(repoId).progress);
  const approveChangeSet = useAssistant((s) => s.approveChangeSet);
  const undoChangeSet = useAssistant((s) => s.undoChangeSet);
  const [reviewing, setReviewing] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [working, setWorking] = useState<null | "approve" | "undo">(null);
  const [outcome, setOutcome] = useState<ChangeSetOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!cs) return null;
  const plan = cs.plan;
  const approve = async () => {
    setReviewing(false);
    setWorking("approve");
    setError(null);
    try {
      setOutcome(await approveChangeSet(repoId, cs.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The pull request couldn't be opened.");
    } finally {
      setWorking(null);
    }
  };
  const undo = async () => {
    setConfirmUndo(false);
    setWorking("undo");
    setError(null);
    try {
      setOutcome(await undoChangeSet(repoId, cs.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The pull request couldn't be removed.");
    } finally {
      setWorking(null);
    }
  };
  const building = cs.status === "building";
  return (
    <section aria-label="Change set" className="flex flex-col gap-3 rounded-md border border-ai/30 bg-ai/4 p-3">
      <h4 className="flex flex-wrap items-center gap-1.5 text-callout font-semibold">
        <ListChecks size={14} className="text-ai" aria-hidden />
        Change set: {cs.scope}
        {!LIVE && cs.sample && <Badge tone="warning">Sample</Badge>}
        <span className="ml-auto font-normal text-muted">
          {cs.items.length} change{cs.items.length === 1 ? "" : "s"} · {cs.files.length} file{cs.files.length === 1 ? "" : "s"}
        </span>
      </h4>
      {plan?.summary && <p className="text-callout text-text">{plan.summary}</p>}
      {plan?.source === "rules" && <p className="text-callout text-muted">The analysis engine&apos;s plan couldn&apos;t be read, so CodeVision planned to fix everything in scope.</p>}
      {building && progress && (
        <p role="status" className="flex items-center gap-1.5 text-callout text-muted">
          <Loader size={13} className="animate-spin text-ai" aria-hidden />
          <span className="capitalize">{progress.phase}</span>: {progress.message}
        </p>
      )}
      {cs.items.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="text-caption font-semibold tracking-[.04em] text-muted uppercase">Fixes</p>
          <ul className="flex flex-col gap-1">
            {cs.items.map((i) => (
              <li key={i.fixId} className="flex items-start gap-2 text-callout">
                <Dot severity={i.severity} />
                <span className="min-w-0">
                  {i.title} <span className="font-mono text-caption break-all text-muted">{i.file}</span>
                  <span className={cn("ml-1.5 text-caption", i.verification.state === "unverified" ? "text-warning" : "text-success")}>· {VERIFIED[i.verification.state].label.toLowerCase()}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Entries title="Not fixed" rows={[...cs.dropped.map((d) => ({ ...d, why: d.reason })), ...(plan?.skip ?? [])]} icon={CircleSlash} tone="text-dim" />
      <Entries title="Left for a second run" rows={plan?.leftover ?? []} icon={CircleAlert} tone="text-warning" />
      {cs.note && <p className="text-callout text-muted">{cs.note}</p>}

      {cs.status === "ready" && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" icon={ListChecks} onClick={() => setReviewing(true)}>
            Review changes
          </Button>
          <Button size="sm" variant="success" icon={GitPullRequest} loading={working === "approve"} disabled={cs.accepted === 0} onClick={() => void approve()}>
            Approve and open pull request
          </Button>
          <span className="text-caption text-muted">One approval. Nothing reaches GitHub before it.</span>
        </div>
      )}
      {(cs.status === "pr_opened" || cs.status === "undone" || cs.status === "patch") && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-callout">
          {cs.status === "pr_opened" && (
            <>
              <CircleCheck size={14} className="text-success" aria-hidden />
              {cs.prUrl ? (
                <a href={cs.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-success underline underline-offset-2">
                  Pull request #{cs.prNumber} opened on {cs.branch} <ExternalLink size={12} aria-hidden />
                </a>
              ) : (
                <span className="text-success">
                  Pull request #{cs.prNumber} opened on <span className="font-mono">{cs.branch}</span>
                  {!LIVE && cs.sample ? " (sample: nothing was written to GitHub)" : ""}.
                </span>
              )}
              <Button size="sm" variant="danger" icon={Undo2} loading={working === "undo"} onClick={() => setConfirmUndo(true)}>
                Undo pull request
              </Button>
            </>
          )}
          {cs.status === "undone" && <span className="text-muted">{outcome?.message ?? "The pull request was removed."}</span>}
          {cs.status === "patch" && (
            <>
              <span className="text-muted">{outcome?.message ?? "No write access: download the patch."}</span>
              <a href={api.changeSetPatchUrl(cs.id)} className="inline-flex items-center gap-1 text-link underline underline-offset-2">
                <Download size={12} aria-hidden /> Download patch
              </a>
            </>
          )}
        </div>
      )}
      {outcome?.result === "reauthorize" && outcome.feature && <ReconnectGitHub feature={outcome.feature} label="Grant it now" />}
      {outcome && outcome.result !== "pr_opened" && cs.status === "ready" && (
        <p role="alert" className="text-callout text-warning">
          {outcome.message}
        </p>
      )}
      {error && (
        <p role="alert" className="text-callout text-error">
          {error}
        </p>
      )}
      <ReviewDialog cs={cs} open={reviewing} onClose={() => setReviewing(false)} onApprove={() => void approve()} />
      <Modal
        open={confirmUndo}
        onClose={() => setConfirmUndo(false)}
        title="Undo this pull request?"
        icon={Undo2}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmUndo(false)} className="ml-auto">
              Cancel
            </Button>
            <Button variant="danger" icon={Undo2} onClick={() => void undo()} data-autofocus>
              Remove the pull request
            </Button>
          </>
        }
      >
        <p className="text-body leading-relaxed text-muted">
          Close pull request #{cs.prNumber} and delete its branch <span className="font-mono text-text">{cs.branch}</span>. Every fix in this change set goes with it. Your default branch is not touched;
          a pull request already merged gets one revert pull request instead, for you to review.
        </p>
      </Modal>
    </section>
  );
}
