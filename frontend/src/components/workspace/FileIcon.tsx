import { File, FileCode2, FileJson, FileText, Settings2 } from "lucide-react";
import { cn } from "@/lib/cn";

const ext = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : name.toLowerCase());

const codeColor: Record<string, string> = {
  py: "text-lang-python",
  ts: "text-lang-typescript",
  tsx: "text-lang-typescript",
  js: "text-lang-javascript",
  jsx: "text-lang-javascript",
  go: "text-lang-go",
  rs: "text-lang-rust",
  css: "text-lang-css",
  sql: "text-lang-sql",
  sh: "text-lang-shell",
};

/** Line icon per file type, coloured by language (design tokens only). */
export function FileIcon({ name, className, size = 14 }: { name: string; className?: string; size?: number }) {
  const e = ext(name);
  if (codeColor[e]) return <FileCode2 size={size} className={cn(codeColor[e], className)} aria-hidden />;
  if (e === "json") return <FileJson size={size} className={cn("text-sev-medium", className)} aria-hidden />;
  if (e === "md" || e === "txt") return <FileText size={size} className={cn("text-info", className)} aria-hidden />;
  if (["toml", "yaml", "yml", "ini", "example", "dockerfile", "mod", "cfg", "lock"].includes(e) || name === "Dockerfile")
    return <Settings2 size={size} className={cn("text-muted", className)} aria-hidden />;
  return <File size={size} className={cn("text-dim", className)} aria-hidden />;
}
