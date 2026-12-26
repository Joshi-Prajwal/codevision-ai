"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight, Compass, X } from "lucide-react";
import { Button, IconButton, toast } from "@/components/ui";
import * as api from "@/services/api";
import { useApp } from "@/store/app";
import { saveSettings } from "@/lib/settings/save";
import { useSettings } from "@/store/settings";
import { useWorkspace } from "@/store/workspace";

/** Opens or closes the dashboard's Add repository dialog, so the tour can point at its controls. */
export const TOUR_ADD_REPO = "cv:tour-add-repo";
const addRepo = (open: boolean, tab?: string) => window.dispatchEvent(new CustomEvent(TOUR_ADD_REPO, { detail: { open, tab } }));

type Ctx = { repoId: string | null; findingId: string | null; fixFindingId: string | null };

interface Step {
  id: string;
  title: string;
  body: string;
  /** Shown instead of the highlight when the element isn't on screen (no repository, a sample without AI actions…). */
  missing: string;
  target: string;
  /** What must be on screen before the step shows (default: the target): real content, not a loading placeholder. */
  ready?: string;
  /** The target is inside an open dialog: a lighter dim keeps the dialog readable around the spotlight. */
  inDialog?: boolean;
  /** Gets the screen ready: navigate, open a dialog, pick a finding. */
  prepare: (ctx: Ctx, go: (path: string) => void) => Promise<void> | void;
}

const STEPS: Step[] = [
  {
    id: "add-repo",
    title: "Add a repository",
    body: "Start here: your own GitHub repositories, or any public repository by its URL.",
    missing: "Add repository is at the top of Home.",
    target: '[data-tour="add-repo"]',
    prepare: (_, go) => {
      addRepo(false);
      go("/home");
    },
  },
  {
    id: "mode",
    title: "Choose where your code may go",
    body: "Cloud, Hybrid or Local, per repository. A private repository has no default: you choose. Local keeps code with CodeVision and says when the local model isn't responding.",
    missing: "The privacy mode is chosen in the Add repository dialog.",
    target: '[data-tour="mode-switcher"]',
    inDialog: true,
    prepare: (_, go) => {
      go("/home");
      addRepo(true, "paste");
    },
  },
  {
    id: "scan",
    title: "Confirm and scan",
    body: "Tick that you own the code or may scan it, then add it to the queue. Engines run in isolated containers; the deterministic rules run on every scan.",
    missing: "Add to queue is at the bottom of the Add repository dialog.",
    target: '[data-tour="add-to-queue"]',
    inDialog: true,
    prepare: () => addRepo(true, "paste"),
  },
  {
    id: "findings",
    title: "Findings on exact lines",
    body: "Each finding has a severity and exactly one evidence tier: Deterministic, AI suggestion or Validated. Click one to open the file at its line.",
    missing: "This screen is empty until you scan a repository.",
    target: '[data-tour="findings"]',
    ready: '[data-tour="findings"] [data-finding]', // the findings themselves, never the loading placeholders
    prepare: (ctx, go) => {
      addRepo(false);
      if (ctx.repoId) useApp.getState().setActiveRepo(ctx.repoId);
      useApp.getState().setPanel("ai", true);
      go("/workspace");
    },
  },
  {
    id: "explain",
    title: "Explain a finding",
    body: "The analysis engine explains what is wrong, why it matters and how to fix it, from the code around the finding (secrets masked).",
    missing: "Explain appears on a finding once you have scanned a repository.",
    target: '[data-tour="explain"]',
    prepare: async (ctx) => {
      if (ctx.findingId) await useWorkspace.getState().selectFinding(ctx.findingId, true);
    },
  },
  {
    id: "fix",
    title: "A suggested fix",
    body: "Suggest fix proposes the smallest change as a diff. Nothing changes in your code until you approve it.",
    missing: "Suggest fix appears on a finding once you have scanned a repository.",
    target: '[data-tour="suggest-fix"]',
    prepare: async (ctx) => {
      if (ctx.findingId) await useWorkspace.getState().selectFinding(ctx.findingId, true);
    },
  },
  {
    id: "approve",
    title: "Approve, Reject or Review again",
    body: "Approve opens a confirmation naming the branch: CodeVision opens a pull request and never touches your default branch. Reject or ask for another proposal instead.",
    missing: "The fix review, with Approve, opens once a fix has been suggested for a finding.",
    target: '[data-tour="approve"]',
    prepare: (ctx, go) => {
      if (ctx.fixFindingId) go(`/workspace/fix/${ctx.fixFindingId}`);
    },
  },
  {
    id: "revert",
    title: "Undo an AI fix",
    body: "Revert AI changes lists every fix and what became of it on GitHub, and undoes one safely: discard, close the pull request, or open a revert pull request.",
    missing: "The Revert AI changes panel is on a repository's overview page.",
    target: '[data-tour="revert-panel"]',
    prepare: (ctx, go) => {
      if (ctx.repoId) go(`/repo/${ctx.repoId}`);
    },
  },
];

/** On screen and usable: an element inside a dialog counts only while that dialog is open. A dialog that has just been closed is still
 * displayed for its fade-out, and taking its element then shows the tour first, so the dialog that opens again lands on top of it and
 * takes its focus (going back and forward quickly through the steps that open Add repository). */
const usable = (el: HTMLElement) => {
  const d = el.closest("dialog");
  return el.getClientRects().length > 0 && (!d || (d.open && !d.inert && d.getAttribute("aria-hidden") !== "true"));
};

async function waitFor(selector: string, ms = 6000): Promise<HTMLElement | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const el = document.querySelector<HTMLElement>(selector);
    if (el && usable(el)) return el;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

/** The repository the tour shows: the user's own, the active one first (with none, each step says what it needs instead). */
async function tourContext(): Promise<Ctx> {
  for (let i = 0; i < 40 && useApp.getState().reposStatus === "loading"; i++) await new Promise((r) => setTimeout(r, 100));
  const state = useApp.getState();
  const repoId = state.activeRepoId ?? state.repos[0]?.id ?? null;
  // A repository with real findings to point at (one still being analysed has only loading placeholders): the chosen one
  // if it has findings, else the first that does, preferring one with a suggested fix for the fix steps.
  const candidates = [...new Set([repoId, ...state.repos.map((r) => r.id)].filter((x): x is string => !!x))];
  let best: Ctx = { repoId, findingId: null, fixFindingId: null };
  for (const id of candidates.slice(0, 8)) {
    const open = (await api.listFindings(id).catch(() => [])).filter((f) => f.status === "open");
    if (!open.length) continue;
    const ctx = { repoId: id, findingId: open[0].id, fixFindingId: open.find((f) => f.fix?.status === "proposed")?.id ?? null };
    if (ctx.fixFindingId) return ctx;
    if (!best.findingId) best = ctx;
  }
  return best;
}

type Side = "bottom" | "top" | "right" | "left" | "inside";
const GAP = 14;

/** Where the card goes next to the highlighted element, and where its arrow points: below, above, beside, or (an element
 * filling the screen) inside its lower edge with no arrow. `sides`: try beside it first (an element inside a dialog, so
 * the card doesn't cover the dialog's own controls). It never leaves the screen. */
function placeCard(box: { top: number; left: number; width: number; height: number }, w: number, h: number, sides = false) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));
  const centreX = clamp(box.left + box.width / 2 - w / 2, 16, vw - w - 16);
  const centreY = clamp(box.top + box.height / 2 - h / 2, 12, vh - h - 12);
  const alongX = (left: number) => clamp(box.left + box.width / 2 - left, 18, w - 18);
  const alongY = (top: number) => clamp(box.top + box.height / 2 - top, 18, h - 18);
  const below = () => (box.top + box.height + GAP + h <= vh - 12 ? { side: "bottom" as Side, top: box.top + box.height + GAP, left: centreX, arrow: alongX(centreX) } : null);
  const above = () => (box.top - GAP - h >= 12 ? { side: "top" as Side, top: box.top - GAP - h, left: centreX, arrow: alongX(centreX) } : null);
  const right = () => (box.left + box.width + GAP + w <= vw - 16 ? { side: "right" as Side, top: centreY, left: box.left + box.width + GAP, arrow: alongY(centreY) } : null);
  const left = () => (box.left - GAP - w >= 16 ? { side: "left" as Side, top: centreY, left: box.left - GAP - w, arrow: alongY(centreY) } : null);
  const found = (sides ? [right, left, below, above] : [below, above, right, left]).map((f) => f()).find(Boolean);
  if (found) return found;
  return { side: "inside" as Side, top: clamp(Math.min(box.top + box.height, vh) - h - 16, 12, vh - h - 12), left: centreX, arrow: 0 };
}

/** The arrow on the card's edge that faces the element (a small rotated square in the card's own colours). */
const ARROW: Record<Exclude<Side, "inside">, string> = {
  bottom: "-top-1.5 border-t border-l",
  top: "-bottom-1.5 border-r border-b",
  right: "-left-1.5 border-b border-l",
  left: "-right-1.5 border-t border-r",
};

/** Marks the tour seen for this account (Help → Take the tour replays it). */
function remember() {
  void saveSettings({ "workbench.tourDone": true }).catch(() => {});
}

/**
 * The first-run guided tour: add repo → choose mode → scan → findings → explain → suggested fix → approve → revert panel.
 * A native modal dialog over the page (the page underneath is inert while it shows, and never blurred): a dim with a
 * spotlight cut out around the real element and an accent ring, and a solid card beside it with an arrow. Keyboard: Tab
 * between Back / Next / Skip (focus stays in the card), Enter to act, arrows for back and forward, Esc to skip. Motion
 * only where the system allows it. Starts once per account on the dashboard.
 */
export function Tour() {
  const router = useRouter();
  const pathname = usePathname();
  const open = useApp((s) => s.tourOpen);
  const setOpen = useApp((s) => s.setTourOpen);
  const user = useApp((s) => s.user);
  const settingsLoaded = useApp((s) => s.settingsLoaded);
  const tourDone = useSettings((s) => s["workbench.tourDone"]);
  const [hydrated, setHydrated] = useState(() => useSettings.persist.hasHydrated());
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [ready, setReady] = useState(false);
  const ctx = useRef<Ctx>({ repoId: null, findingId: null, fixFindingId: null });
  const dialog = useRef<HTMLDialogElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const keyed = useRef(false);
  const target = useRef<HTMLElement | null>(null);
  const targetSelector = useRef("");
  const titleId = useId();
  const bodyId = useId();

  useEffect(() => useSettings.persist.onFinishHydration(() => setHydrated(true)), []);

  // First run: once per account, on the dashboard, after the account's saved settings arrived.
  useEffect(() => {
    if (!open && hydrated && settingsLoaded && user?.onboarded && !tourDone && pathname === "/home") setOpen(true);
  }, [open, hydrated, settingsLoaded, user, tourDone, pathname, setOpen]);

  const card = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 340, h: 210 }); // the card's own size, for placing it beside the element
  const measure = useCallback(() => {
    // The page can render the element again (a new node, as Home does when its URL changes): find it again by its hook.
    if (target.current && !target.current.isConnected) target.current = document.querySelector<HTMLElement>(targetSelector.current);
    setRect(target.current && target.current.isConnected ? target.current.getBoundingClientRect() : null);
    const c = card.current;
    if (c) setSize((s) => (s.w === c.offsetWidth && s.h === c.offsetHeight ? s : { w: c.offsetWidth, h: c.offsetHeight }));
  }, []);

  // Each step: hide the tour while the page changes (a dialog may open on top), find the element, show the tour again on top.
  useEffect(() => {
    if (!open) return;
    let live = true;
    const d = dialog.current;
    if (d?.open) d.close();
    const step = STEPS[index];
    void (async () => {
      // The repository the workspace steps show, picked when they are reached (the list has loaded by then).
      if (index >= 3 && !ctx.current.repoId) ctx.current = await tourContext();
      if (!live) return;
      await step.prepare(ctx.current, (path) => router.push(path));
      // Wait for the real content (not a loading placeholder); after the timeout the step says honestly what is missing.
      const el = (await waitFor(step.ready ?? step.target)) && document.querySelector<HTMLElement>(step.target);
      if (!live) return;
      el?.scrollIntoView({ block: "nearest", inline: "nearest" });
      target.current = el;
      targetSelector.current = step.target;
      measure();
      setReady(true);
      if (d && !d.open) d.showModal();
      next.current?.focus();
      // Again after anything the page focused on its own (an autofocus field), unless a key was pressed since: Tab past the card's last
      // button leaves it, and a pull back then would turn the Shift+Tab that follows into a step away from Next.
      keyed.current = false;
      requestAnimationFrame(() => !keyed.current && next.current?.focus());
      setTimeout(() => d?.open && !keyed.current && !d.querySelector("[role=document]")?.contains(document.activeElement) && next.current?.focus(), 600);
    })();
    return () => {
      live = false;
    };
  }, [open, index, router, measure]);

  useLayoutEffect(() => {
    if (!open) return;
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    const timer = setInterval(measure, 400); // the element can still grow or move while its data loads
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      clearInterval(timer);
    };
  }, [open, measure]);

  const close = (finished: boolean) => {
    dialog.current?.close();
    addRepo(false);
    setOpen(false);
    setReady(false);
    setIndex(0);
    ctx.current = { repoId: null, findingId: null, fixFindingId: null };
    remember();
    if (finished) toast("Tour finished", { description: "Replay it any time from Help → Take the tour.", tone: "success" });
  };

  const go = (to: number) => {
    setReady(false); // the next step's element is found first, then the tour shows again
    setIndex(to);
  };

  if (!open) return null;
  const step = STEPS[index];
  const last = index === STEPS.length - 1;
  const pad = 6;
  const box = rect && { top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 };
  const dim = step.inDialog ? "var(--tour-dim-soft)" : "var(--tour-dim)";
  const at = ready && box ? placeCard(box, size.w, size.h, step.inDialog) : null;
  const cardStyle = at ? { top: at.top, left: at.left } : { top: "50%", left: "50%", transform: "translate(-50%, -50%)" };

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      // Focus belongs on the card's buttons: if the page took it while the step loaded, it lands on the dialog itself.
      onFocus={(e) => e.target === e.currentTarget && next.current?.focus()}
      onCancel={(e) => {
        e.preventDefault();
        close(false);
      }}
      onKeyDown={(e) => {
        keyed.current = true;
        if (e.key === "ArrowRight" && !last && ready) {
          e.preventDefault();
          go(index + 1);
        } else if (e.key === "ArrowLeft" && index > 0 && ready) {
          e.preventDefault();
          go(index - 1);
        }
      }}
      className="cv-tour fixed inset-0 m-0 h-full max-h-none w-full max-w-none bg-transparent p-0"
    >
      {/* The page stays sharp: a plain dim around the element (lighter over a dialog), no blur anywhere. */}
      {ready && box && (
        <div
          aria-hidden
          className="pointer-events-none fixed rounded-md ring-2 ring-accent motion-safe:transition-[top,left,width,height] motion-safe:duration-200"
          style={{ ...box, boxShadow: `0 0 0 200vmax ${dim}` }}
        />
      )}
      {ready && !box && <div aria-hidden className="pointer-events-none fixed inset-0" style={{ background: dim }} />}
      <div
        ref={card}
        role="document"
        className="fixed flex w-[340px] max-w-[calc(100vw-32px)] flex-col gap-3 rounded-lg border border-border bg-surface px-5 py-4 text-text shadow-[var(--sh-lg)] motion-safe:transition-[top,left] motion-safe:duration-200"
        style={cardStyle}
      >
        {at && at.side !== "inside" && (
          <span
            aria-hidden
            className={`absolute size-3 rotate-45 border-border bg-surface ${ARROW[at.side]}`}
            style={at.side === "bottom" || at.side === "top" ? { left: at.arrow - 6 } : { top: at.arrow - 6 }}
          />
        )}
        <div className="flex items-start gap-2.5">
          <Compass size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <p className="font-mono text-caption text-muted">
              Step {index + 1} of {STEPS.length}
            </p>
            <h2 id={titleId} className="text-title-3 font-semibold">
              {step.title}
            </h2>
          </div>
          <IconButton icon={X} label="Skip tour" size="sm" tooltipSide="left" onClick={() => close(false)} />
        </div>
        <p id={bodyId} className="text-body leading-relaxed text-muted">
          {step.body}
          {ready && !box && <span className="mt-2 block font-medium text-text">{step.missing}</span>}
        </p>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => close(false)}>
            Skip tour
          </Button>
          <span className="ml-auto flex gap-2">
            <Button variant="outline" size="sm" icon={ArrowLeft} disabled={index === 0} onClick={() => go(index - 1)}>
              Back
            </Button>
            <Button ref={next} variant="primary" size="sm" iconRight={last ? undefined : ArrowRight} onClick={() => (last ? close(true) : go(index + 1))}>
              {last ? "Finish" : "Next"}
            </Button>
          </span>
        </div>
        <p className="text-caption text-muted">
          <kbd className="font-mono">Enter</kbd> next · <kbd className="font-mono">←</kbd>/<kbd className="font-mono">→</kbd> back and forward · <kbd className="font-mono">Esc</kbd> skip
        </p>
      </div>
    </dialog>
  );
}
