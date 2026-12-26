"use client";

import { useEffect, useState } from "react";
import { Button, toast } from "@/components/ui";
import type { Repo } from "@/lib/types";
import * as api from "@/services/api";

const PLACEHOLDER = `## Where untrusted input enters
e.g. HTTP request bodies and query strings; uploaded files.

## Components that matter most / least
e.g. the auth and payment code matters most; the docs/ folder is out of scope.

## How you rate severity
e.g. any auth bypass or RCE is critical; most injection is high; info leaks are medium.

## Anything to leave alone
e.g. the vendored SIMD code.`;

/**
 * The repository's threat model: optional plain text the engine's auditor reads to scope a scan and rate severity.
 * One labelled text field and a Save button — no other change to the page.
 */
export function ThreatModelSettings({ repo }: { repo: Repo }) {
  const [text, setText] = useState("");
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.getThreatModel(repo.id).then((t) => {
      if (live) {
        setText(t);
        setSaved(t);
      }
    });
    return () => {
      live = false;
    };
  }, [repo.id]);
  return (
    <section aria-labelledby="repo-threat-title" className="flex flex-col gap-3 rounded-md border border-border bg-surface px-5 py-4.5 print:hidden">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="repo-threat-title" className="text-body font-semibold">
          Threat model <span className="font-normal text-text-dim">(optional)</span>
        </h2>
        <Button
          size="sm"
          variant="primary"
          disabled={text === saved}
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const stored = await api.setThreatModel(repo.id, text);
              setText(stored);
              setSaved(stored);
              toast("Threat model saved", { tone: "success", description: "The engine's auditor reads it to scope a scan and rate severity." });
            } catch (e) {
              toast("Couldn't save the threat model", { tone: "error", description: e instanceof Error ? e.message : undefined });
            } finally {
              setBusy(false);
            }
          }}
        >
          Save threat model
        </Button>
      </div>
      <p className="text-callout text-text-dim">
        Guidance for the engine: where untrusted input enters, what matters most, how to rate severity, and what to leave alone. Stored masked; secrets are never kept.
      </p>
      <textarea
        aria-label={`Threat model for ${repo.fullName}`}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={PLACEHOLDER}
        rows={8}
        className="w-full resize-y rounded-md border border-border bg-bg px-3 py-2 font-mono text-callout leading-relaxed text-text outline-none focus-visible:ring-2 focus-visible:ring-focus"
      />
    </section>
  );
}
