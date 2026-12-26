"use client";

import { useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { User } from "@/lib/types";
import { useApp } from "@/store/app";
import { TermsGate } from "./TermsGate";

/**
 * Client-side route guard over the session from api.getSession() — GET /auth/me with the
 * session cookie in live mode, the mock session otherwise. The API enforces auth itself.
 *
 * - private:    signed-in users only                     → else /login
 * - guest:      signed-out users only (/login)           → else /onboarding or /home
 * - onboarding: signed-in users who haven't onboarded     → else /login or /home
 */
export type GuardMode = "private" | "guest" | "onboarding";

export const homeFor = (user: User) => (user.onboarded ? "/home" : "/onboarding");

function redirectFor(mode: GuardMode, user: User | null): string | null {
  if (mode === "private") return user ? null : "/login";
  if (mode === "guest") return user ? homeFor(user) : null;
  if (!user) return "/login";
  return user.onboarded ? "/home" : null;
}

export function Guard({ mode, children }: { mode: GuardMode; children: ReactNode }) {
  const router = useRouter();
  const user = useApp((s) => s.user);
  const loading = useApp((s) => s.authLoading);
  const target = loading ? null : redirectFor(mode, user);

  useEffect(() => {
    if (target) router.replace(target);
  }, [target, router]);

  // Render nothing until the session is known or while redirecting — no flash of the wrong screen.
  if (loading || target) return null;
  // Signed in, but the Terms in force were never accepted (or changed since): ask before anything else.
  const terms = mode !== "guest" ? user?.terms : undefined;
  if (terms && terms.accepted !== terms.current) return <TermsGate version={terms.current} updated={terms.accepted !== null} />;
  return children;
}
