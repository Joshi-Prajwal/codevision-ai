"use client";

// Where sign-in lands. Live mode: the API has finished OAuth and set the session cookie;
// signIn reads /auth/me. Mock mode: completes the mock sign-in. Then routes to
// /onboarding (not onboarded yet) or /home.

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { Logo, ProgressBar } from "@/components/ui";
import { SignInProblem } from "@/lib/errors";
import type { AuthProvider } from "@/lib/types";
import { useApp } from "@/store/app";
import { homeFor } from "./Guard";

const names: Record<AuthProvider, string> = { github: "GitHub", google: "Google" };

export function CallbackScreen({ provider }: { provider: AuthProvider | null }) {
  const router = useRouter();
  const signIn = useApp((s) => s.signIn);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // dev StrictMode runs effects twice
    started.current = true;
    if (!provider) {
      router.replace("/login");
      return;
    }
    signIn(provider)
      .then((user) => router.replace(homeFor(user)))
      // A server that is down or failing is not a GitHub failure: the sign-in page says which it was (the request id is for support).
      .catch((e) =>
        router.replace(
          e instanceof SignInProblem
            ? `/login?problem=${e.kind}&provider=${provider}${e.requestId ? `&ref=${encodeURIComponent(e.requestId)}` : ""}`
            : `/login?error=${provider}`,
        ),
      );
  }, [provider, signIn, router]);

  return (
    <main className="relative flex flex-1 items-center justify-center px-4">
      <div aria-hidden className="vignette absolute inset-0" />
      <div role="status" className="relative flex animate-rise flex-col items-center text-center">
        <Logo size={32} />
        <h1 className="mt-9 text-title-3 font-semibold">Completing sign-in…</h1>
        <div className="mt-4.5 w-55">
          <ProgressBar label="Completing sign-in" size={2} />
        </div>
        <p className="mt-4.5 max-w-80 text-body text-muted">
          Verifying your {provider ? names[provider] : ""} account. You&apos;ll be in your workspace in a moment.
        </p>
      </div>
    </main>
  );
}
