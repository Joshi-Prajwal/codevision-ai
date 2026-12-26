"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  Check,
  CircleAlert,
  CircleCheck,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Link2,
  Lock,
  Search,
  Star,
} from "lucide-react";
import {
  Button,
  Checkbox,
  EmptyState,
  Kbd,
  LanguageTag,
  Modal,
  Skeleton,
  TabPanel,
  Tabs,
  toast,
  type TabItem,
} from "@/components/ui";
import * as api from "@/services/api";
import { formatCount, formatSize, timeAgo } from "@/lib/format";
import type { GitHubRepo, PrivacyMode, RepoPreview } from "@/lib/types";
import { EngineChoice, choiceOf, enginesOf, securityBlocked, useScanOptions, type EngineSet } from "@/components/repos/EngineChoice";
import { ModeChoice } from "@/components/repos/ModeChoice";
import { BranchPicker } from "@/components/repos/BranchPicker";
import { cn } from "@/lib/cn";
import { checkRepoUrl } from "@/lib/repoUrl";
import { errorInfo, type ApiErrorInfo } from "@/lib/errors";
import { ConnectionError } from "@/components/states";
import { useApp } from "@/store/app";
import { useSettings } from "@/store/settings";
import { useModKey } from "@/components/shell/shortcuts";

export type AddRepoTab = "github" | "paste";

const tabs: TabItem<AddRepoTab>[] = [
  { id: "github", label: "My Repos", icon: FolderGit2 },
  { id: "paste", label: "Paste Any Repo", icon: Link2 },
];

// ── Paste Any Repo ───────────────────────────────────────────

type Lookup = { url: string; preview: RepoPreview } | { url: string; error: string };

/**
 * Paste-Any-Repo form (18f). The URL is checked locally as the user types (organization
 * links, other hosts, malformed input), then GitHub is asked about well-formed ones
 * (private / not found). An organization link offers that owner's public repositories.
 */
function PasteTab({
  url,
  setUrl,
  lookup,
  branch,
  setBranch,
  onSubmit,
  submitting,
  onConnectGitHub,
  initiallyTouched,
  ready,
}: {
  url: string;
  setUrl: (u: string) => void;
  lookup: Lookup | null;
  branch: string;
  setBranch: (b: string) => void;
  onSubmit: () => void;
  submitting: boolean;
  onConnectGitHub: () => void;
  initiallyTouched: boolean;
  /** Everything else the dialog needs is set (permission ticked, a mode chosen). */
  ready: boolean;
}) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [touched, setTouched] = useState(initiallyTouched);
  const [settled, setSettled] = useState(url); // the URL once typing pauses
  const [suggestions, setSuggestions] = useState<{ owner: string; repos: string[] } | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setSettled(url), 600);
    return () => clearTimeout(t);
  }, [url]);

  const check = checkRepoUrl(url);
  const trimmed = check.ok ? check.normalized : url.trim();
  const current = check.ok && lookup?.url === trimmed ? lookup : null;
  const checking = check.ok && !current;
  const preview = current && "preview" in current ? current.preview : null;
  const apiError = current && "error" in current ? current.error : null;
  // Format problems show once the user pauses, leaves the field, or presses Enter.
  const formatError = !check.ok && check.kind !== "empty" && (touched || settled === url) ? check.message : null;
  const message = formatError ?? apiError;
  const ownerOnly = !check.ok && check.kind === "owner-only" && check.owner && formatError ? check.owner : null;

  // "Did you mean one of these?" for an organization / user link.
  useEffect(() => {
    if (!ownerOnly) return;
    let live = true;
    api.suggestRepos(ownerOnly).then((repos) => live && setSuggestions({ owner: ownerOnly, repos }));
    return () => {
      live = false;
    };
  }, [ownerOnly]);
  const shownSuggestions = ownerOnly && suggestions?.owner === ownerOnly ? suggestions.repos : [];

  const pick = (fullName: string) => {
    setUrl(`github.com/${fullName}`);
    setTouched(true);
    inputRef.current?.focus();
  };
  const submit = () => {
    setTouched(true);
    onSubmit();
  };

  return (
    <div className="flex flex-col gap-4 px-6 py-5">
      <div className="flex flex-col gap-1">
        <h3 className="text-title-3 font-semibold">Paste a public repository</h3>
        <p className="text-body text-muted">We clone it read-only and scan the default branch. The analysis engines run in isolated containers.</p>
      </div>

      <div className="flex flex-col gap-2">
        <label htmlFor={inputId} className="text-callout font-medium text-muted">
          Repository URL
        </label>
        <div className="flex gap-2">
          <div
            className={cn(
              "flex h-11.5 min-w-0 flex-1 items-center gap-2.5 rounded-md border bg-bg/70 px-3.5 transition-[border-color,box-shadow]",
              message
                ? "border-error ring-3 ring-error/14"
                : "border-border-strong focus-within:border-focus focus-within:ring-3 focus-within:ring-focus/14",
            )}
          >
            <Link2 size={16} className={cn("shrink-0", message ? "text-error" : "text-muted")} aria-hidden />
            <input
              ref={inputRef}
              id={inputId}
              autoFocus
              type="url"
              inputMode="url"
              spellCheck={false}
              autoComplete="off"
              placeholder="https://github.com/owner/repo"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onBlur={() => setTouched(true)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
                  e.preventDefault();
                  submit();
                }
              }}
              aria-invalid={message ? true : undefined}
              aria-describedby={message ? `${inputId}-msg` : `${inputId}-hint`}
              className="h-full min-w-0 flex-1 bg-transparent font-mono text-body text-text outline-none placeholder:text-dim"
            />
            <span aria-live="polite" className="flex shrink-0 items-center gap-1.25 text-callout font-medium">
              {checking && (
                <span className="flex items-center gap-1.5 text-muted">
                  <span className="size-1.5 rounded-full bg-muted motion-safe:animate-pulse" aria-hidden />
                  Checking…
                </span>
              )}
              {preview && (
                <span className="flex animate-fade items-center gap-1.25 text-success">
                  <CircleCheck size={14} aria-hidden />
                  Valid
                </span>
              )}
            </span>
          </div>
          <Button variant="primary" size="lg" className="h-11.5" disabled={!preview || submitting || !ready} loading={submitting} onClick={submit}>
            Scan
          </Button>
        </div>
        {message && (
          <p id={`${inputId}-msg`} role="alert" className="flex animate-fade items-start gap-1.5 text-callout leading-snug text-error">
            <CircleAlert size={14} className="mt-px shrink-0" aria-hidden />
            <span>
              {message.includes("github.com/owner/repo") ? (
                <>
                  {message.slice(0, message.indexOf("github.com/owner/repo"))}
                  <span className="font-mono font-medium text-text">github.com/owner/repo</span>
                  {message.slice(message.indexOf("github.com/owner/repo") + "github.com/owner/repo".length)}
                </>
              ) : (
                message
              )}
            </span>
          </p>
        )}
        {!message && (
          <p id={`${inputId}-hint`} className="text-callout text-dim">
            Public GitHub repositories only — any branch link or .git URL works.
          </p>
        )}
      </div>

      {shownSuggestions.length > 0 && (
        <div className="flex animate-fade flex-col gap-2">
          <p className="text-callout text-muted" id={`${inputId}-sugg`}>
            Did you mean one of these?
          </p>
          <ul className="flex flex-wrap gap-2" aria-labelledby={`${inputId}-sugg`}>
            {shownSuggestions.map((full) => (
              <li key={full}>
                <button
                  type="button"
                  onClick={() => pick(full)}
                  className="rounded-sm border border-border bg-bg/60 px-2.5 py-1.5 font-mono text-callout text-text transition-colors hover:border-accent hover:bg-accent/8"
                >
                  github.com/{full}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {preview && (
        <div className="flex animate-rise flex-col gap-3.5 rounded-md border border-border bg-surface/80 p-4">
          <div className="flex items-start gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-hover text-callout font-semibold text-muted">
              {preview.owner
                .split(/[-_.]/)
                .map((p) => p[0])
                .join("")
                .slice(0, 2)
                .toUpperCase()}
            </span>
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2 font-mono text-body leading-none">
                <span className="text-muted">{preview.owner} /</span>
                <span className="font-medium">{preview.name}</span>
                <span className="rounded-xs border border-border-strong px-1.5 py-0.75 font-sans text-caption leading-none font-medium text-muted">public</span>
              </div>
              <p className="text-body leading-normal text-pretty text-muted">{preview.description}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 font-mono text-callout leading-none text-muted">
            <span className="flex items-center gap-1.25">
              <Star size={13} aria-hidden />
              <span className="sr-only">Stars:</span>
              {formatCount(preview.stars)}
            </span>
            <span className="text-border" aria-hidden>·</span>
            <LanguageTag language={preview.language} className="font-sans" />
            <span className="text-border" aria-hidden>·</span>
            <span>{formatSize(preview.sizeKb)}</span>
            <span className="text-border" aria-hidden>·</span>
            <span className="flex items-center gap-1.25">
              <GitBranch size={13} aria-hidden />
              {preview.defaultBranch}
            </span>
            {preview.license && (
              <>
                <span className="text-border" aria-hidden>·</span>
                <span>{preview.license}</span>
              </>
            )}
          </div>
          <div className="h-px bg-border" />
          <div className="flex flex-wrap items-center gap-3">
            <span className="w-13 text-callout font-medium text-muted">Branch</span>
            <BranchPicker
              label="Branch to scan"
              branches={preview.branches}
              defaultBranch={preview.defaultBranch}
              value={branch}
              onChange={setBranch}
              showDefaultTag
              className="w-50"
            />
            <span className="ml-auto flex items-center gap-1.5 font-mono text-caption text-dim">
              <GitCommitHorizontal size={13} aria-hidden />
              {preview.latestCommit.sha} · {timeAgo(preview.latestCommit.date).replace(/^(\d+)d ago$/, (_, d) => `${d} ${d === "1" ? "day" : "days"} ago`)}
            </span>
          </div>
          <p className="text-callout text-dim">Scanned as source code only: nothing from the repository is ever run on the server, and the engines work in isolated containers. Findings are framed for learning and responsible disclosure.</p>
        </div>
      )}

      <p className="border-t border-glass-border pt-3.5 text-callout text-muted">
        Private repository?{" "}
        <button type="button" onClick={onConnectGitHub} className="rounded-xs font-medium text-link hover:underline">
          Connect GitHub
        </button>{" "}
        instead. Pasted URLs only work for public repos.
      </p>
    </div>
  );
}

// ── My Repos ─────────────────────────────────────────────────

function GitHubTab({
  selected,
  toggle,
  setBranch,
}: {
  selected: Map<string, { repo: GitHubRepo; branch: string }>;
  toggle: (repo: GitHubRepo) => void;
  setBranch: (fullName: string, branch: string) => void;
}) {
  const user = useApp((s) => s.user);
  const loadSession = useApp((s) => s.loadSession);
  const [repos, setRepos] = useState<GitHubRepo[] | null>(null);
  const [query, setQuery] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<ApiErrorInfo | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [branchLists, setBranchLists] = useState<Record<string, string[]>>({});
  const requested = useRef(new Set<string>());
  const connected = Boolean(user?.githubConnected);

  // Branch lists load per repository (hover or focus), not for every repo up front.
  const loadBranches = (r: GitHubRepo) => {
    if (requested.current.has(r.fullName)) return;
    requested.current.add(r.fullName);
    api.listBranches(r).then(
      (list) => setBranchLists((m) => ({ ...m, [r.fullName]: list.includes(r.defaultBranch) ? list : [r.defaultBranch, ...list] })),
      () => requested.current.delete(r.fullName),
    );
  };

  useEffect(() => {
    if (!connected) return;
    let live = true;
    api
      .listMyRepos()
      .then((r) => live && (setRepos(r), setError(null)))
      .catch(
        (e) =>
          live &&
          setError(
            errorInfo(e) ?? {
              kind: "server",
              title: "Couldn't load your repositories",
              message: e instanceof Error ? e.message : "GitHub didn't respond.",
              request: "GET api.github.com/user/repos",
              status: 0,
              statusText: "Network error",
              requestId: "—",
              at: new Date().toISOString(),
            },
          ),
      );
    return () => {
      live = false;
    };
  }, [connected, attempt]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (repos ?? []).filter((r) => r.fullName.toLowerCase().includes(q) || r.language.toLowerCase().includes(q));
  }, [repos, query]);

  if (!connected) {
    return (
      <EmptyState
        icon={FolderGit2}
        title="Connect GitHub to see your repositories"
        description="You signed in with Google. Connect a GitHub account to scan your own repos — or use Paste Any Repo for public ones."
        action={
          <Button
            variant="primary"
            loading={connecting}
            onClick={async () => {
              setConnecting(true);
              await api.connectGitHub();
              await loadSession();
              setConnecting(false);
            }}
          >
            Connect GitHub
          </Button>
        }
      />
    );
  }

  if (error) {
    return (
      <div className="flex flex-col gap-4 px-6 py-5">
        <div>
          <h3 className="text-title-3 font-semibold">Repositories</h3>
          <p className="text-body text-muted">Syncing from GitHub</p>
        </div>
        <ConnectionError
          error={error}
          onRetry={() => setAttempt((a) => a + 1)}
          onReconnect={async () => {
            await api.connectGitHub();
            await loadSession();
            setAttempt((a) => a + 1);
          }}
        />
      </div>
    );
  }

  const countLabel = repos === null ? "" : filtered.length === repos.length ? `${repos.length} repos` : `${filtered.length} of ${repos.length}`;
  // Sign-in asks only for who you are: GitHub hides private repositories until the user grants that, here, when they want it.
  const needsPrivateAccess = LIVE && user?.githubPrivateAccess === false;

  return (
    <div className="flex flex-col gap-4 px-6 py-5">
      {needsPrivateAccess && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-warning/30 bg-warning/10 px-3.5 py-2.5">
          <Lock size={15} className="shrink-0 text-warning" aria-hidden />
          <p className="min-w-0 flex-1 text-body text-warning">Private repositories are hidden. CodeVision asks for that access only if you want it, and that GitHub permission covers every repository you can reach.</p>
          <Button
            size="sm"
            variant="outline"
            loading={connecting}
            onClick={() => {
              setConnecting(true);
              void api.connectGitHub("repositories");
            }}
          >
            Allow private repositories
          </Button>
        </div>
      )}
      <div className="flex h-9.5 items-center gap-2.5 rounded-field border border-border-strong bg-bg/70 px-3 transition-colors focus-within:border-focus">
        <Search size={15} className="shrink-0 text-dim" aria-hidden />
        <input
          autoFocus
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search repositories…"
          aria-label="Search repositories"
          className="h-full min-w-0 flex-1 bg-transparent text-body text-text outline-none placeholder:text-dim"
        />
        <span className="shrink-0 font-mono text-caption text-dim" aria-live="polite">
          {countLabel}
        </span>
      </div>

      <div className="-mx-1 flex max-h-[252px] flex-col gap-0.5 overflow-auto" role="list" aria-label="Your repositories">
        {repos === null
          ? Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="flex h-12 items-center gap-3 px-3">
                <Skeleton className="size-4 rounded-full" />
                <Skeleton className="h-3 w-48" />
                <Skeleton className="ml-auto h-7 w-28" />
              </div>
            ))
          : filtered.length === 0 && <p className="px-3 py-6 text-center text-body text-muted">No repositories match “{query}”.</p>}
        {filtered.map((r) => {
          const sel = selected.get(r.fullName);
          return (
            <div
              key={r.fullName}
              role="listitem"
              onClick={() => toggle(r)}
              onPointerEnter={() => loadBranches(r)}
              className={cn(
                "grid h-12 shrink-0 cursor-pointer grid-cols-[18px_minmax(0,1fr)_112px] items-center gap-2.5 rounded-[7px] px-3 transition-colors",
                "sm:grid-cols-[18px_minmax(0,1fr)_84px_66px_54px_112px]",
                sel ? "bg-accent/8 ring-1 ring-accent ring-inset" : "hover:bg-hover",
              )}
            >
              <button
                type="button"
                role="checkbox"
                aria-checked={Boolean(sel)}
                aria-label={`Select ${r.fullName}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(r);
                }}
                className={cn(
                  "flex size-4 items-center justify-center rounded-full transition-colors",
                  sel ? "bg-accent text-knob" : "border-[1.5px] border-border-strong",
                )}
              >
                {sel && <Check size={11} strokeWidth={3} aria-hidden />}
              </button>
              <span className="truncate font-mono text-body font-medium" title={r.fullName}>
                {r.fullName}
              </span>
              <LanguageTag language={r.language} className="max-sm:hidden" />
              <span className="flex max-sm:hidden">
                {r.isPrivate ? (
                  <span className="flex items-center gap-1 rounded-xs border border-border-strong px-1.5 py-0.75 text-caption leading-none font-medium text-muted">
                    <Lock size={10} aria-hidden />
                    private
                  </span>
                ) : (
                  <span className="rounded-xs border border-border-strong px-1.5 py-0.75 text-caption leading-none font-medium text-muted">public</span>
                )}
              </span>
              <span className="font-mono text-caption text-dim max-sm:hidden">{timeAgo(r.updatedAt)}</span>
              <BranchPicker
                label={`Branch for ${r.fullName}`}
                branches={branchLists[r.fullName] ?? r.branches}
                defaultBranch={r.defaultBranch}
                value={sel?.branch ?? r.defaultBranch}
                onOpen={() => loadBranches(r)}
                onChange={(b) => (sel ? setBranch(r.fullName, b) : (toggle(r), setBranch(r.fullName, b)))}
                className="w-28"
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Modal ────────────────────────────────────────────────────

export function AddRepositoryModal({
  open,
  initialTab,
  initialUrl,
  onClose,
  onAdded,
}: {
  open: boolean;
  initialTab: AddRepoTab;
  /** Prefill Paste Any Repo (e.g. a link someone shared). */
  initialUrl?: string;
  onClose: () => void;
  onAdded: () => void;
}) {
  const mod = useModKey();
  const addToQueue = useApp((s) => s.addToQueue);
  const [tab, setTab] = useState<AddRepoTab>(initialTab);
  // The default comes from Settings → Analysis; the server may have the security engine turned off.
  const [engineChoice, setEngineChoice] = useState<EngineSet>(() => choiceOf(useSettings.getState()["analysis.defaultEngines"]));
  const scanOptions = useScanOptions();
  const [permission, setPermission] = useState(false);
  const [adding, setAdding] = useState(false);
  // Privacy mode: the default from Settings for public repositories; a private one has no silent default.
  const [mode, setMode] = useState<PrivacyMode>(() => useSettings.getState()["privacy.defaultMode"]);
  const [fallback, setFallback] = useState(() => useSettings.getState()["privacy.cloudFallback"]);
  const [modeChosen, setModeChosen] = useState(false);
  // "I own this code or have permission to scan it": required every time a repository is added (recorded with the time).
  const [consent, setConsent] = useState(false);

  // Paste Any Repo state
  const [url, setUrl] = useState(initialUrl ?? "");
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [pasteBranch, setPasteBranch] = useState("");

  // My Repos state
  const [selected, setSelected] = useState(new Map<string, { repo: GitHubRepo; branch: string }>());

  // Live preview: debounce, then ask the API about a well-formed URL.
  useEffect(() => {
    const check = checkRepoUrl(url);
    if (!check.ok) return;
    const trimmed = check.normalized;
    let live = true;
    const t = setTimeout(() => {
      api
        .previewRepoUrl(trimmed)
        .then((preview) => {
          if (!live) return;
          setLookup({ url: trimmed, preview });
          setPasteBranch(preview.defaultBranch);
        })
        .catch((e: unknown) => live && setLookup({ url: trimmed, error: e instanceof Error ? e.message : "Couldn't load this repository." }));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [url]);

  const urlCheck = checkRepoUrl(url);
  const preview = urlCheck.ok && lookup && lookup.url === urlCheck.normalized && "preview" in lookup ? lookup.preview : null;
  const anyPrivate = tab === "github" && [...selected.values()].some((e) => e.repo.isPrivate);
  const shownMode: PrivacyMode | null = anyPrivate && !modeChosen ? null : mode;
  const engineValue: EngineSet = securityBlocked(scanOptions, shownMode) ? "review" : engineChoice;
  const chosenEngines = enginesOf(engineValue);
  const noEngine = chosenEngines.length === 0;
  const canAdd = !adding && !noEngine && shownMode !== null && consent && (tab === "paste" ? Boolean(preview) : tab === "github" && selected.size > 0);

  const toggle = (repo: GitHubRepo) =>
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(repo.fullName)) next.delete(repo.fullName);
      else next.set(repo.fullName, { repo, branch: repo.defaultBranch });
      return next;
    });
  const setBranch = (fullName: string, branch: string) =>
    setSelected((prev) => {
      const next = new Map(prev);
      const entry = next.get(fullName);
      if (entry) next.set(fullName, { ...entry, branch });
      return next;
    });

  const add = async () => {
    if (!canAdd) return;
    setAdding(true);
    const options = { engines: chosenEngines, liveTargetPermission: permission, privacyMode: shownMode ?? undefined, cloudFallback: shownMode === "hybrid" && fallback, consent };
    try {
      if (tab === "paste" && preview) {
        await addToQueue({ kind: "pasted", preview }, pasteBranch || preview.defaultBranch, options);
        toast(`Added ${preview.owner}/${preview.name} to the queue`, { tone: "success", description: "It starts as soon as a scan slot frees up." });
      } else {
        for (const { repo, branch } of selected.values()) {
          await addToQueue({ kind: "github", repo }, branch, options);
        }
        const n = selected.size;
        const first = selected.values().next().value!.repo.fullName;
        toast(n === 1 ? `Added ${first} to the queue` : `Added ${n} repositories to the queue`, { tone: "success" });
      }
      onAdded();
      onClose();
    } catch (e) {
      toast("Couldn't add to the queue", { tone: "error", description: e instanceof Error ? e.message : undefined });
      setAdding(false);
    }
  };

  const addLabel = tab === "github" && selected.size > 1 ? `Add ${selected.size} to queue` : "Add to queue";

  const footer: ReactNode = (
    <>
      <span className="flex items-center gap-1.5 text-callout text-dim max-sm:hidden">
        <Kbd>{mod}</Kbd>
        <Kbd>Enter</Kbd>
        to add
      </span>
      {noEngine && <span className="text-callout text-warning">Select at least one engine</span>}
      {!noEngine && shownMode === null && <span className="text-callout text-warning">Choose a privacy mode</span>}
      {!noEngine && shownMode !== null && !consent && <span className="text-callout text-dim max-sm:hidden">Confirm you may scan it</span>}
      <Button variant="outline" className="ml-auto" onClick={onClose}>
        Cancel
      </Button>
      <Button variant="primary" disabled={!canAdd} loading={adding} onClick={add} data-tour="add-to-queue">
        {addLabel}
      </Button>
    </>
  );

  return (
    <Modal open={open} onClose={onClose} title="Add repository" width={720} footer={footer} bleed>
      <div
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            add();
          }
        }}
      >
        <div className="border-b border-glass-border px-6">
          <Tabs idPrefix="addrepo" label="Repository source" tabs={tabs} value={tab} onChange={setTab} size="lg" />
        </div>

        <TabPanel idPrefix="addrepo" id={tab} className="-outline-offset-2">
          {tab === "paste" ? (
            <PasteTab
              url={url}
              setUrl={setUrl}
              lookup={lookup}
              branch={pasteBranch}
              setBranch={setPasteBranch}
              onSubmit={add}
              submitting={adding}
              onConnectGitHub={() => setTab("github")}
              initiallyTouched={Boolean(initialUrl)}
              ready={consent && shownMode !== null && !noEngine}
            />
          ) : (
            <GitHubTab selected={selected} toggle={toggle} setBranch={setBranch} />
          )}
        </TabPanel>

        <section aria-labelledby="engines-title" className="flex flex-col gap-3.5 px-6 pb-5">
          <h3 id="engines-title" className="text-caption font-medium tracking-[.06em] text-dim uppercase">
            Engines
          </h3>
          <EngineChoice value={engineValue} onChange={setEngineChoice} options={scanOptions} mode={shownMode} />
          <h3 id="mode-title" className="mt-1 text-caption font-medium tracking-[.06em] text-dim uppercase">
            Privacy mode
          </h3>
          <ModeChoice
            label="Privacy mode"
            value={shownMode}
            fallback={fallback}
            required={anyPrivate}
            options={scanOptions}
            onChange={(m, f) => {
              setMode(m);
              setFallback(f);
              setModeChosen(true);
            }}
          />
          <div className="flex flex-col gap-1 border-t border-glass-border pt-3.5" data-tour="consent">
            <Checkbox checked={consent} onChange={setConsent}>
              I own this code or have permission to scan it
            </Checkbox>
            <p className="pl-6.5 text-callout text-dim">
              Required. Recorded with the time. See the{" "}
              <Link href="/legal/acceptable-use" target="_blank" className="text-link underline underline-offset-2">
                Acceptable Use Policy
              </Link>
              .
            </p>
          </div>
          {/* Live-URL testing isn't built (the engines only analyse source), so live mode doesn't offer it. */}
          <div className={cn("flex flex-col gap-1", LIVE && "hidden")}>
            <Checkbox checked={permission} onChange={setPermission}>
              I own this / have permission <span className="text-dim">(for live-URL testing)</span>
            </Checkbox>
            {tab === "paste" && permission && (
              <p className="pl-6.5 text-callout text-dim">Live-URL testing only applies to your own apps — pasted repos are always scanned as source only.</p>
            )}
          </div>
        </section>
      </div>
    </Modal>
  );
}
