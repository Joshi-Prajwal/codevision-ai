"use client";

import { useState } from "react";
import { ChevronDown, Download, FileJson, FileSpreadsheet, FileText, ShieldCheck } from "lucide-react";
import { Dropdown } from "@/components/ui";
import * as api from "@/services/api";
import type { ExportFormat } from "@/lib/types";
import { cn } from "@/lib/cn";
import { CodeScanningDialog } from "./CodeScanningDialog";

const FORMATS: { format: ExportFormat; label: string; hint: string; icon: typeof FileText }[] = [
  { format: "sarif", label: "SARIF 2.1.0", hint: "For code-scanning tools", icon: FileJson },
  { format: "csv", label: "CSV", hint: "For spreadsheets", icon: FileSpreadsheet },
  { format: "json", label: "JSON", hint: "Everything, structured", icon: FileText },
];

/**
 * Download a scan's findings: SARIF 2.1.0, CSV or JSON. Every status is included (open, dismissed with its reason, resolved), secrets and
 * proof-of-concept text are masked by the server. Mock mode downloads a small sample file instead. With `codeScanning` (the
 * repository's current scan), it also offers the upload of the open findings to GitHub code scanning.
 */
export function ExportMenu({
  repoId,
  scanId,
  label = "Export findings",
  className,
  compact = false,
  codeScanning = false,
}: {
  repoId: string;
  scanId?: string | null;
  label?: string;
  className?: string;
  compact?: boolean;
  codeScanning?: boolean;
}) {
  const [uploading, setUploading] = useState(false);
  return (
    <>
      <Dropdown
        label={label}
        align="end"
        triggerClassName={cn(
          compact ? "h-7 gap-1.5 px-2 text-callout text-muted hover:text-text" : "h-9 gap-2 border border-border-strong px-3.5 text-body font-medium text-text hover:bg-hover",
          className,
        )}
        trigger={
          <>
            <Download size={compact ? 13 : 16} aria-hidden />
            {compact ? <span className="sr-only">{label}</span> : <span>Export</span>}
            <ChevronDown size={12} className="text-dim" aria-hidden />
          </>
        }
        items={[
          { type: "label", label: "Findings of this scan" },
          ...FORMATS.map((f) => ({ label: `${f.label} · ${f.hint}`, icon: f.icon, onSelect: () => api.downloadFindings({ repoId, scanId }, f.format) })),
          ...(codeScanning ? [{ type: "separator" as const }, { label: "Upload to GitHub code scanning…", icon: ShieldCheck, onSelect: () => setUploading(true) }] : []),
        ]}
        menuClassName="min-w-72"
      />
      {uploading && <CodeScanningDialog repoId={repoId} onClose={() => setUploading(false)} />}
    </>
  );
}
