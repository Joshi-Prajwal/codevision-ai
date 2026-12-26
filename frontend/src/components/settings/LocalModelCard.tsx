"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { RotateCw, Zap } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import { LOCAL_MODEL_DOCS, NOT_RESPONDING } from "@/components/repos/ModeChoice";
import type { LocalModelStatus, LocalModelTest } from "@/lib/types";
import * as api from "@/services/api";

const STATE: Record<LocalModelStatus["state"], string> = { not_configured: "Not set up", unreachable: "Not responding", connected: "Connected" };
const TIER: Record<NonNullable<LocalModelStatus["contextTier"]>, string> = { small: "Small", medium: "Medium", large: "Large" };

const outcome = (t: LocalModelTest) => (t.result === "works" ? "It works, tools included." : t.result === "works_without_tools" ? "It works without tools: the assistant answers without them, and scans use structured answers." : (t.reason ?? "The test failed."));

/** Settings → Analysis: the local model as the server sees it. States only: never an address or a model's name. */
export function LocalModelCard() {
  const title = useId();
  const [status, setStatus] = useState<LocalModelStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [asking, setAsking] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<string | null>(null);

  const check = async (fresh: boolean) => {
    setChecking(true);
    try {
      setStatus(await api.getLocalModelStatus(fresh));
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setChecking(false);
    }
  };
  useEffect(() => {
    let live = true;
    api.getLocalModelStatus().then(
      (s) => live && setStatus(s),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, []);

  const test = async () => {
    setAsking(false);
    setTesting(true);
    setTested(null);
    try {
      setTested(outcome(await api.testLocalModel()));
    } catch (e) {
      setTested(e instanceof Error ? e.message : "The test couldn't run.");
    } finally {
      setTesting(false);
    }
  };

  return (
    <section aria-labelledby={title} className="flex flex-col gap-3 rounded-md border border-border bg-surface px-5 py-4.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id={title} className="text-body font-medium">
          Local model
        </h3>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" icon={RotateCw} loading={checking} onClick={() => void check(true)}>
            Check again
          </Button>
          <Button size="sm" variant="ghost" icon={Zap} loading={testing} disabled={status?.state !== "connected"} onClick={() => setAsking(true)}>
            Test connection
          </Button>
        </div>
      </div>
      <dl className="grid gap-x-6 gap-y-1.5 text-callout sm:grid-cols-3">
        <div className="flex justify-between gap-3 sm:flex-col sm:justify-start sm:gap-1">
          <dt className="text-muted">Status</dt>
          <dd className="font-medium">{failed ? "Couldn't check" : status ? STATE[status.state] : "Checking…"}</dd>
        </div>
        <div className="flex justify-between gap-3 sm:flex-col sm:justify-start sm:gap-1">
          <dt className="text-muted">Response time</dt>
          <dd className="font-medium tabular-nums">{status?.latencyMs != null ? `${status.latencyMs} ms` : "None"}</dd>
        </div>
        <div className="flex justify-between gap-3 sm:flex-col sm:justify-start sm:gap-1">
          <dt className="text-muted">Context size</dt>
          <dd className="font-medium">{status?.contextTier ? TIER[status.contextTier] : "None"}</dd>
        </div>
      </dl>
      {status?.state === "unreachable" && <p className="text-callout leading-snug text-muted">{NOT_RESPONDING}</p>}
      {status?.state === "not_configured" && (
        <p className="text-callout leading-snug text-muted">
          Hybrid and Local need a local model server next to CodeVision.{" "}
          <Link href={LOCAL_MODEL_DOCS} className="text-link underline-offset-2 hover:underline">
            How to connect one
          </Link>
        </p>
      )}
      <p role="status" className="text-callout leading-snug text-muted empty:hidden">
        {tested}
      </p>
      <Modal
        open={asking}
        onClose={() => setAsking(false)}
        title="Test the connection?"
        description="This runs one tiny request on your local model and offers it a tool, to see if it can use one. None of your code is sent."
        footer={
          <>
            <Button variant="ghost" onClick={() => setAsking(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void test()}>
              Run the test
            </Button>
          </>
        }
      />
    </section>
  );
}
