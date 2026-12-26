"use client";

import { useState } from "react";
import { ArrowLeft, ArrowRight, Eye, ListTree, Lock, Settings2, Braces, Bug, Check, ChevronLeft, ChevronRight, Clock, Columns2, Command, Download, FileCode2, FileSearch, GitCompareArrows, GitPullRequest, Keyboard, LayoutTemplate, Lightbulb, MessageSquare, PanelBottom, PanelLeft, PanelRight, Pencil, Plus, RotateCcw, Save, ScanSearch, Search, Shield, SquareFunction, SquareTerminal, GitBranch, TextSelect, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { Button, IconButton, Modal } from "@/components/ui";
import { Keys } from "@/components/shell/ShortcutsModal";
import { usePlatform } from "@/components/shell/shortcuts";
import { cn } from "@/lib/cn";
import type { KeyBinding } from "@/lib/settings/registry";
import { RESERVED_NOTES, SHORTCUTS, SHORTCUT_SECTIONS, WHEN_LABEL, bindingLabel, bindingsOf, chordOf, clashes, defaultBinding, isUserBound, reservedReason, type Shortcut } from "@/lib/shortcuts";
import { useSettings } from "@/store/settings";
import { useSave } from "./useSave";

// Settings → Keyboard shortcuts: every command with its shortcut and where it works. Change one by pressing the new
// keys (clashes and browser-reserved keys are shown before saving), remove or reset it, or reset them all. Saved to the
// account (`keyboard.bindings`), so the palette, the menus and the shortcuts list show them everywhere. Grouped in sections
// (Recommended, Navigation, Editor, Assistant, Panels, Review), each command with an icon and its keys as key caps.

const COMMAND_ICON: Record<string, LucideIcon> = {
  palette: Command, "go-file": FileCode2, "search-files": FileSearch, save: Save, shortcuts: Keyboard, "assistant-focus": MessageSquare,
  "go-finding": Bug, "go-symbol": Braces, "go-repo-symbol": SquareFunction, "go-security": Shield, "go-history": Clock, "next-tab": ChevronRight, "prev-tab": ChevronLeft, "go-back": ArrowLeft, "go-forward": ArrowRight,
  "close-tab": X, "show-opened": ListTree, "close-all": X, "close-saved": X, "reopen-closed": RotateCcw, "toggle-preview": Eye, "lock-group": Lock, "configure-editors": Settings2, "split-editor": Columns2, "focus-group-1": Columns2, "focus-group-2": Columns2, "focus-group-3": Columns2, "move-to-next-group": ChevronRight, "compare-with": GitCompareArrows, "quick-fix": Lightbulb,
  "assistant-new": Plus, "assistant-history": Clock, "ask-ai": TextSelect,
  "toggle-sidebar": PanelLeft, "toggle-bottom": PanelBottom, "toggle-ai": PanelRight, "customize-layout": LayoutTemplate, "focus-terminal": SquareTerminal, "source-control": GitBranch, "pull-requests": GitPullRequest,
  "next-finding": ChevronRight, "prev-finding": ChevronLeft, "approve-fix": Check, "run-scan": ScanSearch, "export-pdf": Download,
};

export function KeyboardShortcutsEditor() {
  const platform = usePlatform();
  const user = useSettings((s) => s["keyboard.bindings"]);
  const save = useSave();
  const [query, setQuery] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [editing, setEditing] = useState<Shortcut | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const q = query.trim().toLowerCase();
  const matching = SHORTCUTS.map((s) => ({ s, bindings: bindingsOf(s.id, user), mine: isUserBound(s.id, user) }))
    .filter((r) => !changedOnly || r.mine)
    .filter(({ s, bindings }) => !q || [s.label, WHEN_LABEL[s.when], ...bindings, ...bindings.map((b) => bindingLabel(b, platform))].some((t) => t.toLowerCase().includes(q)));
  // Each command sits in one section, in the section's own order; one the sections don't list lands in "Other".
  const listed = new Set(SHORTCUT_SECTIONS.flatMap((x) => x.ids));
  const sections = [...SHORTCUT_SECTIONS, { id: "other", label: "Other", ids: SHORTCUTS.filter((s) => !listed.has(s.id)).map((s) => s.id) }]
    .map((sec) => ({ ...sec, rows: sec.ids.map((id) => matching.find((r) => r.s.id === id)).filter((r): r is (typeof matching)[number] => !!r) }))
    .filter((sec) => sec.rows.length);
  const count = sections.reduce((n, sec) => n + sec.rows.length, 0);

  const store = (next: KeyBinding[], what: string) => save({ "keyboard.bindings": next }, what);
  const without = (id: string) => user.filter((b) => b.command !== id);
  const bind = (s: Shortcut, keys: string) => store(keys === defaultBinding(s) && !s.also ? without(s.id) : [...without(s.id), { command: s.id, keys }], `Shortcut for ${s.label}`);

  return (
    <>
      <header className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-title-2 font-semibold tracking-[-0.01em]">Keyboard shortcuts</h2>
          <Button size="sm" variant="ghost" icon={RotateCcw} disabled={!user.length} onClick={() => setConfirmReset(true)}>
            Reset all
          </Button>
        </div>
        <p className="text-body text-muted">Every command, its shortcut and where it works. Changes are saved to your account and apply at once.</p>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">Search shortcuts</span>
          <Search size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-dim" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by command or keys"
            aria-describedby="shortcut-count"
            className="h-9 w-full rounded-field border border-border bg-bg pr-3 pl-9 text-body text-text outline-none transition-colors placeholder:text-dim hover:border-border-strong focus-visible:border-focus"
          />
        </label>
        <button
          type="button"
          aria-pressed={changedOnly}
          onClick={() => setChangedOnly((c) => !c)}
          className={cn(
            "h-9 shrink-0 rounded-md border px-3 text-callout font-medium transition-colors",
            changedOnly ? "border-accent bg-accent/12 text-text" : "border-border text-muted hover:bg-hover hover:text-text",
          )}
        >
          Changed ({user.length})
        </button>
      </div>
      <p id="shortcut-count" aria-live="polite" className="-mt-3 text-callout text-dim">
        {count === 1 ? "1 command" : `${count} commands`}
      </p>

      {count ? (
        <div className="flex flex-col gap-6">
          {sections.map((sec) => (
            <section key={sec.id} aria-labelledby={`shortcut-section-${sec.id}`} data-section={sec.id} className="flex flex-col gap-1.5">
              <h3 id={`shortcut-section-${sec.id}`} className="px-1 text-caption font-semibold tracking-wide text-dim uppercase">
                {sec.label}
              </h3>
              <ul className="divide-y divide-border rounded-md border border-border bg-surface">
                {sec.rows.map(({ s, bindings, mine }) => {
                  const clashing = bindings.flatMap((b) => clashes(s.id, b, user));
                  const Icon = COMMAND_ICON[s.id] ?? Command;
                  return (
                    <li key={s.id} data-command={s.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-2.5">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <span className="mt-px flex size-7 shrink-0 items-center justify-center rounded-sm bg-hover text-muted" aria-hidden>
                          <Icon size={14} />
                        </span>
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="text-body font-medium">
                            {s.label}
                            {mine && <span className="ml-2 rounded-xs bg-hover px-1.5 py-px text-caption font-medium text-text">Changed</span>}
                          </span>
                          <span className="text-callout text-muted">{WHEN_LABEL[s.when]}</span>
                          {s.note && <span className="text-caption text-dim">{s.note}</span>}
                          {clashing.length > 0 && (
                            <span className="flex items-center gap-1.5 text-callout text-warning">
                              <TriangleAlert size={12} aria-hidden />
                              Same keys as {[...new Set(clashing.map((c) => c.label))].join(", ")}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {bindings.length ? bindings.map((b) => <Keys key={b} binding={b} platform={platform} />) : <Keys binding="" platform={platform} />}
                        <IconButton icon={Pencil} size="sm" label={`Change the shortcut for ${s.label}`} onClick={() => setEditing(s)} />
                        <IconButton icon={X} size="sm" label={`Remove the shortcut for ${s.label}`} className={cn(!bindings.length && "invisible")} disabled={!bindings.length} onClick={() => store([...without(s.id), { command: s.id, keys: "" }], `Shortcut for ${s.label}`)} />
                        <IconButton icon={RotateCcw} size="sm" label={`Reset the shortcut for ${s.label}`} className={cn(!mine && "invisible")} disabled={!mine} onClick={() => store(without(s.id), `Shortcut for ${s.label}`)} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      ) : (
        <p className="rounded-md border border-dashed border-border px-5 py-8 text-center text-body text-muted">No commands match your search.</p>
      )}

      <section aria-labelledby="reserved-title" className="flex flex-col gap-2 rounded-md border border-border bg-bg p-4.5">
        <h3 id="reserved-title" className="flex items-center gap-2 text-body font-medium">
          <Keyboard size={15} className="text-muted" aria-hidden />
          Keys the browser keeps
        </h3>
        <p className="text-callout text-muted">A web page never receives these, so CodeVision can&apos;t use them:</p>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-callout text-muted">
          {RESERVED_NOTES.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </section>

      {editing && <RecordShortcut shortcut={editing} user={user} onClose={() => setEditing(null)} onSave={(keys) => (bind(editing, keys), setEditing(null))} />}

      <Modal
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        title="Reset all keyboard shortcuts?"
        description={`${user.length === 1 ? "Your 1 change goes" : `Your ${user.length} changes go`} back to the defaults, on every device.`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmReset(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={RotateCcw}
              data-autofocus
              onClick={() => {
                save({ "keyboard.bindings": null }, "Keyboard shortcuts");
                setConfirmReset(false);
              }}
            >
              Reset all
            </Button>
          </>
        }
      />
    </>
  );
}

/** Press the new keys: shown as they are pressed, with any clash and browser-reserved keys, before saving. */
function RecordShortcut({ shortcut: s, user, onClose, onSave }: { shortcut: Shortcut; user: readonly KeyBinding[]; onClose: () => void; onSave: (keys: string) => void }) {
  const platform = usePlatform();
  const [keys, setKeys] = useState("");
  const reserved = keys ? reservedReason(keys) : null;
  const clash = keys ? clashes(s.id, keys, user) : [];
  const ok = !!keys && !reserved;

  return (
    <Modal
      open
      onClose={onClose}
      title={`Change the shortcut for ${s.label}`}
      description="Press the keys together, then Enter to save. Esc cancels."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ok} onClick={() => onSave(keys)}>
            {clash.length ? "Save anyway" : "Save"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div
          tabIndex={0}
          data-autofocus
          role="textbox"
          aria-readonly="true"
          aria-label={`New shortcut for ${s.label}`}
          aria-describedby="record-status"
          onKeyDown={(e) => {
            if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) return; // focus moves on
            if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) return; // the dialog closes
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
              if (ok) onSave(keys);
              return;
            }
            const chord = chordOf(e.nativeEvent);
            if (chord) setKeys(chord);
          }}
          className="flex min-h-14 items-center justify-center rounded-field border border-border-strong bg-bg px-4 py-3 outline-none focus-visible:border-focus focus-visible:ring-1 focus-visible:ring-focus"
        >
          {keys ? <Keys binding={keys} platform={platform} /> : <span className="text-body text-dim">Press the keys…</span>}
        </div>
        <div id="record-status" aria-live="polite" className="flex flex-col gap-1.5 text-callout">
          {reserved && <p className="text-error">{reserved}</p>}
          {!reserved && clash.length > 0 && (
            <p className="text-warning">
              {bindingLabel(keys, platform)} is already used by {clash.map((c) => `${c.label} (${WHEN_LABEL[c.when].toLowerCase()})`).join(", ")}. Saving gives it to {s.label}; change the other one too to keep both.
            </p>
          )}
          {!keys && <p className="text-muted">Now: {bindingsOf(s.id, user).map((b) => bindingLabel(b, platform)).join(", ") || "no shortcut"}. Two-key sequences such as G then S can&apos;t be recorded here; a combination can replace them.</p>}
        </div>
      </div>
    </Modal>
  );
}
