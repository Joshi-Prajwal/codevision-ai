"use client";

// Blame in the editor: whether the gutter shows it, and each file's blame at the scanned commit (or why GitHub couldn't
// give it). Loaded when the gutter is turned on for a file; the server caches it per commit.

import { create } from "zustand";
import * as api from "@/services/api";
import type { BlameResult } from "@/lib/types";

type Entry = { blame: BlameResult } | { error: unknown } | { loading: true };

interface BlameState {
  on: boolean;
  byFile: Record<string, Entry>;
  toggle: () => void;
  load: (repoId: string, path: string) => Promise<void>;
}

export const blameKey = (repoId: string, path: string) => `${repoId}:${path}`;

export const useBlame = create<BlameState>()((set, get) => ({
  on: false,
  byFile: {},
  toggle: () => set((s) => ({ on: !s.on })),
  load: async (repoId, path) => {
    const key = blameKey(repoId, path);
    const known = get().byFile[key];
    if (known && !("error" in known)) return;
    set((s) => ({ byFile: { ...s.byFile, [key]: { loading: true } } }));
    try {
      const blame = await api.getBlame(repoId, path);
      set((s) => ({ byFile: { ...s.byFile, [key]: { blame } } }));
    } catch (error) {
      set((s) => ({ byFile: { ...s.byFile, [key]: { error } } }));
    }
  },
}));
