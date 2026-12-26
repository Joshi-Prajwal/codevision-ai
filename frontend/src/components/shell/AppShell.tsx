"use client";

import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Group, Panel, Separator, usePanelRef, type PanelImperativeHandle } from "react-resizable-panels";
import { cn } from "@/lib/cn";
import { prefersReducedMotion } from "@/lib/motion";
import { useLayoutSync } from "@/lib/workbenchLayout";
import { useApp, type PanelName } from "@/store/app";
import { ActivityRail, isIdeRoute } from "./ActivityRail";
import { CommandPalette } from "./CommandPalette";
import { ShortcutsModal } from "./ShortcutsModal";
import { ScrollEdge, toast } from "@/components/ui";
import * as api from "@/services/api";
import { totalFindings } from "@/lib/format";
import { useSettings } from "@/store/settings";
import { useWorkspace } from "@/store/workspace";
import { AIPanel } from "@/components/workspace/AIPanel";
import { BottomPanel } from "@/components/workspace/BottomPanel";
import { Explorer } from "@/components/workspace/Explorer";
import { PullRequests } from "@/components/workspace/PullRequests";
import { SourceControl } from "@/components/workspace/SourceControl";
import { ValidationDrawer } from "@/components/workspace/ValidationDrawer";
import { UntrustedDetails } from "@/components/workspace/UntrustedNotice";
import { StatusBar } from "./StatusBar";
import { TopBar } from "./TopBar";
import { Tour } from "@/components/tour/Tour";
import { useShellShortcuts } from "./shortcuts";
import { attachMockControl } from "@/lib/mockControl";
import "@/store/sync"; // registers what a finished scan and a head event do
import { SearchView } from "@/components/workspace/SearchView";

// Panel contents manage their own scrolling; the panel itself never scrolls.
const clip = { overflow: "hidden" } as const;

/** True while a panel handle is being dragged or moved with the keyboard: a panel the library collapses then is the person's doing.
 * (Its own start-up layout also collapses and expands panels; that is never the person's choice and is never saved.) */
let handleActive = false;
function useHandleActive() {
  useEffect(() => {
    const onHandle = (e: Event) => e.target instanceof Element && !!e.target.closest("[data-separator]");
    const down = (e: Event) => (handleActive = onHandle(e));
    const up = () => (handleActive = false);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", down, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
    document.addEventListener("keyup", up, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", down, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
      document.removeEventListener("keyup", up, true);
    };
  }, []);
}

const SidebarView = ({ view }: { view: "search" | "scm" | "pulls" }) => (view === "search" ? <SearchView /> : view === "scm" ? <SourceControl /> : <PullRequests />);

/** Keep a collapsible panel in sync with its visibility flag in the store (both directions). */
// Phones: the IDE has no room for the AI panel beside the editor (the rail and the editor's minimum fill the screen), so
// there it opens as a drawer over the editor, as the design's narrow layouts do.
const PHONE = "(max-width: 767px)";
function usePhone(): boolean {
  return useSyncExternalStore(
    (on) => {
      const mq = window.matchMedia(PHONE);
      mq.addEventListener("change", on);
      return () => mq.removeEventListener("change", on);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}

function useCollapsible(name: PanelName, mounted: boolean, side: "left" | "right" | "bottom") {
  const ref = usePanelRef();
  const elementRef = useRef<HTMLDivElement | null>(null);
  const open = useApp((s) => s.panels[name]);
  const setPanel = useApp((s) => s.setPanel);
  useEffect(() => {
    const panel = ref.current;
    if (!panel || panel.isCollapsed() === !open) return;
    if (open) {
      panel.expand();
      // Opened by its toggle or shortcut (a drag has already resized it, so it never gets here): the content slides in
      // from the panel's edge with opacity, 240 ms. Transform only, never while drag-resizing, nothing under reduced motion.
      const content = elementRef.current?.firstElementChild;
      if (content && !prefersReducedMotion()) {
        const from = side === "left" ? "translateX(-12px)" : side === "right" ? "translateX(12px)" : "translateY(12px)";
        content.animate([{ opacity: 0, transform: from }, { opacity: 1, transform: "none" }], { duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)" });
      }
    } else panel.collapse();
  }, [open, ref, mounted, name, side]);
  // Only sync when the user drags a panel to/from zero — plain relayouts (window resize)
  // must not re-open a panel the store just closed. (Dragged open or shut is the person's choice: the layout saves it.)
  const onResize = (size: { inPixels: number }, _id: unknown, prev?: { inPixels: number }) => {
    // The first size, once the group has its layout: a panel that starts closed (the bottom panel for a new user) collapses
    // now; a collapse asked for before the layout existed did nothing.
    if (!prev && size.inPixels > 0 && !useApp.getState().panels[name]) return ref.current?.collapse();
    if (prev && prev.inPixels > 0 !== size.inPixels > 0 && handleActive) setPanel(name, size.inPixels > 0, "user");
  };
  // A collapsed panel is 0px tall/wide but its controls would still be tabbable and read out.
  return { panelRef: ref as React.RefObject<PanelImperativeHandle | null>, elementRef, onResize, collapsible: true, collapsedSize: 0, style: clip, inert: !open };
}

function Handle({ vertical }: { vertical?: boolean }) {
  return (
    <Separator
      className={cn(
        "bg-border outline-none transition-colors",
        "data-[separator=hover]:bg-accent data-[separator=active]:bg-accent data-[separator=focus]:bg-accent",
        vertical ? "h-px" : "w-px",
      )}
    />
  );
}

/** Reloading or closing the browser tab would drop unsaved edits (incl. approved fixes): ask first. */
function useUnsavedGuard() {
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (Object.values(useWorkspace.getState().buffers).some((b) => b.content !== b.saved)) e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);
}

/**
 * When a scan finishes, add an in-app notification and show one quiet toast.
 */
function useScanNotifications() {
  useEffect(
    () =>
      useApp.subscribe((state, prev) => {
        for (const job of state.queue) {
          const before = prev.queue.find((j) => j.id === job.id);
          if (!before || before.status === job.status) continue;
          const repo = state.repos.find((r) => r.id === job.repoId);
          if (!repo) continue;
          const s = useSettings.getState();
          const notify = { scanCompleted: s["notifications.scanCompleted"], criticalFinding: s["notifications.criticalFinding"], validationDone: s["notifications.validationDone"] };
          if (LIVE) {
            // Live: a finding count only when an engine really ran; a stage that stopped early says so.
            const where = `${repo.name} · ${job.branch} · ${job.commit}`;
            if (api.hasResults(job)) {
              const n = job.counts ? totalFindings(job.counts) : 0;
              const word = job.security?.status === "partial" ? "Scan partly completed" : "Scan completed";
              void state.pushNotification({ kind: "scan_completed", title: `${word} · ${n} ${n === 1 ? "finding" : "findings"}`, body: where, repoId: repo.id, href: `/repo/${repo.id}` });
              if (notify.scanCompleted) toast(`${word} · ${repo.name}`, { description: `${n} ${n === 1 ? "finding" : "findings"} · ${job.branch} @ ${job.commit}` });
              if (job.counts?.critical && notify.criticalFinding) {
                void state.pushNotification({ kind: "critical_finding", title: `${job.counts.critical} critical ${job.counts.critical === 1 ? "finding" : "findings"} · ${repo.name}`, body: where, repoId: repo.id, href: "/workspace" });
              }
              if (job.security?.validated && notify.validationDone) {
                void state.pushNotification({ kind: "validation_done", title: `${job.security.validated} ${job.security.validated === 1 ? "finding" : "findings"} proven in the sandbox · ${repo.name}`, body: where, repoId: repo.id, href: `/security/${repo.id}` });
              }
            } else if (job.status === "done") {
              const rulesOnly = job.analysis === "Rules only"; // only the deterministic rules ran: never called a Code Review
              const why = (rulesOnly ? `Only the deterministic rules ran (${job.rules?.findings ?? 0} hits); no engine did. ` : "") + (api.scanUnavailable(job.review, job.security, job.engines)?.message ?? "Nothing was analysed.");
              void state.pushNotification({ kind: "scan_completed", title: rulesOnly ? "Scan finished · rules only" : "Scan finished · nothing was analysed", body: `${where} · ${why}`, repoId: repo.id, href: "/workspace" });
              if (notify.scanCompleted) toast(`Scan finished · ${repo.name}`, { description: why });
            } else if (job.status === "failed") {
              void state.pushNotification({ kind: "scan_failed", title: `Scan failed · ${job.error ?? "unknown error"}`, body: where, repoId: repo.id, href: "/workspace" });
            }
            continue;
          }
          if (job.status === "done") {
            const n = job.counts ? totalFindings(job.counts) : 0;
            void state.pushNotification({
              kind: "scan_completed",
              title: `Scan completed · ${n} ${n === 1 ? "finding" : "findings"}`,
              body: `${repo.name} · ${job.branch} · ${job.commit}`,
              repoId: repo.id,
              href: `/repo/${repo.id}`,
            });
            if (notify.scanCompleted) toast(`Scan completed · ${repo.name}`, { description: `${n} ${n === 1 ? "finding" : "findings"} · ${job.branch} @ ${job.commit}` });
          } else if (job.status === "failed") {
            void state.pushNotification({
              kind: "scan_failed",
              title: `Scan failed · ${job.error ?? "unknown error"}`,
              body: `${repo.name} · ${job.branch} · ${job.commit}`,
              repoId: repo.id,
              href: `/repo/${repo.id}`,
            });
          }
        }
      }),
    [],
  );
}

/** The editor gives way to a maximised bottom panel (collapsed while it is, back when it isn't or the panel closes). */
function useMaximised(mainRef: React.RefObject<PanelImperativeHandle | null>, mounted: boolean) {
  const maximised = useSettings((s) => s["workbench.layout.panelMaximized"]);
  const bottomOpen = useApp((s) => s.panels.bottom);
  const on = maximised && bottomOpen;
  useEffect(() => {
    const main = mainRef.current;
    if (!main || main.isCollapsed() === on) return;
    if (on) main.collapse();
    else main.expand();
  }, [on, mainRef, mounted]);
  return on;
}

/** A page arriving by navigation fades in with a 4 px rise (220 ms, transform and opacity, the Web Animations API, so the page is
 *  not remounted). Not on the first paint (pages have their own), not with reduced motion; the next navigation cancels it. */
function usePageTransition(pathname: string) {
  const ref = useRef<HTMLElement>(null);
  const shown = useRef(pathname);
  useEffect(() => {
    if (shown.current === pathname) return; // the first paint, or the same page again
    shown.current = pathname;
    const el = ref.current;
    if (!el || prefersReducedMotion()) return;
    const run = el.animate([{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: "cubic-bezier(0.2, 0, 0, 1)" });
    return () => run.cancel();
  }, [pathname]);
  return ref;
}

export function AppShell({ children }: { children: ReactNode }) {
  useShellShortcuts();
  // The layout as the person saved it (lib/workbenchLayout.ts): panels, sides, a maximised bottom panel.
  useLayoutSync();
  useHandleActive();
  useScanNotifications();
  useUnsavedGuard();
  const pathname = usePathname();
  const ide = isIdeRoute(pathname);
  const page = usePageTransition(pathname);
  const loadRepos = useApp((s) => s.loadRepos);
  const tickQueue = useApp((s) => s.tickQueue);

  const watchQueue = useApp((s) => s.watchQueue);

  useEffect(() => {
    loadRepos();
    // Live: status and progress arrive from the worker over /ws/queue. Mock: a timer plays the queue.
    if (LIVE) return watchQueue();
    attachMockControl();
    const timer = setInterval(tickQueue, 900);
    return () => clearInterval(timer);
  }, [loadRepos, tickQueue, watchQueue]);

  // Panels only exist on IDE routes; re-sync them with the store whenever they mount.
  const sidebarSide = useSettings((s) => s["workbench.layout.sidebarSide"]);
  const secondarySide = useSettings((s) => s["workbench.layout.secondarySide"]);
  const sidebar = useCollapsible("sidebar", ide, sidebarSide);
  const ai = useCollapsible("ai", ide, secondarySide);
  const phone = usePhone();
  const aiOpen = useApp((s) => s.panels.ai);
  const bottom = useCollapsible("bottom", ide, "bottom");
  const mainRef = usePanelRef();
  const maximised = useMaximised(mainRef as React.RefObject<PanelImperativeHandle | null>, ide);
  const sidebarView = useApp((s) => s.sidebarView);
  const sidebarOpen = useApp((s) => s.panels.sidebar);

  // Each side panel on the side the person chose: on the same side, the primary sidebar sits outermost.
  const sidebarPanel = (
    <Panel key="sidebar" id="sidebar" defaultSize={236} minSize={180} maxSize={480} groupResizeBehavior="preserve-pixel-size" {...sidebar}>
      {sidebarView === "explorer" ? <Explorer /> : !phone && <SidebarView view={sidebarView} />}
    </Panel>
  );
  const aiPanel = (
    <Panel key="ai" id="ai" defaultSize={344} minSize={280} maxSize={600} groupResizeBehavior="preserve-pixel-size" {...ai}>
      {!phone && <AIPanel />}
    </Panel>
  );
  const left = [...(sidebarSide === "left" ? [sidebarPanel] : []), ...(secondarySide === "left" ? [aiPanel] : [])];
  const right = [...(secondarySide === "right" ? [aiPanel] : []), ...(sidebarSide === "right" ? [sidebarPanel] : [])];

  return (
    <div className="flex h-dvh flex-col overflow-hidden text-text print:h-auto print:overflow-visible print:bg-transparent">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-(--z-toast) focus:rounded-md focus:bg-accent focus:px-3 focus:py-1.5 focus:text-on-accent"
      >
        Skip to content
      </a>
      <TopBar />
      <div className="flex min-h-0 flex-1 print:block">
        <ActivityRail />
        {ide ? (
          // Keyed by the sides: the panels' order is their place in the group, so swapping a side lays the group out anew.
          <Group key={`${sidebarSide}-${secondarySide}`} orientation="horizontal" className="min-w-0 flex-1">
            {left.flatMap((p) => [p, <Handle key={`h-${p.key}`} />])}
            <Panel id="center" minSize={320} style={clip}>
              <Group orientation="vertical">
                <Panel id="main" panelRef={mainRef} minSize={120} collapsible collapsedSize={0} style={clip} inert={maximised}>
                  <main id="main" tabIndex={-1} className="h-full overflow-auto outline-none">
                    <ScrollEdge />
                    {children}
                  </main>
                </Panel>
                <Handle vertical />
                <Panel id="bottom" defaultSize={212} minSize={120} groupResizeBehavior="preserve-pixel-size" {...bottom}>
                  <BottomPanel />
                </Panel>
              </Group>
            </Panel>
            {right.flatMap((p) => [<Handle key={`h-${p.key}`} />, p])}
          </Group>
        ) : (
          // Dashboard-style pages: full-width content, no IDE panels (design frame 4a).
          <main ref={page} id="main" tabIndex={-1} className="min-w-0 flex-1 overflow-auto outline-none print:overflow-visible">
            <ScrollEdge />
            {children}
          </main>
        )}
      </div>
      {/* Phones: search, source control and pull requests open as a drawer beside the rail, like the AI panel. */}
      {ide && phone && sidebarOpen && sidebarView !== "explorer" && (
        <div className="fixed top-12 right-0 bottom-6 left-14 z-(--z-overlay) flex border-t border-l border-border bg-surface shadow-lg">
          <SidebarView view={sidebarView} />
        </div>
      )}
      {ide && phone && aiOpen && (
        <div className="fixed inset-x-0 top-12 bottom-6 z-(--z-overlay) flex border-t border-border bg-surface shadow-lg">
          <AIPanel />
        </div>
      )}
      <StatusBar />
      <CommandPalette />
      <ShortcutsModal />
      <ValidationDrawer />
      <UntrustedDetails />
      <Tour />
    </div>
  );
}
