"use client";

import { useEffect, useId, useState } from "react";
import { RotateCw } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import { cn } from "@/lib/cn";
import type { Engine, PrivacyMode, Repo, SandboxState } from "@/lib/types";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { ModeChoice } from "./ModeChoice";

/** The two choices a scan offers. Code Review always runs; Security is the expensive add-on. */
export type EngineSet = "review" | "review+security";
export const enginesOf = (choice: EngineSet): Engine[] => (choice === "review" ? ["review"] : ["review", "security"]);
export const choiceOf = (engines: readonly Engine[] | undefined): EngineSet => (engines?.includes("security") ? "review+security" : "review");

/** What the server allows (GET /scan-options): Security may be turned off there. Asked again whenever `open` turns on: the local
 * model may have started or stopped since. */
export function useScanOptions(open = true) {
  const [options, setOptions] = useState<api.ScanOptionsInfo | null>(null);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void api.getScanOptions(true).then(
      (o) => live && setOptions({ ...o, recheck: () => setAsked((n) => n + 1) }),
      () => live && setOptions({ securityEngine: true, securityNote: api.SECURITY_NOTE }),
    );
    return () => {
      live = false;
    };
  }, [open, asked]);
  return options;
}

/** What the Security choice adds, true for where scans run on this server (null: not known yet). */
const securitySub = (sandbox: SandboxState | null) =>
  sandbox === "available"
    ? "Adds the security engine: a sandboxed agent that tries to prove issues"
    : sandbox
      ? "Adds a security review that only reads the code. Nothing is run or proven, so check what it suggests"
      : "Adds the security engine: a closer look for vulnerabilities";

const CHOICES: { value: EngineSet; title: string; sub?: string }[] = [
  { value: "review", title: "Code Review only", sub: "Bugs, structure and security smells, plus the deterministic rules" },
  { value: "review+security", title: "Code Review + Security" },
];

/** Security can't run in Local or Hybrid unless the local model can serve it: the choice is then Code Review only, and says why. */
export const securityBlocked = (options: api.ScanOptionsInfo | null, mode: PrivacyMode | null | undefined) =>
  options?.securityEngine === false || ((mode === "local" || mode === "hybrid") && !options?.modes?.localSecurity);

export function EngineChoice({ value, onChange, options, mode }: { value: EngineSet; onChange: (v: EngineSet) => void; options: api.ScanOptionsInfo | null; mode?: PrivacyMode | null }) {
  const name = useId();
  const sandbox = useApp((s) => s.sandbox);
  const securityOff = securityBlocked(options, mode);
  const why = options?.securityEngine === false ? "Turned off on this server" : (options?.modes?.localSecurityNote ?? `Off in ${mode === "hybrid" ? "Hybrid" : "Local"} mode: the local model can't serve the security engine`);
  return (
    <div className="flex flex-col gap-2.5">
      <div role="radiogroup" aria-label="Engines" className="grid gap-2.5 sm:grid-cols-2">
        {CHOICES.map((c) => {
          const disabled = c.value === "review+security" && securityOff;
          const id = `${name}-${c.value}`;
          return (
            <label
              key={c.value}
              htmlFor={id}
              className={cn(
                "flex items-start gap-3 rounded-field border bg-bg/45 px-3.5 py-3 transition-colors focus-within:border-focus",
                value === c.value ? "border-accent" : "border-border hover:border-border-strong",
                disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
              )}
            >
              <input id={id} type="radio" name={name} className="mt-0.5 accent-[var(--color-accent)]" checked={value === c.value} disabled={disabled} onChange={() => onChange(c.value)} aria-describedby={`${id}-d`} />
              <span className="flex min-w-0 flex-col gap-1.25">
                <span className="text-body leading-none font-medium">{c.title}</span>
                <span id={`${id}-d`} className="text-callout leading-tight text-dim">
                  {disabled ? why : (c.sub ?? securitySub(sandbox))}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      {/* The note is about the security engine's large requests: the built-in analysis makes small ones. */}
      {value === "review+security" && !securityOff && (sandbox === null || sandbox === "available") && <p className="text-callout leading-snug text-dim">{options?.securityNote ?? api.SECURITY_NOTE}</p>}
    </div>
  );
}

/** Re-scan with an explicit engine choice, preselected from the last scan. */
export function RescanDialog({
  open,
  onClose,
  repo,
  full,
  lastEngines,
  onStart,
}: {
  open: boolean;
  onClose: () => void;
  repo: Repo;
  full: boolean;
  lastEngines: readonly Engine[] | undefined;
  onStart: (engines: Engine[], mode: { mode: PrivacyMode; cloudFallback: boolean }) => Promise<void>;
}) {
  const repoName = repo.fullName;
  const options = useScanOptions(open);
  const [choice, setChoice] = useState<EngineSet>(() => choiceOf(lastEngines));
  // An older private repository has no mode chosen yet: no silent default, it is asked here.
  const [mode, setMode] = useState<PrivacyMode | null>(repo.isPrivate && repo.modeConfirmed === false ? null : (repo.privacyMode ?? "cloud"));
  const [fallback, setFallback] = useState(Boolean(repo.cloudFallback));
  const [busy, setBusy] = useState(false);
  const effective: EngineSet = securityBlocked(options, mode) ? "review" : choice;
  const start = async () => {
    if (!mode) return;
    setBusy(true);
    try {
      await onStart(enginesOf(effective), { mode, cloudFallback: mode === "hybrid" && fallback });
      onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={RotateCw}
      title={full ? `Full scan of ${repoName}` : `Re-scan ${repoName}`}
      description={full ? "The code review covers every file again." : "The code review covers only the files changed since the last scan."}
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!mode} onClick={() => void start()}>
            Start scan
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <EngineChoice value={effective} onChange={setChoice} options={options} mode={mode} />
        <section aria-labelledby="rescan-mode" className="flex flex-col gap-2.5">
          <h3 id="rescan-mode" className="text-caption font-medium tracking-[.06em] text-dim uppercase">
            Privacy mode
          </h3>
          <ModeChoice value={mode} fallback={fallback} required={repo.isPrivate} options={options} onChange={(m, f) => (setMode(m), setFallback(f))} />
        </section>
      </div>
    </Modal>
  );
}
