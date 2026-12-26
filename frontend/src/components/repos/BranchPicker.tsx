"use client";

// The branch picker of the Add repository dialog: a button that names the branch, and a searchable list in a popover (the
// default branch first, then the others, then CodeVision's fix branches under their own heading). Names are never cut: the
// list wraps them, and the button keeps both ends with an ellipsis in the middle, its full name in its title and label.
// The popover is in the top layer, so the dialog's scrolling never clips it; it follows the menu motion (docs/motion.md).

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Check, ChevronDown, GitBranch, Search } from "lucide-react";
import { cn } from "@/lib/cn";

const FIX_PREFIX = "codevision/fix-";
const TAIL = 8; // characters kept at the end of a long name on the button

type Group = { id: string; title: string; items: string[] };

export function groupBranches(branches: string[], defaultBranch: string, query: string): Group[] {
  const q = query.trim().toLowerCase();
  const shown = [...new Set(branches)].filter((b) => b.toLowerCase().includes(q));
  return [
    { id: "default", title: "Default branch", items: shown.filter((b) => b === defaultBranch) },
    { id: "branches", title: "Branches", items: shown.filter((b) => b !== defaultBranch && !b.startsWith(FIX_PREFIX)) },
    { id: "fix", title: "CodeVision fix branches", items: shown.filter((b) => b !== defaultBranch && b.startsWith(FIX_PREFIX)) },
  ].filter((g) => g.items.length > 0);
}

/** Where the list goes: under the button (above it when there is no room), inside the window, at least as wide as the button. */
function place(trigger: HTMLElement): CSSProperties {
  const r = trigger.getBoundingClientRect();
  const width = Math.min(Math.max(r.width, 288), window.innerWidth - 32);
  const left = Math.min(Math.max(r.left, 16), window.innerWidth - width - 16);
  const below = window.innerHeight - r.bottom - 12;
  const maxHeight = Math.max(below, r.top - 12) - 4;
  return below >= 240 || below >= r.top
    ? { left, top: r.bottom + 4, width, maxHeight: Math.min(maxHeight, 360) }
    : { left, bottom: window.innerHeight - r.top + 4, width, maxHeight: Math.min(maxHeight, 360) };
}

export function BranchPicker({
  branches,
  value,
  defaultBranch,
  onChange,
  label,
  onOpen,
  showDefaultTag,
  className,
}: {
  branches: string[];
  value: string;
  defaultBranch: string;
  onChange: (branch: string) => void;
  /** The accessible name, e.g. "Branch for octo/tiny". */
  label: string;
  /** Called when the list opens (load the full branch list). */
  onOpen?: () => void;
  /** Show a "default" tag on the button when the default branch is chosen (needs ~200px). */
  showDefaultTag?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeName, setActiveName] = useState(value); // the highlighted branch, by name (the list grows when it loads)
  const [style, setStyle] = useState<CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openAtPress = useRef(false); // a press on the button closes the list (light dismiss) before its click arrives
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const groups = useMemo(() => groupBranches(branches, defaultBranch, query), [branches, defaultBranch, query]);
  const flat = groups.flatMap((g) => g.items);
  const active = Math.max(0, flat.indexOf(activeName));
  const setActive = (next: (i: number) => number) => setActiveName(flat[next(active)] ?? "");
  const optionId = (i: number) => `${listId}-o${i}`;

  const show = (seed = "") => {
    onOpen?.();
    setQuery(seed);
    setActiveName(value);
    if (triggerRef.current) setStyle(place(triggerRef.current));
    setOpen(true);
  };
  const hide = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };
  const choose = (b: string) => {
    if (b !== value) onChange(b);
    hide(true);
  };

  // Open: into the top layer, placed by the button, with the search field focused and the current branch active.
  useLayoutEffect(() => {
    const pop = popRef.current;
    const trigger = triggerRef.current;
    if (!pop || !trigger) return;
    if (!open) {
      if (pop.matches(":popover-open")) pop.hidePopover();
      return;
    }
    if (!pop.matches(":popover-open")) pop.showPopover();
    inputRef.current?.focus();
    const reposition = () => setStyle(place(trigger));
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);
  useEffect(() => {
    if (open) document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, open]);

  const onListKey = (e: React.KeyboardEvent) => {
    e.stopPropagation(); // (the dialog's own keys, such as Ctrl+Enter to add, wait until the list is closed)
    const last = flat.length - 1;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (last < 0 ? 0 : e.key === "ArrowDown" ? (i >= last ? 0 : i + 1) : i <= 0 ? last : i - 1));
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      setActive(() => (e.key === "Home" ? 0 : Math.max(0, last)));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (flat[active] !== undefined) choose(flat[active]);
    } else if (e.key === "Escape") {
      e.preventDefault(); // (closes the list only, not the dialog)
      hide(true);
    } else if (e.key === "Tab") {
      hide(false);
    }
  };

  const long = value.length > TAIL * 2 + 4;
  let index = -1;
  return (
    <span className={cn("relative flex min-w-0", className)}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`${label}: ${value}`}
        title={value}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onPointerDown={() => (openAtPress.current = open)}
        onClick={(e) => {
          e.stopPropagation();
          if (open || openAtPress.current) hide(false);
          else show();
          openAtPress.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            show();
          } else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault(); // type to filter: the first key starts the search
            show(e.key);
          }
        }}
        className={cn(
          "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-sm border border-border-strong bg-bg/60 px-2 text-left font-mono text-callout text-text transition-colors hover:bg-hover",
          open && "border-focus",
        )}
      >
        <GitBranch size={13} className="shrink-0 text-muted" aria-hidden />
        <span className="flex min-w-0 flex-1" aria-hidden>
          <span className="truncate">{long ? value.slice(0, -TAIL) : value}</span>
          {long && <span className="shrink-0">{value.slice(-TAIL)}</span>}
        </span>
        {showDefaultTag && value === defaultBranch && <span className="shrink-0 font-sans text-caption text-dim">default</span>}
        <ChevronDown size={12} className="shrink-0 text-muted" aria-hidden />
      </button>
      <div
        ref={popRef}
        popover="auto"
        onToggle={(e) => {
          if ((e as unknown as ToggleEvent).newState === "closed" && open) hide(popRef.current?.contains(document.activeElement) ?? false);
        }}
        onClick={(e) => e.stopPropagation()}
        style={{ position: "fixed", margin: 0, right: "auto", top: style.top ?? "auto", bottom: style.bottom ?? "auto", left: style.left, width: style.width, maxHeight: style.maxHeight }}
        className="animate-menu flex-col overflow-hidden glass-popover rounded-field border border-border p-1 text-text [&:popover-open]:flex"
      >
        <div className="relative shrink-0 p-1">
          <Search size={13} className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted" aria-hidden />
          <input
            ref={inputRef}
            role="combobox"
            aria-label={`Search branches for ${label.replace(/^Branch (for|to) /, "")}`}
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={flat.length ? optionId(active) : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveName("");
            }}
            onKeyDown={onListKey}
            placeholder="Search branches"
            autoComplete="off"
            spellCheck={false}
            className="h-8 w-full rounded-sm border border-border bg-bg pr-2 pl-8 text-body text-text outline-none placeholder:text-dim focus-visible:border-focus"
          />
        </div>
        <div id={listId} role="listbox" aria-label={label} className="flex min-h-0 flex-col gap-1 overflow-y-auto overscroll-contain p-1">
          {groups.map((g) => (
            <div key={g.id} role="group" aria-labelledby={`${listId}-${g.id}`}>
              <div id={`${listId}-${g.id}`} className="px-2 pt-1.5 pb-1 text-caption font-semibold tracking-[.06em] text-muted uppercase">
                {g.title}
              </div>
              {g.items.map((b) => {
                index++;
                const i = index;
                const selected = b === value;
                return (
                  <div
                    key={b}
                    id={optionId(i)}
                    role="option"
                    aria-selected={selected}
                    onPointerDown={(e) => e.preventDefault()} // (the search field keeps focus)
                    onPointerMove={() => setActiveName(b)}
                    onClick={() => choose(b)}
                    className={cn(
                      "flex min-h-8 cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 font-mono text-callout break-all max-sm:min-h-11 max-sm:items-center",
                      i === active && "bg-hover outline-2 -outline-offset-2 outline-focus",
                    )}
                  >
                    {selected ? <Check size={14} className="mt-0.5 shrink-0 text-link max-sm:mt-0" aria-hidden /> : <GitBranch size={14} className="mt-0.5 shrink-0 text-muted max-sm:mt-0" aria-hidden />}
                    <span className="min-w-0 flex-1">{b}</span>{" "}
                    {b === defaultBranch && <span className="shrink-0 font-sans text-caption text-dim">default</span>}
                  </div>
                );
              })}
            </div>
          ))}
          {flat.length === 0 && <p className="px-2 py-1.5 text-callout text-muted">No branch matches “{query.trim()}”.</p>}
        </div>
      </div>
    </span>
  );
}
