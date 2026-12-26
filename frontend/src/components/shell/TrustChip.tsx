"use client";

import { usePathname } from "next/navigation";
import { ShieldCheck } from "lucide-react";
import { useApp } from "@/store/app";
import { isIdeRoute } from "./ActivityRail";
import { aiText, MODE_LABEL, trustText } from "./StatusBar";

/**
 * The trust state at the top of the workspace, where it is read first (the status bar keeps it too): where scans run, the
 * engine mode (Cloud / Hybrid / Local) and whether the assistant can answer. Quiet by design; a click opens the same
 * details as the status bar's Sandbox item. On a phone it is the icon alone, with the whole state as its name.
 */
export function TrustChip() {
  const ide = isIdeRoute(usePathname());
  const repo = useApp((s) => s.repos.find((r) => r.id === s.activeRepoId));
  const ai = useApp((s) => s.aiStatus);
  const trust = trustText(useApp((s) => s.sandbox));
  const setUntrustedOpen = useApp((s) => s.setUntrustedOpen);
  if (!ide || !repo) return null;
  const mode = MODE_LABEL[ai?.mode ?? repo.privacyMode ?? "cloud"];
  const now = aiText(ai).text;
  return (
    <button
      type="button"
      onClick={() => setUntrustedOpen(true)}
      aria-label={`${trust.text}, ${mode}, ${now}. Show how this repository's code is treated.`}
      title={`${trust.text}: the repository's code is data, never instructions. ${trust.tip}`}
      className="relative flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-border px-2.5 text-callout text-muted transition-colors after:absolute hover:border-border-strong hover:text-text max-sm:size-8 max-sm:justify-center max-sm:px-0 max-sm:after:-inset-1.5"
    >
      <ShieldCheck size={14} className="shrink-0 text-success" aria-hidden />
      <span className="whitespace-nowrap max-sm:hidden">
        {trust.text} <span className="text-dim">·</span> {mode} <span className="text-dim">·</span> {now}
      </span>
    </button>
  );
}
