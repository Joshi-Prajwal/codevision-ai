"use client";

import { useEffect, useId, useRef, type CSSProperties, type ReactNode } from "react";
import { X, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { IconButton } from "./Button";
import { Kbd } from "./Kbd";

// Native <dialog> gives focus trapping, Esc-to-close, top-layer and inert background for free.
// Focus returns to whatever opened the dialog (the trigger) when it closes.
function useDialog(open: boolean) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      d.inert = false;
      d.removeAttribute("aria-hidden");
      d.showModal();
      d.querySelector<HTMLElement>("[data-autofocus]")?.focus(); // a dialog's own first stop (its primary action), when it names one
    }
    if (!open) {
      // It fades out (globals.css .sheet), but from this moment nothing in it can be found, read or pressed, also when the
      // browser closed it itself (Esc), which returns focus on its own.
      d.inert = true;
      d.setAttribute("aria-hidden", "true");
      if (d.open) {
        d.close();
        opener.current?.focus();
      }
    }
  }, [open]);
  // Native <dialog> lets Tab leave the page (to the browser UI) after the last control;
  // wrap instead so focus stays in the dialog.
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented) return;
      const stops = Array.from(d.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex]")).filter(
        (el) =>
          el.tabIndex >= 0 &&
          !el.matches(":disabled") &&
          el.getClientRects().length > 0 &&
          !(el instanceof HTMLInputElement && el.type === "radio" && !el.checked),
      );
      if (!stops.length) return;
      const [first, last] = [stops[0], stops[stops.length - 1]];
      const edge = e.shiftKey ? first : last;
      if (document.activeElement === edge || !d.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    d.addEventListener("keydown", onKeyDown);
    return () => d.removeEventListener("keydown", onKeyDown);
  }, []);
  return ref;
}

/** A closing dialog is inert and hidden at once, while it fades out. Esc closes it in the browser itself, which fires
 * `cancel` just before it closes and `close` a task later: both mark it, so there is no moment in between. Not a nested
 * dialog's events, which React passes up. */
const hide = (e: React.SyntheticEvent<HTMLDialogElement>) => {
  if (e.target !== e.currentTarget) return false;
  e.currentTarget.inert = true;
  e.currentTarget.setAttribute("aria-hidden", "true");
  return true;
};
const closed = (onClose: () => void) => (e: React.SyntheticEvent<HTMLDialogElement>) => void (hide(e) && onClose());

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
}

/**
 * Centered modal on a solid floating surface over a plain dim (no blur). The body sits in one padded content area and
 * scrolls when tall (`bleed` runs it edge to edge for editors and lists with their own rows); `footer` gets its own
 * divided bar. Full-width sheet on mobile.
 */
export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  width = 480,
  className,
  icon: Icon,
  headerSlot,
  bleed = false,
}: DialogProps & {
  width?: number;
  /** Small icon before the title. */
  icon?: LucideIcon;
  /** Extra header content (e.g. a search field) before the close button. */
  headerSlot?: ReactNode;
  /** The body runs edge to edge (an editor, a list with its own rows) instead of sitting in the padded content area. */
  bleed?: boolean;
}) {
  const ref = useDialog(open);
  const titleId = useId();
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={hide}
      onClose={closed(onClose)}
      onClick={(e) => e.target === ref.current && onClose()}
      style={{ "--modal-w": `${width}px` } as CSSProperties}
      className={cn(
        "glass-overlay m-auto max-h-[calc(100dvh-32px)] w-[min(var(--modal-w),calc(100vw-32px))] max-w-none rounded-xl p-0 text-text sheet",
        "max-sm:mb-0 max-sm:max-h-[92dvh] max-sm:w-full max-sm:rounded-b-none",
        className,
      )}
    >
      <div className="flex max-h-[inherit] flex-col">
        <header className="flex shrink-0 items-start gap-3 px-6 pt-5 pb-1">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="flex items-center gap-2.5 text-title-2 leading-6 font-semibold">
              {Icon && <Icon size={17} className="text-muted" aria-hidden />}
              {title}
            </h2>
            {description && <p className="mt-1 text-body text-muted">{description}</p>}
          </div>
          {headerSlot}
          {!headerSlot && <Kbd className="mt-1.5 max-sm:hidden">Esc</Kbd>}
          <IconButton icon={X} label="Close" size="sm" tooltipSide="left" onClick={onClose} />
        </header>
        {children ? <div className={cn("min-h-0 flex-1 overflow-auto", !bleed && "px-6 pt-3 pb-5")}>{children}</div> : <div className="pb-3" />}
        {footer && (
          <footer className="flex shrink-0 flex-wrap items-center gap-2.5 border-t border-glass-border px-6 py-3.5">{footer}</footer>
        )}
      </div>
    </dialog>
  );
}

/** Side sheet for secondary detail. Solid surface (docked-style, not glass). */
export function Drawer({ open, onClose, title, description, children, footer, width = 380, className }: DialogProps & { width?: number }) {
  const ref = useDialog(open);
  const titleId = useId();
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={hide}
      onClose={closed(onClose)}
      onClick={(e) => e.target === ref.current && onClose()}
      style={{ "--drawer-w": `${width}px` } as CSSProperties}
      className={cn(
        "fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-dvh w-[min(var(--drawer-w),100vw)] max-w-none p-0",
        "sheet drawer border-l border-border bg-surface text-text shadow-lg",
        className,
      )}
    >
      <div className="flex h-full flex-col">
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
          <div className="flex-1">
            <h2 id={titleId} className="text-body font-semibold">
              {title}
            </h2>
            {description && <p className="text-callout text-muted">{description}</p>}
          </div>
          <IconButton icon={X} label="Close" size="sm" tooltipSide="left" onClick={onClose} />
        </div>
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-border p-3">{footer}</div>}
      </div>
    </dialog>
  );
}
