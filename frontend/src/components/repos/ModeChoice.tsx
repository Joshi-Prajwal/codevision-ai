"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { Cloud, HardDrive, Info, Layers3, Lock } from "lucide-react";
import { Button, Checkbox, Modal, toast } from "@/components/ui";
import { cn } from "@/lib/cn";
import type { PrivacyMode, Repo } from "@/lib/types";
import type * as api from "@/services/api";

/** Where a repository's code may go, in plain words. No provider is ever named (rule 2). */
export const MODE_NOTES: Record<PrivacyMode, string> = {
  cloud: "Masked code excerpts go to CodeVision's cloud analysis service. Services approved for public code only never see a private repository.",
  hybrid: "Reading, explanations and the assistant's answers run on the local model. The verifier and fix proposals go to a cloud service as masked excerpts, capped per scan. If the local model stops, the scan waits: nothing moves to the cloud by itself.",
  local: "Code stays with CodeVision: only the local model and the deterministic rules run. The security engine needs a local model with a large context.",
};

export const NOT_RESPONDING = "Local model not responding. Check that it is running.";

const MODES: { value: PrivacyMode; title: string; icon: typeof Cloud }[] = [
  { value: "cloud", title: "Cloud", icon: Cloud },
  { value: "hybrid", title: "Hybrid", icon: Layers3 },
  { value: "local", title: "Local", icon: HardDrive },
];

/** How a mode stands here, in calm words: Hybrid and Local need a local model server, and without one they can't be chosen. */
function availability(mode: PrivacyMode, options: api.ScanOptionsInfo | null): { text: string; disabled: boolean } {
  const m = options?.modes;
  if (!m) return { text: "Checking…", disabled: false };
  if (mode === "cloud") return { text: m.cloud ? "Available" : "Not set up on this server", disabled: false };
  if (!m.localConfigured) return { text: "Needs a local model", disabled: true };
  if (!m.local) return { text: "Not responding", disabled: true };
  return { text: "Connected", disabled: false };
}

/** Where to read how a local model server is connected (an in-app page: names only, never a value). */
export const LOCAL_MODEL_DOCS = "/docs/local-model";

/**
 * Cloud / Hybrid / Local. `value` null means nothing is chosen yet: a private repository has no silent default, so the
 * dialog asks (`required`). Arrow keys move between the options (native radio group).
 */
export function ModeChoice({
  value,
  fallback,
  onChange,
  options,
  required,
  label = "Privacy mode",
}: {
  value: PrivacyMode | null;
  fallback: boolean;
  onChange: (mode: PrivacyMode, fallback: boolean) => void;
  options: api.ScanOptionsInfo | null;
  required?: boolean;
  label?: string;
}) {
  const name = useId();
  return (
    <div className="flex flex-col gap-2.5" data-tour="mode-switcher">
      {required && value === null && (
        <p className="flex items-start gap-1.5 text-callout leading-snug text-warning">
          <Lock size={13} className="mt-px shrink-0" aria-hidden />
          Private repository: choose where its code may go. There is no default.
        </p>
      )}
      <div role="radiogroup" aria-label={label} aria-required={required || undefined} className="grid gap-2.5 sm:grid-cols-3">
        {MODES.map((m) => {
          const id = `${name}-${m.value}`;
          const a = availability(m.value, options);
          return (
            <label
              key={m.value}
              htmlFor={id}
              className={cn(
                "flex items-start gap-3 rounded-field border bg-bg/45 px-3.5 py-3 transition-colors focus-within:border-focus",
                a.disabled ? "cursor-default border-border" : "cursor-pointer",
                !a.disabled && (value === m.value ? "border-accent" : "border-border hover:border-border-strong"),
              )}
            >
              <input
                id={id}
                type="radio"
                name={name}
                className="mt-0.5 accent-[var(--color-accent)]"
                checked={value === m.value}
                disabled={a.disabled}
                onChange={() => onChange(m.value, fallback)}
                aria-describedby={`${id}-d`}
              />
              <span className="flex min-w-0 flex-col gap-1.25">
                <span className={cn("flex items-center gap-1.5 text-body leading-none font-medium", a.disabled && "text-muted")}>
                  <m.icon size={14} className="text-muted" aria-hidden />
                  {m.title}
                </span>
                <span id={`${id}-d`} className="text-callout leading-tight text-muted">
                  {a.text}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      {options?.modes && !options.modes.localConfigured && (
        <p className="flex items-center gap-1.5 text-callout text-muted">
          <Info size={13} className="shrink-0" aria-hidden />
          Hybrid and Local need a local model server next to CodeVision.
          <Link href={LOCAL_MODEL_DOCS} className="text-link underline-offset-2 hover:underline">
            How to connect one
          </Link>
        </p>
      )}
      {options?.modes?.localConfigured && !options.modes.local && (
        <p role="status" className="flex flex-wrap items-center gap-x-1.5 text-callout text-muted">
          <Info size={13} className="shrink-0" aria-hidden />
          {NOT_RESPONDING}
          {options.recheck && (
            <button type="button" onClick={options.recheck} className="rounded-xs text-link underline-offset-2 hover:underline">
              Check again
            </button>
          )}
        </p>
      )}
      {value && <p className="text-callout leading-snug text-muted">{MODE_NOTES[value]}</p>}
      {value === "hybrid" && (
        <Checkbox checked={fallback} onChange={(on) => onChange("hybrid", on)}>
          Allow cloud steps for private code <span className="text-dim">(masked, size-capped excerpts, only to a service approved for private code)</span>
        </Checkbox>
      )}
    </div>
  );
}

/** Repository settings: its privacy mode, saved on Save; every model call for it follows the new mode from then on. */
export function RepoModeSettings({ repo, options, onSave }: { repo: Repo; options: api.ScanOptionsInfo | null; onSave: (mode: PrivacyMode, fallback: boolean) => Promise<void> }) {
  const unset = repo.isPrivate && repo.modeConfirmed === false;
  const [mode, setMode] = useState<PrivacyMode | null>(unset ? null : (repo.privacyMode ?? "cloud"));
  const [fallback, setFallback] = useState(Boolean(repo.cloudFallback));
  const [busy, setBusy] = useState(false);
  const changed = mode !== null && (unset || mode !== (repo.privacyMode ?? "cloud") || (mode === "hybrid" && fallback !== Boolean(repo.cloudFallback)));
  return (
    <section aria-labelledby="repo-mode-title" className="flex flex-col gap-3 rounded-md border border-border bg-surface px-5 py-4.5 print:hidden">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="repo-mode-title" className="text-body font-semibold">
          Privacy mode
        </h2>
        <Button
          size="sm"
          variant="primary"
          disabled={!changed}
          loading={busy}
          onClick={async () => {
            if (!mode) return;
            setBusy(true);
            try {
              await onSave(mode, mode === "hybrid" && fallback);
              toast("Privacy mode saved", { tone: "success", description: "Explanations, fixes, chat and the next scan follow it." });
            } catch (e) {
              toast("Couldn't save the privacy mode", { tone: "error", description: e instanceof Error ? e.message : undefined });
            } finally {
              setBusy(false);
            }
          }}
        >
          Save mode
        </Button>
      </div>
      <ModeChoice label={`Privacy mode for ${repo.fullName}`} value={mode} fallback={fallback} required={repo.isPrivate} options={options} onChange={(m, f) => (setMode(m), setFallback(f))} />
    </section>
  );
}

/** Asked once for a private repository added before modes existed: where may its code go? */
export function ModePrompt({ repo, options, onSave }: { repo: Repo; options: api.ScanOptionsInfo | null; onSave: (mode: PrivacyMode, fallback: boolean) => Promise<void> }) {
  const [open, setOpen] = useState(true);
  const [mode, setMode] = useState<PrivacyMode | null>(null);
  const [fallback, setFallback] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      icon={Lock}
      title={`Choose a privacy mode for ${repo.fullName}`}
      description="This private repository was added before privacy modes existed. Choose where its code may go; it can't be scanned again until you do."
      width={640}
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)}>
            Later
          </Button>
          <Button
            variant="primary"
            disabled={!mode}
            loading={busy}
            onClick={async () => {
              if (!mode) return;
              setBusy(true);
              try {
                await onSave(mode, mode === "hybrid" && fallback);
                setOpen(false);
              } finally {
                setBusy(false);
              }
            }}
          >
            Save mode
          </Button>
        </>
      }
    >
      <div>
        <ModeChoice value={mode} fallback={fallback} required options={options} onChange={(m, f) => (setMode(m), setFallback(f))} />
      </div>
    </Modal>
  );
}
