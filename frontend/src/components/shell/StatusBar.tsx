"use client";

// The status bar. Every item is a button that does what its tooltip says, or plain text with a tooltip. On a phone the low
// priority items drop out (language, indentation, encoding, engine, legal links) and the ones that matter stay: problems,
// freshness, AI availability, the cursor and the sandbox.

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ArrowUpCircle, Bot, CircleAlert, CircleCheck, Cpu, GitBranch, GitCommitHorizontal, LoaderCircle, RefreshCw, ShieldCheck } from "lucide-react";
import { statusMeta } from "@/components/ui";
import { cn } from "@/lib/cn";
import { clockTime } from "@/lib/format";
import { isActive } from "@/lib/queue";
import type { AiStatus, HealthDetails, PrivacyMode, SandboxState } from "@/lib/types";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { useSharedFreshness } from "@/store/freshness";
import { sameSha } from "@/lib/sync";
import { useSync } from "@/store/sync";
import { splitKey, useWorkspace } from "@/store/workspace";
import { isIdeRoute } from "./ActivityRail";

const languageLabel: Record<string, string> = {
  python: "Python 3.12",
  typescript: "TypeScript",
  javascript: "JavaScript",
  go: "Go 1.23",
  rust: "Rust",
  markdown: "Markdown",
  ini: "INI",
  json: "JSON",
  dockerfile: "Dockerfile",
  plaintext: "Plain text",
};

export const MODE_LABEL: Record<PrivacyMode, string> = { cloud: "Cloud", hybrid: "Hybrid", local: "Local" };
const MODE_TIP: Record<PrivacyMode, string> = {
  cloud: "Cloud: the analysis engine may use CodeVision's cloud services.",
  hybrid: "Hybrid: the local engine reads and answers; the verifier and fixes use masked excerpts in the cloud.",
  local: "Local: code never leaves this server's local engine.",
};
const POLL = 60_000; // AI availability and engine health are asked again every minute

/** One status bar item: a button when it does something, plain text with a tooltip when it only informs. */
function Item({ children, label, onClick, className, hideBelow }: { children: ReactNode; label: string; onClick?: () => void; className?: string; hideBelow?: "sm" | "md" | "lg" }) {
  const hide = hideBelow === "sm" ? "max-sm:hidden" : hideBelow === "md" ? "max-md:hidden" : hideBelow === "lg" ? "max-lg:hidden" : "";
  const base = cn("flex shrink-0 items-center gap-1.5", hide, className);
  return onClick ? (
    <button type="button" title={label} aria-label={label} onClick={onClick} className={cn(base, "rounded-xs hover:text-text")}>
      {children}
    </button>
  ) : (
    <span title={label} className={base}>
      {children}
    </span>
  );
}

/** Asks `load` now and every minute while `on`. A failed answer is null: the item says it is unknown, never a guess. */
function usePolled<T>(load: (() => Promise<T>) | null, on: boolean): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    if (!on || !load) return;
    let live = true;
    const ask = () => load().then((v) => live && setValue(v), () => live && setValue(null));
    void ask();
    const timer = setInterval(() => void ask(), POLL);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [load, on]);
  return on ? value : null;
}

/** Ready / limited / offline / paused, from the parts the server reports. */
function engineState(h: HealthDetails): { word: string; tone: "ok" | "warn" | "bad"; why: string } {
  if (h.database !== "ok" || h.redis !== "ok") return { word: "offline", tone: "bad", why: "the service behind it isn't answering" };
  if (h.engine?.killSwitch) return { word: "paused", tone: "warn", why: "it has been switched off on this server" };
  if (!h.worker.registered && !h.worker.apiRunsScans) return { word: "offline", tone: "bad", why: "no scan worker is running" };
  const sandbox = h.engine?.sandbox ?? (h.docker === "ok" ? "available" : "not available");
  if (sandbox === "not used") return { word: "ready", tone: "ok", why: "the workers answer. Scans use the built-in analysis, so nothing is run or marked Validated" };
  if (sandbox !== "available") return { word: "limited", tone: "warn", why: "the sandbox isn't available, so nothing can be validated" };
  return { word: "ready", tone: "ok", why: "the workers and the sandbox answer" };
}

/** How a repository's code is kept safe here, in words that are true for where scans run. A sandbox is claimed only when there is one. */
export function trustText(sandbox: SandboxState | null): { text: string; tip: string } {
  if (sandbox === "available") return { text: "Sandbox isolated", tip: "Nothing from a repository runs on the server; analysis runs in isolated containers." };
  if (sandbox) return { text: "Read-only analysis", tip: "Nothing from a repository is run: scans only read the code." };
  return { text: "Untrusted code", tip: "Nothing from a repository runs on the server." };
}

export function aiText(ai: AiStatus | null): { text: string; tip: string; tone: "ok" | "warn" | "bad" | "dim" } {
  if (!ai) return { text: "AI status unknown", tip: "AI availability couldn't be read.", tone: "dim" };
  if (ai.state === "resting" && ai.until) {
    const at = clockTime(ai.until);
    return { text: `AI unavailable until ${at}`, tip: `Every AI endpoint is resting. The first is back at ${at} (your local time).`, tone: "warn" };
  }
  if (ai.state === "unavailable") return { text: "AI unavailable", tip: ai.message || "No AI endpoint can answer right now.", tone: "bad" };
  return { text: "AI ready", tip: "The assistant can answer.", tone: "ok" };
}

const TONE = { ok: "text-success", warn: "text-warning", bad: "text-error", dim: "text-dim" } as const;

export function StatusBar() {
  const ide = isIdeRoute(usePathname());
  const router = useRouter();
  const repos = useApp((s) => s.repos);
  const queue = useApp((s) => s.queue);
  const activeRepoId = useApp((s) => s.activeRepoId);
  const trackJob = useApp((s) => s.trackJob);
  const setBottomTab = useApp((s) => s.setBottomTab);
  const setPanel = useApp((s) => s.setPanel);
  const setUntrustedOpen = useApp((s) => s.setUntrustedOpen);
  const openFindings = useWorkspace((s) => (s.repoId === activeRepoId ? s.findings.filter((f) => f.status === "open").length : null));
  const activeTab = useWorkspace((s) => s.activeTab);
  const buffer = useWorkspace((s) => (s.activeTab ? s.buffers[s.activeTab] : undefined));
  const cursor = useWorkspace((s) => s.cursor);
  const fresh = useSharedFreshness((s) => (s.repoId === activeRepoId ? s.data : null));
  const recheck = useSharedFreshness((s) => s.check);
  const [updateError, setUpdateError] = useState<string | null>(null);

  const repo = repos.find((r) => r.id === activeRepoId);
  const job = queue.findLast((j) => j.repoId === activeRepoId); // for "Scanning"
  const running = queue.find(isActive);
  const runningRepo = running && repos.find((r) => r.id === running.repoId);
  const waiting = queue.filter((j) => j.status === "queued").length;
  const showingFile = ide && activeTab && splitKey(activeTab).repoId === activeRepoId && buffer;
  const updating = job && isActive(job) && job.trigger === "update" ? job : null;

  const loadAi = useCallback(() => (activeRepoId ? api.getAiStatus(activeRepoId) : Promise.reject(new Error("no repository"))), [activeRepoId]);
  const ai = usePolled<AiStatus>(loadAi, ide && Boolean(activeRepoId));
  useEffect(() => useApp.setState({ aiStatus: ai }), [ai]);
  const health = usePolled<HealthDetails>(api.getHealthDetails, true);
  const sandbox = health?.engine?.sandbox ?? null;
  useEffect(() => useApp.setState({ sandbox }), [sandbox]);
  const trust = trustText(sandbox);

  const mode: PrivacyMode = ai?.mode ?? repo?.privacyMode ?? "cloud";
  const aiNow = aiText(ai);
  const engine = health ? engineState(health) : null;

  const syncState = useSync((s) => (activeRepoId ? s.byRepo[activeRepoId] : undefined));
  const syncing = syncState?.updating;
  const stoppedPhase = syncState && syncState.phase !== "ok" ? syncState.phase : null; // GitHub could not be asked: said as it is, never "up to date"
  const behind = fresh && (fresh.state === "behind" || fresh.state === "diverged");
  const showsHead = Boolean(fresh && repo && sameSha(repo.commit, syncState?.remote ?? fresh.head)); // "up to date" is only said when what is shown is GitHub's head
  const updateToLatest = async () => {
    if (!activeRepoId) return;
    setUpdateError(null);
    try {
      trackJob(await api.updateToLatest(activeRepoId));
    } catch (e) {
      setUpdateError(e instanceof Error ? e.message : "The update couldn't start.");
    }
  };

  return (
    <footer className="flex h-6 shrink-0 items-center gap-4 overflow-hidden glass-base border-t border-border px-3 font-mono text-caption whitespace-nowrap text-muted print:hidden max-sm:gap-3">
      {repo && (
        <>
          <Item label={`Branch shown: ${repo.viewedBranch ?? repo.defaultBranch}`} hideBelow="sm">
            <GitBranch size={12} aria-hidden />
            {repo.viewedBranch ?? repo.defaultBranch}
          </Item>
          <Item label={`Scanned commit ${repo.commit}`} hideBelow="sm" className="gap-1.25">
            <GitCommitHorizontal size={12} aria-hidden />
            {repo.commit}
          </Item>
        </>
      )}
      {ide && updating ? (
        <Item label="Updating to the latest commit: only the changed files are reviewed again." className="text-text">
          <LoaderCircle size={12} className="animate-spin" aria-hidden />
          Updating {Math.round(updating.progress)}%
        </Item>
      ) : ide && behind && !stoppedPhase ? (
        <Item
          label={updateError ?? `${fresh.branch ?? "The branch"} is ${fresh.ahead ?? "some"} commit${fresh.ahead === 1 ? "" : "s"} ahead of this scan. Click to update to the latest commit.`}
          onClick={() => void updateToLatest()}
          className={updateError ? "text-error" : "text-warning"}
        >
          <ArrowUpCircle size={12} aria-hidden />
          {updateError ? (
            "Update failed"
          ) : fresh.ahead ? (
            <>
              {fresh.ahead}
              <span className="max-sm:sr-only"> behind</span>
            </>
          ) : (
            "Behind"
          )}
        </Item>
      ) : ide && stoppedPhase ? (
        <Item label={stoppedPhase === "rate_limited" ? "GitHub is limiting requests, so new commits can't be checked right now." : stoppedPhase === "reconnect" ? "GitHub needs reconnecting to check for new commits." : "GitHub can't be reached, so new commits can't be checked right now."} onClick={recheck ?? undefined} className="text-dim">
          <RefreshCw size={12} aria-hidden />
          <span className="max-sm:sr-only">{stoppedPhase === "rate_limited" ? "Rate limited" : stoppedPhase === "reconnect" ? "Reconnect GitHub" : "Offline"}</span>
        </Item>
      ) : ide && fresh && fresh.state === "current" && !showsHead ? (
        <Item label="Updating to the latest commit." className="text-text">
          <LoaderCircle size={12} className={syncing ? "animate-spin" : undefined} aria-hidden />
          <span className="max-sm:sr-only">Updating…</span>
        </Item>
      ) : ide && fresh && fresh.state === "current" ? (
        <Item label={`Up to date with ${fresh.branch ?? "the branch"} on GitHub. Click to check again.`} onClick={recheck ?? undefined} className="text-success">
          <CircleCheck size={12} aria-hidden />
          <span className="max-sm:sr-only">Up to date</span>
        </Item>
      ) : ide && fresh && (fresh.state === "rate_limited" || fresh.state === "unavailable" || fresh.state === "reconnect") ? (
        <Item label={fresh.state === "rate_limited" ? "GitHub is limiting requests, so new commits can't be checked right now. Click to try again." : (fresh.message ?? "GitHub couldn't be checked.") + " Click to try again."} onClick={recheck ?? undefined} className="text-dim">
          <RefreshCw size={12} aria-hidden />
          <span className="max-sm:sr-only">{fresh.state === "reconnect" ? "Reconnect GitHub" : "Not checked"}</span>
        </Item>
      ) : null}
      {ide && openFindings !== null && (
        <Item
          label={`${openFindings} open problem${openFindings === 1 ? "" : "s"}. Click to open Problems.`}
          onClick={() => setBottomTab("problems")}
          className={openFindings ? "text-warning" : "text-success"}
        >
          <CircleAlert size={12} aria-hidden />
          {openFindings}
          <span className="max-sm:sr-only"> {openFindings === 1 ? "problem" : "problems"}</span>
        </Item>
      )}
      {!ide && (
        <span role="status" className="flex min-w-0 items-center gap-1.5 truncate">
          {running && runningRepo ? (
            <>
              <LoaderCircle size={12} className="animate-spin text-muted" aria-hidden />
              {runningRepo.name} · {statusMeta[running.status].label} {Math.round(running.progress)}%
              {waiting > 0 && <span className="text-dim">· {waiting} queued</span>}
            </>
          ) : (
            <span className="text-dim">Queue idle</span>
          )}
        </span>
      )}
      <span className="ml-auto flex items-center gap-4 max-sm:gap-3">
        <nav aria-label="Legal" className="flex items-center gap-2.5 font-sans max-md:hidden">
          <Link href="/legal/terms" className="rounded-xs hover:text-text">
            Terms
          </Link>
          <Link href="/legal/privacy" className="rounded-xs hover:text-text">
            Privacy
          </Link>
        </nav>
        {showingFile && (
          <>
            <Item label="Language of this file" hideBelow="md">
              {languageLabel[buffer.language] ?? buffer.language}
            </Item>
            {cursor && (
              <Item label="Cursor line and column">
                Ln {cursor.line}, Col {cursor.col}
              </Item>
            )}
            <Item label="Files are read as UTF-8" hideBelow="lg">
              UTF-8
            </Item>
            <Item label={`Indentation: ${buffer.language === "python" ? 4 : 2} spaces per level. Set the tab size under Editor in Settings.`} hideBelow="lg">
              Spaces: {buffer.language === "python" ? 4 : 2}
            </Item>
          </>
        )}
        {ide && engine && (
          <Item
            label={`CodeVision Engine: ${engine.word}, because ${engine.why}. Click to open Usage and health.`}
            onClick={() => router.push("/settings?section=usage")}
            hideBelow="md"
            className={TONE[engine.tone]}
          >
            <Cpu size={12} aria-hidden />
            Engine {engine.word}
          </Item>
        )}
        {ide && activeRepoId && (
          <Item label={`${MODE_TIP[mode]} ${aiNow.tip} Click to open the assistant.`} onClick={() => { setPanel("ai", true); useWorkspace.setState({ aiTab: "chat" }); }} className={TONE[aiNow.tone]}>
            <Bot size={12} aria-hidden />
            <span className="max-sm:sr-only">{MODE_LABEL[mode]} · </span>
            <span className="max-sm:max-w-28 max-sm:truncate">{aiNow.text}</span>
          </Item>
        )}
        {ide && job && isActive(job) && (
          <span role="status" className="flex shrink-0 items-center gap-1.5 text-text">
            <span className="size-1.75 animate-pulse rounded-full bg-muted shadow-[0_0_0_3px_color-mix(in_srgb,var(--text-muted)_20%,transparent)]" aria-hidden />
            Scanning
          </span>
        )}
        <Item
          label={`${trust.text}: ${trust.tip}${ide && activeRepoId ? " Click to read how untrusted code is handled." : ""}`}
          onClick={ide && activeRepoId ? () => setUntrustedOpen(true) : undefined}
        >
          <ShieldCheck size={12} className="text-success" aria-hidden />
          <span className="max-sm:sr-only">{trust.text}</span>
        </Item>
      </span>
    </footer>
  );
}
