"use client";

import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { LoaderCircle, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { Tooltip } from "./Tooltip";

type Variant = "primary" | "secondary" | "outline" | "ghost" | "danger" | "ai" | "success" | "sunken" | "inverse";
type Size = "sm" | "md" | "lg" | "xl";

const variants: Record<Variant, string> = {
  primary: "bg-accent text-on-accent hover:bg-accent-strong",
  secondary: "bg-elevated text-text border border-border hover:bg-hover",
  outline: "text-text border border-border-strong hover:bg-hover",
  ghost: "text-muted hover:bg-hover hover:text-text",
  danger: "bg-error/12 text-error border border-error/30 hover:bg-error/16",
  ai: "text-ai border border-ai/35 hover:bg-ai/10",
  success: "bg-success text-on-success font-semibold hover:bg-success-strong",
  sunken: "bg-sunken text-text border border-border-strong hover:bg-hover hover:border-border-stronger",
  inverse: "bg-inverse text-on-inverse border border-inverse-border hover:bg-inverse-hover",
};

const sizes: Record<Size, string> = {
  sm: "h-7 px-2.5 gap-1.5 text-callout",
  md: "h-9 px-3.5 gap-2 text-body",
  lg: "h-11 px-4 gap-2.5 text-body",
  xl: "h-12 sm:h-11 px-4 gap-2.5 text-body", // full-width primary actions (auth, onboarding)
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  icon?: LucideIcon;
  iconRight?: LucideIcon;
  children?: ReactNode;
}

export function Button({
  variant = "secondary",
  size = "md",
  loading,
  icon: Icon,
  iconRight: IconRight,
  className,
  children,
  disabled,
  type = "button",
  onClick,
  ...props
}: ButtonProps) {
  const iconSize = size === "sm" ? 14 : 16;
  return (
    <button
      type={type}
      // While loading, stay focusable (a natively disabled button drops focus to <body>)
      // but ignore clicks.
      disabled={disabled && !loading}
      aria-disabled={loading || undefined}
      aria-busy={loading || undefined}
      onClick={(e) => {
        if (loading) return e.preventDefault();
        onClick?.(e);
      }}
      className={cn(
        "inline-flex items-center justify-center rounded-md font-medium whitespace-nowrap select-none",
        // No opacity here: a button that has just been enabled (the dialog's Save once keys are pressed) must show its real colours
        // at once. Fading it in from the disabled 50 % leaves it half-transparent until a later frame (contrast 1.76:1 meanwhile).
        "transition-[background-color,border-color,color,box-shadow,transform] active:scale-[.98]",
        // A loading button stays fully visible; only a truly disabled one dims.
        loading ? "cursor-progress" : "disabled:opacity-50 disabled:pointer-events-none",
        variants[variant],
        sizes[size],
        className,
      )}
      {...props}
    >
      {loading ? <LoaderCircle size={iconSize} className="animate-spin" aria-hidden /> : Icon && <Icon size={iconSize} aria-hidden />}
      {children}
      {IconRight && !loading && <IconRight size={iconSize} aria-hidden />}
    </button>
  );
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  /** Accessible name; also shown as the tooltip. */
  label: string;
  shortcut?: string;
  tooltipSide?: "top" | "bottom" | "left" | "right";
  active?: boolean;
  size?: "sm" | "md" | "lg";
  ref?: Ref<HTMLButtonElement>;
}

const iconButtonSizes = { sm: "size-6", md: "size-8", lg: "size-10" };
// The hit area, drawn by an invisible ::after around the visible button: at least 28 x 28 on desktop and 44 x 44 below
// 640 px (Apple's minimums), with no change to what is seen or to the layout.
const hitAreas = { sm: "after:-inset-0.5 max-sm:after:-inset-2.5", md: "max-sm:after:-inset-1.5", lg: "max-sm:after:-inset-0.5" };
const iconSizes = { sm: 14, md: 16, lg: 20 };

export function IconButton({
  icon: Icon,
  label,
  shortcut,
  tooltipSide = "bottom",
  active,
  size = "md",
  className,
  type = "button",
  ...props
}: IconButtonProps) {
  return (
    <Tooltip content={label} shortcut={shortcut} side={tooltipSide} decorative>
      <button
        type={type}
        aria-label={label}
        aria-pressed={active}
        data-icon-button
        className={cn(
          "relative inline-flex items-center justify-center rounded-md transition-colors after:absolute",
          hitAreas[size],
          "disabled:opacity-50 disabled:pointer-events-none",
          active ? "text-text bg-active" : "text-muted hover:text-text hover:bg-hover",
          iconButtonSizes[size],
          className,
        )}
        {...props}
      >
        <Icon size={iconSizes[size]} aria-hidden />
      </button>
    </Tooltip>
  );
}
