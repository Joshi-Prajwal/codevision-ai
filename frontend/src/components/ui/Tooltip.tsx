"use client";

import { cloneElement, useEffect, useId, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { Kbd } from "./Kbd";

type Side = "top" | "bottom" | "left" | "right";
const GAP = 8;

interface TooltipProps {
  content: string;
  shortcut?: string;
  side?: Side;
  /** The child already carries the same text as its accessible name. */
  decorative?: boolean;
  children: ReactElement<{ "aria-describedby"?: string }>;
}

function position(rect: DOMRect, side: Side): CSSProperties {
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  switch (side) {
    case "top":
      return { left: cx, top: rect.top - GAP, transform: "translate(-50%, -100%)" };
    case "bottom":
      return { left: cx, top: rect.bottom + GAP, transform: "translateX(-50%)" };
    case "left":
      return { left: rect.left - GAP, top: cy, transform: "translate(-100%, -50%)" };
    case "right":
      return { left: rect.right + GAP, top: cy, transform: "translateY(-50%)" };
  }
}

/**
 * Tooltip on hover (after a short delay) and keyboard focus. Rendered in a
 * fixed-position portal so panels with overflow never clip it or grow scrollbars.
 */
export function Tooltip({ content, shortcut, side = "top", decorative, children }: TooltipProps) {
  const id = useId();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [style, setStyle] = useState<CSSProperties | null>(null);

  const show = (delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (rect) setStyle(position(rect, side));
    }, delay);
  };
  const hide = () => {
    clearTimeout(timer.current);
    setStyle(null);
  };

  useEffect(() => {
    if (!style) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && hide();
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", hide, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", hide, true);
    };
  }, [style]);
  useEffect(() => () => clearTimeout(timer.current), []);

  return (
    <span
      ref={anchorRef}
      className="inline-flex"
      onPointerEnter={() => show(400)}
      onPointerLeave={hide}
      onPointerDown={hide}
      onFocus={(e) => e.target.matches(":focus-visible") && show(0)}
      onBlur={hide}
    >
      {decorative ? children : cloneElement(children, { "aria-describedby": id })}
      {style &&
        createPortal(
          <span
            id={id}
            role={decorative ? undefined : "tooltip"}
            aria-hidden={decorative || undefined}
            style={style}
            className="pointer-events-none fixed z-(--z-tooltip) flex animate-fade items-center gap-2 whitespace-nowrap glass-popover rounded-sm border border-border px-2 py-1 text-callout text-text"
          >
            {content}
            {shortcut && <Kbd>{shortcut}</Kbd>}
          </span>,
          document.body,
        )}
    </span>
  );
}
