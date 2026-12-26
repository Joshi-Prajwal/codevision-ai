"use client";

// The source control view's state: each repository's working copy (the developer's edits, kept on the server until they are
// approved into a pull request), as the service last reported it. Editor saves, stage / unstage, discard, the message, taking
// in the assistant's change set and the commit all go through the service and replace the stored copy with its answer.

import { create } from "zustand";
import * as api from "@/services/api";
import type { WorkingCopy, WorkingCopyCommit } from "@/lib/types";

interface SourceControlState {
  byRepo: Record<string, WorkingCopy>;
  errors: Record<string, string | null>;
  load: (repoId: string) => Promise<void>;
  /** Replace the stored copy with what the service answered (an editor save does this). */
  set: (copy: WorkingCopy) => void;
  stage: (repoId: string, staged: boolean, path?: string, hunks?: string[]) => Promise<string | null>;
  discard: (repoId: string, path: string, hunks?: string[]) => Promise<string | null>;
  setMessage: (repoId: string, message: string) => Promise<void>;
  importChangeSet: (repoId: string, changeSetId: string) => Promise<string | null>;
  commit: (repoId: string, message?: string) => Promise<WorkingCopyCommit>;
}

const why = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

export const useSourceControl = create<SourceControlState>()((set, get) => {
  const keep = (copy: WorkingCopy) => set((s) => ({ byRepo: { ...s.byRepo, [copy.repoId]: copy }, errors: { ...s.errors, [copy.repoId]: null } }));
  const run = async (repoId: string, fallback: string, call: () => Promise<WorkingCopy>): Promise<string | null> => {
    try {
      keep(await call());
      return null;
    } catch (e) {
      return why(e, fallback);
    }
  };
  return {
    byRepo: {},
    errors: {},
    load: async (repoId) => {
      try {
        keep(await api.getWorkingCopy(repoId));
      } catch (e) {
        set((s) => ({ errors: { ...s.errors, [repoId]: why(e, "The changes couldn't be read.") } }));
      }
    },
    set: keep,
    stage: (repoId, staged, path, hunks) => run(repoId, "That couldn't be staged.", () => api.stageWorkingCopy(repoId, staged, path, hunks)),
    discard: (repoId, path, hunks) => run(repoId, "The changes couldn't be discarded.", () => api.discardWorkingCopy(repoId, path, hunks)),
    setMessage: async (repoId, message) => {
      await run(repoId, "The message couldn't be saved.", () => api.setWorkingCopyMessage(repoId, message));
    },
    importChangeSet: (repoId, changeSetId) => run(repoId, "The change set couldn't be taken in.", () => api.importChangeSet(repoId, changeSetId)),
    commit: async (repoId, message) => {
      const copy = get().byRepo[repoId];
      const out = await api.commitWorkingCopy(repoId, copy?.id ?? "", message);
      keep(out.workingCopy);
      return out;
    },
  };
});
