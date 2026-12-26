"use client";

// The open file changed on GitHub while it has unsaved edits. Nothing is overwritten: the edits stay, and the person chooses.
// Reload takes GitHub's text, Keep mine makes GitHub's text the base (so the edit is the difference), Compare shows both.

import { useState } from "react";
import { FileDiff, TriangleAlert } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import { useWorkspace, type FileKey } from "@/store/workspace";
import { SideBySide } from "./FreshnessBar";

export function ExternalChange({ fileKey }: { fileKey: FileKey }) {
  const external = useWorkspace((s) => s.external[fileKey]);
  const mine = useWorkspace((s) => s.buffers[fileKey]?.content ?? "");
  const keepMine = useWorkspace((s) => s.keepMine);
  const takeTheirs = useWorkspace((s) => s.takeTheirs);
  const [comparing, setComparing] = useState(false);
  if (!external) return null;
  const deleted = external.content === null;
  const name = fileKey.slice(fileKey.indexOf(":") + 1).split("/").pop();
  return (
    <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-warning/30 bg-warning/8 px-4 py-2 text-callout text-text">
      <TriangleAlert size={14} className="shrink-0 text-warning" aria-hidden />
      <span className="min-w-0 flex-1 text-pretty">
        {deleted ? `${name} was deleted on GitHub. Your unsaved edits are kept.` : "This file changed on GitHub. Your unsaved edits are kept."}
      </span>
      <span className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" onClick={() => takeTheirs(fileKey)}>
          {deleted ? "Close" : "Reload"}
        </Button>
        <Button size="sm" variant="outline" onClick={() => keepMine(fileKey)}>
          Keep mine
        </Button>
        {!deleted && (
          <Button size="sm" variant="outline" icon={FileDiff} onClick={() => setComparing(true)}>
            Compare
          </Button>
        )}
      </span>
      <Modal open={comparing} onClose={() => setComparing(false)} title={`Compare ${name}`} description="Read-only. Your version on the left, GitHub's on the right." icon={FileDiff} width={1040} bleed>
        {external.content !== null && <SideBySide left={mine} right={external.content} label={`Comparison of ${name}: your version and GitHub's`} />}
      </Modal>
    </div>
  );
}
