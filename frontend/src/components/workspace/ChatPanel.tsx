"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowUp, Check, Copy, FileSearch, FolderGit2, Lock, MessageSquare, Plus, ShieldAlert, Sparkles, Wand2, X } from "lucide-react";
import { Avatar, Button, EmptyState, Kbd, severityMeta } from "@/components/ui";
import { clockTime } from "@/lib/format";
import type { ChatBlock, ChatMessage, ChatSnippet } from "@/lib/types";
import { cn } from "@/lib/cn";
import { prefersReducedMotion } from "@/lib/motion";
import { useApp } from "@/store/app";
import { useAssistant } from "@/store/assistant";
import { useWorkspace } from "@/store/workspace";
import { AssistantPanel, ChatViewSwitch } from "./AssistantPanel";
import { FileIcon } from "./FileIcon";
import { RichText } from "./FindingsPanel";

const suggestions = [
  { label: "Explain this file", icon: FileSearch },
  { label: "Summarize security findings", icon: ShieldAlert },
  { label: "Find similar issues", icon: Sparkles },
];

// Live: answers are grounded on one finding, so the suggestions are about the selected one.
const findingSuggestions = [
  { label: "Explain this finding", icon: FileSearch },
  { label: "How do I fix it?", icon: Wand2 },
  { label: "Could this be a false positive?", icon: ShieldAlert },
];

const NO_MESSAGES: ChatMessage[] = [];


function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      onClick={async () => {
        await navigator.clipboard?.writeText(text).catch(() => {});
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
      className="flex rounded-xs p-0.5 text-dim transition-colors hover:text-text"
    >
      {done ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
    </button>
  );
}

function Snippet({ s, showHeader }: { s: ChatSnippet; showHeader: boolean }) {
  return (
    <div className="overflow-hidden rounded-sm border border-ai/22 bg-bg">
      {showHeader && (
        <div className="flex h-6.5 items-center border-b border-hover px-2.5 font-mono text-caption text-dim">
          {s.file}
          <span className="ml-auto">
            <CopyButton text={s.code} label="Copy code" />
          </span>
        </div>
      )}
      <div className="py-2 font-mono text-callout leading-[19px] text-text">
        <div className={cn("grid grid-cols-[34px_minmax(0,1fr)]", s.tone === "bad" && "bg-error/8", s.tone === "good" && "bg-success/8")}>
          <span className="pr-2.5 text-right text-dim">{s.line}</span>
          <span className="pr-2.5 break-words whitespace-pre-wrap">{s.code}</span>
        </div>
      </div>
    </div>
  );
}

/** Reveals an assistant reply progressively (instant under reduced motion). */
function useReveal(total: number, animate: boolean) {
  const [shown, setShown] = useState(animate && !prefersReducedMotion() ? 0 : total);
  useEffect(() => {
    if (shown >= total) return;
    const id = setInterval(() => setShown((n) => Math.min(total, n + Math.max(3, Math.ceil(total / 90)))), 16);
    return () => clearInterval(id);
  }, [shown, total]);
  return shown;
}

function AssistantMessage({ m, animate }: { m: ChatMessage; animate: boolean }) {
  const router = useRouter();
  const blocks = m.blocks ?? [{ kind: "text", text: m.text } as ChatBlock];
  const lengths = blocks.map((b) => (b.kind === "text" ? b.text.length : 24));
  const total = lengths.reduce((a, b) => a + b, 0);
  const shown = useReveal(total, animate);
  const done = shown >= total;
  // Characters of each block visible so far (blocks fill in order).
  const visibleLens = lengths.map((len, i) => Math.max(0, Math.min(len, shown - lengths.slice(0, i).reduce((a, b) => a + b, 0))));

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="flex size-5.5 items-center justify-center rounded-full bg-ai/14 text-ai">
          <Sparkles size={12} aria-hidden />
        </span>
        <span className="text-callout font-medium text-ai">CodeVision</span>
        <span className="font-mono text-caption text-dim">{clockTime(m.at)}</span>
        {!LIVE && <span className="rounded-xs border border-border px-1.5 text-caption text-dim">Sample reply</span>}
      </div>
      <div className="ml-7.5 flex flex-col gap-3 rounded-md border border-ai/18 bg-ai/5 p-3.5">
        {blocks.map((b, i) => {
          const len = lengths[i];
          const visible = visibleLens[i];
          if (visible <= 0) return null;
          if (b.kind === "code") {
            return <Snippet key={i} s={b.snippet} showHeader={b.snippet.tone !== "good"} />;
          }
          const tone = i === 0 ? "text-text" : "text-muted";
          return (
            <p key={i} className={cn("text-body leading-relaxed text-pretty", tone)}>
              <RichText text={b.text.slice(0, visible)} />
              {!done && visible < len && <span className="ml-px inline-block h-3.5 w-px animate-pulse bg-ai align-[-2px]" aria-hidden />}
            </p>
          );
        })}
        {done && (m.fixFindingId || m.sources) && (
          <div className="flex animate-fade flex-wrap items-center gap-2 pt-0.5">
            {m.fixFindingId && (
              <Button variant="ai" size="sm" icon={Wand2} onClick={() => router.push(`/workspace/fix/${m.fixFindingId}`)}>
                Open as fix
              </Button>
            )}
            {m.sources && <span className="font-mono text-caption text-dim">Sources: {m.sources}</span>}
            <span className="ml-auto">
              <CopyButton text={m.text} label="Copy reply" />
            </span>
          </div>
        )}
      </div>
      {/* Announce the full reply once, for screen readers. */}
      {done && <span className="sr-only" aria-live="polite">{m.text}</span>}
    </div>
  );
}

function UserMessage({ m, name }: { m: ChatMessage; name: string }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Avatar name={name} className="size-5.5 text-caption" />
        <span className="text-callout font-medium">You</span>
        <span className="font-mono text-caption text-dim">{clockTime(m.at)}</span>
      </div>
      <div className="ml-7.5 flex flex-col items-start gap-2">
        <p className="text-body leading-normal whitespace-pre-wrap">{m.text}</p>
        {m.ref && <span className="rounded-xs border border-border px-1.5 py-0.75 font-mono text-caption leading-none text-muted">{m.ref}</span>}
      </div>
    </div>
  );
}

/** The chat panel: Ask (grounded answers about the repository, a file or a finding) or the Assistant (Beta). */
export function ChatPanel() {
  const view = useAssistant((s) => s.view);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ChatViewSwitch />
      {view === "assistant" ? <AssistantPanel /> : <AskPanel />}
    </div>
  );
}

function AskPanel() {
  const user = useApp((s) => s.user);
  const repos = useApp((s) => s.repos);
  const repoId = useWorkspace((s) => s.repoId);
  const messages = useWorkspace((s) => (s.repoId ? (s.chat[s.repoId] ?? NO_MESSAGES) : NO_MESSAGES));
  const pending = useWorkspace((s) => s.chatPending);
  const sendChat = useWorkspace((s) => s.sendChat);
  const hideChip = useWorkspace((s) => s.hideChatChip);
  const showChips = useWorkspace((s) => s.showChatChips);
  // Subscribe to what the chat context depends on, then derive it.
  const activeTab = useWorkspace((s) => s.activeTab);
  const selectedFindingId = useWorkspace((s) => s.selectedFindingId);
  const chatHidden = useWorkspace((s) => s.chatHidden);
  const findings = useWorkspace((s) => s.findings);
  const chatContext = useWorkspace((s) => s.chatContext);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- recompute when any input changes
  const ctx = useMemo(() => chatContext(), [chatContext, activeTab, selectedFindingId, chatHidden, findings, repoId]);
  const [draft, setDraft] = useState("");
  const [seen] = useState(() => new Set(messages.map((m) => m.id)));
  const threadRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // The editor's context menu can put a question here (it is never sent by itself: the developer sends it).
  const prefill = useWorkspace((s) => (s.composerPrefill?.target === "chat" ? s.composerPrefill : null));
  const [prefilled, setPrefilled] = useState<number | undefined>(undefined);
  if (prefill && prefill.nonce !== prefilled) {
    setPrefilled(prefill.nonce);
    setDraft(prefill.text);
  }
  useEffect(() => {
    if (!prefilled) return;
    inputRef.current?.focus();
    useWorkspace.setState({ composerPrefill: null }); // used once
  }, [prefilled]);

  const repo = repos.find((r) => r.id === repoId);
  const fileName = ctx?.filePath?.slice(ctx.filePath.lastIndexOf("/") + 1);

  // Follow a streaming reply as it grows, unless the user has scrolled up to read.
  const stick = useRef(true);
  useEffect(() => {
    stick.current = true;
    if (threadRef.current) threadRef.current.scrollTop = threadRef.current.scrollHeight;
  }, [messages.length, pending]);
  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    const obs = new MutationObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    obs.observe(el, { childList: true, subtree: true, characterData: true });
    return () => obs.disconnect();
  }, []);

  const send = (text: string) => {
    if (!text.trim() || pending) return;
    setDraft("");
    void sendChat(text);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-3">
        <span className="text-caption font-medium tracking-[.06em] text-dim uppercase">Context</span>
        <div className="flex flex-wrap gap-1.5">
          {repo && (
            <span className="inline-flex h-6.5 items-center gap-1.5 rounded-sm border border-border bg-bg pr-2 pl-2 font-mono text-callout">
              <FolderGit2 size={12} className="text-muted" aria-hidden />
              {repo.name}
            </span>
          )}
          {ctx?.filePath && fileName && (
            <span className="inline-flex h-6.5 items-center gap-1.5 rounded-sm border border-border bg-bg pr-1.5 pl-2 font-mono text-callout">
              <FileIcon name={fileName} size={12} />
              {fileName}
              <button type="button" aria-label={`Remove ${fileName} from context`} onClick={() => hideChip("file")} className="flex text-dim hover:text-text">
                <X size={12} aria-hidden />
              </button>
            </span>
          )}
          {ctx?.findingTitle && ctx.findingSeverity && (
            <span className="inline-flex h-6.5 max-w-full items-center gap-1.5 rounded-sm border border-border bg-bg pr-1.5 pl-2 text-callout">
              <span className={cn("size-1.5 shrink-0 rounded-full", severityMeta[ctx.findingSeverity].dot)} aria-hidden />
              <span className="truncate">{ctx.findingTitle}</span>
              <button type="button" aria-label="Remove finding from context" onClick={() => hideChip("finding")} className="flex shrink-0 text-dim hover:text-text">
                <X size={12} aria-hidden />
              </button>
            </span>
          )}
          <button
            type="button"
            aria-label="Add the current file and finding to context"
            onClick={showChips}
            className="inline-flex size-6.5 items-center justify-center rounded-sm border border-dashed border-border text-dim hover:border-border-strong hover:text-text"
          >
            <Plus size={12} aria-hidden />
          </button>
        </div>
      </div>

      <div
        ref={threadRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="relative flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-4 py-4.5" aria-label="Conversation">
        {messages.length === 0 && !pending ? (
          <EmptyState
            icon={MessageSquare}
            title={`Ask about ${repo?.name ?? "this repository"}`}
            description={
              LIVE
                ? "Ask about the open file, the repository or a selected finding. Answers use only what is in context and the latest scan's findings. CodeVision never edits files — fixes go through review and your approval."
                : "CodeVision's analysis engine answers from your code and findings. It never edits files — fixes go through review and your approval."
            }
          />
        ) : (
          messages.map((m) =>
            m.role === "user" ? (
              <UserMessage key={m.id} m={m} name={user?.name ?? "You"} />
            ) : (
              <AssistantMessage key={m.id} m={m} animate={!seen.has(m.id)} />
            ),
          )
        )}
        {pending && (
          <div className="flex items-center gap-2 text-callout text-muted" role="status">
            <span className="flex size-5.5 items-center justify-center rounded-full bg-ai/14 text-ai">
              <Sparkles size={12} className="animate-pulse" aria-hidden />
            </span>
            Reading your code…
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap gap-1.5 px-4 pb-3">
        {(LIVE ? (ctx?.findingId ? findingSuggestions : []) : suggestions).map((s) => (
          <button
            key={s.label}
            type="button"
            disabled={pending}
            onClick={() => send(s.label)}
            className="inline-flex h-7 items-center gap-1.5 rounded-full border border-ai/28 px-2.5 text-callout font-medium transition-colors hover:bg-ai/8 disabled:opacity-50"
          >
            <s.icon size={12} className="text-ai" aria-hidden />
            {s.label}
          </button>
        ))}
      </div>

      <div className="flex shrink-0 flex-col gap-2 px-4 pb-3.5">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send(draft);
          }}
          className="flex flex-col gap-2.5 rounded-field border border-border-strong bg-bg py-2.5 pr-2.5 pl-3 transition-[border-color,box-shadow] focus-within:border-focus focus-within:ring-3 focus-within:ring-focus/12"
        >
          <textarea
            ref={inputRef}
            value={draft}
            rows={2}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send(draft);
              }
            }}
            placeholder={`Ask about ${fileName ?? repo?.name ?? "this repository"}…`}
            aria-label="Message CodeVision"
            className="max-h-32 min-h-10 resize-none bg-transparent text-body leading-snug text-text outline-none placeholder:text-dim"
          />
          <div className="flex items-center gap-2">
            <span className="ml-auto flex items-center gap-1 text-caption text-dim">
              <Kbd>Enter</Kbd>
              to send
            </span>
            <button
              type="submit"
              aria-label="Send"
              disabled={!draft.trim() || pending}
              className="flex size-7 items-center justify-center rounded-sm bg-accent text-on-accent transition-colors hover:bg-accent-strong disabled:opacity-40"
            >
              <ArrowUp size={15} aria-hidden />
            </button>
          </div>
        </form>
        <p className="flex items-center justify-center gap-1.5 text-caption text-dim">
          <Lock size={11} aria-hidden />
          reads your code · never edits without approval
        </p>
      </div>
    </div>
  );
}
