"use client";

// The assistant's History: this repository's conversations, grouped Today / Yesterday / Earlier in the viewer's own time,
// with search, rename and delete (asked first). Opening one restores it. Stored by the server per user.

import { useEffect, useId, useRef, useState } from "react";
import { MessageSquare, Pencil, Search, Trash2 } from "lucide-react";
import { Button, ErrorState, Modal, Skeleton } from "@/components/ui";
import { cn } from "@/lib/cn";
import { clockTime } from "@/lib/format";
import * as api from "@/services/api";
import type { AssistantHistoryItem } from "@/lib/types";

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** "Today", "Yesterday" or "Earlier", in the viewer's time zone. */
export function historyGroup(iso: string | null, now = new Date()): "Today" | "Yesterday" | "Earlier" {
  if (!iso) return "Earlier";
  const at = new Date(iso);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return dayKey(at) === dayKey(now) ? "Today" : dayKey(at) === dayKey(yesterday) ? "Yesterday" : "Earlier";
}

const when = (iso: string | null) => {
  if (!iso) return "";
  const g = historyGroup(iso);
  return g === "Earlier" ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : clockTime(iso);
};

export function History({ repoId, currentId, onOpen, onRenamed }: { repoId: string; currentId: string | null; onOpen: (id: string) => void; onRenamed?: (item: AssistantHistoryItem) => void }) {
  const ids = useId();
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<AssistantHistoryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [deleting, setDeleting] = useState<AssistantHistoryItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Search as you type, a moment after the last key.
  useEffect(() => {
    const t = setTimeout(() => setQuery(q), 250);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    let live = true;
    api.listAssistantSessions(repoId, query).then(
      (list) => live && (setItems(list), setError(null)),
      (e) => live && setError(e instanceof Error ? e.message : "History couldn't be loaded."),
    );
    return () => {
      live = false;
    };
  }, [repoId, query, attempt]);
  useEffect(() => searchRef.current?.focus(), []);

  const rename = async (item: AssistantHistoryItem) => {
    setBusy(true);
    try {
      const out = await api.renameAssistantSession(item.id, name);
      setItems((list) => list?.map((x) => (x.id === out.id ? out : x)) ?? null);
      onRenamed?.(out);
      setMessage(`Renamed to “${out.title}”.`);
      setRenaming(null);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "It couldn't be renamed.");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await api.deleteAssistantSession(deleting.id);
      setItems((list) => list?.filter((x) => x.id !== deleting.id) ?? null);
      setMessage(`Deleted “${deleting.title}”.`);
      setDeleting(null);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "It couldn't be deleted.");
      setDeleting(null);
    } finally {
      setBusy(false);
    }
  };

  const groups = (["Today", "Yesterday", "Earlier"] as const).map((g) => ({ g, rows: (items ?? []).filter((i) => historyGroup(i.updatedAt) === g) })).filter((x) => x.rows.length);

  return (
    <section aria-label="Conversation history" className="flex min-h-0 flex-1 flex-col">
      <div className="px-4 pt-3 pb-2">
        <label htmlFor={`${ids}-q`} className="sr-only">
          Search conversations
        </label>
        <span className="flex h-8 items-center gap-2 rounded-field border border-border bg-bg px-2.5 focus-within:border-focus">
          <Search size={13} className="text-dim" aria-hidden />
          <input ref={searchRef} id={`${ids}-q`} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search conversations" className="min-w-0 flex-1 bg-transparent text-body text-text outline-none placeholder:text-dim" />
        </span>
      </div>
      <p role="status" className={cn("px-4 pb-1 text-callout text-muted", !message && "sr-only")}>
        {message ?? ""}
      </p>
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-3">
        {error ? (
          <ErrorState title="History couldn't be loaded" description={error} onRetry={() => setAttempt((n) => n + 1)} reportable={false} />
        ) : items === null ? (
          <div role="status" aria-busy="true" aria-label="Loading history" className="flex flex-col gap-2 px-2">
            <Skeleton className="h-9" />
            <Skeleton className="h-9" />
          </div>
        ) : groups.length === 0 ? (
          <p className="px-2 py-6 text-center text-callout text-muted">{query ? "No conversation matches." : "No conversations about this repository yet."}</p>
        ) : (
          groups.map(({ g, rows }) => (
            <div key={g} role="group" aria-label={g} className="flex flex-col">
              <h4 className="px-2 pt-3 pb-1 text-caption font-semibold tracking-wide text-dim uppercase">{g}</h4>
              <ul className="flex flex-col">
                {rows.map((item) => (
                  <li key={item.id} className={cn("group flex items-center gap-1 rounded-md pr-1", item.id === currentId ? "bg-accent/10" : "hover:bg-hover")}>
                    {renaming === item.id ? (
                      <form
                        className="flex min-w-0 flex-1 items-center gap-1.5 px-1 py-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void rename(item);
                        }}
                      >
                        <label htmlFor={`${ids}-rename`} className="sr-only">
                          New name for {item.title}
                        </label>
                        <input
                          id={`${ids}-rename`}
                          autoFocus
                          value={name}
                          maxLength={120}
                          onChange={(e) => setName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.stopPropagation();
                              setRenaming(null);
                            }
                          }}
                          className="h-7 min-w-0 flex-1 rounded-sm border border-focus bg-bg px-2 text-body text-text outline-none"
                        />
                        <Button type="submit" size="sm" loading={busy}>
                          Save
                        </Button>
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          aria-current={item.id === currentId || undefined}
                          onClick={() => onOpen(item.id)}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left"
                        >
                          <MessageSquare size={13} className="shrink-0 text-dim" aria-hidden />
                          <span className="min-w-0 flex-1 truncate text-body">{item.title}</span>
                          <span className="shrink-0 text-caption text-dim">{when(item.updatedAt)}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={`Rename ${item.title}`}
                          onClick={() => {
                            setRenaming(item.id);
                            setName(item.named ? item.title : "");
                          }}
                          className="relative flex size-6 shrink-0 items-center justify-center rounded-sm text-muted after:absolute after:-inset-1 hover:bg-hover hover:text-text"
                        >
                          <Pencil size={12} aria-hidden />
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete ${item.title}`}
                          onClick={() => setDeleting(item)}
                          className="relative flex size-6 shrink-0 items-center justify-center rounded-sm text-muted after:absolute after:-inset-1 hover:bg-hover hover:text-error"
                        >
                          <Trash2 size={12} aria-hidden />
                        </button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </div>
      <Modal
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Delete this conversation?"
        description={deleting ? `“${deleting.title}” and everything in it are deleted. This can't be undone.` : ""}
        icon={Trash2}
        width={420}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)} className="ml-auto">
              Cancel
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void remove()} data-autofocus>
              Delete
            </Button>
          </>
        }
      >
        <p className="text-callout text-muted">A conversation that opened a pull request is kept, so the pull request can still be undone from it.</p>
      </Modal>
    </section>
  );
}
