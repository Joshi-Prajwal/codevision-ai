"use client";

import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { cn } from "@/lib/cn";

/** Native checkbox (keyboard + form semantics) with a token-styled box. */
export function Checkbox({
  checked,
  onChange,
  children,
  className,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <label className={cn("flex cursor-pointer items-center gap-2.5 text-body text-muted", disabled && "cursor-not-allowed opacity-60", className)}>
      <span className="relative inline-flex size-4 shrink-0">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="peer size-4 cursor-pointer appearance-none rounded-xs border-[1.5px] border-border-stronger transition-colors checked:border-accent checked:bg-accent"
        />
        <Check
          size={12}
          strokeWidth={3}
          aria-hidden
          className="pointer-events-none absolute top-0.5 left-0.5 scale-60 text-on-accent opacity-0 transition-[opacity,transform] duration-160 ease-spring peer-checked:scale-100 peer-checked:opacity-100"
        />
      </span>
      <span>{children}</span>
    </label>
  );
}
