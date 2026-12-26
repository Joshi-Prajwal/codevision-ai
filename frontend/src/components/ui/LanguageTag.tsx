import { cn } from "@/lib/cn";

const colors: Record<string, string> = {
  go: "bg-lang-go",
  python: "bg-lang-python",
  rust: "bg-lang-rust",
  typescript: "bg-lang-typescript",
  javascript: "bg-lang-javascript",
  hcl: "bg-lang-hcl",
  shell: "bg-lang-shell",
  css: "bg-lang-css",
  sql: "bg-lang-sql",
  other: "bg-border-stronger",
};

export const languageColor = (language: string) => colors[language.toLowerCase()] ?? "bg-lang-other";

/** Coloured dot + language name. */
export function LanguageTag({ language, className }: { language: string; className?: string }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-callout text-muted", className)}>
      <span className={cn("size-2 shrink-0 rounded-full", languageColor(language))} aria-hidden />
      <span className="truncate">{language}</span>
    </span>
  );
}
