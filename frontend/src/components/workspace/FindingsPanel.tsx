"use client";

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Ban, ChevronDown, ChevronUp, CircleCheck, EyeOff, FlaskConical, GitPullRequest, MessageSquare, ScanSearch, ShieldCheck, Sparkles, SquareTerminal, TriangleAlert, Wand2, type LucideIcon } from "lucide-react";
import { Badge, Button, ConfirmedByRuleBadge, Dropdown, EmptyState, EngineBadge, EvidenceBadge, IconButton, SeverityBadge, severityMeta, toast } from "@/components/ui";
import { CleanScan, FindingsFailed, FindingsLoading, NotScanned, useScanFiles } from "@/components/states";
import { locateAnchor } from "@/lib/anchor";
import type { AfterMerge, DismissReason, Engine, Finding, FindingCategory, Severity } from "@/lib/types";
import { cn } from "@/lib/cn";
import { dedupeSentences, timeAgo } from "@/lib/format";
import { fileKey, sortFindings, useWorkspace, type SeverityFilter } from "@/store/workspace";
import { BroaderPlan } from "./BroaderPlan";
import { FixChip } from "./FixChip";
import { IssueControl } from "./IssueControl";

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];

/** Why a finding is being hidden. Live: stored, and the same code stays hidden on later scans. */
const DISMISS_REASONS: { reason: DismissReason; label: string; icon: LucideIcon; toastTitle: string }[] = [
  { reason: "fixed", label: "Mark as fixed", icon: CircleCheck, toastTitle: "Marked as fixed" },
  { reason: "ignore", label: "Ignore", icon: EyeOff, toastTitle: "Finding dismissed" },
  { reason: "false_positive", label: "False positive", icon: Ban, toastTitle: "Marked as a false positive" },
];

const categoryLabel: Record<FindingCategory, string> = {
  bug: "Bug",
  "code-smell": "Code smell",
  logic: "Logic",
  performance: "Performance",
  maintainability: "Maintainability",
  "thread-safety": "Thread safety",
  "security-smell": "Security smell",
  injection: "Injection",
  xss: "XSS",
  "path-traversal": "Path traversal",
  auth: "Authentication",
  "access-control": "Access control",
  crypto: "Cryptography",
  secrets: "Secrets",
  misconfiguration: "Misconfiguration",
  ssrf: "SSRF",
  deserialization: "Deserialization",
  csrf: "CSRF",
  xxe: "XXE",
  redirect: "Open redirect",
  upload: "File upload",
  dependency: "Vulnerable dependency",
  vulnerability: "Vulnerability",
};

/** Text with `backtick` spans rendered as inline code chips. */
export function RichText({ text }: { text: string }) {
  return (
    <>
      {text.split(/(`[^`]+`)/).map((part, i) =>
        part.startsWith("`") && part.endsWith("`") ? (
          <code key={i} className="rounded-xs border border-border bg-bg px-1.25 py-px font-mono text-callout text-text">
            {part.slice(1, -1)}
          </code>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

function Section({ n, title, children }: { n: string; title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5 border-b border-hover px-4 py-4">
      <h4 className="flex items-center gap-2">
        <span className="font-mono text-caption text-dim">{n}</span>
        <span className="text-caption font-semibold tracking-[.06em] text-muted uppercase">{title}</span>
      </h4>
      {children}
    </section>
  );
}

function MiniDiff({ before, after }: { before: string; after: string }) {
  const row = (line: string, sign: "-" | "+") => (
    <div className={cn("overflow-hidden px-3 text-ellipsis whitespace-pre", sign === "-" ? "bg-error/8" : "bg-success/8")}>
      <span className={sign === "-" ? "text-error" : "text-success"}>{sign} </span>
      {line.trim()}
    </div>
  );
  return (
    <div className="overflow-hidden rounded-sm border border-border bg-bg py-2 font-mono text-callout leading-5 text-text" aria-label="Suggested change">
      {before.split("\n").slice(0, 6).map((l, i) => <Fragment key={`b${i}`}>{row(l, "-")}</Fragment>)}
      {after.split("\n").slice(0, 6).map((l, i) => <Fragment key={`a${i}`}>{row(l, "+")}</Fragment>)}
    </div>
  );
}

/** Sandbox transcript: "$ " lines are commands, "# …" trailing comments are dimmed. */
function ProofOfConcept({ artifact, sandboxId }: { artifact: string; sandboxId?: string }) {
  return (
    <div className="overflow-hidden rounded-md border border-border bg-sunken">
      <div className="flex h-9 items-center gap-2 border-b border-hover bg-bg px-3">
        <SquareTerminal size={14} className="text-muted" aria-hidden />
        <span className="text-callout font-medium">Proof of concept</span>
        {sandboxId && <span className="rounded-xs border border-border px-1.5 py-0.75 font-mono text-caption leading-none text-dim">sandbox · {sandboxId}</span>}
      </div>
      <div className="flex flex-col gap-0.75 px-3.5 py-3 font-mono text-callout leading-[19px]">
        {artifact.split("\n").map((line, i) => {
          if (line.startsWith("$ ")) {
            return (
              <div key={i} className={cn("grid grid-cols-[16px_minmax(0,1fr)]", i > 0 && "mt-1.5")}>
                <span className="text-muted">$</span>
                <span className="break-all whitespace-pre-wrap text-text">{line.slice(2)}</span>
              </div>
            );
          }
          const [out, comment] = line.split(/\s{2,}#\s/);
          return (
            <div key={i} className="pl-4 break-all whitespace-pre-wrap text-warning">
              {out}
              {comment && <span className="text-dim">{`   # ${comment}`}</span>}
            </div>
          );
        })}
      </div>
      <p className="flex items-center gap-2 border-t border-hover bg-success/6 px-3.5 py-2.5 text-callout text-success">
        <ShieldCheck size={14} aria-hidden />
        Ran in the sandbox against a copy of the source — no deployed system was targeted.
      </p>
    </div>
  );
}

/** After a fix was merged: still present (and what found it), or not verified yet with Re-check. Never "Resolved" here. */
function AfterMergeNote({ merge, rechecking, onRecheck }: { merge: AfterMerge; rechecking: boolean; onRecheck: () => void }) {
  const pr = merge.prNumber ? (
    merge.prUrl ? (
      <a href={merge.prUrl} target="_blank" rel="noreferrer" className="text-link hover:underline">
        pull request #{merge.prNumber}
      </a>
    ) : (
      <span>pull request #{merge.prNumber}</span>
    )
  ) : (
    "the pull request"
  );
  if (merge.state === "present")
    return (
      <div role="status" className="flex flex-col gap-1 rounded-sm border border-warning/35 bg-warning/8 px-2.5 py-2 text-callout leading-snug">
        <span className="flex items-center gap-1.5 font-semibold text-text">
          <TriangleAlert size={13} className="text-warning" aria-hidden />
          Fix merged, finding still present
        </span>
        <span className="text-muted">{merge.note ?? <>The change in {pr} was merged, but a check since then still finds the problem.</>}</span>
        <span className="text-muted">It stays Open. A change that spans files or the build configuration may be needed.</span>
      </div>
    );
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-sm border border-border bg-bg/60 px-2.5 py-2 text-callout leading-snug">
      <span className="text-text">
        <strong className="font-semibold">Merged, not verified yet.</strong> <span className="text-muted">The change in {pr} was merged; nothing has checked the code since.</span>
      </span>
      <Button variant="outline" size="sm" icon={ScanSearch} loading={rechecking} onClick={onRecheck}>
        Re-check
      </Button>
    </div>
  );
}

function FindingDetail({ finding, line }: { finding: Finding; line: number | null }) {
  const router = useRouter();
  const explainInChat = useWorkspace((s) => s.explainInChat);
  const dismissFinding = useWorkspace((s) => s.dismissFinding);
  const selectFinding = useWorkspace((s) => s.selectFinding);
  const startValidation = useWorkspace((s) => s.startValidation);
  const reviewAgain = useWorkspace((s) => s.reviewAgain);
  const explainFinding = useWorkspace((s) => s.explainFinding);
  const suggestFix = useWorkspace((s) => s.suggestFix);
  const recheckFinding = useWorkspace((s) => s.recheckFinding);
  const [asking, setAsking] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const fix = finding.fix;
  const fixPending = fix?.status === "proposed";
  const e = finding.explanation;
  const validated = finding.evidence === "validated" && finding.validation?.status === "passed" && finding.validation.artifact;
  const scoreTone = (finding.cvss ?? 0) >= 9 ? "text-sev-critical" : (finding.cvss ?? 0) >= 7 ? "text-sev-high" : "text-sev-medium";

  // Honest outcomes: when the engine can't answer, the notice says so and nothing is shown in its place.
  const explain = async (regenerate = false) => {
    setExplaining(true);
    setNotice(null);
    try {
      const r = await explainFinding(finding.id, regenerate);
      if (r.state !== "ready") setNotice(r.message);
      else toast(!LIVE && r.sample ? "Explanation ready (sample)" : "Explanation ready", { description: !LIVE && r.sample ? "Mock mode: this explanation is sample data." : finding.title });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Couldn't explain this finding.");
    } finally {
      setExplaining(false);
    }
  };
  // Honest outcomes: Resolved only when the re-check says so; when it can't answer, nothing changes and the notice says why.
  const recheck = async () => {
    setRechecking(true);
    setNotice(null);
    try {
      const r = await recheckFinding(finding.id);
      if (r.state === "unavailable") setNotice(r.message);
      else toast(r.state === "resolved" ? "Resolved" : "Still present", { description: r.message, tone: r.state === "resolved" ? "success" : "warning" });
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Couldn't re-check this finding.");
    } finally {
      setRechecking(false);
    }
  };
  const suggest = async () => {
    setAsking(true);
    setNotice(null);
    try {
      const r = await suggestFix(finding.id, fix?.status === "no_fix"); // "Try again" asks anew: the answer for the same code is cached
      if (r.state === "ready") router.push(`/workspace/fix/${finding.id}`);
      else if (r.state === "no_fix") setNotice(r.fix.error ?? "No automatic fix for this finding.");
      else setNotice(r.message);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Couldn't ask for a fix.");
    } finally {
      setAsking(false);
    }
  };
  const again = async () => {
    setAsking(true);
    setNotice(null);
    try {
      await reviewAgain(finding.id);
      router.push(`/workspace/fix/${finding.id}`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Couldn't ask for a new fix.");
    } finally {
      setAsking(false);
    }
  };

  return (
    <div className="flex animate-evidence flex-col">
      <div className="flex flex-col gap-3 border-b border-border px-4 pt-1 pb-4">
        <div className="flex flex-wrap gap-1.5">
          <SeverityBadge severity={finding.severity} />
          <span className="inline-flex h-5 items-center rounded-sm border border-border px-2 text-caption font-medium text-muted">{categoryLabel[finding.category]}</span>
          <EngineBadge engine={finding.engine} />
          {finding.analysis === "built-in" && (
            <span className="inline-flex h-5 items-center rounded-sm border border-border px-2 text-caption font-medium text-muted" title="Found by the built-in analysis: the engine's container couldn't run, so the model was asked directly. No sandbox proof.">
              built-in
            </span>
          )}
          <EvidenceBadge evidence={finding.evidence} className="evidence-tier" />
          {finding.evidence === "deterministic" && finding.ruleId && (
            <span className="inline-flex h-5 items-center rounded-sm border border-border px-2 font-mono text-caption text-muted" title="The deterministic rule that found this (docs/rules.md)">
              rule {finding.ruleId}
            </span>
          )}
          {!!finding.corroboratedBy?.length && <ConfirmedByRuleBadge rules={finding.corroboratedBy} />}
          {(fix || finding.afterMerge) && <FixChip status={fix?.status ?? "merged"} broader={!!fix?.broader} afterMerge={finding.afterMerge?.state} />}
          {finding.status === "resolved" && <Badge tone="success" icon={CircleCheck}>Resolved</Badge>}
          {finding.reopenedAt && <Badge tone="warning">Reopened</Badge>}
          {finding.sinceBaseline === true && <Badge tone="warning">New since baseline</Badge>}
          {finding.fromEarlierCommit === true && <Badge tone="neutral">From an earlier commit</Badge>}
        </div>
        {finding.carried && (
          <p className="rounded-sm border border-border bg-bg/60 px-2.5 py-1.5 text-callout leading-snug text-muted">
            Carried over from the scan of <span className="font-mono">{finding.carried.from}</span>: the security engine didn&apos;t run on the update.
            {finding.carried.note ? ` ${finding.carried.note}` : ""}
          </p>
        )}
        {!!finding.corroboratedBy?.length && (
          <ul aria-label="Matching rules" className="flex flex-col gap-1 rounded-sm border border-border bg-bg/60 px-2.5 py-2 text-callout">
            {finding.corroboratedBy.map((r) => (
              <li key={r.ruleId} className="flex flex-col gap-0.5">
                <span className="text-text">
                  Also matched by rule <span className="font-mono">{r.ruleId}</span>
                  {r.cwe ? <span className="text-dim"> · {r.cwe}</span> : null}
                </span>
                <span className="leading-snug text-muted">{r.message}</span>
              </li>
            ))}
            <li className="text-caption text-dim">A deterministic rule found the same issue. The evidence tier above stays the finding&apos;s own; it is counted once.</li>
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-callout text-muted">
          <button type="button" onClick={() => selectFinding(finding.id, true)} className="rounded-xs text-link hover:underline">
            {finding.filePath}
            {line ? `:${line}` : ""}
          </button>
          {finding.cwe && (
            <>
              <span className="text-border" aria-hidden>·</span>
              <span>{finding.cwe}</span>
            </>
          )}
          {finding.cvss !== undefined && (
            <>
              <span className="text-border" aria-hidden>·</span>
              <span>
                CVSS <span className={scoreTone}>{finding.cvss.toFixed(1)}</span>
              </span>
            </>
          )}
        </div>
      </div>
      <Section n="01" title="Problem">
        <p className="text-body leading-relaxed text-pretty text-text">
          <RichText text={dedupeSentences(e.generated ? e.what : `${finding.message} ${e.what}`)} />
        </p>
        {e.generated && (
          <p className="text-caption text-dim">
            {LIVE ? "Explained by CodeVision's analysis engine on request. Check it against the code." : "Sample explanation (mock mode): not written by an analysis engine."}
          </p>
        )}
      </Section>
      <Section n="02" title="Why it matters">
        <p className="text-body leading-relaxed text-pretty text-muted">
          <RichText text={dedupeSentences(e.generated ? e.why : `${e.why} ${e.impact}`)} />
        </p>
      </Section>
      {e.attackerView && (
        <Section n="03" title="Attacker view">
          <p className="text-body leading-relaxed text-pretty text-muted">
            <RichText text={dedupeSentences(e.attackerView)} />
          </p>
        </Section>
      )}
      <Section n={e.attackerView ? "04" : "03"} title="How to fix">
        <p className="text-body leading-relaxed text-pretty text-muted">
          <RichText text={dedupeSentences(e.howToFix)} />
        </p>
        {fix?.broader && <BroaderPlan broader={fix.broader} sample={fix.sample} />}
        {fix && fix.status !== "no_fix" && fix.before + fix.after !== "" && <MiniDiff before={fix.before} after={fix.after} />}
        {fix?.status === "approved" && (
          <p className="flex items-center gap-1.5 text-callout text-success">
            <CircleCheck size={13} aria-hidden />
            Fix approved — the change is in your editor (save with Ctrl+S).
          </p>
        )}
        {fix?.status === "pr_opened" && (
          <p className="flex flex-wrap items-center gap-1.5 text-callout text-success">
            <GitPullRequest size={13} aria-hidden />
            {!LIVE && fix.sample ? (
              <span>Sample pull request #{fix.prNumber} (mock mode): nothing was created on GitHub. The change is in your editor.</span>
            ) : (
              <>
                Pull request opened:
                <a href={fix.prUrl} target="_blank" rel="noreferrer" className="text-link hover:underline">
                  #{fix.prNumber} on {fix.branch}
                </a>
              </>
            )}
          </p>
        )}
        {fix?.status === "rejected" && <p className="text-callout text-dim">You rejected this fix. Use Review again for a new proposal.</p>}
        {fix?.status === "failed" && <p className="text-callout text-error">{fix.error ?? "The pull request couldn't be opened."} You can approve it again.</p>}
        {fix?.status === "no_fix" && !fix.broader && <p className="text-callout text-dim">{fix.error ?? "No automatic fix could be made for this finding."}</p>}
        {!fix && finding.status === "open" && (
          <p className="text-callout text-dim">No fix suggested yet. Suggest fix asks the review engine for one; nothing changes until you approve it.</p>
        )}
        {finding.afterMerge && <AfterMergeNote merge={finding.afterMerge} rechecking={rechecking} onRecheck={recheck} />}
        {fix?.status === "reverted" && <p className="text-callout text-muted">The fix was reverted: GitHub confirmed the revert pull request was merged.</p>}
        {finding.reopenedAt && (
          <p role="status" className="text-callout text-warning">
            Reopened {timeAgo(finding.reopenedAt)}:{" "}
            {finding.recheck?.reason ? `${finding.recheck.reason}, so the vulnerable code is back.` : "it was Resolved by an earlier re-check and a later scan reported the same code again."}
          </p>
        )}
        {finding.recheck && finding.recheck.result !== "reopened" && (
          <p role="status" className={cn("flex items-start gap-1.5 text-callout", finding.recheck.result === "resolved" ? "text-success" : "text-warning")}>
            <ScanSearch size={13} className="mt-0.5 shrink-0" aria-hidden />
            <span>
              {finding.recheck.result === "resolved" ? "Resolved" : "Still present"}: re-checked {timeAgo(finding.recheck.at)} on {finding.recheck.branch} (commit {finding.recheck.commit})
              {finding.recheck.line ? `, now at line ${finding.recheck.line}` : ""}. {finding.recheck.note}
            </span>
          </p>
        )}
      </Section>
      {validated && (
        <div className="px-4 py-4">
          <ProofOfConcept artifact={finding.validation!.artifact!} sandboxId={finding.validation!.sandboxId} />
        </div>
      )}
      {notice && (
        <p role="status" className="mx-4 mb-3 rounded-sm border border-warning/30 bg-warning/8 px-2.5 py-1.5 text-caption leading-snug text-muted">
          {notice}
        </p>
      )}
      <div className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t border-border bg-elevated px-4 py-3">
        {finding.status === "resolved" ? (
          <p className="text-callout text-muted">This finding is Resolved: a re-check found it gone. It is not counted in the open findings.</p>
        ) : (
          <>
            {fix?.status === "proposed" ? (
              <Button variant="primary" size="md" icon={Wand2} onClick={() => router.push(`/workspace/fix/${finding.id}`)} data-tour="suggest-fix">
                Suggest fix
              </Button>
            ) : fix?.status === "rejected" ? (
              <Button variant="primary" size="md" icon={Wand2} loading={asking} onClick={again}>
                Review again
              </Button>
            ) : fix && (fix.status === "approved" || fix.status === "pr_opened" || fix.status === "failed") ? (
              <Button variant="primary" size="md" icon={Wand2} onClick={() => router.push(`/workspace/fix/${finding.id}`)}>
                View fix
              </Button>
            ) : (
              fix?.broader?.source !== "rules" && (
                <Button variant="primary" size="md" icon={Wand2} loading={asking} onClick={suggest} data-tour="suggest-fix">
                  {fix?.status === "no_fix" ? "Try again" : "Suggest fix"}
                </Button>
              )
            )}
            <Button variant="outline" size="md" icon={Sparkles} loading={explaining} onClick={() => explain(e.generated)} data-tour="explain">
              {e.generated ? "Explain again" : "Explain"}
            </Button>
            <Button variant="ai" size="md" icon={MessageSquare} onClick={() => explainInChat(finding.id)}>
              Explain in chat
            </Button>
            <Button variant="outline" size="md" icon={ScanSearch} loading={rechecking} onClick={recheck} title="Read this file on the default branch now and check whether the finding is still there">
              Re-check
            </Button>
            <IssueControl finding={finding} />
            {fixPending && !LIVE && (
              <IconButton icon={FlaskConical} label="Validate the suggested fix in the sandbox" tooltipSide="top" onClick={() => startValidation(finding.id)} />
            )}
          </>
        )}
        <div className="ml-auto">
          <Dropdown
            label={`Dismiss: ${finding.title}`}
            align="end"
            trigger="Dismiss"
            triggerClassName="inline-flex h-9 items-center gap-2 rounded-md px-3.5 text-body font-medium text-muted transition-colors hover:bg-hover hover:text-text"
            items={DISMISS_REASONS.map(({ reason, label, icon, toastTitle }) => ({
              label,
              icon,
              onSelect: async () => {
                try {
                  await dismissFinding(finding.id, reason);
                  toast(toastTitle, { description: finding.title });
                } catch (err) {
                  toast("Couldn't dismiss the finding", { tone: "error", description: err instanceof Error ? err.message : undefined });
                }
              },
            }))}
          />
        </div>
      </div>
    </div>
  );
}

export function FindingsPanel() {
  const status = useWorkspace((s) => s.status);
  const findings = useWorkspace((s) => s.findings);
  const buffers = useWorkspace((s) => s.buffers);
  const selectedFindingId = useWorkspace((s) => s.selectedFindingId);
  const severityFilter = useWorkspace((s) => s.severityFilter);
  const setSeverityFilter = useWorkspace((s) => s.setSeverityFilter);
  const engineFilter = useWorkspace((s) => s.engineFilter);
  const setEngineFilter = useWorkspace((s) => s.setEngineFilter);
  const scan = useWorkspace((s) => s.scan);
  const selectFinding = useWorkspace((s) => s.selectFinding);
  const stepFinding = useWorkspace((s) => s.stepFinding);
  const listRef = useRef<HTMLDivElement>(null);
  const repoId = useWorkspace((s) => s.repoId);
  const files = useScanFiles(repoId);
  const [view, setView] = useState<"open" | "resolved">("open");
  const [onlyNew, setOnlyNew] = useState(false);

  const open = useMemo(() => sortFindings(findings.filter((f) => f.status === "open"), buffers), [findings, buffers]);
  const resolvedList = useMemo(() => sortFindings(findings.filter((f) => f.status === "resolved"), buffers), [findings, buffers]);
  const hasBaseline = findings.some((f) => f.sinceBaseline !== undefined);
  const pool = view === "resolved" ? resolvedList : onlyNew ? open.filter((f) => f.sinceBaseline !== false) : open;
  const scoped = engineFilter === "all" ? pool : pool.filter((f) => f.engine === engineFilter);
  const visible = severityFilter === "all" ? scoped : scoped.filter((f) => f.severity === severityFilter);
  const engineCounts = { review: open.filter((f) => f.engine === "review").length, security: open.filter((f) => f.engine === "security").length };
  const index = visible.findIndex((f) => f.id === selectedFindingId);
  const lineOf = (f: Finding) => {
    const b = buffers[fileKey(f.repoId, f.filePath)];
    return b ? (locateAnchor(b.content, f.anchor)?.startLine ?? null) : null;
  };

  // A finding selected from the editor (View details, F8) is never hidden by this panel's own view: show the open list.
  const selectedOpen = findings.find((f) => f.id === selectedFindingId)?.status === "open";
  if (selectedOpen && (view === "resolved" || (onlyNew && findings.find((f) => f.id === selectedFindingId)?.sinceBaseline === false))) {
    setView("open");
    setOnlyNew(false);
  }

  // Keep the expanded finding in view when selection comes from the editor/problems.
  useEffect(() => {
    if (!selectedFindingId) return;
    listRef.current?.querySelector(`[data-finding="${selectedFindingId}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selectedFindingId]);

  if (status === "unscanned") return <NotScanned repoId={repoId} className="h-full" />;
  if (status === "error") return <FindingsFailed repoId={repoId} className="h-full" />;
  if (status !== "ready" || !repoId) return <FindingsLoading files={files} />;
  // Nothing shown at all (not just everything fixed): CleanScan says whether that is clean or only hidden by the threshold.
  if (findings.length === 0) return <CleanScan repoId={repoId} className="h-full" />;

  const chips: { id: SeverityFilter; label: string; count: number }[] = [
    { id: "all", label: "All", count: scoped.length },
    ...SEVERITIES.map((s) => ({ id: s, label: severityMeta[s].label, count: scoped.filter((f) => f.severity === s).length })).filter((c) => c.count > 0),
  ];
  const engineChips: { id: Engine | "all"; label: string; count: number }[] = [
    { id: "all", label: "All engines", count: open.length },
    { id: "review", label: "Review", count: engineCounts.review },
    { id: "security", label: "Security", count: engineCounts.security },
  ];
  const chipClass = (on: boolean) => cn("flex h-6 items-center gap-1.5 rounded-full border px-2.25 text-caption font-medium transition-colors", on ? "border-accent bg-accent/10 text-text" : "border-border text-muted hover:text-text");

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-col gap-3 border-b border-border px-4 pt-3.5 pb-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption text-dim">{index >= 0 ? `${index + 1} of ${visible.length}` : "Sorted by severity"}</span>
          <span className="flex">
            <IconButton icon={ChevronUp} label="Previous finding (Shift+F8)" size="sm" onClick={() => stepFinding(-1)} disabled={visible.length === 0} />
            <IconButton icon={ChevronDown} label="Next finding (F8)" size="sm" onClick={() => stepFinding(1)} disabled={visible.length === 0} />
          </span>
        </div>
        {([["review", "Code review", scan?.review], ["security", "Security scan", scan?.security]] as const).map(([id, name, stage]) =>
          stage && (stage.status === "partial" || stage.status === "failed" || stage.status === "skipped") ? (
            <p key={id} role="status" className="rounded-sm border border-warning/30 bg-warning/8 px-2.5 py-1.5 text-caption leading-snug text-muted">
              <span className="font-medium text-text">{name} {stage.status === "partial" ? "stopped early" : stage.status === "skipped" ? "didn't run" : "failed"}.</span> {stage.message ?? ""}
            </p>
          ) : null,
        )}
        {(resolvedList.length > 0 || hasBaseline) && (
          <div role="group" aria-label="Which findings" className="flex flex-wrap gap-1.5">
            <button type="button" aria-pressed={view === "open"} onClick={() => setView("open")} className={chipClass(view === "open")}>
              Open <span className="font-mono text-muted">{open.length}</span>
            </button>
            {resolvedList.length > 0 && (
              <button type="button" aria-pressed={view === "resolved"} onClick={() => setView("resolved")} className={chipClass(view === "resolved")}>
                Resolved <span className="font-mono text-muted">{resolvedList.length}</span>
              </button>
            )}
            {hasBaseline && view === "open" && (
              <button type="button" aria-pressed={onlyNew} onClick={() => setOnlyNew((v) => !v)} className={chipClass(onlyNew)}>
                New since baseline <span className="font-mono text-muted">{open.filter((f) => f.sinceBaseline !== false).length}</span>
              </button>
            )}
          </div>
        )}
        {engineCounts.review > 0 && engineCounts.security > 0 && (
          <div role="group" aria-label="Filter by engine" className="flex flex-wrap gap-1.5">
            {engineChips.map((c) => (
              <button key={c.id} type="button" aria-pressed={engineFilter === c.id} onClick={() => setEngineFilter(c.id)} className={chipClass(engineFilter === c.id)}>
                {c.label}
                <span className="font-mono text-muted">{c.count}</span>
              </button>
            ))}
          </div>
        )}
        <div role="group" aria-label="Filter by severity" className="flex flex-wrap gap-1.5">
          {chips.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-pressed={severityFilter === c.id}
              onClick={() => setSeverityFilter(c.id)}
              className={cn(
                "flex h-6 items-center gap-1.5 rounded-full border px-2.25 text-caption font-medium transition-colors",
                severityFilter === c.id ? "border-accent bg-accent/10 text-text" : "border-border text-muted hover:text-text",
              )}
            >
              {c.id !== "all" && <span className={cn("size-1.5 rounded-full", severityMeta[c.id].dot)} aria-hidden />}
              {c.label}
              <span className="font-mono text-muted">{c.count}</span>
            </button>
          ))}
        </div>
      </div>

      <div ref={listRef} className="min-h-0 flex-1 overflow-auto" data-tour="findings">
        {visible.length === 0 ? (
          <EmptyState
            icon={CircleCheck}
            title={view === "resolved" ? "Nothing is Resolved" : onlyNew && pool.length === 0 ? "Nothing new since the baseline" : open.length === 0 ? "No open findings" : "Nothing at this severity"}
            description={view === "resolved" ? "A finding is Resolved only after a re-check of the default branch no longer finds it." : onlyNew && pool.length === 0 ? "Every open finding was already known when the baseline was set." : open.length === 0 ? "Every finding in this repository is fixed or dismissed." : "Pick another filter above."}
          />
        ) : (
          <ul>
            {visible.map((f) => {
              const selected = f.id === selectedFindingId;
              const line = lineOf(f);
              return (
                <li key={f.id} data-finding={f.id} className={cn("border-b border-hover", selected && "bg-accent/6 shadow-[inset_2px_0_0_var(--accent)]")}>
                  <button
                    type="button"
                    aria-expanded={selected}
                    onClick={() => selectFinding(selected ? null : f.id, !selected)}
                    className={cn("grid w-full grid-cols-[8px_minmax(0,1fr)] gap-2.5 px-4 py-2.75 text-left transition-colors", !selected && "hover:bg-elevated")}
                  >
                    <span className={cn("mt-1.25 size-1.75 rounded-full", severityMeta[f.severity].dot)} aria-hidden />
                    <span className="flex min-w-0 flex-col gap-1.5">
                      <span className={cn("text-callout leading-snug", selected ? "font-semibold text-text" : "font-medium text-text")}>{f.title}</span>
                      <span className="font-mono text-caption break-all text-dim">
                        {f.filePath}
                        {line ? `:${line}` : ""}
                      </span>
                      {/* The open finding shows its chips once, in its details; a closed one shows them here, wrapping. */}
                      {!selected && (
                        <span className="flex flex-wrap items-center gap-1.5">
                          {f.status === "resolved" && <Badge tone="success">Resolved</Badge>}
                          {(f.fix || f.afterMerge) && <FixChip status={f.fix?.status ?? "merged"} broader={!!f.fix?.broader} afterMerge={f.afterMerge?.state} />}
                          {!!f.corroboratedBy?.length && <ConfirmedByRuleBadge rules={f.corroboratedBy} />}
                          <EvidenceBadge evidence={f.evidence} />
                        </span>
                      )}
                    </span>
                  </button>
                  {/* Height animates via grid rows 0fr → 1fr. */}
                  <div className={cn("grid transition-[grid-template-rows] duration-220", selected ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
                    <div className="overflow-hidden">{selected && <FindingDetail finding={f} line={line} />}</div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
