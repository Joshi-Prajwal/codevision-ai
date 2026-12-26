"use client";

import { useState } from "react";
import { Search, X } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import { cn } from "@/lib/cn";
import { useEditorGroups } from "@/store/editorGroups";
import { splitKey, useWorkspace, type FileKey } from "@/store/workspace";
import { FileIcon } from "./FileIcon";

const nameOf = (key: FileKey) => splitKey(key).path.split("/").pop() ?? key;

function KeyList({ keys, marks }: { keys: FileKey[]; marks: (key: FileKey) => string | null }) {
  return (
    <ul className="flex max-h-56 flex-col gap-0.5 overflow-auto">
      {keys.map((k) => (
        <li key={k} className="flex h-7 items-center gap-2 text-body">
          <FileIcon name={nameOf(k)} />
          <span className="truncate">{nameOf(k)}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-caption text-muted">{splitKey(k).path}</span>
          {marks(k) && <span className="shrink-0 text-caption text-muted">{marks(k)}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Nothing closes until this is answered. Cancel has the focus, and Esc is Cancel. */
export function CloseEditorsDialog() {
  const asked = useEditorGroups((s) => s.pendingClose);
  const answerClose = useEditorGroups((s) => s.answerClose);
  const [busy, setBusy] = useState(false);
  const answer = async (a: "save" | "discard") => {
    setBusy(true);
    await answerClose(a);
    setBusy(false);
  };
  const cancel = () => void answerClose("cancel");
  const unsaved = asked?.unsaved ?? [];
  const pinned = asked?.pinned ?? [];
  const keys = [...new Set([...unsaved, ...pinned])];
  const edits = unsaved.length > 0;
  return (
    <Modal
      open={!!asked}
      onClose={cancel}
      title={edits ? "Save your changes before closing?" : "Close pinned editors too?"}
      description={edits ? (unsaved.length === 1 ? "This editor has unsaved changes." : `These ${unsaved.length} editors have unsaved changes.`) : "Close All closes pinned editors too."}
      footer={
        <>
          {edits ? (
            <>
              <Button variant="primary" loading={busy} onClick={() => void answer("save")}>
                Save All
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void answer("discard")}>
                Don&apos;t Save
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={() => void answer("discard")}>
              Close All
            </Button>
          )}
          <Button variant="ghost" disabled={busy} data-autofocus onClick={cancel}>
            Cancel
          </Button>
        </>
      }
    >
      <KeyList keys={keys} marks={(k) => [unsaved.includes(k) && "unsaved", pinned.includes(k) && "pinned"].filter(Boolean).join(", ") || null} />
    </Modal>
  );
}

function OpenedList() {
  const focused = useEditorGroups((s) => s.focused);
  const count = useEditorGroups((s) => s.groups.length);
  const tabs = useWorkspace(() => useEditorGroups.getState().group(focused).tabs.join("\n"));
  const active = useWorkspace(() => useEditorGroups.getState().group(focused).active);
  const buffers = useWorkspace((s) => s.buffers);
  const { setOpenedList, requestClose } = useEditorGroups.getState();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);

  const q = query.trim().toLowerCase();
  const rows = tabs ? tabs.split("\n").filter((k) => !q || splitKey(k).path.toLowerCase().includes(q)) : [];
  const at = Math.min(cursor, rows.length - 1);
  const idOf = (i: number) => `opened-editor-${i}`;
  const go = (key: FileKey) => {
    useWorkspace.getState().setActiveTab(key);
    setOpenedList(false);
  };
  const move = (i: number) => {
    setCursor(i);
    requestAnimationFrame(() => document.getElementById(idOf(i))?.scrollIntoView({ block: "nearest" }));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" && rows.length) {
      e.preventDefault();
      move((at + 1) % rows.length);
    } else if (e.key === "ArrowUp" && rows.length) {
      e.preventDefault();
      move((at - 1 + rows.length) % rows.length);
    } else if (e.key === "Enter" && rows[at]) {
      e.preventDefault();
      go(rows[at]);
    } else if (e.key === "Delete" && rows[at] && e.currentTarget.selectionStart === query.length) {
      e.preventDefault(); // (with text after the cursor, Delete still edits the filter)
      requestClose([rows[at]], "one");
    }
  };

  return (
    <div className="flex flex-col">
      <div className="mx-6 mt-2 mb-2 flex h-9 items-center gap-2 rounded-field border border-border bg-bg px-3 focus-within:border-focus">
        <Search size={14} className="shrink-0 text-dim" aria-hidden />
        <input
          data-autofocus
          role="combobox"
          aria-expanded
          aria-controls="opened-editors"
          aria-autocomplete="list"
          aria-activedescendant={rows.length ? idOf(at) : undefined}
          aria-label={count > 1 ? `Filter the open editors of group ${focused + 1}` : "Filter the open editors"}
          placeholder="Filter by name or folder"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setCursor(0);
          }}
          onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent text-body text-text outline-none placeholder:text-dim"
        />
      </div>
      <ul id="opened-editors" role="listbox" aria-label="Open editors" className="max-h-[50dvh] overflow-auto px-3 pb-3">
        {rows.map((k, i) => {
          const b = buffers[k];
          const dirty = !!b && b.content !== b.saved;
          const { path } = splitKey(k);
          const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          return (
            // The close button sits beside the option, not in it: an option can hold nothing interactive. Delete is its keyboard way.
            <li key={k} role="none" className={cn("group flex items-center gap-1 rounded-sm pr-1", i === at && "bg-hover")}>
              <div
                id={idOf(i)}
                role="option"
                aria-selected={i === at}
                aria-current={k === active || undefined}
                aria-keyshortcuts="Delete"
                onClick={() => go(k)}
                onPointerMove={() => i !== at && setCursor(i)}
                className="flex h-8 min-w-0 flex-1 cursor-default items-center gap-2 px-2 text-body max-sm:h-11"
              >
                <FileIcon name={nameOf(k)} />
                <span className={cn("truncate", k === active && "font-medium")}>{nameOf(k)}</span>
                {folder && <span className="min-w-0 flex-1 truncate font-mono text-caption text-muted">{folder}</span>}
                {k === active && <span className="ml-auto shrink-0 text-caption text-muted">Active</span>}
                {dirty && <span className="size-1.75 shrink-0 rounded-full bg-text" aria-hidden />}
                {dirty && <span className="sr-only">(unsaved)</span>}
              </div>
              <button
                type="button"
                tabIndex={-1}
                aria-hidden
                title={`Close ${nameOf(k)} (Delete)`}
                onClick={() => requestClose([k], "one")}
                className="relative flex size-5 shrink-0 items-center justify-center rounded-xs text-muted after:absolute after:-inset-1 hover:bg-active hover:text-text max-sm:after:-inset-3"
              >
                <X size={12} aria-hidden />
              </button>
            </li>
          );
        })}
      </ul>
      {!rows.length && <p className="px-6 pb-5 text-body text-muted">{q ? "No open editor matches." : "No editors are open."}</p>}
    </div>
  );
}

/** Every tab of the focused group, also the ones scrolled out of view. */
export function OpenedEditorsDialog() {
  const open = useEditorGroups((s) => s.openedList);
  const setOpenedList = useEditorGroups((s) => s.setOpenedList);
  return (
    <Modal open={open} onClose={() => setOpenedList(false)} title="Opened Editors" bleed width={560}>
      {open && <OpenedList />}
    </Modal>
  );
}
