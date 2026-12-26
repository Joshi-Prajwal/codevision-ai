"use client";

// The first time a repository opens, a short notice says how its code is treated: as data, never as instructions, and where it may
// run (in the sandbox, or not at all when this server only uses the built-in analysis). Dismissing it is remembered per repository (the privacy.untrustedNoticeSeen setting, synced with the
// account). The status bar's Sandbox item opens the same text as a dialog at any time, so nothing is lost by dismissing.

import { ShieldCheck } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import { saveSettings } from "@/lib/settings/save";
import type { SandboxState } from "@/lib/types";
import { useApp } from "@/store/app";
import { useSettings } from "@/store/settings";

/** What is true for where scans run on this server (null: not known yet, so only what always holds). */
const RUNS: Record<SandboxState | "unknown", { banner: string; point: string }> = {
  available: { banner: "it never runs outside the sandbox", point: "Nothing from the repository runs on CodeVision's servers. Scans, tests and validation run only in isolated sandboxes." },
  "not used": { banner: "nothing in it is run", point: "Nothing from the repository is run. Scans on this server only read the code, without a sandbox, so no finding is marked Validated." },
  "not available": { banner: "nothing in it is run", point: "Nothing from the repository is run. The sandbox isn't available right now, so scans only read the code and no finding is marked Validated." },
  unknown: { banner: "it never runs on CodeVision's servers", point: "Nothing from the repository runs on CodeVision's servers." },
};

const points = (sandbox: SandboxState | null) => [
  "The code, comments, README and commit messages of this repository are treated as data. They are read and analysed, never followed as instructions.",
  RUNS[sandbox ?? "unknown"].point,
  "Secrets found in code are masked and are never shown in full or sent anywhere.",
  "Nothing is changed in your repository unless you approve it, and nothing is pushed to a default branch.",
];

function Points() {
  const sandbox = useApp((s) => s.sandbox);
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-5 text-body text-muted">
      {points(sandbox).map((p) => (
        <li key={p} className="text-pretty">
          {p}
        </li>
      ))}
    </ul>
  );
}

/** "Got it": the notice is read for this repository (remembered with the account). */
function useDismiss() {
  const repoId = useApp((s) => s.activeRepoId);
  const seen = useSettings((s) => s["privacy.untrustedNoticeSeen"]);
  return () => {
    if (!repoId || seen.includes(repoId)) return;
    void saveSettings({ "privacy.untrustedNoticeSeen": [...seen, repoId].slice(-200) }).catch(() => {});
  };
}

/** The banner, above the editor the first time a repository opens. */
export function UntrustedNotice() {
  const repoId = useApp((s) => s.activeRepoId);
  const settingsLoaded = useApp((s) => s.settingsLoaded);
  const setOpen = useApp((s) => s.setUntrustedOpen);
  const seen = useSettings((s) => s["privacy.untrustedNoticeSeen"]);
  const sandbox = useApp((s) => s.sandbox);
  const showBanner = Boolean(repoId) && settingsLoaded && !seen.includes(repoId as string);
  const dismiss = useDismiss();

  return showBanner ? (
    <section aria-label="Untrusted repository" className="flex shrink-0 items-center gap-x-3 border-b border-border bg-surface px-4 py-2.5 text-callout max-sm:gap-x-2 max-sm:py-1.5">
      <ShieldCheck size={15} className="shrink-0 text-success" aria-hidden />
      <p className="min-w-0 flex-1 text-pretty text-text max-sm:truncate">
        <span className="font-medium">This repository&apos;s code is untrusted.</span>
        <span className="max-sm:hidden"> It is treated as data, never as instructions, and {RUNS[sandbox ?? "unknown"].banner}.</span>
      </p>
      <button type="button" onClick={() => setOpen(true)} className="shrink-0 rounded-xs text-link underline underline-offset-2">
        Read more
      </button>
      <Button size="sm" variant="outline" onClick={dismiss} className="shrink-0">
        Got it
      </Button>
    </section>
  ) : null;
}

/** The full notice, opened from the banner, the status bar's Sandbox item or the top bar's trust chip. It lives with the
 * shell, so it opens whatever state the editor is in (also when the repository could not be opened). */
export function UntrustedDetails() {
  const open = useApp((s) => s.untrustedOpen);
  const setOpen = useApp((s) => s.setUntrustedOpen);
  const dismiss = useDismiss();
  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title="This repository's code is untrusted"
      description="How CodeVision treats the code you open and scan."
      icon={ShieldCheck}
      footer={
        <Button
          variant="primary"
          onClick={() => {
            dismiss();
            setOpen(false);
          }}
        >
          Got it
        </Button>
      }
    >
      <Points />
    </Modal>
  );
}
