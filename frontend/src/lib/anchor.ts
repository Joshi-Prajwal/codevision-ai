export interface AnchorRange {
  startLine: number; // 1-based, Monaco-compatible
  startCol: number; // 1-based
  endLine: number;
  endCol: number; // exclusive
}

/** Locate a finding's anchor text in file content. Null if absent. */
export function locateAnchor(content: string, anchor: string): AnchorRange | null {
  const index = content.indexOf(anchor);
  if (index < 0 || !anchor) return null;
  const before = content.slice(0, index).split("\n");
  const lines = anchor.split("\n");
  const startLine = before.length;
  const startCol = before[before.length - 1].length + 1;
  const endLine = startLine + lines.length - 1;
  const endCol = (lines.length === 1 ? startCol : 1) + lines[lines.length - 1].length;
  return { startLine, startCol, endLine, endCol };
}

/** True when `anchor` occurs exactly once — required so a finding maps to one place. */
export function isUniqueAnchor(content: string, anchor: string): boolean {
  const first = content.indexOf(anchor);
  return first >= 0 && content.indexOf(anchor, first + 1) < 0;
}
