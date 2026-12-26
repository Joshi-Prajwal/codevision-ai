"use client";

import { create } from "zustand";

// Findings picked for the assistant's one-shot fix (the editor's lightbulb: "Add to the one-shot fix"), per repository.
// "Fix these" in the Assistant panel asks for exactly these as one change set; it still waits for the approvals.

interface OneShotState {
  picks: Record<string, string[]>;
  add: (repoId: string, findingId: string) => number;
  remove: (repoId: string, findingId: string) => void;
  clear: (repoId: string) => void;
}

export const useOneShot = create<OneShotState>()((set, get) => ({
  picks: {},
  add: (repoId, findingId) => {
    const now = get().picks[repoId] ?? [];
    const next = now.includes(findingId) ? now : [...now, findingId];
    set((s) => ({ picks: { ...s.picks, [repoId]: next } }));
    return next.length;
  },
  remove: (repoId, findingId) => set((s) => ({ picks: { ...s.picks, [repoId]: (s.picks[repoId] ?? []).filter((id) => id !== findingId) } })),
  clear: (repoId) => set((s) => ({ picks: { ...s.picks, [repoId]: [] } })),
}));
