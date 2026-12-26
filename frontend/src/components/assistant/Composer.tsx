"use client";

// The assistant's input card: an auto-growing text area with "@" to mention (files, folders, findings, symbols, branches,
// pull requests), "/" for actions, "+" to attach context, a mode picker (Cloud / Hybrid / Local, an effort and the approval
// mode: never a model or provider), dictation where the browser has speech recognition, and send, which becomes Stop while an
// answer streams. Mentions become removable chips and are sent as references to the scanned copy (masked).

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowUp, AtSign, Bug, FileCode2, Folder, GitBranch, GitPullRequest, Info, Mic, MicOff, Plus, RotateCw, Square, TextSelect, Braces, X, ChevronDown } from "lucide-react";
import { Dropdown, type DropdownItem, Tooltip } from "@/components/ui";
import { cn } from "@/lib/cn";
import { maskText } from "@/lib/diagnostics";
import { parseSymbols } from "@/lib/symbols";
import * as api from "@/services/api";
import type { AssistantApprovalMode, AssistantEffort, AssistantInfo, AssistantPrivacyMode, AssistantSession, Finding } from "@/lib/types";
import { useAssistant } from "@/store/assistant";
import { useWorkspace } from "@/store/workspace";
import { LOCAL_MODEL_DOCS, NOT_RESPONDING } from "@/components/repos/ModeChoice";

export const MODE_LABEL: Record<AssistantPrivacyMode, string> = { cloud: "Cloud", hybrid: "Hybrid", local: "Local" };
export const EFFORT_LABEL: Record<AssistantEffort, string> = { fast: "Fast", balanced: "Balanced", thorough: "Thorough" };
export const APPROVAL_LABEL: Record<AssistantApprovalMode, string> = { manual: "Manual", assisted: "Assisted auto", full: "Full auto" };
const EFFORT_NOTE: Record<AssistantEffort, string> = { fast: "Fewer steps and tokens", balanced: "Your usual budget", thorough: "Up to the server's limits" };
const STRICT: AssistantPrivacyMode[] = ["cloud", "hybrid", "local"];
const LOCAL_DOCS = LOCAL_MODEL_DOCS;

export type RefKind = "file" | "folder" | "finding" | "symbol" | "branch" | "pull" | "selection";
export interface Ref {
  kind: RefKind;
  /** What is sent: a path, a finding id, a symbol's place, a branch name, a pull request number, or the selected text. */
  value: string;
  label: string;
}
const REF_ICON: Record<RefKind, typeof FileCode2> = { file: FileCode2, folder: Folder, finding: Bug, symbol: Braces, branch: GitBranch, pull: GitPullRequest, selection: TextSelect };
const REF_WORD: Record<RefKind, string> = { file: "file", folder: "folder", finding: "finding", symbol: "symbol", branch: "branch", pull: "pull request", selection: "selection" };

/** The message as sent: the text, then the references, masked (the server reads the scanned copy for each). */
export function withReferences(text: string, refs: Ref[]): string {
  if (!refs.length) return text;
  const lines = refs.map((r) => (r.kind === "selection" ? `- the selected lines (${r.label}):\n${maskText(r.value)}` : `- ${REF_WORD[r.kind]}: ${maskText(r.value)}`));
  return `${text}\n\nReferences (from the scanned copy):\n${lines.join("\n")}`;
}

export type Action = { id: string; label: string; hint: string; needs?: "finding" | "file" };
export const ACTIONS: Action[] = [
  { id: "explain", label: "Explain", hint: "the selected finding", needs: "finding" },
  { id: "fix", label: "Fix", hint: "the selected finding, as a checked diff", needs: "finding" },
  { id: "fix-high", label: "Fix everything high and above", hint: "one change set, one approval" },
  { id: "review-file", label: "Review this file", hint: "the open file", needs: "file" },
  { id: "issue", label: "Create issue", hint: "for the selected finding (you confirm it first)", needs: "finding" },
  { id: "summary", label: "Summarise the scan", hint: "the latest scan of this repository" },
  { id: "clear", label: "Clear conversation", hint: "start a new one" },
];

type Option = { key: string; ref?: Ref; action?: Action; disabled?: string; group: string };

type SpeechCtor = new () => { lang: string; interimResults: boolean; continuous: boolean; start: () => void; stop: () => void; onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null; onend: (() => void) | null; onerror: (() => void) | null };
const speechCtor = (): SpeechCtor | null => {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: SpeechCtor; webkitSpeechRecognition?: SpeechCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

export function Composer({
  repoId,
  repoMode,
  session,
  info,
  busy,
  disabledReason,
  finding,
  autoFocus,
  prefill,
  onSend,
  onStop,
  onRestart,
  onApproval,
  onAction,
}: {
  repoId: string;
  repoMode: AssistantPrivacyMode;
  session: AssistantSession | null;
  info: AssistantInfo;
  busy: boolean;
  /** Why nothing can be sent right now (no session yet, budget used up), or null. */
  disabledReason: string | null;
  /** The finding the workspace has selected (for /Explain, /Fix, /Create issue). */
  finding: Finding | null;
  autoFocus?: boolean;
  /** Text the editor's context menu put here (never sent by itself). */
  prefill?: string;
  onSend: (text: string, refs: Ref[]) => void;
  onStop: () => void;
  onRestart: (opts: { mode?: AssistantPrivacyMode; effort?: AssistantEffort }) => void;
  onApproval: (mode: AssistantApprovalMode) => void;
  onAction: (action: Action) => void;
}) {
  const router = useRouter();
  const ids = useId();
  const [draft, setDraft] = useState(prefill ?? "");
  const [refs, setRefs] = useState<Ref[]>([]);
  const [picker, setPicker] = useState<{ kind: "mention" | "action"; query: string; only?: RefKind } | null>(null);
  const [active, setActive] = useState(0);
  const [listening, setListening] = useState(false);
  const [extra, setExtra] = useState<{ branches: string[]; pulls: { number: number; title: string }[]; symbols: { name: string; place: string }[] } | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const recognizer = useRef<InstanceType<SpeechCtor> | null>(null);
  const [Speech] = useState(speechCtor); // read once on the client (the panel is never rendered on the server)

  const tree = useWorkspace((s) => s.tree);
  const unscanned = useWorkspace((s) => s.status === "unscanned");
  const findings = useWorkspace((s) => s.findings);
  const activeTab = useWorkspace((s) => s.activeTab);
  const buffers = useWorkspace((s) => s.buffers);
  const selection = useWorkspace((s) => s.selection);
  const openPath = activeTab ? buffers[activeTab]?.path : undefined;

  // Branches, pull requests and the repository's symbols load once a mention picker opens (they cost a request each).
  useEffect(() => {
    if (picker?.kind !== "mention" || extra) return;
    let live = true;
    void Promise.allSettled([api.listRepoBranches(repoId), api.listPulls(repoId), api.repoSymbols(repoId, picker.query || "")]).then(([b, p, s]) => {
      if (!live) return;
      setExtra({
        branches: b.status === "fulfilled" ? b.value.branches.map((x) => x.name) : [],
        pulls: p.status === "fulfilled" ? [...p.value.open, ...p.value.closed].map((x) => ({ number: x.number, title: x.title })) : [],
        symbols: s.status === "fulfilled" ? s.value.symbols.slice(0, 200).map((x) => ({ name: x.name, place: `${x.path}:${x.line}` })) : [],
      });
    });
    return () => {
      live = false;
    };
  }, [picker, extra, repoId]);

  const options: Option[] = useMemo(() => {
    if (!picker) return [];
    const q = picker.query.toLowerCase();
    const hit = (s: string) => !q || s.toLowerCase().includes(q);
    if (picker.kind === "action") {
      return ACTIONS.filter((a) => hit(a.label)).map((a) => ({
        key: a.id,
        action: a,
        group: "Actions",
        disabled: a.needs === "finding" && !finding ? "Select a finding first" : a.needs === "file" && !openPath ? "Open a file first" : undefined,
      }));
    }
    const out: Option[] = [];
    const add = (kind: RefKind, value: string, label: string, group: string) => {
      if ((!picker.only || picker.only === kind) && (hit(label) || hit(value)) && out.filter((o) => o.ref?.kind === kind).length < 8) out.push({ key: `${kind}:${value}`, ref: { kind, value, label }, group });
    };
    for (const f of findings.filter((x) => x.status === "open")) add("finding", `${f.title} (${f.filePath}:${f.line}, finding ${f.id})`, f.title, "Findings");
    for (const f of tree) add("file", f.path, f.path, "Files");
    const folders = [...new Set(tree.map((f) => f.path.split("/").slice(0, -1).join("/")).filter(Boolean))];
    for (const d of folders) add("folder", `${d}/`, `${d}/`, "Folders");
    // Symbols: the open file's (parsed here) first, then the repository's index.
    const local = openPath && activeTab && buffers[activeTab] ? parseSymbols(openPath, buffers[activeTab].content).map((s) => ({ name: s.name, place: `${openPath}:${s.line}` })) : [];
    for (const s of [...local, ...(extra?.symbols ?? [])]) add("symbol", `${s.name} (${s.place})`, s.name, "Symbols");
    for (const b of extra?.branches ?? []) add("branch", b, b, "Branches");
    for (const p of extra?.pulls ?? []) add("pull", `#${p.number} ${p.title}`, `#${p.number} ${p.title}`, "Pull requests");
    return out;
  }, [picker, findings, tree, extra, finding, openPath, activeTab, buffers]);

  const grow = () => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, el.scrollHeight)}px`;
  };
  useEffect(grow, [draft]);
  useEffect(() => {
    if (autoFocus) areaRef.current?.focus();
  }, [autoFocus]);

  /** "@query" right before the caret, or "/query" as the whole draft: which picker is open, and for what. */
  const detect = (text: string, caret: number) => {
    const before = text.slice(0, caret);
    const at = /(^|\s)@([^\s@]*)$/.exec(before);
    if (at) return setPicker((p) => ({ kind: "mention", query: at[2], only: p?.kind === "mention" ? p.only : undefined }));
    const slash = /^\/(\S*)$/.exec(before);
    if (slash && text.length === caret) return setPicker({ kind: "action", query: slash[1] });
    setPicker(null);
  };

  const pick = (o: Option | undefined) => {
    if (!o || o.disabled) return;
    const el = areaRef.current;
    const caret = el?.selectionStart ?? draft.length;
    if (o.action) {
      setDraft("");
      setPicker(null);
      onAction(o.action);
      return;
    }
    if (o.ref) {
      const before = draft.slice(0, caret).replace(/(^|\s)@[^\s@]*$/, "$1");
      setDraft(before + draft.slice(caret));
      setRefs((r) => (r.some((x) => x.kind === o.ref!.kind && x.value === o.ref!.value) ? r : [...r, o.ref!]));
    }
    setPicker(null);
    setActive(0);
    requestAnimationFrame(() => el?.focus());
  };

  const empty = !draft.trim();
  const blocked = !!disabledReason;
  const send = () => {
    if (empty || busy || blocked) return;
    onSend(draft.trim(), refs);
    setDraft("");
    setRefs([]);
    setPicker(null);
  };

  const dictate = () => {
    if (!Speech) return;
    if (listening) return recognizer.current?.stop();
    const r = new Speech();
    r.lang = navigator.language || "en-US";
    r.interimResults = false;
    r.continuous = false;
    r.onresult = (e) => {
      const said = Array.from(e.results).map((x) => x[0].transcript).join(" ").trim();
      if (said) setDraft((d) => (d ? `${d} ${said}` : said));
    };
    r.onend = r.onerror = () => setListening(false);
    recognizer.current = r;
    setListening(true);
    r.start(); // the browser asks for the microphone itself; nothing is recorded or stored by CodeVision
  };

  const mode = session?.mode ?? repoMode;
  const effort = session?.effort ?? "balanced";
  const approval = session && session.autoAllowed ? session.approvalMode : "manual";
  const needsLocal = info.modes.hybrid === "needs local model" || info.modes.local === "needs local model";
  const modeItems: DropdownItem[] = [
    { type: "label", label: "Privacy mode" },
    ...STRICT.map((m): DropdownItem => {
      const looser = STRICT.indexOf(m) < STRICT.indexOf(repoMode);
      const state = info.modes[m];
      const note = looser
        ? "Looser than this repository's mode"
        : state === "needs local model"
          ? "Needs a local model"
          : state === "not detected"
            ? NOT_RESPONDING
            : state === "not configured"
              ? "Not set up on this server"
              : undefined;
      return { label: MODE_LABEL[m], checked: mode === m, disabled: !!note, note: note ?? (m === "cloud" ? undefined : "Connected"), onSelect: () => m !== mode && onRestart({ mode: m, effort }) };
    }),
    ...(needsLocal ? [{ label: "How to connect a local model", icon: Info, onSelect: () => router.push(LOCAL_DOCS) } satisfies DropdownItem] : []),
    ...(info.modes.local === "not detected" ? [{ label: "Check again", icon: RotateCw, onSelect: () => void useAssistant.getState().loadInfo() } satisfies DropdownItem] : []),
    { type: "separator" },
    { type: "label", label: "Effort" },
    ...(["fast", "balanced", "thorough"] as AssistantEffort[]).map((e): DropdownItem => ({ label: EFFORT_LABEL[e], note: EFFORT_NOTE[e], checked: effort === e, onSelect: () => e !== effort && onRestart({ mode, effort: e }) })),
    { type: "separator" },
    { type: "label", label: "Approval" },
    ...(["manual", "assisted", "full"] as AssistantApprovalMode[]).map((a): DropdownItem => {
      const off = a !== "manual" && !(session?.autoAllowed ?? info.autoAllowed);
      return { label: APPROVAL_LABEL[a], checked: approval === a, disabled: off || !session, note: off ? "Auto modes are turned off" : undefined, onSelect: () => a !== approval && onApproval(a) };
    }),
  ];

  const attachItems: DropdownItem[] = [
    { label: openPath ? `Open file · ${openPath.split("/").pop()}` : "Open file", icon: FileCode2, disabled: !openPath, note: openPath ? undefined : "No file is open", onSelect: () => openPath && setRefs((r) => (r.some((x) => x.kind === "file" && x.value === openPath) ? r : [...r, { kind: "file", value: openPath, label: openPath }])) },
    {
      label: "Current selection",
      icon: TextSelect,
      disabled: !selection || !openPath,
      note: selection && openPath ? `${openPath.split("/").pop()}:${selection.startLine}-${selection.endLine}` : "Nothing is selected",
      onSelect: () => selection && openPath && setRefs((r) => [...r.filter((x) => x.kind !== "selection"), { kind: "selection", value: selection.text.slice(0, 4000), label: `${openPath}:${selection.startLine}-${selection.endLine}` }]),
    },
    { label: "A finding…", icon: Bug, onSelect: () => openPicker("finding") },
    { label: "A file from the repository…", icon: Folder, onSelect: () => openPicker("file") },
  ];

  function openPicker(only?: RefKind) {
    const el = areaRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const spacer = caret > 0 && !/\s$/.test(draft.slice(0, caret)) ? " " : "";
    const next = draft.slice(0, caret) + spacer + "@" + draft.slice(caret);
    setDraft(next);
    setPicker({ kind: "mention", query: "", only });
    setActive(0);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(caret + spacer.length + 1, caret + spacer.length + 1);
    });
  }

  const listId = `${ids}-picker`;
  const activeOption = options[Math.min(active, options.length - 1)];
  const placeholder = disabledReason ?? "Ask anything, @ to mention, / for actions";

  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
        className="relative flex flex-col gap-1.5 rounded-lg border border-border-strong bg-bg px-3 pt-2.5 pb-2 shadow-sm transition-colors focus-within:border-focus focus-within:ring-3 focus-within:ring-focus/12"
      >
        {picker && options.length > 0 && (
          <div id={listId} role="listbox" tabIndex={0} aria-label={picker.kind === "action" ? "Actions" : "Mention"} className="absolute inset-x-0 bottom-full z-(--z-dropdown) mb-2 max-h-72 animate-menu overflow-auto glass-popover rounded-field border border-border p-1">
            {options.map((o, i) => {
              const Icon = o.action ? Square : REF_ICON[o.ref!.kind];
              const groupStart = i === 0 || options[i - 1].group !== o.group;
              return (
                <div key={o.key} role="presentation">
                  {groupStart && picker.kind === "mention" && (
                    <div role="presentation" className="px-2 pt-2 pb-1 text-caption font-semibold tracking-wide text-dim uppercase">
                      {o.group}
                    </div>
                  )}
                  <div
                    id={`${listId}-${i}`}
                    role="option"
                    aria-selected={i === active}
                    aria-disabled={!!o.disabled || undefined}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(o)}
                    onMouseEnter={() => setActive(i)}
                    className={cn("flex min-h-8 cursor-default items-center gap-2 rounded-sm px-2 py-1 text-body", i === active && "bg-hover", o.disabled && "text-muted")}
                  >
                    {o.action ? <span className="font-mono text-callout text-dim">/</span> : <Icon size={14} className="shrink-0 text-muted" aria-hidden />}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{o.action ? o.action.label : o.ref!.label}</span>
                      {(o.disabled || o.action) && <span className="truncate text-caption text-muted">{o.disabled ?? o.action?.hint}</span>}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {picker && options.length === 0 && (
          <p role="status" className="absolute inset-x-0 bottom-full mb-2 glass-popover rounded-field border border-border px-3 py-2 text-callout text-muted">
            {picker.kind === "action" ? "No action matches." : extra ? (unscanned ? "Nothing to mention yet: this repository hasn't been scanned." : "Nothing matches.") : "Loading…"}
          </p>
        )}
        {refs.length > 0 && (
          <ul aria-label="Attached context" className="flex flex-wrap gap-1.5">
            {refs.map((r) => {
              const Icon = REF_ICON[r.kind];
              return (
                <li key={`${r.kind}:${r.value}`} className="inline-flex h-6 max-w-full items-center gap-1 rounded-sm border border-border bg-surface pr-0.5 pl-1.5 text-callout">
                  <Icon size={12} className="shrink-0 text-muted" aria-hidden />
                  <span className="max-w-48 truncate">{r.label}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${REF_WORD[r.kind]} ${r.label}`}
                    onClick={() => {
                      setRefs(refs.filter((x) => x !== r));
                      areaRef.current?.focus(); // the chip (and its button) goes: focus stays in the message
                    }}
                    className="relative flex size-5 items-center justify-center rounded-xs text-muted after:absolute after:-inset-1 hover:bg-hover hover:text-text"
                  >
                    <X size={12} aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <textarea
          ref={areaRef}
          value={draft}
          rows={1}
          aria-label="Message the assistant"
          aria-autocomplete="list"
          aria-controls={picker && options.length ? listId : undefined}
          aria-activedescendant={picker && options.length ? `${listId}-${Math.min(active, options.length - 1)}` : undefined}
          aria-describedby={`${ids}-footer`}
          placeholder={placeholder}
          disabled={blocked}
          onChange={(e) => {
            setDraft(e.target.value);
            detect(e.target.value, e.target.selectionStart);
          }}
          onClick={(e) => detect(draft, e.currentTarget.selectionStart)}
          onKeyDown={(e) => {
            if (picker && options.length) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const next = (active + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
                setActive(next);
                document.getElementById(`-`)?.scrollIntoView({ block: "nearest" });
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pick(activeOption);
                return;
              }
            }
            if (picker && e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setPicker(null);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          className="max-h-[200px] min-h-6 resize-none overflow-y-auto bg-transparent text-body leading-snug text-text outline-none placeholder:text-dim"
        />
        <div className="flex items-center gap-1">
          <Dropdown label="Attach context" side="top" triggerClassName="relative size-7 justify-center text-muted after:absolute after:-inset-1 hover:text-text" trigger={<Plus size={15} aria-hidden />} items={attachItems} />
          <Tooltip content="Mention a file, finding, symbol…" decorative>
            <button
              type="button"
              aria-label="Mention"
              onClick={() => openPicker()}
              className="relative flex size-7 items-center justify-center rounded-md text-muted after:absolute after:-inset-1 hover:bg-hover hover:text-text"
            >
              <AtSign size={14} aria-hidden />
            </button>
          </Tooltip>
          <Dropdown
            label={`Mode: ${MODE_LABEL[mode]}, ${EFFORT_LABEL[effort]}, ${APPROVAL_LABEL[approval]}`}
            side="top"
            menuClassName="min-w-64"
            triggerClassName="h-7 gap-1 px-2 text-callout text-muted hover:text-text"
            trigger={
              <>
                <span className="whitespace-nowrap">
                  {MODE_LABEL[mode]} · {EFFORT_LABEL[effort]}
                  {approval !== "manual" ? ` · ${APPROVAL_LABEL[approval]}` : ""}
                </span>
                <ChevronDown size={12} aria-hidden />
              </>
            }
            items={modeItems}
          />
          <span className="ml-auto flex items-center gap-1">
            {Speech && (
              <Tooltip content={listening ? "Stop dictation" : "Dictate (your browser's speech recognition)"} decorative>
                <button
                  type="button"
                  aria-label={listening ? "Stop dictation" : "Dictate"}
                  aria-pressed={listening}
                  onClick={dictate}
                  className={cn("relative flex size-7 items-center justify-center rounded-md after:absolute after:-inset-1", listening ? "bg-error/12 text-error" : "text-muted hover:bg-hover hover:text-text")}
                >
                  {listening ? <MicOff size={14} aria-hidden /> : <Mic size={14} aria-hidden />}
                </button>
              </Tooltip>
            )}
            {busy ? (
              <button type="button" aria-label="Stop" onClick={onStop} className="relative flex size-7 items-center justify-center rounded-full bg-text text-bg transition-colors after:absolute after:-inset-1 hover:opacity-85">
                <Square size={11} fill="currentColor" aria-hidden />
              </button>
            ) : (
              <button
                type="submit"
                aria-label="Send"
                disabled={empty || blocked}
                className="relative flex size-7 items-center justify-center rounded-full bg-accent text-on-accent transition-colors after:absolute after:-inset-1 hover:bg-accent-strong disabled:bg-hover disabled:text-dim"
              >
                <ArrowUp size={15} aria-hidden />
              </button>
            )}
          </span>
        </div>
      </form>
      <p id={`${ids}-footer`} className="text-center text-caption text-dim">
        AI may make mistakes. Double-check all generated code.
      </p>
      <span className="sr-only" aria-live="polite">
        {listening ? "Listening" : ""}
      </span>
    </div>
  );
}
