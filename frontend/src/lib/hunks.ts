// Unified-diff hunks between two texts, for the sample (mock) source control view; the live one gets them from the server.
// ponytail: an O(n·m) line table on the changed middle, like lineDiff.ts; sample files are small.

export type HunkLine = [" " | "-" | "+", string];
export interface TextHunk {
  id: string;
  /** The first old line of the hunk (1-based). */
  start: number;
  lines: HunkLine[];
  added: number;
  removed: number;
}

const CONTEXT = 3;

function hashOf(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Every line of `b` against `a`, in order: [op, text, old line number (1-based) or the next old line for an insert]. */
function ops(a: string[], b: string[]): [" " | "-" | "+", string, number][] {
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: [" " | "-" | "+", string, number][] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push([" ", a[i], i + 1]);
      i++;
      j++;
    } else if (j < b.length && (i >= a.length || lcs[i][j + 1] >= lcs[i + 1][j])) {
      out.push(["+", b[j], i + 1]);
      j++;
    } else {
      out.push(["-", a[i], i + 1]);
      i++;
    }
  }
  return out;
}

/** The hunks that take `original` to `content`, with three lines of context; ids hash the file and the hunk's lines. */
export function diffHunks(path: string, original: string, content: string): TextHunk[] {
  if (original === content) return [];
  const all = ops(original.split("\n"), content.split("\n"));
  const changed = all.map((o, k) => (o[0] !== " " ? k : -1)).filter((k) => k >= 0);
  const groups: [number, number][] = [];
  for (const k of changed) {
    const last = groups[groups.length - 1];
    if (last && k - last[1] <= 2 * CONTEXT) last[1] = k;
    else groups.push([k, k]);
  }
  return groups.map(([from, to]) => {
    const lo = Math.max(0, from - CONTEXT);
    const hi = Math.min(all.length - 1, to + CONTEXT);
    const lines = all.slice(lo, hi + 1).map(([op, t]) => [op, t] as HunkLine);
    const start = all[lo][2];
    return { id: hashOf(path + "\u0000" + lines.map(([op, t]) => op + t).join("\n")), start, lines, added: lines.filter(([op]) => op === "+").length, removed: lines.filter(([op]) => op === "-").length };
  });
}

/** `original` with only these hunks applied (they were made against it, so their old lines are where `start` says). */
export function applyHunks(original: string, hunks: TextHunk[]): string {
  const lines = original.split("\n");
  const out: string[] = [];
  let pos = 0;
  for (const h of [...hunks].sort((x, y) => x.start - y.start)) {
    const at = h.start - 1;
    out.push(...lines.slice(pos, at));
    let i = at;
    for (const [op, t] of h.lines) {
      if (op === " ") out.push(lines[i++]);
      else if (op === "-") i++;
      else out.push(t);
    }
    pos = i;
  }
  out.push(...lines.slice(pos));
  return out.join("\n");
}
