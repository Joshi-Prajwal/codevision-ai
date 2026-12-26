export interface TreeNode {
  name: string;
  path: string;
  children?: TreeNode[]; // folders only
}

/** Build a folder tree from repo-relative paths. Folders first, then files, case-insensitive. */
export function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: [] };
  for (const p of paths) {
    const parts = p.split("/");
    let node = root;
    parts.forEach((part, i) => {
      const path = parts.slice(0, i + 1).join("/");
      const isFile = i === parts.length - 1;
      let child = node.children!.find((c) => c.name === part && Boolean(c.children) === !isFile);
      if (!child) {
        child = isFile ? { name: part, path } : { name: part, path, children: [] };
        node.children!.push(child);
      }
      node = child;
    });
  }
  const sort = (nodes: TreeNode[]): TreeNode[] =>
    nodes
      .sort((a, b) => Number(Boolean(b.children)) - Number(Boolean(a.children)) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
      .map((n) => (n.children ? { ...n, children: sort(n.children) } : n));
  return sort(root.children!);
}

/** Paths of every folder on the way to `path` (for auto-expanding the active file). */
export const ancestorsOf = (path: string) => path.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"));

/** Nearest enclosing function/method name above `line` (1-based), for the editor breadcrumb. */
export function symbolAt(content: string, line: number): string | null {
  const lines = content.split("\n").slice(0, line);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^\s*(?:export\s+)?(?:pub\s+)?(?:async\s+)?(?:def|function|func|fn)\s+(?:\([^)]*\)\s*)?([\w$]+)/);
    if (m) return m[1];
  }
  return null;
}
