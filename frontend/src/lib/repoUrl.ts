// Paste-Any-Repo URL check (pure; the service adds private / not-found from GitHub).
// Accepts github.com/owner/repo in the forms people actually paste: with or without
// https://, www., a trailing slash, .git, a deep link (/tree/main/src, /blob/…, /pulls),
// or the SSH form git@github.com:owner/repo.git.

export type RepoUrlCheck =
  | { ok: true; owner: string; name: string; normalized: string }
  | { ok: false; kind: "empty" | "malformed" | "host" | "owner-only"; message: string; owner?: string };

const SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export const REPO_URL_HINT = "github.com/owner/repo";

export function checkRepoUrl(input: string): RepoUrlCheck {
  const raw = input.trim();
  if (!raw) return { ok: false, kind: "empty", message: "" };

  // SSH remote: git@github.com:owner/repo(.git)
  const ssh = /^git@([^:]+):(.+)$/.exec(raw);
  let host: string;
  let path: string;
  let credentials = false;
  if (ssh) {
    host = ssh[1].toLowerCase();
    path = ssh[2];
  } else {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
    let url: URL;
    try {
      url = new URL(withScheme);
    } catch {
      return { ok: false, kind: "malformed", message: `That isn't a valid URL. Use a repository link like ${REPO_URL_HINT}.` };
    }
    if (/\s/.test(raw)) return { ok: false, kind: "malformed", message: `URLs can't contain spaces. Use ${REPO_URL_HINT}.` };
    if (!["http:", "https:", "ssh:", "git:"].includes(url.protocol)) {
      return { ok: false, kind: "malformed", message: `Use an https:// link like ${REPO_URL_HINT}.` };
    }
    host = url.hostname.toLowerCase().replace(/^www\./, "");
    credentials = Boolean(url.username || url.password);
    path = url.pathname;
    // Something like "orders-api" (no dot, no slash) is not a host at all.
    if (!host.includes(".")) return { ok: false, kind: "malformed", message: `Paste the full repository link: ${REPO_URL_HINT}.` };
  }

  if (host !== "github.com") {
    return { ok: false, kind: "host", message: `Only GitHub repositories can be pasted — ${host} isn't supported. Use ${REPO_URL_HINT}.` };
  }

  // A token or password in the URL: never keep or forward it (rule 7).
  if (credentials) {
    return { ok: false, kind: "malformed", message: `Remove the credentials from the link — pasted repositories must be public. Use ${REPO_URL_HINT}.` };
  }

  const parts = path.replace(/\.git$/i, "").split("/").filter(Boolean);
  if (parts.length === 0) return { ok: false, kind: "owner-only", message: `Add the owner and repository: ${REPO_URL_HINT}.` };
  const [owner, name] = parts;
  if (!OWNER.test(owner)) return { ok: false, kind: "malformed", message: `“${owner}” isn't a valid GitHub owner. Use ${REPO_URL_HINT}.` };
  if (!name) {
    return { ok: false, kind: "owner-only", owner, message: `This links to an organization, not a repository. Add the repo name: ${REPO_URL_HINT}` };
  }
  const repo = name.replace(/\.git$/i, "");
  if (!SEGMENT.test(repo) || repo === "." || repo === "..") return { ok: false, kind: "malformed", message: `“${repo}” isn't a valid repository name. Use ${REPO_URL_HINT}.` };
  return { ok: true, owner, name: repo, normalized: `github.com/${owner}/${repo}` };
}
