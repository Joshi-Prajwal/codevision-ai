"use client";

// Sign-in goes through services/api.ts: with NEXT_PUBLIC_API_URL set, startSignIn hands off
// to the API's real OAuth flow; unset, it is mocked (startSignIn → /auth/callback → signIn).
// Show the error state with /login?mock=error (mock mode).

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CircleAlert, Lock, RotateCw, X } from "lucide-react";
import { Button, GitHubMark, GoogleMark, IconButton, Kbd, Logo } from "@/components/ui";
import { signInProblemText } from "@/lib/errors";
import * as api from "@/services/api";
import type { AuthProvider } from "@/lib/types";
import { AuthBackdrop } from "./AuthBackdrop";
import { ColorField } from "./ColorField";
import { SlideToSignIn } from "./SlideToSignIn";

const providers: Record<AuthProvider, { name: string; host: string }> = {
  github: { name: "GitHub", host: "github.com" },
  google: { name: "Google", host: "accounts.google.com" },
};

type Phase =
  | { kind: "idle" }
  | { kind: "connecting"; provider: AuthProvider }
  | { kind: "error"; provider: AuthProvider; message: string };

const connectError = (p: AuthProvider) => `Couldn't connect to ${providers[p].name}. Please try again.`;

const ORDER: AuthProvider[] = ["github", "google"];

export type SignInProblemParam = { kind: "unreachable" | "server"; provider: AuthProvider; ref: string | null };

export function LoginScreen({ initialError, initialProblem = null }: { initialError: AuthProvider | null; initialProblem?: SignInProblemParam | null }) {
  const router = useRouter();
  const [provider, setProvider] = useState<AuthProvider>(initialProblem?.provider ?? initialError ?? "github");
  const [phase, setPhase] = useState<Phase>(
    initialProblem
      ? { kind: "error", provider: initialProblem.provider, message: signInProblemText(initialProblem.kind, initialProblem.ref) }
      : initialError
        ? { kind: "error", provider: initialError, message: connectError(initialError) }
        : { kind: "idle" },
  );
  const attempt = useRef(0);
  const slide = useRef<HTMLButtonElement>(null);
  const choices = useRef<(HTMLButtonElement | null)[]>([]);

  const start = async (provider: AuthProvider) => {
    const id = ++attempt.current;
    setPhase({ kind: "connecting", provider });
    try {
      const { redirectTo } = await api.startSignIn(provider);
      if (id === attempt.current) router.push(redirectTo);
    } catch (e) {
      if (id === attempt.current) {
        setPhase({ kind: "error", provider, message: e instanceof Error ? e.message : connectError(provider) });
      }
    }
  };

  // Esc cancels an in-flight hand-off and returns focus to the control that started it.
  const connecting = phase.kind === "connecting" ? phase.provider : null;
  useEffect(() => {
    if (!connecting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      attempt.current++;
      setPhase({ kind: "idle" });
      requestAnimationFrame(() => slide.current?.focus());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [connecting]);

  // GitHub or Google, as a segmented control (a radio group: the arrow keys move the choice).
  const choose = (i: number) => {
    setProvider(ORDER[i]);
    choices.current[i]?.focus();
  };
  const onChoiceKey = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    choose((i + d + ORDER.length) % ORDER.length);
  };

  return (
    <main className="relative flex flex-1 items-center justify-center px-4 py-10">
      <ColorField />
      <AuthBackdrop />

      {/* The sheet arrives (overlay glass, the sheet motion); the logo, title and line under it settle in a short stagger. */}
      <div className="glass-overlay relative flex w-full max-w-[420px] animate-sheet flex-col items-center rounded-xl border border-border px-6 pt-9 pb-6 sm:px-9 sm:pt-10 sm:pb-7">
        <Logo size={32} className="animate-rise [animation-delay:60ms]" />
        <h1 className="mt-7 animate-rise text-center text-title-1 font-semibold tracking-tight text-balance [animation-delay:120ms]">
          AI-powered code review &amp; security for developers
        </h1>
        <p className="mt-2.5 animate-rise font-mono text-callout tracking-wide text-dim [animation-delay:180ms]">Understand · Review · Secure</p>

        {phase.kind === "error" && (
          <div className="mt-6 flex w-full animate-rise items-start gap-2.5 rounded-md border border-error/30 bg-error/8 py-2 pr-2 pl-3">
            <CircleAlert size={16} className="mt-1.5 text-error" aria-hidden />
            <p role="alert" className="flex-1 py-1 text-body">
              {phase.message}
            </p>
            <Button size="sm" variant="ghost" icon={RotateCw} onClick={() => start(phase.provider)}>
              Retry
            </Button>
            <IconButton icon={X} label="Dismiss error" size="sm" tooltipSide="top" onClick={() => setPhase({ kind: "idle" })} className="mt-0.5" />
          </div>
        )}

        <div className={phase.kind === "error" ? "mt-4 flex w-full flex-col gap-3" : "mt-8 flex w-full flex-col gap-3"}>
          <div role="radiogroup" aria-label="Sign in with" className="flex rounded-full border border-border bg-bg p-0.5">
            {ORDER.map((p, i) => {
              const Mark = p === "github" ? GitHubMark : GoogleMark;
              const on = provider === p;
              return (
                <button
                  key={p}
                  ref={(el) => {
                    choices.current[i] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  disabled={connecting !== null}
                  onClick={() => choose(i)}
                  onKeyDown={(e) => onChoiceKey(e, i)}
                  className={
                    on
                      ? "flex h-8 flex-1 items-center justify-center gap-2 rounded-full bg-active text-body font-medium text-text"
                      : "flex h-8 flex-1 items-center justify-center gap-2 rounded-full text-body text-muted hover:text-text"
                  }
                >
                  <Mark size={p === "github" ? 15 : 14} />
                  {providers[p].name}
                </button>
              );
            })}
          </div>
          <SlideToSignIn ref={slide} name={providers[provider].name} busy={connecting === provider} disabled={connecting !== null && connecting !== provider} onComplete={() => start(provider)} />
        </div>

        <p aria-live="polite" className="w-full text-center text-callout text-dim">
          {connecting && (
            <span className="mt-3.5 flex animate-fade flex-wrap items-center justify-center gap-1.5">
              Opening {providers[connecting].host} in a new window · <Kbd>Esc</Kbd> to cancel
            </span>
          )}
        </p>

        <div className="mt-7 h-px w-full bg-glass-border" />

        <p className="mt-4.5 flex items-center gap-1.5 text-callout text-muted">
          <Lock size={13} aria-hidden />
          Secure developer authentication
        </p>
        <p className="mt-2.5 text-center text-callout text-dim">By continuing you accept the Terms of Service and the Acceptable Use Policy.</p>
        <nav aria-label="Legal" className="mt-1.5 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-callout text-dim">
          <Link href="/legal/terms" className="rounded-xs transition-colors hover:text-text">
            Terms
          </Link>
          <span aria-hidden>·</span>
          <Link href="/legal/privacy" className="rounded-xs transition-colors hover:text-text">
            Privacy
          </Link>
          <span aria-hidden>·</span>
          <Link href="/legal/acceptable-use" className="rounded-xs transition-colors hover:text-text">
            Acceptable Use
          </Link>
          <span aria-hidden>·</span>
          <Link href="/legal/security" className="rounded-xs transition-colors hover:text-text">
            Security
          </Link>
        </nav>
      </div>
    </main>
  );
}
