// "Did you mean …?" for the 404 page: find a mistyped word in the path that names a real
// destination, and resolve it to a route that exists (pure, see scripts/check.mts).

export interface RouteHint {
  /** The path as the user meant to type it, e.g. "/…/findings". */
  label: string;
  /** Where that actually lives in the app. */
  href: string;
  /** Repository the path pointed at, if any (the page selects it before navigating). */
  repoId?: string;
}

type Target = (repoId?: string) => string | null;

// Words people type in URLs → the real route. Findings live in the workspace.
const WORDS: Record<string, Target> = {
  findings: () => "/workspace",
  problems: () => "/workspace",
  workspace: () => "/workspace",
  editor: () => "/workspace",
  security: (id) => (id ? `/security/${id}` : "/security"),
  vulnerabilities: (id) => (id ? `/security/${id}` : "/security"),
  report: (id) => (id ? `/reports/${id}` : null),
  reports: (id) => (id ? `/reports/${id}` : null),
  overview: (id) => (id ? `/repo/${id}` : "/home"),
  history: () => "/history",
  settings: () => "/settings",
  dashboard: () => "/home",
  home: () => "/home",
};

export function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

/** Closest known word within a small typo budget (≈1 edit per 4 letters, max 2). */
function closestWord(segment: string): string | null {
  const s = segment.toLowerCase();
  let best: { word: string; d: number } | null = null;
  for (const word of Object.keys(WORDS)) {
    const d = editDistance(s, word);
    const budget = Math.min(2, Math.floor(word.length / 4));
    if (d <= budget && (!best || d < best.d)) best = { word, d };
  }
  return best?.word ?? null;
}

export function routeHint(pathname: string, repos: { id: string; fullName: string; name: string }[]): RouteHint | null {
  const segments = pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  if (segments.length === 0) return null;

  // A repository named in the path: "owner/name" as two segments, or just the name.
  let repo: (typeof repos)[number] | undefined;
  for (let i = 0; i < segments.length && !repo; i++) {
    const pair = `${segments[i]}/${segments[i + 1] ?? ""}`.toLowerCase();
    repo = repos.find((r) => r.fullName.toLowerCase() === pair);
  }
  repo ??= repos.find((r) => segments.some((s) => s.toLowerCase() === r.name.toLowerCase()));

  // The last segment that names a destination (typo or not) decides where to go.
  for (let i = segments.length - 1; i >= 0; i--) {
    const word = closestWord(segments[i]);
    if (!word) continue;
    const href = WORDS[word](repo?.id);
    if (!href) continue;
    const fixed = [...segments];
    fixed[i] = word;
    // Nothing was mistyped (e.g. /dashboard, which lives at /home): name the real destination, not the path again.
    const typo = fixed[i] !== segments[i].toLowerCase();
    const label = !typo ? href : i > 0 ? `/…/${fixed.slice(i).join("/")}` : `/${fixed.slice(i).join("/")}`;
    return { label, href, repoId: repo?.id };
  }
  return null;
}
