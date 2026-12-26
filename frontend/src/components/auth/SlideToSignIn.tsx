"use client";

// "Slide to sign in": a pill track with a round thumb. Dragging the thumb past 85 % of the track starts the sign-in, exactly
// once; letting go earlier springs it back. It never needs a drag (WCAG 2.5.7): it is a plain button, so a click or tap on the
// track or the thumb, or Enter or Space, completes it, and so does Right Arrow. Screen readers hear "Sign in with GitHub".
// With reduced motion the thumb jumps instead of sliding and the label does not shimmer (globals.css).

import { useEffect, useRef, useState, type Ref } from "react";
import { ChevronRight } from "lucide-react";
import { useLoop } from "@/lib/loops";
import { cn } from "@/lib/cn";

const THRESHOLD = 0.85;
const MOVED = 4; // px before a press counts as a drag rather than a click

export function SlideToSignIn({
  name,
  busy,
  disabled,
  onComplete,
  ref,
}: {
  /** The provider's name: "GitHub" or "Google". */
  name: string;
  /** The sign-in it started is under way: the thumb stays at the end and the label says so. */
  busy: boolean;
  disabled?: boolean;
  onComplete: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  const track = useRef<HTMLButtonElement | null>(null);
  const label = useRef<HTMLSpanElement>(null);
  useLoop(label);
  const [max, setMax] = useState(0); // how far the thumb can travel, in px
  const [drag, setDrag] = useState<number | null>(null); // the thumb's offset while dragged
  const press = useRef<{ x: number; id: number; moved: boolean } | null>(null);
  const swallowClick = useRef(false);
  const fired = useRef(false); // one sign-in per completion: a second click, key or drag does nothing until it is over

  useEffect(() => {
    if (!busy) fired.current = false; // an error or Esc brought it back: it may be completed again
  }, [busy]);

  useEffect(() => {
    const el = track.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const thumb = el.querySelector<HTMLElement>("[data-thumb]");
      setMax(Math.max(0, el.clientWidth - (thumb?.offsetWidth ?? 0) - 8));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const complete = () => {
    if (fired.current || busy || disabled) return;
    fired.current = true;
    setDrag(null);
    onComplete();
  };

  const offset = busy ? max : (drag ?? 0);
  return (
    <button
      ref={(el) => {
        track.current = el;
        if (typeof ref === "function") ref(el);
        else if (ref) ref.current = el;
      }}
      type="button"
      aria-label={`Sign in with ${name}`}
      aria-busy={busy || undefined}
      aria-disabled={disabled || undefined}
      data-testid="slide-to-sign-in"
      className={cn(
        "relative flex h-13 w-full touch-none items-center overflow-hidden rounded-full border border-border-strong bg-bg p-1 text-left select-none",
        disabled && !busy && "cursor-default opacity-60",
      )}
      onClick={() => {
        if (swallowClick.current) {
          swallowClick.current = false; // the release of a drag, not a click
          return;
        }
        complete();
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          complete();
        }
      }}
      onPointerDown={(e) => {
        if (busy || disabled || e.button !== 0) return;
        press.current = { x: e.clientX, id: e.pointerId, moved: false };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const p = press.current;
        if (!p || p.id !== e.pointerId) return;
        const dx = e.clientX - p.x;
        if (!p.moved && Math.abs(dx) < MOVED) return;
        p.moved = true;
        setDrag(Math.max(0, Math.min(max, dx)));
      }}
      onPointerUp={(e) => {
        const p = press.current;
        press.current = null;
        if (!p || p.id !== e.pointerId || !p.moved) return; // a plain press: the click completes it
        swallowClick.current = true;
        if (Math.max(0, Math.min(max, e.clientX - p.x)) >= max * THRESHOLD) complete();
        else setDrag(null); // springs back
      }}
      onPointerCancel={() => {
        press.current = null;
        setDrag(null);
      }}
    >
      <span
        ref={label}
        aria-hidden
        className={cn("pointer-events-none absolute inset-0 flex items-center justify-center pl-12 text-body font-medium text-text", !busy && "slide-label")}
      >
        {busy ? `Opening ${name}…` : `slide to sign in with ${name}`}
      </span>
      <span
        aria-hidden
        data-thumb
        data-dragging={drag !== null || undefined}
        style={{ transform: `translateX(${offset}px)` }}
        className="slide-thumb relative flex size-11 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent shadow-[var(--sh-md)]"
      >
        <ChevronRight size={20} aria-hidden />
      </span>
    </button>
  );
}
