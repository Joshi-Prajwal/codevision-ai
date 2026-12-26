"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { Kbd } from "./Kbd";
import { Tooltip } from "./Tooltip";

export type DropdownItem =
  /** `toggle`: an on/off item (a check mark in the leading column) instead of a choice among several (a dot). */
  | { type?: "item"; label: string; icon?: LucideIcon; hint?: string; danger?: boolean; checked?: boolean; toggle?: boolean; disabled?: boolean; note?: string; onSelect: () => void }
  | { type: "separator" }
  | { type: "label"; label: string };

interface DropdownProps {
  /** Accessible name for the trigger button. */
  label: string;
  trigger: ReactNode;
  items: DropdownItem[];
  header?: ReactNode;
  align?: "start" | "end";
  triggerClassName?: string;
  /** The wrapper (for example min-w-0, so the trigger can shrink in a crowded bar). */
  className?: string;
  menuClassName?: string;
  /** Open above the trigger (a control at the bottom of a panel). */
  side?: "bottom" | "top";
  /** Opens the menu whenever it changes (a keyboard shortcut elsewhere asks for it). */
  openSignal?: number;
  /** A tooltip on the trigger (an icon-only trigger, which has no visible name). */
  tooltip?: string;
}

const MENU_SURFACE = "z-(--z-dropdown) min-w-52 animate-menu glass-popover rounded-field border border-border p-1";

/** A menu's rows and its keyboard: arrows, Home and End, Esc, Tab, and typing the start of an item's name. */
function MenuRows({ items, menuRef, close, dismiss }: { items: DropdownItem[]; menuRef: RefObject<HTMLDivElement | null>; close: () => void; dismiss: () => void }) {
  const typed = useRef({ text: "", at: 0 });
  const menuItems = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []);
  const gutter = items.some((i) => (i.type ?? "item") === "item" && "toggle" in i && i.toggle);

  // On the rows' own wrapper, so a field in the menu's header keeps its keys.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const list = menuItems();
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      list[(i + 1) % list.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      list[(i - 1 + list.length) % list.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      list[e.key === "Home" ? 0 : list.length - 1]?.focus();
    } else if (e.key === "Tab") {
      dismiss();
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key !== " " || typed.current.text)) {
      const now = Date.now();
      const text = (now - typed.current.at < 600 ? typed.current.text : "") + e.key.toLowerCase();
      typed.current = { text, at: now };
      const from = text.length === 1 ? i + 1 : Math.max(i, 0); // a first letter moves on; more letters narrow the same item
      const order = [...list.slice(from), ...list.slice(0, from)];
      if (e.key !== " " || order.some((el) => el.textContent?.toLowerCase().startsWith(text))) e.preventDefault();
      order.find((el) => el.textContent?.toLowerCase().startsWith(text))?.focus();
    }
  };

  return (
    <div role="none" onKeyDown={onKeyDown}>
      {items.map((item, i) => {
        if (item.type === "separator") return <div key={i} role="separator" className="my-1 h-px bg-border" />;
        if (item.type === "label")
          return (
            <div key={i} className="px-2 pt-2 pb-1 text-caption font-semibold tracking-wide text-dim uppercase">
              {item.label}
            </div>
          );
        const Icon = item.icon;
        return (
          <button
            key={i}
            type="button"
            role={item.toggle ? "menuitemcheckbox" : item.checked === undefined ? "menuitem" : "menuitemradio"}
            aria-checked={item.checked}
            aria-disabled={item.disabled || undefined}
            tabIndex={-1}
            onClick={() => {
              if (item.disabled) return; // stays focusable (and read out with its note), does nothing
              item.onSelect();
              close();
            }}
            className={cn(
              "flex min-h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-body outline-none",
              "hover:bg-hover focus-visible:bg-hover focus:bg-hover",
              item.disabled ? "cursor-default text-muted" : item.danger ? "text-error" : "text-text",
            )}
          >
            {gutter && <Check size={14} className={cn("shrink-0", !(item.toggle && item.checked) && "invisible")} aria-hidden />}
            {Icon && <Icon size={14} className={item.danger ? "" : "text-muted"} aria-hidden />}
            <span className="flex min-w-0 flex-1 flex-col py-1">
              <span className="truncate">{item.label}</span>
              {item.note && <span className="text-caption text-muted">{item.note}</span>}
            </span>
            {item.checked && !item.toggle && <span className="size-1.5 rounded-full bg-accent" aria-hidden />}
            {item.hint && <Kbd>{item.hint}</Kbd>}
          </button>
        );
      })}
    </div>
  );
}

/** A menu at a point (a right-click, the Menu key). In a portal, so no panel clips it. `onClose(true)`: Esc or an item, so focus goes back. */
export function ContextMenu({ label, items, x, y, onClose }: { label: string; items: DropdownItem[]; x: number; y: number; onClose: (refocus: boolean) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const margin = 8;
    menu.style.left = `${Math.max(margin, Math.min(x, window.innerWidth - margin - menu.offsetWidth))}px`;
    menu.style.top = `${Math.max(margin, Math.min(y, window.innerHeight - margin - menu.offsetHeight))}px`;
    menu.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
  }, [x, y]);
  useEffect(() => {
    const away = (e: Event) => !ref.current?.contains(e.target as Node) && onClose(false);
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [onClose]);
  return createPortal(
    <div ref={ref} role="menu" aria-label={label} tabIndex={0} className={cn("fixed max-h-[calc(100dvh-16px)] overflow-y-auto", MENU_SURFACE)}>
      <MenuRows items={items} menuRef={ref} close={() => onClose(true)} dismiss={() => onClose(false)} />
    </div>,
    document.body,
  );
}

/** Menu button with arrow-key navigation, Esc and outside-click to close. */
export function Dropdown({ label, trigger, items, header, align = "start", side = "bottom", openSignal, tooltip, triggerClassName, menuClassName, className }: DropdownProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const [signal, setSignal] = useState(openSignal);
  if (openSignal !== signal) {
    setSignal(openSignal);
    if (openSignal) setOpen(true);
  }

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  // A menu taller than the room it has inside the panel (or window) it opens in scrolls there, instead of being cut off at the edge:
  // the mode picker is taller than the empty assistant panel above its input. One wider than the room beside its trigger (a phone's
  // top bar, the trigger mid-bar) is moved back inside the window. Both follow the menu while it is open: it grows when the shortcut
  // hints arrive, and the trigger moves when the bar around it reflows, so they are looked at every frame (writing only on a change).
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const button = triggerRef.current;
    if (!open || !menu || !button) return;
    let frame = 0;
    let applied = "";
    const place = () => {
      let edge = side === "top" ? 0 : window.innerHeight;
      for (let p = rootRef.current?.parentElement; p; p = p.parentElement) {
        if (getComputedStyle(p).overflowY === "visible") continue;
        const r = p.getBoundingClientRect();
        edge = side === "top" ? Math.max(edge, r.top) : Math.min(edge, r.bottom);
      }
      const b = button.getBoundingClientRect();
      const room = (side === "top" ? b.top - edge : edge - b.bottom) - 12;
      const maxHeight = menu.scrollHeight > room ? Math.max(room, 120) : 0;
      const root = rootRef.current!.getBoundingClientRect();
      const left = align === "end" ? root.right - menu.offsetWidth : root.left;
      const margin = 8;
      const shift = Math.round(left < margin ? margin - left : Math.min(0, window.innerWidth - margin - (left + menu.offsetWidth)));
      const key = `${maxHeight}|${shift}`;
      if (key === applied) return;
      applied = key;
      menu.style.maxHeight = maxHeight ? `${maxHeight}px` : "";
      menu.style.overflowY = maxHeight ? "auto" : "";
      if (maxHeight) menu.tabIndex = 0; // a region that scrolls has to be reachable by keyboard (its rows are not tab stops)
      menu.style.translate = shift ? `${shift}px 0` : "";
    };
    const follow = () => {
      place();
      frame = requestAnimationFrame(follow);
    };
    follow();
    // The frame loop alone leaves one painted frame wrong when something else in the page changes the layout later in the same frame's
    // callbacks (the bar around a trigger reflowing just after the menu opened): the trigger has moved, the menu has not been placed
    // again yet, and that frame is painted. A mutation observer runs right after such a change, before the browser lays out and paints,
    // so the menu is placed against the new layout in that same frame. (Placing writes nothing when nothing changed: no loop.)
    const observer = new MutationObserver(place);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [open, side, align]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const button = (
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={cn("inline-flex items-center rounded-md transition-colors hover:bg-hover", open && "bg-hover", triggerClassName)}
      >
        {trigger}
      </button>
  );

  return (
    <div ref={rootRef} className={cn("relative inline-flex", className)}>
      {tooltip ? (
        <Tooltip content={tooltip} side="bottom" decorative>
          {button}
        </Tooltip>
      ) : (
        button
      )}
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          className={cn(
            "absolute",
            MENU_SURFACE,
            side === "top" ? "bottom-full mb-1" : "top-full mt-1",
            align === "end" ? "right-0 origin-top-right" : "left-0 origin-top-left",
            menuClassName,
          )}
        >
          {header && <div className="border-b border-border px-2 pt-1.5 pb-2 mb-1">{header}</div>}
          <MenuRows items={items} menuRef={menuRef} close={close} dismiss={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}
