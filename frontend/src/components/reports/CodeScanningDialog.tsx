"use client";

// "Upload to GitHub code scanning": says first what becomes visible on GitHub and to whom, asks for GitHub's security events
// permission only when this repository needs it (with the reason, through Reconnect GitHub), then uploads the scan's open
// findings as SARIF and follows GitHub's processing (processing, complete, or failed with GitHub's errors).

import { useCallback, useEffect, useRef, useState } from "react";
import { CircleCheck, CircleX, LoaderCircle, ShieldCheck, Upload } from "lucide-react";
import { Button, Modal, Skeleton } from "@/components/ui";
import { localDateTime } from "@/lib/format";
import type { CodeScanningPreview, CodeScanningUpload } from "@/lib/types";
import * as api from "@/services/api";
import { GitHubTrouble, ReconnectGitHub } from "@/components/workspace/GitHubTrouble";

const POLL_MS = 5000;

function UploadStatus({ upload }: { upload: CodeScanningUpload }) {
  const when = upload.updatedAt ? ` (${localDateTime(upload.updatedAt)})` : "";
  if (upload.status === "pending")
    return (
      <p role="status" className="flex items-center gap-1.5 text-text">
        <LoaderCircle size={14} className="shrink-0 text-muted motion-safe:animate-spin" aria-hidden />
        GitHub is processing {upload.results} result{upload.results === 1 ? "" : "s"} for {upload.commit}…{when}
      </p>
    );
  if (upload.status === "complete")
    return (
      <p role="status" className="flex items-center gap-1.5 text-text">
        <CircleCheck size={14} className="shrink-0 text-success" aria-hidden />
        Complete: {upload.results} result{upload.results === 1 ? "" : "s"} for {upload.commit} are in Security, then Code scanning, on GitHub.{when}
      </p>
    );
  return (
    <div role="status" className="flex flex-col gap-1 text-text">
      <p className="flex items-center gap-1.5">
        <CircleX size={14} className="shrink-0 text-error" aria-hidden />
        Failed: GitHub couldn&apos;t process the upload for {upload.commit}.{when}
      </p>
      {upload.errors.length > 0 && (
        <ul className="list-disc pl-5 text-callout text-muted">
          {upload.errors.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function CodeScanningDialog({ repoId, onClose }: { repoId: string; onClose: () => void }) {
  const [preview, setPreview] = useState<CodeScanningPreview | null>(null);
  const [upload, setUpload] = useState<CodeScanningUpload | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const uploadRef = useRef<HTMLButtonElement>(null);
  const load = useCallback(() => {
    api.getCodeScanning(repoId).then((p) => {
      setPreview(p);
      setUpload((u) => u ?? p.last);
    }, setError);
  }, [repoId]);
  useEffect(load, [load]);
  useEffect(() => {
    if (preview?.permitted) uploadRef.current?.focus();
  }, [preview]);
  // While GitHub is processing, read the status again every few seconds.
  useEffect(() => {
    if (upload?.status !== "pending") return;
    const timer = setTimeout(() => api.codeScanningStatus(repoId, upload.id).then(setUpload, setError), POLL_MS);
    return () => clearTimeout(timer);
  }, [repoId, upload]);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      setUpload(await api.uploadToCodeScanning(repoId));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const sent = upload && upload.id !== preview?.last?.id;
  return (
    <Modal
      open
      onClose={onClose}
      title="Upload to GitHub code scanning?"
      icon={ShieldCheck}
      width={560}
      footer={
        <>
          <Button variant="ghost" className="ml-auto" onClick={onClose}>
            {sent ? "Close" : "Cancel"}
          </Button>
          {!sent && preview?.permitted && (
            <Button ref={uploadRef} variant="primary" icon={Upload} loading={busy} disabled={!preview.results} onClick={() => void send()}>
              Upload {preview.results} result{preview.results === 1 ? "" : "s"}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3 text-body leading-relaxed text-muted">
        {!preview && error === null ? (
          <Skeleton className="h-24" />
        ) : preview ? (
          <>
            <p className="text-text">{preview.visibleTo}</p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-callout">
              <dt>Repository</dt>
              <dd className="min-w-0 font-mono break-all text-text">{preview.repository}</dd>
              <dt>Commit</dt>
              <dd className="font-mono text-text">
                {preview.commit} <span className="text-muted">({preview.ref})</span>
              </dd>
              <dt>Results</dt>
              <dd className="text-text">{preview.results} open finding{preview.results === 1 ? "" : "s"} (dismissed and resolved ones are left out)</dd>
            </dl>
            {!LIVE && preview.sample && <p>Sample (mock mode): nothing is uploaded to GitHub.</p>}
            {!preview.permitted && (
              <div className="flex flex-col items-start gap-2 rounded-sm border border-warning/30 bg-warning/8 p-3">
                <p className="text-text">
                  {preview.private
                    ? "Code scanning on a private repository needs GitHub's security events permission, which CodeVision doesn't have yet. It is asked for only now, for this."
                    : "Your GitHub connection doesn't allow uploading to this repository yet."}
                </p>
                <ReconnectGitHub feature={preview.feature} label="Grant the permission" reason="CodeVision asks GitHub for one more permission, only to upload findings to code scanning." onGranted={load} />
              </div>
            )}
            {upload && <UploadStatus upload={upload} />}
          </>
        ) : null}
        {error !== null && <GitHubTrouble error={error} feature={preview?.feature ?? "code_scanning"} onRetry={load} />}
      </div>
    </Modal>
  );
}
