import { cn } from "@/lib/cn";

const tones = {
  ai: "bg-ai",
  warning: "bg-warning",
  info: "bg-info",
  success: "bg-success",
  error: "bg-error",
  muted: "bg-muted",
};
const thickness = { 2: "h-0.5", 3: "h-0.75", 4: "h-1" };

/** Determinate when `value` is given (0–100); indeterminate otherwise. */
export function ProgressBar({
  value,
  label,
  tone = "muted",
  size = 4,
  className,
}: {
  value?: number;
  label: string;
  tone?: keyof typeof tones;
  size?: keyof typeof thickness;
  className?: string;
}) {
  const determinate = value !== undefined;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={determinate ? Math.round(value) : undefined}
      className={cn("w-full overflow-hidden rounded-full bg-border", thickness[size], className)}
    >
      <div
        className={cn(
          "h-full rounded-full",
          tones[tone],
          determinate ? "w-full origin-left transition-transform duration-220" : "w-2/5 animate-shimmer",
        )}
        style={determinate ? { transform: `scaleX(${Math.max(0, Math.min(100, value)) / 100})` } : undefined}
      />
    </div>
  );
}
