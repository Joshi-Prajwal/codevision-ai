// Links to the file the workspace shows, at the scanned commit (never a moving branch head, so the lines match): a GitHub
// permalink, the same place on github.dev, and a vscode:// link into the developer's own clone (a path they set once
// per repository in Settings; nothing about it is sent anywhere).
//
// Pure functions with no imports: scripts/check.mts runs them.

export interface Place {
  owner: string;
  name: string;
  /** The scanned commit (short or full SHA). */
  commit: string;
  path: string;
  startLine: number;
  endLine?: number;
  column?: number;
}

const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const lines = (p: Place) => (p.endLine && p.endLine > p.startLine ? `#L${p.startLine}-L${p.endLine}` : `#L${p.startLine}`);

/** https://github.com/owner/name/blob/<commit>/path#L1-L5 */
export const githubPermalink = (p: Place) => `https://github.com/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.name)}/blob/${p.commit}/${enc(p.path)}${lines(p)}`;

/** https://github.dev/owner/name/blob/<commit>/path#L1-L5 */
export const githubDevLink = (p: Place) => `https://github.dev/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.name)}/blob/${p.commit}/${enc(p.path)}${lines(p)}`;

/** vscode://file/<clone>/<path>:<line>:<column> for an absolute clone path (Windows or POSIX), or null when it isn't one. */
export function vscodeLink(clonePath: string | undefined, p: Pick<Place, "path" | "startLine" | "column">): string | null {
  const root = (clonePath ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!/^(?:[A-Za-z]:\/|\/)/.test(root) || /[\u0000-\u001f]/.test(root)) return null;
  const file = `${root}/${p.path}`.replace(/\/{2,}/g, "/");
  return `vscode://file${file.startsWith("/") ? "" : "/"}${encodeURI(file)}:${p.startLine}:${p.column ?? 1}`;
}
