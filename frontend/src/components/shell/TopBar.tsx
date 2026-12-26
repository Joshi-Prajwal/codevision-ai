"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ChevronDown, Compass, FileText, FolderGit2, GitBranch, GitCommitHorizontal, Keyboard, LayoutGrid, LifeBuoy, LogOut, MessageSquare, Monitor, Moon, Search, Settings, ShieldCheck, Sun } from "lucide-react";
import { Avatar, Dropdown, IconButton, Kbd, LogoMark } from "@/components/ui";
import { NotificationsMenu } from "./NotificationsMenu";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { useModKey } from "./shortcuts";
import { TrustChip } from "./TrustChip";
import { LimitNotice } from "./LimitNotice";
import { LayoutControls } from "./LayoutControls";
import { isIdeRoute } from "./ActivityRail";

// The faint highlight on the top bar's floating controls (.sheen) follows the pointer: the position goes into CSS
// variables at most once per frame. CSS turns it off for touch, reduced motion, reduced transparency and Glass 0.
let frame = 0;
function followPointer(e: React.PointerEvent) {
  const el = e.pointerType === "mouse" ? (e.target as Element).closest<HTMLElement>(".sheen") : null;
  if (!el || frame) return;
  const { clientX, clientY } = e;
  frame = requestAnimationFrame(() => {
    frame = 0;
    const r = el.getBoundingClientRect();
    el.style.setProperty("--mx", `${clientX - r.left}px`);
    el.style.setProperty("--my", `${clientY - r.top}px`);
  });
}

export function TopBar() {
  const router = useRouter();
  const mod = useModKey();
  const user = useApp((s) => s.user);
  const repos = useApp((s) => s.repos);
  const queue = useApp((s) => s.queue);
  const activeRepoId = useApp((s) => s.activeRepoId);
  const setActiveRepo = useApp((s) => s.setActiveRepo);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const themePref = useApp((s) => s.themePref);
  const setTheme = useApp((s) => s.setTheme);
  const signOut = useApp((s) => s.signOut);
  const setTourOpen = useApp((s) => s.setTourOpen);
  const setShortcutsOpen = useApp((s) => s.setShortcutsOpen);


  const repo = repos.find((r) => r.id === activeRepoId);
  // The branch and commit the workspace shows (the branch switcher; the freshness bar says the same), never a scan still running.
  const branch = repo?.viewedBranch ?? repo?.defaultBranch;
  const commit = repo?.commit;

  const segment = "flex items-center gap-1.5 self-stretch border-l border-border px-3 text-muted";

  // Security pages are cross-repo: the switcher shows the org scope, or the report's repo.
  const pathname = usePathname();
  const history = pathname === "/history";
  const onSettings = pathname === "/settings";
  const security = pathname === "/security" || pathname.startsWith("/security/") || history;
  const reportRepo = pathname.startsWith("/security/") ? repos.find((r) => r.id === decodeURIComponent(pathname.split("/")[2])) : undefined;
  const reportJob = reportRepo && queue.findLast((j) => j.repoId === reportRepo.id);
  const org = repos.find((r) => r.source === "own" && r.owner !== user?.login)?.owner ?? user?.login ?? "workspace";

  return (
    <header onPointerMove={followPointer} className="flex h-13 shrink-0 items-center gap-4 glass-base max-sm:gap-2 border-b border-border pr-4 pl-3.5 print:hidden">
      <Link
        href="/home"
        aria-label="CodeVision.ai home"
        className="flex shrink-0 items-center gap-2.5 rounded-md py-1 md:w-[170px]"
      >
        <LogoMark size={22} />
        <span className="hidden text-title-3 font-semibold tracking-tight md:inline">
          CodeVision<span className="font-medium text-dim">.ai</span>
        </span>
      </Link>

      {repos.length > 0 && security && (
        <Dropdown
          label={reportRepo ? `Security report: ${reportRepo.fullName}. Switch repository` : `Scope: ${org} · all repositories`}
          className="min-w-0"
          triggerClassName="h-8 min-w-0 overflow-hidden border border-border bg-bg font-mono text-callout text-text"
          menuClassName="min-w-64"
          trigger={
            reportRepo ? (
              <>
                <span className="flex min-w-0 items-center gap-2 self-stretch px-3">
                  <FolderGit2 size={14} className="shrink-0 text-muted" aria-hidden />
                  <span className="truncate">{reportRepo.fullName}</span>
                  <ChevronDown size={12} className="shrink-0 text-muted lg:hidden" aria-hidden />
                </span>
                <span className={cn(segment, "hidden pr-2.5 sm:flex")}>
                  <GitCommitHorizontal size={13} aria-hidden />
                  {reportJob?.commit ?? reportRepo.commit}
                  <ChevronDown size={12} aria-hidden />
                </span>
              </>
            ) : (
              <span className="flex min-w-0 items-center gap-2 self-stretch px-3">
                <LayoutGrid size={14} className="shrink-0 text-muted" aria-hidden />
                <span className="truncate">
                  {org} <span className="text-dim">·</span> all repositories
                </span>
                <ChevronDown size={12} className="shrink-0 text-muted" aria-hidden />
              </span>
            )
          }
          items={[
            { label: `${org} · all repositories`, icon: LayoutGrid, checked: !reportRepo, onSelect: () => router.push(history ? "/history" : "/security") },
            { type: "separator" },
            { type: "label", label: history ? "Show history for" : "Security reports" },
            ...repos.map((r) => ({
              label: r.fullName,
              icon: FolderGit2,
              checked: history ? undefined : r.id === reportRepo?.id,
              onSelect: () => router.push(history ? `/history?repo=${encodeURIComponent(r.id)}` : `/security/${r.id}`),
            })),
          ]}
        />
      )}

      {repos.length > 0 && !security && !onSettings && (
        <Dropdown
          label={repo && branch ? `${repo.fullName}, branch ${branch}${commit ? ` at ${commit}` : ""}. Switch repository` : "Switch repository"}
          className="min-w-0"
          triggerClassName="h-8 min-w-0 overflow-hidden border border-border bg-bg font-mono text-callout text-text"
          menuClassName="min-w-64"
          trigger={
            <>
              <span className="flex min-w-0 items-center gap-2 self-stretch px-3">
                <FolderGit2 size={14} className="shrink-0 text-muted" aria-hidden />
                <span className="truncate">{repo?.fullName ?? "Select repository"}</span>
                <ChevronDown size={12} className="shrink-0 text-muted lg:hidden" aria-hidden />
              </span>
              {branch && (
                <span className={cn(segment, "hidden sm:flex")}>
                  <GitBranch size={13} aria-hidden />
                  {branch}
                </span>
              )}
              {commit && (
                <span className={cn(segment, "hidden pr-2.5 lg:flex")}>
                  <GitCommitHorizontal size={13} aria-hidden />
                  {commit}
                  <ChevronDown size={12} aria-hidden />
                </span>
              )}
            </>
          }
          items={[
            { type: "label", label: "Repositories" },
            ...repos.map((r) => ({
              label: r.fullName,
              icon: FolderGit2,
              checked: r.id === activeRepoId,
              onSelect: () => setActiveRepo(r.id),
            })),
          ]}
        />
      )}

      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        className={cn(
          "sheen mx-auto hidden h-8 w-full max-w-[420px] items-center gap-2.5 rounded-md border border-border bg-bg pr-2 pl-3 md:flex",
          "text-body text-dim transition-colors hover:border-border-stronger",
        )}
      >
        <Search size={15} aria-hidden />
        <span className="flex-1 truncate text-left">{onSettings ? "Search settings, files, commands…" : "Search files, findings, commands…"}</span>
        <span className="flex gap-0.5">
          <Kbd>{mod}</Kbd>
          <Kbd>K</Kbd>
        </span>
      </button>

      <div className="ml-auto flex shrink-0 items-center gap-1.5 md:ml-0">
        {isIdeRoute(pathname) && <LayoutControls />}
        <LimitNotice />
        <TrustChip />
        <IconButton icon={Search} label="Search" shortcut={`${mod}+K`} className="md:hidden" onClick={() => setPaletteOpen(true)} />
        <Dropdown
          label="Help"
          align="end"
          triggerClassName="relative size-8 justify-center rounded-md text-muted after:absolute hover:text-text max-sm:after:-inset-1.5"
          trigger={<LifeBuoy size={16} aria-hidden />}
          items={[
            { label: "Take the tour", icon: Compass, onSelect: () => setTourOpen(true) },
            { label: "Keyboard shortcuts", icon: Keyboard, onSelect: () => setShortcutsOpen(true) },
            { label: "Send feedback", icon: MessageSquare, onSelect: () => router.push("/settings?section=feedback") },
            { type: "separator" },
            { label: "Terms of Service", icon: FileText, onSelect: () => router.push("/legal/terms") },
            { label: "Privacy Policy", icon: FileText, onSelect: () => router.push("/legal/privacy") },
          ]}
        />
        <NotificationsMenu />

        {user && (
          <Dropdown
            label="Account menu"
            align="end"
            triggerClassName="size-8 justify-center rounded-full"
            trigger={<Avatar name={user.name} src={user.avatarUrl} />}
            header={
              <div>
                <p className="text-body font-medium">{user.name}</p>
                <p className="font-mono text-caption text-muted">@{user.login}</p>
              </div>
            }
            items={[
              { label: "Settings", icon: Settings, onSelect: () => router.push("/settings") },
              ...(user.admin ? [{ label: "Admin", icon: ShieldCheck, onSelect: () => router.push("/admin") }] : []),
              { type: "separator" },
              { type: "label", label: "Theme" },
              { label: "System", icon: Monitor, checked: themePref === "system", onSelect: () => setTheme("system") },
              { label: "Dark", icon: Moon, checked: themePref === "dark", onSelect: () => setTheme("dark") },
              { label: "Light", icon: Sun, checked: themePref === "light", onSelect: () => setTheme("light") },
              { type: "separator" },
              {
                label: "Sign out",
                icon: LogOut,
                danger: true,
                onSelect: async () => {
                  await signOut();
                  router.push("/login");
                },
              },
            ]}
          />
        )}
      </div>


    </header>
  );
}
