"use client";

import { create } from "zustand";
import type { Freshness } from "@/lib/types";

// The freshness bar's latest answer about the repository on screen, shared so the status bar can say "up to date" or "N behind"
// without asking GitHub a second time. The bar (components/workspace/FreshnessBar.tsx) owns the checking and publishes here.

interface SharedFreshness {
  repoId: string | null;
  data: Freshness | null;
  /** Ask GitHub again now (the bar's own check). Null when no bar is mounted. */
  check: (() => void) | null;
  publish: (next: { repoId: string | null; data: Freshness | null; check: (() => void) | null }) => void;
}

export const useSharedFreshness = create<SharedFreshness>((set) => ({
  repoId: null,
  data: null,
  check: null,
  publish: (next) => set(next),
}));
