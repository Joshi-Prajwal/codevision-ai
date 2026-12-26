import type { ReactNode } from "react";
import {
  BadgeCheck,
  Braces,
  Check,
  CircleAlert,
  Info,
  OctagonAlert,
  Radar,
  ScanSearch,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/cn";
import type { Engine, Evidence, ScanStatus, Severity } from "@/lib/types";

type Tone = "neutral" | "ai" | "success" | "warning" | "error" | "info";

const tones: Record<Tone, string> = {
  neutral: "text-muted bg-hover border-border",
  ai: "text-ai bg-ai/12 border-ai/25",
  success: "text-success bg-success/12 border-success/25",
  warning: "text-warning bg-warning/12 border-warning/25",
  error: "text-error bg-error/12 border-error/25",
  info: "text-info bg-info/12 border-info/25",
};

export function Badge({
  tone = "neutral",
  icon: Icon,
  className,
  children,
}: {
  tone?: Tone;
  icon?: LucideIcon;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1 rounded-sm border px-1.5 text-caption font-medium whitespace-nowrap",
        tones[tone],
        className,
      )}
    >
      {Icon && <Icon size={12} aria-hidden />}
      {children}
    </span>
  );
}

// ── Severity ─────────────────────────────────────────────────

export const severityMeta: Record<Severity, { label: string; icon: LucideIcon; text: string; bg: string; dot: string }> = {
  critical: { label: "Critical", icon: OctagonAlert, text: "text-sev-critical", bg: "bg-sev-critical/12 border-sev-critical/25", dot: "bg-sev-critical" },
  high: { label: "High", icon: TriangleAlert, text: "text-sev-high", bg: "bg-sev-high/12 border-sev-high/25", dot: "bg-sev-high" },
  medium: { label: "Medium", icon: CircleAlert, text: "text-sev-medium", bg: "bg-sev-medium/12 border-sev-medium/25", dot: "bg-sev-medium" },
  low: { label: "Low", icon: Info, text: "text-sev-low", bg: "bg-sev-low/12 border-sev-low/25", dot: "bg-sev-low" },
  info: { label: "Info", icon: Info, text: "text-sev-info", bg: "bg-sev-info/12 border-sev-info/25", dot: "bg-sev-info" },
};

export function SeverityBadge({ severity, className }: { severity: Severity; className?: string }) {
  const m = severityMeta[severity];
  return (
    <span className={cn("inline-flex h-5 items-center gap-1 rounded-sm border px-1.5 text-caption font-semibold", m.text, m.bg, className)}>
      <m.icon size={12} aria-hidden />
      {m.label}
    </span>
  );
}

export function SeverityDot({ severity, className }: { severity: Severity; className?: string }) {
  const m = severityMeta[severity];
  return (
    <span className={cn("inline-block size-2 shrink-0 rounded-full", m.dot, className)} role="img" aria-label={`${m.label} severity`} />
  );
}

// ── Evidence tier (exactly one per finding) ──────────────────

export const evidenceMeta: Record<Evidence, { label: string; icon: LucideIcon; hint: string; className: string }> = {
  deterministic: {
    label: "Deterministic rule",
    icon: Braces,
    hint: "A deterministic rule found this: a fixed pattern, no model. Its rule id is shown with the finding.",
    className: "text-ev-deterministic bg-ev-deterministic/10 border-ev-deterministic/25",
  },
  ai: {
    label: "AI suggestion",
    icon: Sparkles,
    hint: "The analysis engine's opinion — verify before acting.",
    className: "text-ev-ai bg-ev-ai/12 border-ev-ai/25",
  },
  validated: {
    label: "Validated",
    icon: ShieldCheck,
    hint: "Proven in the sandbox with a proof-of-concept or passing tests.",
    className: "text-ev-validated bg-ev-validated/12 border-ev-validated/25",
  },
};

export function EvidenceBadge({ evidence, className }: { evidence: Evidence; className?: string }) {
  const m = evidenceMeta[evidence];
  return (
    <span title={m.hint} className={cn("inline-flex h-5 items-center gap-1 rounded-sm border px-1.5 text-caption font-medium", m.className, className)}>
      <m.icon size={12} aria-hidden />
      {m.label}
    </span>
  );
}

/** A deterministic rule matched the same finding. Corroboration only: it never changes the finding's evidence tier. */
export function ConfirmedByRuleBadge({ rules, className }: { rules: { ruleId: string }[]; className?: string }) {
  const ids = rules.map((r) => r.ruleId).join(", ");
  return (
    <span
      title={`Also matched by rule ${ids}. The evidence tier stays the finding's own.`}
      className={cn("inline-flex h-5 items-center gap-1 rounded-sm border border-border px-1.5 text-caption font-medium text-muted", className)}
    >
      <BadgeCheck size={12} aria-hidden />
      Confirmed by rule
    </span>
  );
}

// ── Engine ───────────────────────────────────────────────────

export const engineMeta: Record<Engine, { label: string; icon: LucideIcon }> = {
  review: { label: "Review", icon: ScanSearch },
  security: { label: "Security", icon: Radar },
};

export function EngineBadge({ engine, className }: { engine: Engine; className?: string }) {
  const m = engineMeta[engine];
  return (
    <Badge icon={m.icon} className={className}>
      {m.label}
    </Badge>
  );
}

// ── Scan status ──────────────────────────────────────────────

type StatusTone = "muted" | "ai" | "warning" | "info" | "success" | "error";

export const statusMeta: Record<ScanStatus, { label: string; tone: StatusTone; running?: boolean }> = {
  queued: { label: "Queued", tone: "muted" },
  waiting_local: { label: "Waiting for local model", tone: "muted" },
  cloning: { label: "Cloning", tone: "muted", running: true },
  reviewing: { label: "Reviewing", tone: "ai", running: true },
  security: { label: "Security scan", tone: "warning", running: true },
  validating: { label: "Validating", tone: "info", running: true },
  done: { label: "Done", tone: "success" },
  failed: { label: "Failed", tone: "error" },
  cancelled: { label: "Cancelled", tone: "muted" },
};

/** Colour family for a status — shared by pills and progress bars. */
export const statusTone = (status: ScanStatus) => statusMeta[status].tone;

const pillTone: Record<StatusTone, string> = {
  muted: "text-muted bg-muted/12",
  ai: "text-ai bg-ai/12",
  warning: "text-warning bg-warning/12",
  info: "text-info bg-info/12",
  success: "text-success bg-success/12",
  error: "text-error bg-error/12",
};

export function StatusPill({ status, className }: { status: ScanStatus; className?: string }) {
  const m = statusMeta[status];
  return (
    <span
      className={cn(
        "inline-flex h-5.5 items-center gap-1.5 rounded-sm px-2 text-callout font-medium whitespace-nowrap transition-colors duration-180",
        pillTone[m.tone],
        className,
      )}
    >
      {status === "done" ? (
        <Check size={12} strokeWidth={2.4} aria-hidden />
      ) : status === "queued" || status === "cancelled" ? (
        <span className="size-1.5 rounded-full border-[1.5px] border-current" aria-hidden />
      ) : (
        <span className={cn("size-1.5 rounded-full bg-current", m.running && "animate-pulse")} aria-hidden />
      )}
      {m.label}
    </span>
  );
}
