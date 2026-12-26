"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FileText } from "lucide-react";
import { Button, Checkbox, Logo, toast, useGlow } from "@/components/ui";
import * as api from "@/services/api";
import { useApp } from "@/store/app";

/** Shown instead of the app until the signed-in user accepts the Terms version in force (first sign-in, or a new version). */
export function TermsGate({ version, updated }: { version: string; updated: boolean }) {
  useGlow(); // the calm backdrop glows belong behind this page
  const router = useRouter();
  const signOut = useApp((s) => s.signOut);
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);

  const accept = async () => {
    setBusy(true);
    try {
      useApp.setState({ user: await api.acceptTerms(version) });
    } catch (e) {
      toast("Couldn't record your acceptance", { tone: "error", description: e instanceof Error ? e.message : undefined });
      setBusy(false);
    }
  };

  return (
    <div className="bg-grid flex min-h-dvh items-center justify-center px-4 py-10 text-text">
      <main className="glass-overlay flex w-full max-w-[460px] animate-rise flex-col gap-5 rounded-xl border border-border px-6 py-8 sm:px-9">
        <Logo size={28} />
        <div className="flex flex-col gap-2">
          <h1 className="flex items-center gap-2 text-title-1 font-semibold tracking-tight">
            <FileText size={18} className="text-muted" aria-hidden />
            {updated ? "The Terms have changed" : "Before you start"}
          </h1>
          <p className="text-body leading-relaxed text-muted">
            {updated ? "Please read and accept the updated Terms to keep using CodeVision.ai." : "Please read and accept the Terms to use CodeVision.ai."} Version{" "}
            <span className="font-mono text-text">{version}</span>.
          </p>
        </div>
        <ul className="flex flex-col gap-1.5 text-body">
          <li>
            <Link href="/legal/terms" target="_blank" className="text-link hover:underline">
              Terms of Service
            </Link>
          </li>
          <li>
            <Link href="/legal/acceptable-use" target="_blank" className="text-link underline underline-offset-2">
              Acceptable Use Policy
            </Link>
          </li>
          <li>
            <Link href="/legal/privacy" target="_blank" className="text-link hover:underline">
              Privacy Policy
            </Link>
          </li>
        </ul>
        <Checkbox checked={agreed} onChange={setAgreed}>
          I accept the Terms of Service and the Acceptable Use Policy.
        </Checkbox>
        <div className="flex flex-wrap items-center gap-2.5">
          <Button variant="primary" disabled={!agreed} loading={busy} onClick={() => void accept()}>
            Accept and continue
          </Button>
          <Button
            variant="ghost"
            onClick={async () => {
              await signOut();
              router.push("/login");
            }}
          >
            Sign out
          </Button>
        </div>
      </main>
    </div>
  );
}
