"use client";

import { useEffect, useId, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { GitCompareArrows } from "lucide-react";
import { Button, Modal, Skeleton } from "@/components/ui";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { useEditorGroups } from "@/store/editorGroups";
import { splitKey, useWorkspace } from "@/store/workspace";
import { EDITOR_THEME, defineCodeVisionTheme } from "./monacoTheme";

const DiffEditor = dynamic(() => import("@monaco-editor/react").then((m) => m.DiffEditor), { ssr: false, loading: () => <Skeleton className="m-4 h-40" /> });

// Compare with...: the open file (as it is in the editor, with any edits) against another file of the repository, or
// against itself at another commit or branch (read from GitHub, masked). Read-only; nothing is written anywhere.

type Side = { label: string; content: string };

export function CompareDialog() {
  const open = useEditorGroups((s) => s.compareOpen);
  const setOpen = useEditorGroups((s) => s.setCompareOpen);
  const theme = useApp((s) => s.theme);
  const repo = useApp((s) => s.repos.find((r) => r.id === s.activeRepoId));
  const activeTab = useWorkspace((s) => s.activeTab);
  const buffer = useWorkspace((s) => (s.activeTab ? s.buffers[s.activeTab] : undefined));
  const tree = useWorkspace((s) => s.tree);
  const [kind, setKind] = useState<"file" | "commit">("file");
  const [other, setOther] = useState("");
  const [ref, setRef] = useState("");
  const [left, setLeft] = useState<Side | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileId = useId();
  const refId = useId();
  const diffModels = useRef<{ dispose: () => void }[]>([]);
  useEffect(
    () => () => {
      const models = diffModels.current;
      setTimeout(() => models.forEach((m) => m.dispose()), 0);
    },
    [],
  );

  const path = activeTab ? splitKey(activeTab).path : null;
  // (the diff editor, once shown, stays mounted while the workspace is: Monaco's diff widget mustn't be torn down mid-use)
  const close = () => {
    setOpen(false);
    setError(null);
  };
  const compare = async () => {
    if (!repo || !path) return;
    setBusy(true);
    setError(null);
    try {
      if (kind === "file") {
        if (!other) throw new Error("Pick a file to compare with.");
        const f = await api.getFile(repo.id, other);
        setLeft({ label: other, content: f.content });
      } else {
        const r = ref.trim();
        if (!r) throw new Error("Enter a commit SHA or a branch name.");
        const f = await api.getFileAt(repo.id, path, r);
        setLeft({ label: `${path} @ ${r}`, content: f.content });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "That couldn't be read.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={close} width={1100} icon={GitCompareArrows} title={path ? `Compare ${path.split("/").pop()} with…` : "Compare with…"} bleed>
      {!path || !buffer || !repo ? (
        <p className="px-6 py-6 text-body text-muted">Open a file first, then compare it with another file or with itself at another commit.</p>
      ) : (
        <div className="flex flex-col gap-3 px-6 pt-3 pb-5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void compare();
            }}
            className="flex flex-wrap items-end gap-3"
          >
            <div role="radiogroup" aria-label="Compare with" className="flex rounded-md border border-border bg-bg p-0.5">
              {(
                [
                  ["file", "Another file"],
                  ["commit", "This file at a commit"],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={kind === k}
                  tabIndex={kind === k ? 0 : -1}
                  onClick={() => setKind(k)}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                      e.preventDefault();
                      setKind(kind === "file" ? "commit" : "file");
                      (e.currentTarget.parentElement?.querySelector('[aria-checked="false"]') as HTMLElement | null)?.focus();
                    }
                  }}
                  className={`h-7 rounded-sm px-2.5 text-callout font-medium ${kind === k ? "bg-active text-text shadow-sm" : "text-muted hover:text-text"}`}
                >
                  {label}
                </button>
              ))}
            </div>
            {kind === "file" ? (
              <label htmlFor={fileId} className="flex min-w-0 flex-1 flex-col gap-1 text-callout text-muted">
                File
                <select id={fileId} value={other} onChange={(e) => setOther(e.target.value)} className="h-8.5 min-w-0 rounded-field border border-border bg-bg px-2 font-mono text-callout text-text outline-none focus-visible:border-focus">
                  <option value="">Pick a file…</option>
                  {tree
                    .filter((f) => f.path !== path)
                    .map((f) => (
                      <option key={f.path} value={f.path}>
                        {f.path}
                      </option>
                    ))}
                </select>
              </label>
            ) : (
              <label htmlFor={refId} className="flex min-w-0 flex-1 flex-col gap-1 text-callout text-muted">
                Commit SHA or branch
                <input
                  id={refId}
                  value={ref}
                  onChange={(e) => setRef(e.target.value)}
                  placeholder={`e.g. ${repo.defaultBranch} or ${repo.commit || "a1b2c3d"}`}
                  spellCheck={false}
                  className="h-8.5 min-w-0 rounded-field border border-border bg-bg px-2 font-mono text-callout text-text outline-none placeholder:text-dim focus-visible:border-focus"
                />
              </label>
            )}
            <Button type="submit" variant="primary" icon={GitCompareArrows} loading={busy}>
              Compare
            </Button>
          </form>
          <div aria-live="polite">
            {error && (
              <p role="alert" className="text-callout text-error">
                {error}
              </p>
            )}
          </div>
          {left && (
            <>
              <p className="flex flex-wrap justify-between gap-2 font-mono text-caption text-dim">
                <span>Left: {left.label}</span>
                <span>Right: {path} (as open{buffer.content !== buffer.saved ? ", with your edits" : ""})</span>
              </p>
              <div className="h-[min(60vh,560px)] overflow-hidden rounded-md border border-border">
                <DiffEditor
                  original={left.content}
                  modified={buffer.content}
                  language={buffer.language}
                  originalModelPath="codevision-compare/left"
                  modifiedModelPath="codevision-compare/right"
                  keepCurrentOriginalModel
                  keepCurrentModifiedModel
                  theme={EDITOR_THEME}
                  beforeMount={(monaco) => defineCodeVisionTheme(monaco, theme === "dark")}
                  onMount={(editor) => {
                    const { original, modified } = editor.getModel() ?? {};
                    if (original && modified) diffModels.current.push(original, modified);
                  }}
                  options={{ readOnly: true, originalEditable: false, renderSideBySide: true, minimap: { enabled: false }, scrollBeyondLastLine: false, automaticLayout: true, ariaLabel: `Diff: ${left.label} on the left, ${path} on the right` }}
                />
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
