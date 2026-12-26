"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Kbd, Logo, useGlow } from "@/components/ui";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { useModKey, useShellShortcuts } from "@/components/shell/shortcuts";
import { routeHint } from "@/lib/routeHint";
import { useApp } from "@/store/app";

/** Real top-level routes, for the decorative "no match in N routes" line. */
const ROUTE_COUNT = 12;

/** One faint terminal line that appears after the one before it (opacity and a 4 px rise: nothing animates its width). */
function TypedLine({ text, delay, className }: { text: string; delay: number; className?: string }) {
  return (
    <span className={className}>
      <span className="inline-block max-w-full overflow-hidden align-bottom whitespace-pre" style={{ animation: `rise 220ms var(--ease-out) ${delay}ms both` }}>
        {text}
      </span>
    </span>
  );
}

/** The address as the browser has it. The server renders this page once, at build time, for no particular address, so the server (and the
 * first client) render sees "/" and the real path arrives right after hydration: reading it during render instead is a text mismatch
 * (React error #418) on every 404 page in a production build. */
const noSubscription = () => () => {};
const usePathname = () => useSyncExternalStore(noSubscription, () => window.location.pathname, () => "/");

export function NotFoundScreen() {
  useGlow(); // the calm backdrop glows belong behind this page
  const pathname = usePathname();
  const mod = useModKey();
  const user = useApp((s) => s.user);
  const authLoading = useApp((s) => s.authLoading);
  const repos = useApp((s) => s.repos);
  const reposStatus = useApp((s) => s.reposStatus);
  const loadRepos = useApp((s) => s.loadRepos);
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  const backRef = useRef<HTMLAnchorElement>(null);

  // Ctrl/⌘+K (and the other global shortcuts) work here too; the palette needs repositories.
  useShellShortcuts();
  useEffect(() => {
    if (user && reposStatus === "idle") void loadRepos();
  }, [user, reposStatus, loadRepos]);

  // Focus starts on the primary action.
  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, []);

  const signedOut = !authLoading && !user;
  const home = signedOut ? "/login" : "/home";
  const hint = signedOut ? null : routeHint(pathname, repos);
  // The last path segment stands in for the "branch" in the git motif.
  const leaf = pathname.split("/").filter(Boolean).pop() ?? "main";

  return (
    <main className="bg-grid relative flex min-h-dvh flex-col overflow-hidden bg-bg text-text">
      {/* Decorative motif — not read by assistive tech */}
      <div aria-hidden className="pointer-events-none absolute inset-0 hidden font-mono text-body text-dim/45 select-none md:block">
        <div className="absolute top-[16%] left-[7%] flex max-w-[40vw] flex-col gap-7">
          <TypedLine text={`// GET ${pathname}`} delay={200} />
          <TypedLine text="// resolving route…" delay={700} />
          <TypedLine text={`// no match in ${ROUTE_COUNT} routes`} delay={1150} />
          <TypedLine text="//" delay={1550} />
          <TypedLine text="// TODO: this branch was never merged" delay={1700} />
        </div>
        <div className="absolute right-[7%] bottom-[16%] flex max-w-[44vw] flex-col items-end gap-7">
          <TypedLine text={`$ git checkout ${leaf}`} delay={900} />
          <TypedLine text={`error: pathspec '${leaf}' did not match`} delay={1500} />
          <TypedLine text="any file(s) known to git" delay={2000} />
        </div>
      </div>

      <header className="relative z-10 px-6 py-6 sm:px-8">
        <Link href={home} className="inline-flex rounded-md">
          <Logo size={24} />
        </Link>
      </header>

      <section className="relative z-10 flex flex-1 animate-rise flex-col items-center justify-center gap-4 px-4 pb-24 text-center">
        <p aria-hidden className="font-mono text-display leading-none font-semibold tracking-[-0.04em] text-border-strong select-none sm:text-display-lg">
          404
        </p>
        <h1 className="mt-2 text-title-1 font-semibold tracking-[-0.01em] text-balance">This page took a wrong branch.</h1>
        {/* The requested path, as plain text (React escapes it). */}
        <p className="max-w-[min(90vw,640px)] font-mono text-body break-all text-muted">
          <span className="sr-only">Requested path: </span>
          {pathname}
        </p>

        {hint && (
          <p className="animate-fade text-body text-muted">
            Did you mean{" "}
            <Link
              href={hint.href}
              onClick={() => hint.repoId && setActiveRepo(hint.repoId)}
              className="inline-flex items-center gap-1 rounded-xs font-mono text-link hover:underline"
            >
              {hint.label}
              <ArrowRight size={12} aria-hidden />
            </Link>
            ?
          </p>
        )}

        <div className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-3">
          <Link
            ref={backRef}
            href={home}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-accent px-4 text-body font-medium text-on-accent transition-colors hover:bg-accent-strong"
          >
            <ArrowLeft size={15} aria-hidden />
            {signedOut ? "Back to sign in" : "Back to dashboard"}
          </Link>
          {!signedOut && (
            <button
              type="button"
              onClick={() => useApp.getState().openPalette()}
              className="flex items-center gap-1.5 rounded-sm text-body text-muted hover:text-text"
            >
              or press
              <Kbd>{mod}</Kbd>
              <Kbd>K</Kbd>
              to search
            </button>
          )}
        </div>
      </section>

      <CommandPalette />
    </main>
  );
}
