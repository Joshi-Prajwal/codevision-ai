"use client";

// Minimal functional onboarding (rule 2: connect a repository source → enter the workspace).
// Once the session is onboarded, Guard sends the user to /home.
// The full onboarding design is pending approval; this only removes the dead end.

import { useRef, useState } from "react";
import { Button, Logo, useGlow } from "@/components/ui";
import * as api from "@/services/api";
import { useApp } from "@/store/app";

export function OnboardingScreen() {
  useGlow(); // the calm backdrop glows belong behind this page
  const user = useApp((s) => s.user);
  const loadSession = useApp((s) => s.loadSession);
  const [busy, setBusy] = useState<"connect" | "enter" | null>(null);
  const enterRef = useRef<HTMLButtonElement>(null);

  const run = async (kind: "connect" | "enter", fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(kind);
    try {
      await fn();
      await loadSession();
    } finally {
      setBusy(null);
    }
  };

  return (
    <main className="relative flex flex-1 items-center justify-center px-4">
      <div aria-hidden className="vignette absolute inset-0" />
      <div className="relative flex max-w-96 animate-rise flex-col items-center text-center">
        <Logo size={32} />
        <h1 className="mt-9 text-title-3 font-semibold">Connect a repository source</h1>
        <p className="mt-3 text-body text-muted">
          {user?.githubConnected
            ? "Your GitHub account is connected. You can also paste any public GitHub URL from the dashboard."
            : "Connect GitHub to scan your own repositories, or paste any public GitHub URL from the dashboard."}
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          {!user?.githubConnected && (
            <Button loading={busy === "connect"} disabled={busy !== null} onClick={() => run("connect", api.connectGitHub).then(() => enterRef.current?.focus())}>
              Connect GitHub
            </Button>
          )}
          <Button
            ref={enterRef}
            variant="primary"
            loading={busy === "enter"}
            disabled={busy !== null}
            onClick={() => run("enter", api.completeOnboarding)}
          >
            Enter workspace
          </Button>
        </div>
      </div>
    </main>
  );
}
