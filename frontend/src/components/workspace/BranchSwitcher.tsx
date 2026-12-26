"use client";

// The branch switcher in the freshness bar: the repository's branches (search; the default branch first; CodeVision's fix
// branches in their own group). A branch with a scan here is shown at once (its files and findings); one without offers
// "Scan this branch". The button always names the branch and commit on screen.

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, GitBranch, Radar, Search } from "lucide-react";
import { Badge, Button, Modal, Skeleton, toast } from "@/components/ui";
import { cn } from "@/lib/cn";
import type { BranchList, RepoBranch } from "@/lib/types";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { useSourceControl } from "@/store/sourceControl";
import { useWorkspace } from "@/store/workspace";
import { GitHubTrouble } from "./GitHubTrouble";

function Group({ title, items, onPick, busy }: { title: string; items: RepoBranch[]; onPick: (b: RepoBranch) => void; busy: string | null }) {
  const id = useId();
  if (!items.length) return null;
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="px-1 pb-1 text-caption font-semibold tracking-[.06em] text-muted uppercase">
        {title}
      </h3>
      <ul className="flex flex-col">
        {items.map((b) => (
          <li key={b.name}>
            <button
              type="button"
              aria-current={b.viewing ? "true" : undefined}
              disabled={busy !== null}
              onClick={() => onPick(b)}
              className={cn("flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-callout hover:bg-hover disabled:opacity-60", b.viewing && "bg-accent/10")}
            >
              {b.viewing ? <Check size={14} className="shrink-0 text-link" aria-hidden /> : <GitBranch size={14} className="shrink-0 text-muted" aria-hidden />}
              <span className="min-w-0 flex-1 truncate font-mono text-callout">{b.name}</span>
              {b.viewing && <span className="sr-only">(showing)</span>}
              {b.default && <Badge>default</Badge>}
              <span className="shrink-0 text-caption text-muted">{b.scanned ? `scanned ${b.scanned.commit}` : "not scanned"}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function BranchSwitcher({ repoId, branch, commit }: { repoId: string; branch: string; commit: string }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<BranchList | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [unscanned, setUnscanned] = useState<{ branch: string; message: string } | null>(null);
  const loadRepos = useApp((s) => s.loadRepos);
  const trackJob = useApp((s) => s.trackJob);
  const showBranch = useWorkspace((s) => s.showBranch);
  const reloadChanges = useSourceControl((s) => s.load);
  const searchId = useId();
  const scanRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // The dialog's content changes under the focused branch button: focus goes to the step's own first stop.
  useEffect(() => {
    if (unscanned) scanRef.current?.focus();
    else searchRef.current?.focus();
  }, [unscanned]);
  useEffect(() => {
    if (open) api.listRepoBranches(repoId).then(setList, setError);
  }, [open, repoId]);
  const shown = useMemo(() => (list?.branches ?? []).filter((b) => b.name.toLowerCase().includes(query.trim().toLowerCase())), [list, query]);
  const close = () => {
    setOpen(false);
    setQuery("");
    setUnscanned(null);
    setError(null);
    setList(null);
  };
  const pick = async (b: RepoBranch) => {
    if (b.viewing) return close();
    setBusy(b.name);
    setError(null);
    try {
      const out = await api.viewBranch(repoId, b.name);
      if (out.result === "not_scanned") setUnscanned({ branch: out.branch, message: out.message });
      else {
        close();
        await Promise.all([loadRepos(), showBranch(repoId), reloadChanges(repoId)]);
      }
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  const scan = async () => {
    if (!unscanned) return;
    setBusy(unscanned.branch);
    try {
      trackJob(await api.enqueueScan(repoId, unscanned.branch, { engines: ["review", "security"], liveTargetPermission: false }));
      toast(`Scanning ${unscanned.branch}`, { description: "The workspace shows it when the scan finishes." });
      close();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`Branch ${branch} at ${commit}. Switch branch`}
        className="flex min-w-0 items-center gap-1 rounded-xs text-text hover:text-link"
      >
        <GitBranch size={13} className="shrink-0" aria-hidden />
        <span className="max-w-40 truncate font-mono">{branch}</span>
        <ChevronDown size={11} className="shrink-0" aria-hidden />
      </button>
      <Modal
        open={open}
        onClose={close}
        title="Switch branch"
        icon={GitBranch}
        width={520}
        footer={
          unscanned ? (
            <>
              <Button variant="ghost" className="ml-auto" onClick={() => setUnscanned(null)}>
                Back
              </Button>
              <Button ref={scanRef} variant="primary" icon={Radar} loading={busy !== null} onClick={() => void scan()}>
                Scan this branch
              </Button>
            </>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-3 text-body text-muted">
          <p>
            Showing <span className="font-mono text-text">{branch}</span> at <span className="font-mono text-text">{commit}</span>.{!LIVE && list?.sample ? " Sample (mock mode)." : ""}
          </p>
          {unscanned ? (
            <p className="text-text">{unscanned.message}</p>
          ) : (
            <>
              <div className="relative">
                <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" aria-hidden />
                <label htmlFor={searchId} className="sr-only">
                  Search branches
                </label>
                <input
                  ref={searchRef}
                  id={searchId}
                  type="search"
                  value={query}
                  data-autofocus
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search branches"
                  className="h-8 w-full rounded-sm border border-border bg-bg pr-2 pl-8 text-body text-text outline-none focus-visible:border-focus"
                />
              </div>
              {!list && error === null ? (
                <Skeleton className="h-24" />
              ) : list ? (
                <div className="flex max-h-[50vh] flex-col gap-3 overflow-auto">
                  <Group title="Default branch" items={shown.filter((b) => b.default)} onPick={(b) => void pick(b)} busy={busy} />
                  <Group title="Branches" items={shown.filter((b) => !b.default && !b.fix)} onPick={(b) => void pick(b)} busy={busy} />
                  <Group title="CodeVision fix branches" items={shown.filter((b) => b.fix)} onPick={(b) => void pick(b)} busy={busy} />
                  {shown.length === 0 && <p>No branch matches “{query}”.</p>}
                  {list.truncated && <p>Only the first 300 branches are listed. Search to narrow them down.</p>}
                </div>
              ) : null}
            </>
          )}
          {error !== null && <GitHubTrouble error={error} feature="repositories" />}
        </div>
      </Modal>
    </>
  );
}
