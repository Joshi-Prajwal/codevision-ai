import type { LanguageShare, RepoPreview } from "../../lib/types";
import { ago } from "../ago.ts";
import { materialize, type Placement, type TemplateId } from "../templates.ts";

// Pasted public repo · TypeScript / Next.js storefront (the Paste-Any-Repo example).
// Its scan results reproduce the Scan Overview design: 98 findings,
// 3 critical · 14 high · 41 medium · 29 low · 11 info, 18 proposed fixes.

export const preview: RepoPreview = {
  url: "https://github.com/acme-labs/shopfront",
  owner: "acme-labs",
  name: "shopfront",
  description: "Headless storefront on the Next.js app router, with Stripe checkout and a Postgres-backed catalog API.",
  language: "TypeScript",
  stars: 1284,
  sizeKb: 2150,
  defaultBranch: "main",
  branches: ["main", "develop", "release/1.8"],
  license: "Apache-2.0",
  isPrivate: false,
  latestCommit: { sha: "e41a9c2", date: ago(3 * 60 * 24) },
};

export const scanFacts = {
  durationSec: 252, // 4m 12s
  filesScanned: 1142,
  languages: [
    { name: "TypeScript", loc: 37600 },
    { name: "CSS", loc: 4300 },
    { name: "JavaScript", loc: 3400 },
    { name: "SQL", loc: 1900 },
    { name: "Other", loc: 1000 },
  ] satisfies LanguageShare[],
};

const p = (path: string, template: TemplateId, severity: Placement["severity"], fix = false): Placement => ({ path, template, severity, fix });

// Top five files, hand-placed (risk order: route → catalog → middleware → session → CartDrawer).
const top: Placement[] = [
  // app/api/checkout/route.ts — 2 critical · 3 high · 4 medium
  p("app/api/checkout/route.ts", "sqli", "critical", true),
  p("app/api/checkout/route.ts", "sqli", "critical", true),
  p("app/api/checkout/route.ts", "authz", "high"),
  p("app/api/checkout/route.ts", "ignoredError", "high", true),
  p("app/api/checkout/route.ts", "nullDeref", "high", true),
  p("app/api/checkout/route.ts", "offByOne", "medium"),
  p("app/api/checkout/route.ts", "ignoredError", "medium"),
  p("app/api/checkout/route.ts", "nullDeref", "medium"),
  p("app/api/checkout/route.ts", "nPlusOne", "medium"),
  // lib/db/catalog.ts — 1 critical · 2 high · 3 medium
  p("lib/db/catalog.ts", "sqli", "critical", true),
  p("lib/db/catalog.ts", "weakHash", "high", true),
  p("lib/db/catalog.ts", "nullDeref", "high", true),
  p("lib/db/catalog.ts", "offByOne", "medium"),
  p("lib/db/catalog.ts", "ignoredError", "medium"),
  p("lib/db/catalog.ts", "duplicated", "medium"),
  // middleware.ts — 3 high · 2 medium · 1 low
  p("middleware.ts", "authz", "high"),
  p("middleware.ts", "authz", "high"),
  p("middleware.ts", "race", "high"),
  p("middleware.ts", "nesting", "medium"),
  p("middleware.ts", "magicNumber", "medium"),
  p("middleware.ts", "deprecatedApi", "low"),
  // lib/auth/session.ts — 2 high · 4 medium
  p("lib/auth/session.ts", "longFunction", "high"),
  p("lib/auth/session.ts", "longFunction", "high"),
  p("lib/auth/session.ts", "nullDeref", "medium", true),
  p("lib/auth/session.ts", "offByOne", "medium", true),
  p("lib/auth/session.ts", "duplicated", "medium"),
  p("lib/auth/session.ts", "magicNumber", "medium", true),
  // components/cart/CartDrawer.tsx — 3 medium · 2 low
  p("components/cart/CartDrawer.tsx", "ignoredError", "medium", true),
  p("components/cart/CartDrawer.tsx", "duplicated", "medium"),
  p("components/cart/CartDrawer.tsx", "nesting", "medium"),
  p("components/cart/CartDrawer.tsx", "deprecatedApi", "low"),
  p("components/cart/CartDrawer.tsx", "magicNumber", "low"),
];

// The long tail: one finding per file, each well below the top five in risk.
const dirs = ["app/(shop)/", "app/(account)/", "app/api/", "components/", "components/ui/", "lib/", "lib/utils/", "hooks/"];
const names = ["products", "search", "orders", "profile", "wishlist", "reviews", "shipping", "coupons", "inventory", "analytics"];
const tailPaths = dirs.flatMap((d) => names.map((n) => `${d}${n}${d.startsWith("components") ? ".tsx" : ".ts"}`));
let t = 0;
const tail = (template: TemplateId, severity: Placement["severity"], fix = false) => p(tailPaths[t++], template, severity, fix);

const rest: Placement[] = [
  // security: 1 high (hardcoded payment secret) + 3 low
  p("lib/payments/stripe.ts", "secret", "high", true),
  tail("verboseError", "low"),
  tail("verboseError", "low"),
  tail("verboseError", "low"),
  // bugs: 11 medium, 6 with fixes
  ...Array.from({ length: 11 }, (_, k) => tail((["offByOne", "ignoredError", "nullDeref"] as const)[k % 3], "medium", k < 6)),
  // smells: 3 high, 14 medium, 23 low, 11 info
  ...Array.from({ length: 3 }, () => tail("longFunction", "high")),
  ...Array.from({ length: 14 }, (_, k) => tail(k % 2 ? "nesting" : "duplicated", "medium")),
  ...Array.from({ length: 23 }, (_, k) => tail(k % 2 ? "duplicated" : "nesting", "low")),
  ...Array.from({ length: 11 }, () => tail("todo", "info")),
];

export const REPO_ID = "repo_acme_labs_shopfront";
export const { findings, files } = materialize(REPO_ID, "ts", [...top, ...rest]);
