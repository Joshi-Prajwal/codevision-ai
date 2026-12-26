import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export function Card({
  title,
  description,
  actions,
  className,
  children,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <section className={cn("card rounded-lg border border-border", className)}>
      {(title || actions) && (
        <header className="flex items-start gap-3 px-4 pt-4">
          <div className="min-w-0 flex-1">
            {title && <h3 className="text-body font-semibold">{title}</h3>}
            {description && <p className="mt-0.5 text-callout text-muted">{description}</p>}
          </div>
          {actions}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}
