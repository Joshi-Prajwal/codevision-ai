"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Bug, FolderGit2, GitBranch, GitPullRequest, History, LayoutDashboard, Search, Settings, ShieldAlert, Sparkles, type LucideIcon } from "lucide-react";
import { Tooltip } from "@/components/ui";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { useSourceControl } from "@/store/sourceControl";
import { useWorkspace } from "@/store/workspace";
import { useModKey } from "./shortcuts";

type RailItem =
  | { kind: "link"; label: string; icon: LucideIcon; href: string }
  | { kind: "explorer"; label: string; icon: LucideIcon }
  | { kind: "search"; label: string; icon: LucideIcon }
  | { kind: "scm"; label: string; icon: LucideIcon }
  | { kind: "pulls"; label: string; icon: LucideIcon }
  | { kind: "ai"; label: string; icon: LucideIcon; tab: "findings" | "chat" };

const top: RailItem[] = [
  { kind: "link", label: "Dashboard", icon: LayoutDashboard, href: "/home" },
  { kind: "explorer", label: "Repositories", icon: FolderGit2 },
  { kind: "search", label: "Search", icon: Search },
  { kind: "scm", label: "Source Control", icon: GitBranch },
  { kind: "pulls", label: "Pull Requests", icon: GitPullRequest },
  { kind: "ai", label: "Findings", icon: Bug, tab: "findings" },
  { kind: "link", label: "Security", icon: ShieldAlert, href: "/security" },
  { kind: "ai", label: "AI Assistant", icon: Sparkles, tab: "chat" },
  { kind: "link", label: "History", icon: History, href: "/history" },
];
const bottom: RailItem[] = [{ kind: "link", label: "Settings", icon: Settings, href: "/settings" }];

/** Routes that show the IDE panels (explorer, AI panel, bottom panel). Fix review is full-width. */
export const isIdeRoute = (pathname: string) => pathname.startsWith("/workspace") && !pathname.startsWith("/workspace/fix");

export function ActivityRail() {
  const pathname = usePathname();
  const router = useRouter();
  const mod = useModKey();
  const { panels, setPanel, sidebarView, showSidebarView, setSidebarViewOpen } = useApp();
  // The changed files in the open repository's working copy (the source control view's badge).
  const repoId = useApp((s) => s.activeRepoId);
  const changed = useSourceControl((s) => (repoId ? (s.byRepo[repoId]?.changed ?? 0) : 0));
  const loadChanges = useSourceControl((s) => s.load);
  useEffect(() => {
    if (repoId) void loadChanges(repoId);
  }, [repoId, loadChanges]);
  const aiTab = useWorkspace((s) => s.aiTab);
  const ide = isIdeRoute(pathname);

  const activate = (item: Exclude<RailItem, { kind: "link" }>) => {
    if (item.kind === "explorer" || item.kind === "search" || item.kind === "scm" || item.kind === "pulls") {
      if (ide) showSidebarView(item.kind);
      else setSidebarViewOpen(item.kind);
    } else if (ide && panels.ai && aiTab === item.tab) {
      setPanel("ai", false);
    } else {
      useWorkspace.setState({ aiTab: item.tab });
      setPanel("ai", true);
    }
    // Outside the IDE, these items open the workspace with the chosen panel visible.
    if (!ide) router.push("/workspace");
  };

  const render = (item: RailItem) => {
    const active =
      item.kind === "link" ? pathname.startsWith(item.href)
      : item.kind === "explorer" || item.kind === "search" || item.kind === "scm" || item.kind === "pulls" ? ide && panels.sidebar && sidebarView === item.kind
      : ide && panels.ai && aiTab === item.tab;
    const ai = item.kind === "ai" && item.tab === "chat";
    const className = cn(
      "relative flex size-10 items-center justify-center rounded-md transition-colors after:absolute max-sm:after:-inset-0.5", // (44 x 44 to hit on a phone)
      "before:absolute before:top-2.5 before:-left-2 before:h-5 before:w-0.5 before:rounded-full before:transition-colors",
      active
        ? ai
          ? "bg-ai/12 text-ai before:bg-ai"
          : "bg-accent/12 text-link before:bg-accent"
        : ai
          ? "text-muted before:bg-transparent hover:bg-hover hover:text-ai"
          : "text-muted before:bg-transparent hover:bg-hover hover:text-text",
    );
    const shortcut = item.kind === "ai" ? `${mod === "⌘" ? "⌥" : "Alt"}+B` : item.kind === "explorer" ? `${mod}+B` : item.kind === "scm" ? `${mod}+Shift+G` : undefined;
    const count = item.kind === "scm" ? changed : 0;
    const icon = (
      <>
        <item.icon size={20} aria-hidden />
        {count > 0 && (
          <span aria-hidden className="absolute right-0.5 bottom-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-caption leading-none font-semibold text-bg">
            {count > 99 ? "99+" : count}
          </span>
        )}
      </>
    );
    const label = count > 0 ? `${item.label}, ${count} changed file${count === 1 ? "" : "s"}` : item.label;
    return (
      <li key={item.label}>
        <Tooltip content={item.label} shortcut={shortcut} side="right" decorative>
          {item.kind === "link" ? (
            <Link href={item.href} aria-label={label} aria-current={active ? "page" : undefined} className={className}>
              {icon}
            </Link>
          ) : (
            <button type="button" aria-label={label} aria-pressed={active} onClick={() => activate(item)} className={className}>
              {icon}
            </button>
          )}
        </Tooltip>
      </li>
    );
  };

  return (
    <nav aria-label="Activity" className="flex w-14 shrink-0 flex-col items-center justify-between glass-base border-r border-border py-3 print:hidden">
      <ul className="flex flex-col items-center gap-1">{top.map(render)}</ul>
      <ul className="flex flex-col items-center gap-1">{bottom.map(render)}</ul>
    </nav>
  );
}
