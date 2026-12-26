"use client";

import { useEffect, useRef } from "react";
import "@xterm/xterm/css/xterm.css";
import { prefersReducedMotion } from "@/lib/motion";
import type { LogSpan, LogTone } from "@/lib/types";
import { useApp } from "@/store/app";
import { useSession } from "@/store/session";
import { EDITOR_FONTS, useSettings } from "@/store/settings";
import { toHex } from "./monacoTheme";

// Live log viewer for the repo's sandbox session: the clone, the Code Review
// engine run and the security agents, streamed line by line. This is read-only
// for now — a real interactive shell (a PTY inside the repo's isolated container,
// never the host — rule 6) is a backend-phase feature.

const TONE_TOKEN: Record<LogTone, string> = {
  text: "--text",
  muted: "--text-muted",
  dim: "--text-dim",
  accent: "--accent",
  success: "--success",
  warning: "--warning",
  error: "--error",
  critical: "--sev-critical",
  high: "--sev-high",
  medium: "--sev-medium",
  low: "--sev-low",
};

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Truecolor SGR for a design token, so the terminal matches the app exactly. */
function fg(token: string) {
  const hex = toHex(css(token) || "#000000");
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `\x1b[38;2;${r};${g};${b}m`;
}

const BAR = 20;

function ansi(spans: LogSpan[]) {
  return spans
    .map((s) => {
      const color = fg(TONE_TOKEN[s.tone ?? "muted"]);
      // "→" is outside the mono font's Latin subset and would overflow its cell.
      if (s.bar === undefined) return `${color}${s.text.replaceAll("→", "->")}`;
      const filled = Math.round(s.bar * BAR);
      return `${fg("--accent")}${"━".repeat(filled)}${fg("--border-strong")}${"━".repeat(BAR - filled)}  ${color}${s.text}`;
    })
    .join("")
    .concat("\x1b[0m");
}

export function Terminal() {
  const host = useRef<HTMLDivElement>(null);
  const theme = useApp((s) => s.theme);
  const sessionId = useSession((s) => s.session?.id);
  const terminalFrom = useSession((s) => s.terminalFrom);
  const editorFont = useSettings((s) => s["editor.fontFamily"]);
  const editorFontSize = useSettings((s) => s["editor.fontSize"]);

  useEffect(() => {
    const el = host.current;
    if (!el || !sessionId) return;
    let disposed = false;
    let cleanup = () => {};

    void import("@xterm/xterm").then(({ Terminal: XTerm }) => {
      if (disposed) return;
      const term = new XTerm({
        fontFamily: EDITOR_FONTS[editorFont].stack(),
        fontSize: Math.max(11, editorFontSize - 1),
        lineHeight: 1.2,
        disableStdin: true,
        cursorBlink: false,
        cursorInactiveStyle: "none",
        convertEol: true,
        scrollback: 2000,
        theme: {
          background: css("--surface"),
          foreground: css("--text"),
          cursor: css("--surface"),
          selectionBackground: css("--active"),
        },
      });
      term.open(el);
      // Size to the host using the cell metrics xterm actually rendered.
      const fit = () => {
        const row = el.querySelector<HTMLElement>(".xterm-rows > div");
        if (!row?.offsetHeight) return;
        const cols = Math.max(20, Math.floor(el.clientWidth / (row.offsetWidth / term.cols)));
        const rows = Math.max(4, Math.floor(el.clientHeight / row.offsetHeight));
        if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
      };
      fit();
      void document.fonts?.ready.then(() => !disposed && fit());
      const ro = new ResizeObserver(fit);
      ro.observe(el);

      // Faint fade: a new line is written dim, then redrawn at full colour
      // (moving up over every row it wrapped onto).
      let pending: { text: string; rows: number; timer: ReturnType<typeof setTimeout> } | null = null;
      const settle = () => {
        if (!pending) return;
        clearTimeout(pending.timer);
        term.write(`\x1b[${pending.rows}A\r\x1b[J${pending.text}\r\n`);
        pending = null;
      };
      const writeLine = (text: string, fade: boolean) => {
        settle();
        if (!fade) return term.write(`${text}\r\n`);
        term.write(`\x1b[2m${text}\x1b[22m\r\n`);
        const width = text.replace(/\x1b\[[\d;]*m/g, "").length;
        pending = { text, rows: Math.max(1, Math.ceil(width / term.cols)), timer: setTimeout(settle, 180) };
      };

      let caretTimer: ReturnType<typeof setInterval> | undefined;
      let promptShown = false;
      const showPrompt = () => {
        if (promptShown) return;
        promptShown = true;
        settle();
        const session = useSession.getState().session!;
        const [path, rest] = [session.cwd.slice(0, session.cwd.indexOf(" (")), session.cwd.slice(session.cwd.indexOf(" ("))];
        term.write(`${fg("--accent")}${path}${fg("--text-dim")}${rest}\x1b[0m`);
        const caret = (on: boolean) => term.write(`${fg("--text")}${on ? "█" : " "}\x1b[0m\b`);
        caret(true);
        if (!prefersReducedMotion()) {
          let on = true;
          caretTimer = setInterval(() => caret((on = !on)), 530);
        }
      };

      // Write everything revealed so far (no fade), then follow the stream.
      let written = terminalFrom;
      const flush = (fade: boolean) => {
        const { session, revealed, status } = useSession.getState();
        if (!session) return;
        for (; written < revealed; written++) {
          const e = session.events[written];
          if (e.channel === "terminal") writeLine(ansi(e.spans), fade && !prefersReducedMotion());
        }
        if (status === "live") showPrompt();
      };
      flush(false);
      const unsub = useSession.subscribe(() => flush(true));

      cleanup = () => {
        unsub();
        clearInterval(caretTimer);
        if (pending) clearTimeout(pending.timer);
        ro.disconnect();
        term.dispose();
      };
    });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [theme, sessionId, terminalFrom, editorFont, editorFontSize]);

  return (
    <div
      role="region"
      tabIndex={0}
      data-terminal-focus
      aria-label={LIVE ? "Scan log · system messages from the scan (read-only)" : "Sandbox terminal · live session log (read-only)"}
      className="h-full w-full px-4 py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset"
    >
      <div ref={host} className="h-full w-full" />
    </div>
  );
}
