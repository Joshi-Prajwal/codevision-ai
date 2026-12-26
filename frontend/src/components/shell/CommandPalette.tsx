"use client";

import { useEffect, useMemo, useState } from "react";
import { Command, defaultFilter, useCommandState } from "cmdk";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  ArrowRight,
  Bell,
  Braces,
  Check,
  Eye,
  ListTree,
  RotateCcw,
  Settings2,
  CircleDot,
  Command as CommandIcon,
  Download,
  File,
  FileSearch,
  FolderGit2,
  History,
  Keyboard,
  LayoutDashboard,
  Link2,
  Lock,
  MessageSquare,
  Moon,
  PanelBottom,
  GitBranch,
  GitPullRequest,
  PanelLeft,
  PanelRight,
  Palette,
  ScanLine,
  ScanSearch,
  Settings,
  Shield,
  Sparkles,
  SquareCode,
  SquareTerminal,
  Sun,
  UserRound,
  X,
  type LucideIcon,
  SlidersHorizontal,
  SquareFunction,
  Columns2,
  GitCompareArrows,
} from "lucide-react";
import { Kbd, severityMeta } from "@/components/ui";
import * as api from "@/services/api";
import { useBindings } from "./shortcuts";
import { bindingLabel, chords, keyLabel, type Platform } from "@/lib/shortcuts";
import type { Finding, RepoFile, RepoSymbols } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp, type PaletteMode } from "@/store/app";
import { useWorkspace } from "@/store/workspace";
import { runCommand, type CommandId } from "./commands";
import { useModKey } from "./shortcuts";
import { KIND_ICON, useFileSymbols } from "@/components/workspace/Outline";

const PLACEHOLDER: Record<PaletteMode, string> = {
  all: "Type a command…",
  files: "Go to file…",
  findings: "Go to finding…",
  symbols: "Go to symbol in this file…",
  "repo-symbols": "Go to symbol in the repository…",
};
const MODE_LABEL: Record<Exclude<PaletteMode, "all">, string> = { files: "Files", findings: "Findings", symbols: "Symbols in file", "repo-symbols": "Symbols in repository" };

/** The command's first binding, with the user's rebindings (Settings → Keyboard shortcuts). */
function Keys({ id, platform }: { id: string; platform: Platform }) {
  const binding = useBindings(id)[0];
  if (!binding) return null;
  return (
    <span className="flex shrink-0 items-center gap-1" aria-label={`Shortcut: ${bindingLabel(binding, platform)}`}>
      {chords(binding)
        .flat()
        .map((k, i) => (
          <Kbd key={i} className="group-data-[selected=true]:text-text">
            {keyLabel(k, platform)}
          </Kbd>
        ))}
    </span>
  );
}

function Row({
  value,
  keywords,
  icon: Icon,
  iconClass,
  label,
  meta,
  hint,
  platform,
  disabled,
  onSelect,
}: {
  value: string;
  keywords?: string[];
  icon: LucideIcon;
  iconClass?: string;
  label: React.ReactNode;
  meta?: string;
  hint?: string;
  platform: Platform;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <Command.Item
      value={value}
      keywords={keywords}
      disabled={disabled}
      onSelect={onSelect}
      className={cn(
        "group flex h-9 cursor-pointer items-center gap-3 rounded-md px-2.5 text-body text-text",
        "data-[selected=true]:bg-accent/14 data-[disabled=true]:cursor-default data-[disabled=true]:opacity-45",
      )}
    >
      <Icon size={16} className={cn("shrink-0 text-muted group-data-[selected=true]:text-link", iconClass)} aria-hidden />
      <span className="min-w-0 truncate">{label}</span>
      {meta && <span className="min-w-0 shrink truncate font-mono text-caption text-dim">{meta}</span>}
      <span className="ml-auto" />
      {hint && <Keys id={hint} platform={platform} />}
    </Command.Item>
  );
}

function Count({ override }: { override?: number }) {
  const count = useCommandState((s) => s.filtered.count);
  const n = override ?? count;
  return (
    <span className="ml-auto font-mono text-caption text-dim" aria-live="polite">
      {n} {n === 1 ? "result" : "results"}
    </span>
  );
}

export function CommandPalette() {
  const router = useRouter();
  const platform: Platform = useModKey() === "⌘" ? "mac" : "win";
  const open = useApp((s) => s.paletteOpen);
  const mode = useApp((s) => s.paletteMode);
  const setOpen = useApp((s) => s.setPaletteOpen);
  const openPalette = useApp((s) => s.openPalette);
  const repos = useApp((s) => s.repos);
  const activeRepo = useApp((s) => s.repos.find((r) => r.id === s.activeRepoId));
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  const approveTarget = useApp((s) => s.approveTarget);
  const theme = useApp((s) => s.theme);
  const setTheme = useApp((s) => s.setTheme);

  const [query, setQuery] = useState("");
  const [commandsOnly, setCommandsOnly] = useState(false);
  const [files, setFiles] = useState<Pick<RepoFile, "path">[]>([]);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [repoSymbols, setRepoSymbols] = useState<RepoSymbols | null>(null);
  const [symbolError, setSymbolError] = useState<string | null>(null);
  const [selected, setSelected] = useState("");
  const fileSymbols = useFileSymbols();

  // Fresh state each time the palette opens or changes mode.
  const [session, setSession] = useState(`${open}-${mode}`);
  if (session !== `${open}-${mode}`) {
    setSession(`${open}-${mode}`);
    setQuery("");
    setRepoSymbols(null);
    setSymbolError(null);
    if (!open) setCommandsOnly(false);
  }

  // Files and findings of the current repository, loaded when the palette opens.
  const repoId = activeRepo?.id;
  // Return focus to whatever opened the palette. Radix can't: the input's autoFocus runs
  // before it records the previously focused element. Store updates are synchronous, so
  // the trigger is still focused when paletteOpen flips.
  useEffect(() => {
    let opener: HTMLElement | null = null;
    return useApp.subscribe((s, prev) => {
      if (s.paletteOpen && !prev.paletteOpen) {
        opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        // Reopened while still fading out: Radix keeps the same element, so undo the closing state.
        requestAnimationFrame(() => {
          const el = document.querySelector<HTMLElement>("[cmdk-dialog]");
          if (el?.inert) {
            el.inert = false;
            el.removeAttribute("aria-hidden");
            el.querySelector<HTMLElement>("[cmdk-input]")?.focus(); // its autofocus ran while it was still inert
          }
        });
      }
      if (!s.paletteOpen && prev.paletteOpen) {
        const el = opener;
        opener = null;
        // The palette stays mounted while it fades out: from now on it is inert and hidden from assistive technology, which
        // also drops focus out of it.
        const closing = document.querySelector<HTMLElement>("[cmdk-dialog]");
        if (closing) {
          closing.inert = true;
          closing.setAttribute("aria-hidden", "true");
        }
        // Back to the opener, at once and again once the palette is gone (Radix restores focus when it unmounts), but only
        // if the command didn't move focus somewhere on purpose.
        const back = () => el?.isConnected && (!document.activeElement || document.activeElement === document.body) && el.focus();
        requestAnimationFrame(back);
        closing?.addEventListener("animationend", () => requestAnimationFrame(() => requestAnimationFrame(back)), { once: true });
      }
    });
  }, []);

  useEffect(() => {
    if (!open || !repoId) return;
    let live = true;
    Promise.all([api.getFileTree(repoId), api.listFindings(repoId)]).then(([t, f]) => {
      if (!live) return;
      setFiles(t);
      setFindings(f.filter((x) => x.status === "open"));
    });
    return () => {
      live = false;
    };
  }, [open, repoId]);

  // Symbols in the repository: the server's index of the scanned copy (built once per commit), ranked by name.
  useEffect(() => {
    if (!open || mode !== "repo-symbols" || !repoId) return;
    const t = setTimeout(
      () =>
        api.repoSymbols(repoId, query).then(
          (r) => {
            setRepoSymbols(r);
            setSymbolError(null);
            // (results arrive after typing, unfiltered by the palette: highlight the best one so Enter opens it)
            const best = r.symbols[0];
            setSelected(best ? `${best.path}:${best.line}:${best.name}` : "");
          },
          (e: unknown) => setSymbolError(e instanceof Error ? e.message : "Symbols couldn't be loaded."),
        ),
      120,
    );
    return () => clearTimeout(t);
  }, [open, mode, query, repoId]);

  // ">" prefix = commands only (the palette convention).
  const cmdOnly = commandsOnly || query.startsWith(">");
  const search = query.replace(/^>\s*/, "");
  const showCommands = mode === "all";
  const showData = (mode === "all" && !cmdOnly && search.trim() !== "") || mode === "files" || mode === "findings";
  const extras = search.trim() !== ""; // search-only commands keep the default list at the design's size

  const run = (id: CommandId) => {
    setOpen(false);
    runCommand(id, router);
  };
  const go = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const openFile = (path: string, line?: number) => {
    if (!repoId) return;
    setActiveRepo(repoId);
    const ws = useWorkspace.getState();
    void ws.openFile(repoId, path).then(() => {
      if (line) useWorkspace.setState({ revealLine: { key: `${repoId}:${path}`, line, nonce: Date.now() } });
    });
    router.push("/workspace");
  };
  const openFinding = (f: Finding) => {
    setActiveRepo(f.repoId);
    useApp.getState().setPanel("ai", true);
    useWorkspace.setState({ selectedFindingId: f.id, aiTab: "findings" });
    const ws = useWorkspace.getState();
    if (ws.repoId === f.repoId && ws.status === "ready") void ws.selectFinding(f.id, true);
    else void ws.openFile(f.repoId, f.filePath);
    router.push("/workspace");
  };

  const sevOrder = ["critical", "high", "medium", "low", "info"];
  const sortedFindings = useMemo(() => [...findings].sort((a, b) => sevOrder.indexOf(a.severity) - sevOrder.indexOf(b.severity)), [findings]); // eslint-disable-line react-hooks/exhaustive-deps

  const group =
    "px-1.5 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2.5 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:text-caption [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-[.06em] [&_[cmdk-group-heading]]:text-dim [&_[cmdk-group-heading]]:uppercase";

  return (
    <Command.Dialog
      open={open}
      onOpenChange={setOpen}
      label="Command palette"
      loop
      shouldFilter={mode !== "repo-symbols"}
      {...(mode === "repo-symbols" && { value: selected, onValueChange: setSelected })}
      filter={(value, q, keywords) => defaultFilter(value, q.replace(/^>\s*/, ""), keywords)}
      overlayClassName="palette-scrim fixed inset-0 z-(--z-overlay) bg-scrim"
      contentClassName="glass-overlay fixed top-[12vh] left-1/2 z-(--z-modal) flex max-h-[76vh] w-[min(640px,calc(100vw-24px))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-border palette"
    >
      <div className="flex items-center gap-2.5 border-b border-glass-border px-4">
        <CommandIcon size={16} className="shrink-0 text-dim" aria-hidden />
        {mode !== "all" && (
          <button
            type="button"
            onClick={() => openPalette("all")}
            className="flex shrink-0 items-center gap-1 rounded-sm bg-accent/14 px-2 py-0.5 text-callout font-medium text-link hover:bg-accent/20"
            aria-label={`${MODE_LABEL[mode]} — back to all commands`}
          >
            {MODE_LABEL[mode]}
            <X size={11} aria-hidden />
          </button>
        )}
        <Command.Input
          autoFocus
          value={query}
          onValueChange={setQuery}
          placeholder={PLACEHOLDER[mode]}
          onKeyDown={(e) => {
            if (e.key === "Backspace" && !query && mode !== "all") openPalette("all");
          }}
          className="h-13 min-w-0 flex-1 bg-transparent text-title-3 text-text outline-none placeholder:text-dim"
        />
        <Kbd>Esc</Kbd>
      </div>

      <Command.List className="min-h-0 flex-1 overflow-auto py-1.5 [scrollbar-width:thin]">
        <Command.Empty className="px-4 py-10 text-center text-body text-muted">
          {mode === "symbols"
            ? fileSymbols.path
              ? fileSymbols.source === "none"
                ? "No symbols found: this file's language has no symbols here (Python, JavaScript, TypeScript, Go and Java do)."
                : "No symbols found."
              : "Open a file first."
            : mode === "repo-symbols"
              ? (symbolError ?? (repoSymbols ? `No symbols found${repoSymbols.total ? ` matching “${search.trim()}”` : " (Python, JavaScript, TypeScript, Go and Java are indexed)"}.` : "Loading symbols…"))
              : "No results"}
        </Command.Empty>

        {showCommands && (
          <>
            <Command.Group heading="Navigate" className={group}>
              <Row value="Go to file" keywords={["open", "files"]} icon={File} label="Go to file…" hint="go-file" platform={platform} onSelect={() => run("go-file")} />
              <Row
                value="Go to finding"
                keywords={["issues", "problems"]}
                icon={CircleDot}
                label="Go to finding…"
                meta={activeRepo ? `${findings.length} open` : undefined}
                hint="go-finding"
                platform={platform}
                onSelect={() => run("go-finding")}
              />
              <Row value="Go to symbol in file" keywords={["outline", "function", "class", "method"]} icon={SquareFunction} label="Go to symbol in file…" hint="go-symbol" platform={platform} onSelect={() => run("go-symbol")} />
              <Row value="Go to symbol in repository" keywords={["workspace", "function", "class"]} icon={SquareFunction} label="Go to symbol in repository…" hint="go-repo-symbol" platform={platform} onSelect={() => run("go-repo-symbol")} />
              <Row value="Open Security Center" keywords={["vulnerabilities"]} icon={Shield} label="Open Security Center" hint="go-security" platform={platform} onSelect={() => run("go-security")} />
              <Row value="Open History" keywords={["reviews"]} icon={History} label="Open History" hint="go-history" platform={platform} onSelect={() => run("go-history")} />
              {extras && (
                <>
                  <Row value="Go to Dashboard" keywords={["home", "queue"]} icon={LayoutDashboard} label="Go to Dashboard" platform={platform} onSelect={go(() => router.push("/home"))} />
                  <Row value="Go to Workspace" keywords={["editor", "ide"]} icon={SquareCode} label="Go to Workspace" platform={platform} onSelect={go(() => router.push("/workspace"))} />
                  <Row value="Search in files" keywords={["grep", "find", "text"]} icon={FileSearch} label="Search in files…" hint="search-files" platform={platform} onSelect={() => run("search-files")} />
                  <Row value="Go Back" keywords={["navigate", "previous location"]} icon={ArrowLeft} label="Go Back" hint="go-back" platform={platform} onSelect={() => run("go-back")} />
                  <Row value="Go Forward" keywords={["navigate", "next location"]} icon={ArrowRight} label="Go Forward" hint="go-forward" platform={platform} onSelect={() => run("go-forward")} />
                  <Row value="Show Opened Editors" keywords={["tabs", "list", "files"]} icon={ListTree} label="Show Opened Editors" hint="show-opened" platform={platform} onSelect={() => run("show-opened")} />
                  <Row value="Close All" keywords={["editors", "tabs"]} icon={X} label="Close All" hint="close-all" platform={platform} onSelect={() => run("close-all")} />
                  <Row value="Close Saved" keywords={["editors", "tabs", "clean"]} icon={X} label="Close Saved" hint="close-saved" platform={platform} onSelect={() => run("close-saved")} />
                  <Row value="Reopen Closed Editor" keywords={["tab", "undo close"]} icon={RotateCcw} label="Reopen Closed Editor" hint="reopen-closed" platform={platform} onSelect={() => run("reopen-closed")} />
                  <Row value="Enable Preview Editors" keywords={["italic", "tabs", "setting"]} icon={Eye} label="Enable Preview Editors" hint="toggle-preview" platform={platform} onSelect={() => run("toggle-preview")} />
                  <Row value="Lock Group" keywords={["editor group", "unlock", "pin"]} icon={Lock} label="Lock Group" hint="lock-group" platform={platform} onSelect={() => run("lock-group")} />
                  <Row value="Configure Editors" keywords={["tabs", "settings"]} icon={Settings2} label="Configure Editors" hint="configure-editors" platform={platform} onSelect={() => run("configure-editors")} />
                  <Row value="Open Settings" keywords={["preferences"]} icon={Settings} label="Open Settings" platform={platform} onSelect={go(() => router.push("/settings"))} />
                  {(
                    [
                      ["profile", "Profile", UserRound],
                      ["connections", "Connections · GitHub, Google", Link2],
                      ["all", "All settings · search every setting", SlidersHorizontal],
                      ["keyboard", "Keyboard shortcuts · change a shortcut", Keyboard],
                      ["appearance", "Appearance · theme, editor font", Palette],
                      ["analysis", "Analysis defaults", ScanSearch],
                      ["notifications", "Notifications", Bell],
                      ["security", "Security · sessions", Lock],
                    ] as const
                  ).map(([id, label, Icon]) => (
                    <Row key={id} value={`Settings: ${label}`} icon={Icon} label={`Settings: ${label}`} platform={platform} onSelect={go(() => router.push(`/settings?section=${id}`))} />
                  ))}
                  <Row value="Open settings (JSON)" keywords={["preferences", "json"]} icon={Braces} label="Open settings (JSON)" platform={platform} onSelect={go(() => router.push("/settings?section=all&json=1"))} />
                  <Row value="Send feedback" keywords={["bug", "report", "problem", "feature request", "help"]} icon={MessageSquare} label="Send feedback" platform={platform} onSelect={go(() => router.push("/settings?section=feedback"))} />
                </>
              )}
            </Command.Group>

            <Command.Group heading="Actions" className={group}>
              <Row value="Run full scan" keywords={["rescan", "analyse"]} icon={ScanLine} label="Run full scan" meta={activeRepo?.name} hint="run-scan" platform={platform} disabled={!activeRepo} onSelect={() => run("run-scan")} />
              <Row value="Ask AI about selection" keywords={["chat", "explain"]} icon={Sparkles} iconClass="text-ai" label="Ask AI about selection" hint="ask-ai" platform={platform} onSelect={() => run("ask-ai")} />
              <Row
                value="Approve suggested fix"
                keywords={["accept", "apply"]}
                icon={Check}
                label="Approve suggested fix"
                meta={approveTarget?.ref ?? "open a fix first"}
                hint="approve-fix"
                platform={platform}
                disabled={!approveTarget}
                onSelect={() => run("approve-fix")}
              />
              <Row value="Export report as PDF" keywords={["print", "final report"]} icon={Download} label="Export report as PDF" meta={activeRepo?.name} platform={platform} disabled={!activeRepo} onSelect={() => run("export-pdf")} />
              <Row value="Show keyboard shortcuts" keywords={["keys", "help"]} icon={Keyboard} label="Show shortcuts" hint="shortcuts" platform={platform} onSelect={() => run("shortcuts")} />
            </Command.Group>

            <Command.Group heading="View" className={group}>
              <Row value="Toggle sidebar" icon={PanelLeft} label="Toggle sidebar" hint="toggle-sidebar" platform={platform} onSelect={() => run("toggle-sidebar")} />
              <Row value="Source control" icon={GitBranch} label="Source control" hint="source-control" platform={platform} onSelect={() => run("source-control")} />
              <Row value="Split editor" keywords={["group", "side by side"]} icon={Columns2} label="Split editor" hint="split-editor" platform={platform} onSelect={() => run("split-editor")} />
              <Row value="Move editor to the next group" keywords={["split", "group"]} icon={Columns2} label="Move editor to the next group" hint="move-to-next-group" platform={platform} onSelect={() => run("move-to-next-group")} />
              <Row value="Compare with" keywords={["diff", "commit", "file"]} icon={GitCompareArrows} label="Compare with…" platform={platform} onSelect={() => run("compare-with")} />
              <Row value="Pull requests" icon={GitPullRequest} label="Pull requests" hint="pull-requests" platform={platform} onSelect={() => run("pull-requests")} />
              <Row value="Toggle bottom panel" icon={PanelBottom} label="Toggle bottom panel" hint="toggle-bottom" platform={platform} onSelect={() => run("toggle-bottom")} />
              <Row value="Toggle AI panel" icon={PanelRight} label="Toggle AI panel" hint="toggle-ai" platform={platform} onSelect={() => run("toggle-ai")} />
              {extras && (
                <>
                  <Row value="Focus terminal" icon={SquareTerminal} label="Focus terminal" hint="focus-terminal" platform={platform} onSelect={() => run("focus-terminal")} />
                  {theme === "dark" ? (
                    <Row value="Switch to light theme" icon={Sun} label="Switch to light theme" platform={platform} onSelect={go(() => setTheme("light"))} />
                  ) : (
                    <Row value="Switch to dark theme" icon={Moon} label="Switch to dark theme" platform={platform} onSelect={go(() => setTheme("dark"))} />
                  )}
                </>
              )}
            </Command.Group>
          </>
        )}

        {showData && (mode === "all" || mode === "files") && (
          <Command.Group heading={activeRepo ? `Files · ${activeRepo.name}` : "Files"} className={group}>
            {files.map((f) => {
              const slash = f.path.lastIndexOf("/");
              return (
                <Row
                  key={f.path}
                  value={`file ${f.path}`}
                  icon={File}
                  label={
                    <>
                      {f.path.slice(slash + 1)} {slash > 0 && <span className="font-mono text-caption text-dim">{f.path.slice(0, slash)}</span>}
                    </>
                  }
                  platform={platform}
                  onSelect={go(() => openFile(f.path))}
                />
              );
            })}
          </Command.Group>
        )}

        {showData && (mode === "all" || mode === "findings") && (
          <Command.Group heading={activeRepo ? `Findings · ${activeRepo.name}` : "Findings"} className={group}>
            {sortedFindings.map((f) => (
              <Row
                key={f.id}
                value={`finding ${f.title} ${f.filePath} ${f.cwe ?? ""} ${f.severity}`}
                icon={CircleDot}
                iconClass={severityMeta[f.severity].text}
                label={f.title}
                meta={f.filePath}
                platform={platform}
                onSelect={go(() => openFinding(f))}
              />
            ))}
          </Command.Group>
        )}

        {showData && mode === "all" && (
          <Command.Group heading="Repositories" className={group}>
            {repos.map((r) => (
              <Row key={r.id} value={`repo ${r.fullName}`} icon={FolderGit2} label={r.fullName} meta={r.source === "pasted" ? "pasted" : undefined} platform={platform} onSelect={go(() => {
                setActiveRepo(r.id);
                router.push(`/repo/${r.id}`);
              })} />
            ))}
          </Command.Group>
        )}

        {mode === "symbols" && fileSymbols.path && fileSymbols.symbols.length > 0 && (
          <Command.Group heading={`Symbols · ${fileSymbols.path.split("/").pop()}`} className={group}>
            {fileSymbols.symbols.map((s) => (
              <Row
                key={`${s.line}:${s.name}`}
                value={`${s.name} ${s.container ?? ""} ${s.kind} ${s.line}`}
                icon={KIND_ICON[s.kind]}
                label={<span className="font-mono text-callout">{s.name}</span>}
                meta={`${s.container ? `${s.container} · ` : ""}${s.kind} · line ${s.line}`}
                platform={platform}
                onSelect={go(() => openFile(fileSymbols.path!, s.line))}
              />
            ))}
          </Command.Group>
        )}

        {mode === "repo-symbols" && repoSymbols && repoSymbols.symbols.length > 0 && (
          <Command.Group heading={`Symbols · ${activeRepo?.name ?? ""} · ${repoSymbols.branch}${repoSymbols.commit ? ` @ ${repoSymbols.commit}` : ""}`} className={group}>
            {repoSymbols.symbols.map((s) => (
              <Row
                key={`${s.path}:${s.line}:${s.name}`}
                value={`${s.path}:${s.line}:${s.name}`}
                icon={KIND_ICON[s.kind]}
                label={<span className="font-mono text-callout">{s.name}</span>}
                meta={`${s.path}:${s.line}`}
                platform={platform}
                onSelect={go(() => openFile(s.path, s.line))}
              />
            ))}
          </Command.Group>
        )}
      </Command.List>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-glass-border px-4 py-2.5 text-callout text-muted">
        <span className="flex items-center gap-1.5">
          <Kbd>↑↓</Kbd> Navigate
        </span>
        <span className="flex items-center gap-1.5">
          <Kbd>Enter</Kbd> Run
        </span>
        <span className="flex items-center gap-1.5 max-sm:hidden">
          <Kbd>Esc</Kbd> Close
        </span>
        {mode === "all" && (
          <button
            type="button"
            aria-pressed={cmdOnly}
            onClick={() => {
              if (query.startsWith(">")) setQuery(query.replace(/^>\s*/, ""));
              setCommandsOnly(!cmdOnly);
            }}
            className={cn("flex items-center gap-1.5 rounded-sm px-1.5 py-0.5 transition-colors", cmdOnly ? "bg-accent/14 text-link" : "hover:bg-hover hover:text-text")}
          >
            <Kbd>&gt;</Kbd> Commands only
          </button>
        )}
        <Count override={mode === "repo-symbols" ? (repoSymbols?.symbols.length ?? 0) : undefined} />
      </div>
    </Command.Dialog>
  );
}
