"use client";

// What a GitHub workbench panel shows when GitHub can't answer: the honest message, and, when the fix is a (re)connection
// (a revoked token, or a permission the connection lacks), a "Reconnect GitHub" button that first says, in plain words, which
// permission is asked for and why (app.scopes), then hands off to GitHub.

import { useEffect, useState } from "react";
import { KeyRound, RefreshCw, TriangleAlert } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import { errorInfo } from "@/lib/errors";
import type { GitHubPermissionFeature } from "@/lib/types";
import * as api from "@/services/api";

export function ReconnectGitHub({ feature, reason, label = "Reconnect GitHub", onGranted }: { feature?: string; reason?: string; label?: string; onGranted?: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [about, setAbout] = useState<GitHubPermissionFeature[] | null>(null);
  useEffect(() => {
    if (open && !about) void api.getGitHubPermissions().then((p) => setAbout(p.features), () => setAbout([]));
  }, [open, about]);
  const asked = about?.filter((f) => f.id === feature || (!feature && f.atSignIn)) ?? [];
  const go = async () => {
    setBusy(true);
    if (LIVE) await api.connectGitHub(feature);
    else {
      if (feature) await api.grantSamplePermission(feature);
      setBusy(false);
      setOpen(false);
      onGranted?.();
    }
  };
  return (
    <>
      <Button size="sm" variant="outline" icon={KeyRound} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={feature ? "Give CodeVision one more GitHub permission?" : "Reconnect GitHub?"}
        icon={KeyRound}
        footer={
          <>
            <Button variant="ghost" className="ml-auto" onClick={() => setOpen(false)} data-autofocus>
              Not now
            </Button>
            <Button variant="primary" loading={busy} onClick={() => void go()}>
              Continue to GitHub
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2.5 text-body leading-relaxed text-muted">
          {reason && <p className="text-text">{reason}</p>}
          <p>GitHub will ask you to approve {asked.length === 1 ? "this permission" : "these permissions"}:</p>
          <ul className="flex flex-col gap-2">
            {asked.map((f) => (
              <li key={f.id}>
                <span className="font-mono text-callout text-text">{f.scopes.join(", ")}</span>: {f.why}
              </li>
            ))}
          </ul>
          <p>Your token stays encrypted on CodeVision&apos;s server and is only ever sent to GitHub. You can revoke it on GitHub at any time.</p>
          {!LIVE && <p>Sample (mock mode): no GitHub page opens; the permission is granted in this tab only.</p>}
        </div>
      </Modal>
    </>
  );
}

/** A GitHub failure as the panels show it: title, message, and the way out when there is one. */
export function GitHubTrouble({ error, feature, onRetry }: { error: unknown; feature?: string; onRetry?: () => void }) {
  const info = errorInfo(error);
  const message = info?.message ?? (error instanceof Error ? error.message : "GitHub couldn't answer right now.");
  const reconnect = info && (info.kind === "github-auth" || info.kind === "scope");
  const resetAt = (info as { resetAt?: string } | null)?.resetAt; // a rate limit says when GitHub answers again
  const when = resetAt ? new Date(resetAt) : null;
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-sm border border-warning/30 bg-warning/8 p-3 text-callout leading-snug">
      <p className="flex items-center gap-1.5 font-medium text-text">
        <TriangleAlert size={14} className="shrink-0 text-warning" aria-hidden />
        {info?.title ?? "GitHub couldn't answer"}
      </p>
      <p className="text-muted">
        {message}
        {when && ` (until ${when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`}
      </p>
      <div className="flex flex-wrap gap-2">
        {reconnect && <ReconnectGitHub feature={info.kind === "scope" ? feature : undefined} />}
        {onRetry && (
          <Button size="sm" variant="ghost" icon={RefreshCw} onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}
