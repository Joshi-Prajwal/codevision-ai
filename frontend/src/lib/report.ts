// Final report helpers (pure, so the check script can exercise them).

import type { SnippetLine } from "./types";

/**
 * Which lines of the replaced block really changed. Same-length blocks compare line by
 * line; otherwise the common leading/trailing lines are treated as context.
 */
function changedFlags(before: string[], after: string[]): [boolean[], boolean[]] {
  if (before.length === after.length) {
    const diff = before.map((l, i) => l !== after[i]);
    return [diff, diff];
  }
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const flags = (lines: string[]) => lines.map((_, i) => i >= head && i < lines.length - tail);
  return [flags(before), flags(after)];
}

/** `from` → `to` inside `content`: changed lines plus a little context, numbered as in the file. */
export function fixSnippets(content: string, from: string, to: string): { before: SnippetLine[]; after: SnippetLine[] } {
  const at = content.indexOf(from);
  if (at < 0) {
    const plain = (text: string) => text.split("\n").map((t, i) => ({ n: i + 1, text: t, changed: true }));
    return { before: plain(from), after: plain(to) };
  }
  const start = content.slice(0, at).split("\n").length;
  const patched = content.slice(0, at) + to + content.slice(at + from.length);
  const region = (text: string, size: number) => text.split("\n").slice(start - 1, start - 1 + size);
  const [bFlags, aFlags] = changedFlags(region(content, from.split("\n").length), region(patched, to.split("\n").length));

  const side = (text: string, flags: boolean[]): SnippetLine[] => {
    const lines = text.split("\n");
    const end = start + flags.length - 1;
    let first = Math.max(1, start - 2);
    let last = Math.min(lines.length, end + 1);
    while (first < start && !lines[first - 1].trim()) first++; // skip blank context
    while (last > end && !lines[last - 1].trim()) last--;
    return lines.slice(first - 1, last).map((t, i) => {
      const n = first + i;
      return { n, text: t, changed: n >= start && n <= end && flags[n - start] };
    });
  };
  return { before: side(content, bFlags), after: side(patched, aFlags) };
}
