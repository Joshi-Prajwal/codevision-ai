// A line diff for read-only comparisons (the latest file next to the scanned one): the common start and end are skipped, the
// middle is compared with a longest-common-subsequence table.
// ponytail: O(n·m) on the changed middle; past MAX_CELLS it reports "too large" instead of guessing.

export type DiffRow = { kind: "same" | "changed" | "added" | "removed"; left?: { n: number; text: string }; right?: { n: number; text: string } };

const MAX_CELLS = 4_000_000;

/** Rows for a side-by-side view of `a` (left) and `b` (right), or null when the changed part is too large to compare. */
export function sideBySide(a: string, b: string): DiffRow[] | null {
  const x = a.split("\n");
  const y = b.split("\n");
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let end = 0;
  while (end < x.length - start && end < y.length - start && x[x.length - 1 - end] === y[y.length - 1 - end]) end++;
  const xs = x.slice(start, x.length - end);
  const ys = y.slice(start, y.length - end);
  if (xs.length * ys.length > MAX_CELLS) return null;
  // lcs[i][j]: the longest common subsequence of xs[i..] and ys[j..].
  const lcs = Array.from({ length: xs.length + 1 }, () => new Uint32Array(ys.length + 1));
  for (let i = xs.length - 1; i >= 0; i--) for (let j = ys.length - 1; j >= 0; j--) lcs[i][j] = xs[i] === ys[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const rows: DiffRow[] = x.slice(0, start).map((t, i) => ({ kind: "same", left: { n: i + 1, text: t }, right: { n: i + 1, text: t } }));
  let i = 0;
  let j = 0;
  const removed: DiffRow["left"][] = [];
  const added: DiffRow["right"][] = [];
  const flush = () => {
    // A run of removed and added lines pairs up as changed lines, the rest stays one-sided.
    while (removed.length || added.length) {
      const l = removed.shift();
      const r = added.shift();
      rows.push({ kind: l && r ? "changed" : l ? "removed" : "added", left: l, right: r });
    }
  };
  while (i < xs.length || j < ys.length) {
    if (i < xs.length && j < ys.length && xs[i] === ys[j]) {
      flush();
      rows.push({ kind: "same", left: { n: start + i + 1, text: xs[i] }, right: { n: start + j + 1, text: ys[j] } });
      i++;
      j++;
    } else if (j < ys.length && (i >= xs.length || lcs[i][j + 1] >= lcs[i + 1][j])) {
      added.push({ n: start + j + 1, text: ys[j++] });
    } else {
      removed.push({ n: start + i + 1, text: xs[i++] });
    }
  }
  flush();
  for (let k = 0; k < end; k++) rows.push({ kind: "same", left: { n: x.length - end + k + 1, text: x[x.length - end + k] }, right: { n: y.length - end + k + 1, text: y[y.length - end + k] } });
  return rows;
}
