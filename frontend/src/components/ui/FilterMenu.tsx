"use client";

import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/cn";
import { Dropdown, type DropdownItem } from "./Dropdown";

/** Compact "Label  Value ▾" filter menu; "All" clears it. */
export function FilterMenu({
  label,
  value,
  items,
  onClear,
  allLabel = "All",
  active = value !== null,
}: {
  label: string;
  value: string | null;
  items: (DropdownItem & { type?: "item" })[];
  onClear: () => void;
  /** Name of the unfiltered state (e.g. "All time"). */
  allLabel?: string;
  /** Highlight as a narrowing filter (defaults to "has a value"). */
  active?: boolean;
}) {
  return (
    <Dropdown
      label={`${label} filter: ${value ?? allLabel}`}
      triggerClassName={cn("h-7 gap-1.5 rounded-full border px-2.25 text-callout", active ? "border-accent/35 bg-accent/10" : "border-border bg-bg")}
      trigger={
        <>
          <span className="text-muted">{label}</span>
          <span className="max-w-28 truncate font-medium text-text">{value ?? allLabel}</span>
          <ChevronDown size={12} className="text-dim" aria-hidden />
        </>
      }
      items={[{ label: allLabel, checked: value === null, onSelect: onClear }, { type: "separator" }, ...items]}
    />
  );
}
