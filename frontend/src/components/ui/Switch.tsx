"use client";

import { cn } from "@/lib/cn";

/** Accessible on/off switch (a real button with role="switch"). */
export function Switch({
  checked,
  onChange,
  label,
  className,
  disabled,
  ...aria
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Accessible name when there is no visible label wired via aria-labelledby. */
  label?: string;
  className?: string;
  disabled?: boolean;
  id?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full transition-colors",
        checked ? "bg-accent" : "bg-border-stronger",
        "disabled:cursor-not-allowed disabled:opacity-60",
        className,
      )}
      {...aria}
    >
      <span
        aria-hidden
        className={cn(
          "absolute top-0.5 left-0.5 size-3.5 rounded-full bg-knob shadow-sm transition-transform duration-160 ease-spring",
          checked && "translate-x-3.5",
        )}
      />
    </button>
  );
}
