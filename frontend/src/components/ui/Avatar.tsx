"use client";

import { useState } from "react";
import { cn } from "@/lib/cn";

const sizes = { sm: "size-7 text-caption", md: "size-8 text-callout", lg: "size-10 text-body" };

/** Profile picture from the sign-in provider when there is one, else initials. */
export function Avatar({ name, src, size = "sm", className }: { name: string; src?: string; size?: keyof typeof sizes; className?: string }) {
  const [failed, setFailed] = useState(false);
  const box = cn("inline-flex shrink-0 items-center justify-center rounded-full border border-border bg-hover font-semibold text-muted", sizes[size], className);
  if (src && !failed) {
    // A plain <img>: provider avatars are tiny and remote, next/image would need per-host config.
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt={name} referrerPolicy="no-referrer" onError={() => setFailed(true)} className={cn(box, "object-cover")} />;
  }
  const initials = name
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return (
    <span role="img" aria-label={name} className={box}>
      {initials}
    </span>
  );
}
