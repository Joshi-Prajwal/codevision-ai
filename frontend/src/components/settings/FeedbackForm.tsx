"use client";

import { useEffect, useId, useRef, useState } from "react";
import { CircleCheck, ImagePlus, Send, X } from "lucide-react";
import { Button, Checkbox } from "@/components/ui";
import * as api from "@/services/api";
import { cn } from "@/lib/cn";
import { collectDiagnostics, takeFeedbackPrefill, type Diagnostics } from "@/lib/diagnostics";
import { localizeTimes } from "@/lib/format";
import type { FeedbackInfo, FeedbackResult, FeedbackType } from "@/lib/types";

// Settings → Send feedback: a bug report, feature request, account question or general feedback, with optional screenshots
// and diagnostic information. What is attached can be seen before it is sent; success and failure say exactly what happened.

const TYPES: { value: FeedbackType; label: string; hint: string }[] = [
  { value: "bug", label: "Bug report", hint: "Something doesn't work as it should" },
  { value: "feature", label: "Feature request", hint: "Something you'd like CodeVision to do" },
  { value: "account", label: "Account and sign-in", hint: "GitHub, Google, sessions, your data" },
  { value: "general", label: "General feedback", hint: "Anything else" },
];
const ACCEPT = ["image/png", "image/jpeg", "image/webp"];
const field = "w-full resize-y rounded-md border border-border bg-bg px-3 py-2 text-body leading-relaxed text-text outline-none placeholder:text-dim hover:border-border-strong focus-visible:border-focus focus-visible:ring-2 focus-visible:ring-focus";

type Shot = { name: string; data: string; size: number };

const readAsDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("read failed"));
    r.readAsDataURL(file);
  });

export function FeedbackForm({ appVersion }: { appVersion: string }) {
  const ids = useId();
  const [info, setInfo] = useState<FeedbackInfo | null>(null);
  const [type, setType] = useState<FeedbackType>("bug");
  const [description, setDescription] = useState("");
  const [steps, setSteps] = useState("");
  const [shots, setShots] = useState<Shot[]>([]);
  const [shotError, setShotError] = useState<string | null>(null);
  const [withDiagnostics, setWithDiagnostics] = useState(false);
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null);
  const [missing, setMissing] = useState(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [sent, setSent] = useState<FeedbackResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const descRef = useRef<HTMLTextAreaElement>(null);
  const doneRef = useRef<HTMLDivElement>(null);

  // What would be attached (errors since the page opened count too), refreshed whenever it is switched on or shown.
  const attachDiagnostics = (on: boolean) => {
    setWithDiagnostics(on);
    if (on) setDiagnostics(collectDiagnostics(appVersion));
  };

  useEffect(() => {
    let live = true;
    const ready = (i: FeedbackInfo) => {
      if (!live) return;
      setInfo(i);
      // "Report this problem" on an error: what failed, as a bug report with diagnostics.
      const what = takeFeedbackPrefill();
      if (what) {
        setType("bug");
        setDescription(`What failed: ${what}\n\n`);
        setWithDiagnostics(true);
        setDiagnostics(collectDiagnostics(appVersion));
      }
    };
    api.getFeedbackInfo().then(ready, () => ready({ email: null, emailEnabled: false, admin: false, perHour: 5, maxImages: 2, maxImageBytes: 5 * 1024 * 1024 }));
    return () => {
      live = false;
    };
  }, [appVersion]);

  useEffect(() => {
    if (sent) doneRef.current?.focus();
  }, [sent]);

  const maxImages = info?.maxImages ?? 2;
  const maxBytes = info?.maxImageBytes ?? 5 * 1024 * 1024;

  const addFiles = async (files: FileList | null) => {
    setShotError(null);
    if (!files?.length) return;
    const next = [...shots];
    for (const f of Array.from(files)) {
      if (next.length >= maxImages) {
        setShotError(`At most ${maxImages} screenshots.`);
        break;
      }
      if (!ACCEPT.includes(f.type)) {
        setShotError(`${f.name} isn't a PNG, JPEG or WebP image.`);
        continue;
      }
      if (f.size > maxBytes) {
        setShotError(`${f.name} is larger than 5 MB.`);
        continue;
      }
      next.push({ name: f.name, data: await readAsDataUrl(f), size: f.size });
    }
    setShots(next);
    if (fileRef.current) fileRef.current.value = "";
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!description.trim()) {
      setMissing(true);
      descRef.current?.focus();
      return;
    }
    setSending(true);
    setFailed(null);
    try {
      const result = await api.sendFeedback({
        type,
        description,
        ...(type === "bug" && steps.trim() && { steps }),
        ...(withDiagnostics && { diagnostics: collectDiagnostics(appVersion) }),
        attachments: shots.map(({ name, data }) => ({ name, data })),
      });
      setSent(result);
    } catch (err) {
      setFailed(localizeTimes(err instanceof Error ? err.message : "Sending failed."));
    } finally {
      setSending(false);
    }
  };

  const reset = () => {
    setSent(null);
    setDescription("");
    setSteps("");
    setShots([]);
    setWithDiagnostics(false);
    setMissing(false);
  };

  if (sent)
    return (
      <div ref={doneRef} tabIndex={-1} role="status" className="animate-rise flex flex-col gap-3 rounded-md border border-border bg-surface px-5 py-5 outline-none">
        <p className="flex items-center gap-2 text-body font-medium">
          <CircleCheck size={18} className="check-in text-success" aria-hidden />
          Thanks: your {TYPES.find((t) => t.value === type)?.label.toLowerCase()} was sent.
        </p>
        <p className="text-callout text-muted">
          {sent.email === "queued"
            ? `It's stored for the team, and a confirmation email is on its way${info?.email ? ` to ${info.email}` : ""}.`
            : sent.email === "failed"
              ? "It's stored for the team, but the confirmation email couldn't be queued."
              : "It's stored for the team to read. This server doesn't send email, so there is no confirmation email."}
          {sent.sample ? " (Mock mode: nothing left this browser.)" : ""}
        </p>
        <p className="font-mono text-caption text-dim">Reference {sent.id}</p>
        <div>
          <Button size="sm" onClick={reset}>
            Send another
          </Button>
        </div>
      </div>
    );

  const descHelp = `${ids}-desc-help`;
  return (
    <form noValidate onSubmit={submit} aria-labelledby="feedback-title" className="animate-rise flex flex-col divide-y divide-border rounded-md border border-border bg-surface">
      <h3 id="feedback-title" className="sr-only">
        Feedback form
      </h3>
      {info?.admin && !info.emailEnabled && (
        <p className="px-5 py-3 text-callout text-muted">
          <span className="font-medium text-text">Admin note:</span> email isn&apos;t set up on this server (SMTP_HOST and SMTP_FROM are empty), so
          feedback is stored and shown in the admin panel only. No notification or confirmation email is sent.
        </p>
      )}
      <fieldset className="flex flex-col gap-2 px-5 py-4">
        {/* float + full width: a legend otherwise sits on the fieldset's top edge, outside its padding */}
        <legend className="float-left mb-2 w-full text-body font-medium">Feedback type</legend>
        <div className="clear-both grid gap-2 sm:grid-cols-2">
          {TYPES.map((t) => (
            <label
              key={t.value}
              className={cn(
                "flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2.5 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus",
                type === t.value ? "border-accent bg-accent/8" : "border-border hover:border-border-strong",
              )}
            >
              <input type="radio" name="feedback-type" value={t.value} checked={type === t.value} onChange={() => setType(t.value)} className="mt-1 accent-(--accent)" />
              <span className="flex flex-col">
                <span className="text-body font-medium">{t.label}</span>
                <span className="text-callout text-muted">{t.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="flex flex-col gap-2 px-5 py-4">
        <label htmlFor={`${ids}-desc`} className="text-body font-medium">
          Description <span className="text-callout font-normal text-muted">(required)</span>
        </label>
        <div id={descHelp} className="text-callout text-muted">
          Please include:
          <ul className="mt-1 list-disc pl-5">
            <li>Steps to reproduce</li>
            <li>Expected behaviour</li>
            <li>Actual behaviour</li>
            <li>Any error messages</li>
            <li>Anything else that helps</li>
          </ul>
        </div>
        <textarea
          ref={descRef}
          id={`${ids}-desc`}
          value={description}
          onChange={(e) => {
            setDescription(e.target.value);
            if (e.target.value.trim()) setMissing(false);
          }}
          rows={6}
          maxLength={5000}
          required
          aria-required="true"
          aria-invalid={missing || undefined}
          aria-describedby={`${descHelp}${missing ? ` ${ids}-desc-error` : ""}`}
          className={cn(field, missing && "border-error")}
        />
        {missing && (
          <p id={`${ids}-desc-error`} className="text-callout text-error">
            Describe the problem or idea before sending.
          </p>
        )}
      </div>

      {type === "bug" && (
        <div className="flex flex-col gap-2 px-5 py-4">
          <label htmlFor={`${ids}-steps`} className="text-body font-medium">
            Steps to reproduce <span className="text-callout font-normal text-muted">(optional)</span>
          </label>
          <textarea id={`${ids}-steps`} value={steps} onChange={(e) => setSteps(e.target.value)} rows={4} maxLength={5000} placeholder={"1. Open …\n2. Click …\n3. See …"} className={field} />
        </div>
      )}

      <div className="flex flex-col gap-3 px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <span id={`${ids}-shots`} className="text-body font-medium">
              Attach a screenshot <span className="text-callout font-normal text-muted">(optional)</span>
            </span>
            <span id={`${ids}-shots-help`} className="text-callout text-muted">
              PNG, JPEG or WebP, up to 5 MB, at most {maxImages}. The server removes their metadata.
            </span>
          </div>
          <input
            ref={fileRef}
            id={`${ids}-file`}
            type="file"
            accept={ACCEPT.join(",")}
            multiple
            hidden // the Choose image button opens it, by keyboard too
            onChange={(e) => void addFiles(e.target.files)}
            disabled={shots.length >= maxImages}
          />
          <Button
            size="sm"
            icon={ImagePlus}
            aria-describedby={`${ids}-shots ${ids}-shots-help`}
            disabled={shots.length >= maxImages}
            onClick={() => fileRef.current?.click()}
          >
            Choose image
          </Button>
        </div>
        <p aria-live="polite" className={cn("text-callout text-error", !shotError && "sr-only")}>
          {shotError ?? ""}
        </p>
        {shots.length > 0 && (
          <ul className="flex flex-wrap gap-3" aria-label="Attached screenshots">
            {shots.map((s, i) => (
              <li key={`${s.name}-${i}`} className="flex w-40 flex-col gap-1.5 rounded-md border border-border bg-bg p-2">
                {/* eslint-disable-next-line @next/next/no-img-element -- a local preview (data URL), not a page image */}
                <img src={s.data} alt={`Preview of ${s.name}`} className="h-24 w-full rounded-sm object-cover" />
                <span className="flex items-center justify-between gap-1">
                  <span className="truncate text-caption text-muted">{s.name}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${s.name}`}
                    onClick={() => setShots(shots.filter((_, j) => j !== i))}
                    className="relative flex size-6 shrink-0 items-center justify-center rounded-sm text-muted after:absolute after:-inset-1.5 hover:bg-hover hover:text-text"
                  >
                    <X size={13} aria-hidden />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-2 px-5 py-4">
        <Checkbox checked={withDiagnostics} onChange={attachDiagnostics}>
          <span className="text-body text-text">Attach diagnostic information</span>
        </Checkbox>
        <p className="text-callout text-muted">
          App version, browser, the page you&apos;re on (its path only), the time, and recent error messages and request ids, masked. Never a
          token, key, cookie or your code.
        </p>
        {withDiagnostics && diagnostics && (
          <details className="text-callout" onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && setDiagnostics(collectDiagnostics(appVersion))}>
            <summary className="cursor-pointer text-muted hover:text-text">See what is attached</summary>
            <pre className="mt-2 max-h-56 overflow-auto rounded-md border border-border bg-sunken p-3 font-mono text-caption whitespace-pre-wrap break-all text-muted">
              {JSON.stringify(diagnostics, null, 2)}
            </pre>
          </details>
        )}
      </div>

      <div className="flex flex-col gap-2 px-5 py-4">
        <label htmlFor={`${ids}-from`} className="text-body font-medium">
          Send as
        </label>
        <input
          id={`${ids}-from`}
          readOnly
          value={info ? (info.email ?? "Your account has no email address") : "…"}
          aria-describedby={`${ids}-from-help`}
          className="h-8.5 w-full max-w-sm rounded-field border border-border bg-sunken px-3 text-body text-muted outline-none focus-visible:border-focus"
        />
        <span id={`${ids}-from-help`} className="text-callout text-muted">
          {info?.email ? "Your account's email: replies come here." : "We can't reply by email, but the report is still stored."}
        </span>
      </div>

      <div className="flex flex-col gap-3 px-5 py-4">
        {failed && (
          <p role="alert" className="text-callout text-error">
            Not sent: {failed} Your text is kept; try again.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" variant="primary" icon={Send} loading={sending} disabled={sending}>
            {sending ? "Sending…" : "Submit"}
          </Button>
          <span className="text-callout text-muted">At most {info?.perHour ?? 5} reports an hour.</span>
        </div>
      </div>
    </form>
  );
}
