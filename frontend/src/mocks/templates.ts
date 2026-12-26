import type { Engine, Evidence, Explanation, Finding, FindingCategory, RepoFile, Severity, SeverityCounts } from "../lib/types";

// Mock-backend finding generator. Findings are placed into files whose content is
// built from the findings' own anchor lines, so every anchor maps to one exact line.
// Secrets are emitted already masked, as the backend delivers them (rule 7).

export type Lang = "ts" | "py" | "go" | "rs";
type Line = (i: number) => string;

interface Template {
  category: FindingCategory;
  engine: Engine;
  evidence: Evidence;
  title: string;
  message: string;
  explanation: Explanation;
  cwe?: string;
  owasp?: string;
  line: Record<Lang, Line>;
  fix?: Partial<Record<Lang, Line>>;
  fixSummary?: string;
}

const T = {
  sqli: {
    category: "injection",
    engine: "security",
    evidence: "deterministic",
    title: "SQL built from request input",
    message: "A request value is concatenated into a SQL string.",
    cwe: "CWE-89",
    owasp: "A03:2021 Injection",
    explanation: {
      what: "The query text is assembled from user-controlled input.",
      why: "A quote character ends the literal and lets the caller append SQL.",
      impact: "Read or modify any row the service account can reach.",
      howToFix: "Use a parameterised query and pass values separately.",
    },
    line: {
      ts: (i) => `  const rows${i} = await db.query("SELECT * FROM products WHERE sku = '" + sku${i} + "'");`,
      py: (i) => `    cur.execute(f"SELECT * FROM items WHERE id = {item_id_${i}}")`,
      go: (i) => `	rows${i}, err := db.Query("SELECT * FROM items WHERE id = " + id${i})`,
      rs: (i) => `    let q${i} = format!("SELECT * FROM items WHERE id = {}", id${i});`,
    },
    fix: {
      ts: (i) => `  const rows${i} = await db.query("SELECT * FROM products WHERE sku = $1", [sku${i}]);`,
      py: (i) => `    cur.execute("SELECT * FROM items WHERE id = %s", (item_id_${i},))`,
      go: (i) => `	rows${i}, err := db.Query("SELECT * FROM items WHERE id = $1", id${i})`,
      rs: (i) => `    let q${i} = sqlx::query("SELECT * FROM items WHERE id = $1").bind(id${i});`,
    },
    fixSummary: "Parameterise the query",
  },
  secret: {
    category: "secrets",
    engine: "security",
    evidence: "deterministic",
    title: "Hardcoded credential",
    message: "A credential is committed to source. Value masked.",
    cwe: "CWE-798",
    owasp: "A07:2021 Identification and Authentication Failures",
    explanation: {
      what: "A secret key is a string literal in the repository.",
      why: "Anyone with read access to the code or its history can use it.",
      impact: "Account or payment-provider takeover until the key is rotated.",
      howToFix: "Load it from the environment and rotate the exposed value.",
    },
    line: {
      ts: (i) => `const PAYMENT_SECRET_${i} = "cv-mock-••••••••••••••••";`,
      py: (i) => `PAYMENT_SECRET_${i} = "cv-mock-••••••••••••••••"`,
      go: (i) => `const paymentSecret${i} = "cv-mock-••••••••••••••••"`,
      rs: (i) => `const PAYMENT_SECRET_${i}: &str = "cv-mock-••••••••••••••••";`,
    },
    fix: {
      ts: (i) => `const PAYMENT_SECRET_${i} = process.env.PAYMENT_SECRET!;`,
      py: (i) => `PAYMENT_SECRET_${i} = os.environ["PAYMENT_SECRET"]`,
      go: (i) => `var paymentSecret${i} = os.Getenv("PAYMENT_SECRET")`,
      rs: (i) => `static PAYMENT_SECRET_${i}: LazyLock<String> = LazyLock::new(|| std::env::var("PAYMENT_SECRET").unwrap());`,
    },
    fixSummary: "Read the secret from the environment",
  },
  authz: {
    category: "access-control",
    engine: "security",
    evidence: "ai",
    title: "Missing authorization check",
    message: "The handler authenticates the caller but never checks ownership.",
    cwe: "CWE-285",
    owasp: "A01:2021 Broken Access Control",
    explanation: {
      what: "Any signed-in user can act on records they don't own.",
      why: "The handler reads the id from the request without comparing it to the caller.",
      impact: "Cross-account data access or modification.",
      howToFix: "Check the caller's ownership (or role) before acting and return 403 otherwise.",
    },
    line: {
      ts: (i) => `export async function updateOrder${i}(req: Request, orderId: string) {`,
      py: (i) => `def update_order_${i}(request, order_id):`,
      go: (i) => `func UpdateOrder${i}(w http.ResponseWriter, r *http.Request) {`,
      rs: (i) => `async fn update_order_${i}(Path(order_id): Path<String>) -> impl IntoResponse {`,
    },
  },
  weakHash: {
    category: "crypto",
    engine: "security",
    evidence: "deterministic",
    title: "Weak hash algorithm",
    message: "MD5 is used where collision resistance matters.",
    cwe: "CWE-328",
    owasp: "A02:2021 Cryptographic Failures",
    explanation: {
      what: "A token is hashed with MD5.",
      why: "MD5 collisions are cheap to produce.",
      impact: "Tokens or signatures can be forged.",
      howToFix: "Use SHA-256 (or an HMAC with a secret key).",
    },
    line: {
      ts: (i) => `  const digest${i} = createHash("md5").update(token${i}).digest("hex");`,
      py: (i) => `    digest_${i} = hashlib.md5(token_${i}).hexdigest()`,
      go: (i) => `	sum${i} := md5.Sum([]byte(token${i}))`,
      rs: (i) => `    let digest${i} = md5::compute(token${i});`,
    },
    fix: {
      ts: (i) => `  const digest${i} = createHash("sha256").update(token${i}).digest("hex");`,
      py: (i) => `    digest_${i} = hashlib.sha256(token_${i}).hexdigest()`,
      go: (i) => `	sum${i} := sha256.Sum256([]byte(token${i}))`,
      rs: (i) => `    let digest${i} = Sha256::digest(token${i});`,
    },
    fixSummary: "Switch to SHA-256",
  },
  verboseError: {
    category: "misconfiguration",
    engine: "security",
    evidence: "deterministic",
    title: "Internal error returned to client",
    message: "Raw error text is sent in the response body.",
    cwe: "CWE-209",
    owasp: "A05:2021 Security Misconfiguration",
    explanation: {
      what: "Exception messages reach the client unfiltered.",
      why: "They can include stack details, SQL or file paths.",
      impact: "Helps attackers map internals.",
      howToFix: "Log the error server-side and return a generic message.",
    },
    line: {
      ts: (i) => `    return Response.json({ error: String(err${i}) }, { status: 500 });`,
      py: (i) => `        return {"error": str(exc_${i})}, 500`,
      go: (i) => `		http.Error(w, err${i}.Error(), http.StatusInternalServerError)`,
      rs: (i) => `        Err(e${i}) => (StatusCode::INTERNAL_SERVER_ERROR, e${i}.to_string()),`,
    },
  },
  ignoredError: {
    category: "bug",
    engine: "review",
    evidence: "deterministic",
    title: "Error is silently ignored",
    message: "A failure here is swallowed and the caller never learns about it.",
    explanation: {
      what: "The result or rejection of a fallible call is discarded.",
      why: "Failures leave state half-written with no signal.",
      impact: "Lost orders or silent data drift.",
      howToFix: "Await/propagate the error, or handle it explicitly.",
    },
    line: {
      ts: (i) => `  saveOrder${i}(order).catch(() => {});`,
      py: (i) => `    with suppress(Exception): sync_orders_${i}()`,
      go: (i) => `	_ = saveOrder${i}(ctx, order)`,
      rs: (i) => `    let _ = save_order_${i}(&order);`,
    },
    fix: {
      ts: (i) => `  await saveOrder${i}(order);`,
      py: (i) => `    sync_orders_${i}()`,
      go: (i) => `	if err := saveOrder${i}(ctx, order); err != nil { return err }`,
      rs: (i) => `    save_order_${i}(&order)?;`,
    },
    fixSummary: "Propagate the error",
  },
  race: {
    category: "thread-safety",
    engine: "review",
    evidence: "ai",
    title: "Shared state mutated without synchronization",
    message: "Concurrent requests can interleave on this write.",
    explanation: {
      what: "A shared map/counter is written from concurrent code paths.",
      why: "Reads and writes are not atomic or locked.",
      impact: "Lost updates, double charges or crashes under load.",
      howToFix: "Guard the state with a lock or use an atomic/transactional update.",
    },
    line: {
      ts: (i) => `  reservations${i}.set(sku, (reservations${i}.get(sku) ?? 0) + qty);`,
      py: (i) => `    counters_${i}[key] += 1`,
      go: (i) => `	stats${i}[key]++`,
      rs: (i) => `    unsafe { COUNTER_${i} += 1; }`,
    },
  },
  offByOne: {
    category: "logic",
    engine: "review",
    evidence: "deterministic",
    title: "Off-by-one in loop bound",
    message: "The loop reads one element past the end.",
    explanation: {
      what: "The bound uses <= (or an inclusive range) on a length.",
      why: "Indexes run from 0 to length − 1.",
      impact: "Undefined values, panics or index errors.",
      howToFix: "Use an exclusive bound.",
    },
    line: {
      ts: (i) => `  for (let n${i} = 0; n${i} <= items.length; n${i}++) {`,
      py: (i) => `    for idx_${i} in range(len(items) + 1):`,
      go: (i) => `	for n${i} := 0; n${i} <= len(items); n${i}++ {`,
      rs: (i) => `    for idx${i} in 0..=items.len() {`,
    },
    fix: {
      ts: (i) => `  for (let n${i} = 0; n${i} < items.length; n${i}++) {`,
      py: (i) => `    for idx_${i} in range(len(items)):`,
      go: (i) => `	for n${i} := 0; n${i} < len(items); n${i}++ {`,
      rs: (i) => `    for idx${i} in 0..items.len() {`,
    },
    fixSummary: "Use an exclusive bound",
  },
  nullDeref: {
    category: "bug",
    engine: "review",
    evidence: "deterministic",
    title: "Possible null dereference",
    message: "The value can be missing here but is used unconditionally.",
    explanation: {
      what: "A nullable value is dereferenced without a check.",
      why: "The upstream lookup returns nothing for unknown ids.",
      impact: "500 errors for valid-looking requests.",
      howToFix: "Handle the missing case before using the value.",
    },
    line: {
      ts: (i) => `  const total${i} = cart${i}!.items.reduce(sumPrices, 0);`,
      py: (i) => `    total_${i} = cart_${i}.items[0].price`,
      go: (i) => `	total${i} := cart${i}.Items[0].Price`,
      rs: (i) => `    let total${i} = cart${i}.unwrap().items[0].price;`,
    },
    fix: {
      ts: (i) => `  const total${i} = cart${i}?.items.reduce(sumPrices, 0) ?? 0;`,
      py: (i) => `    total_${i} = cart_${i}.items[0].price if cart_${i} and cart_${i}.items else 0`,
      go: (i) => `	total${i} := firstPrice(cart${i})`,
      rs: (i) => `    let total${i} = cart${i}.and_then(|c| c.items.first().map(|l| l.price)).unwrap_or(0);`,
    },
    fixSummary: "Handle the missing value",
  },
  nPlusOne: {
    category: "performance",
    engine: "review",
    evidence: "ai",
    title: "Query inside a loop (N+1)",
    message: "One database round-trip per item.",
    explanation: {
      what: "A lookup runs once per loop iteration.",
      why: "Latency grows linearly with the list size.",
      impact: "Slow pages and database load at peak.",
      howToFix: "Fetch all rows in one query and index them in memory.",
    },
    line: {
      ts: (i) => `    const price${i} = await db.price.findUnique({ where: { sku: line.sku } });`,
      py: (i) => `        price_${i} = Price.objects.get(sku=line.sku)`,
      go: (i) => `		price${i}, err := repo.PriceFor(ctx, line.SKU)`,
      rs: (i) => `        let price${i} = repo.price_for(&line.sku).await?;`,
    },
  },
  longFunction: {
    category: "maintainability",
    engine: "review",
    evidence: "ai",
    title: "Function is too long",
    message: "Over 150 lines with several responsibilities.",
    explanation: {
      what: "One function validates, prices, persists and notifies.",
      why: "Long functions are hard to test and review.",
      impact: "Bugs hide in untested branches.",
      howToFix: "Split into focused helpers with their own tests.",
    },
    line: {
      ts: (i) => `export function buildCheckoutSession${i}(input: CheckoutInput) {`,
      py: (i) => `def build_report_${i}(rows, options, fmt, locale, tz):`,
      go: (i) => `func buildReport${i}(rows []Row, opts Options) (string, error) {`,
      rs: (i) => `pub fn build_report_${i}(rows: &[Row], opts: &Options) -> String {`,
    },
  },
  magicNumber: {
    category: "code-smell",
    engine: "review",
    evidence: "deterministic",
    title: "Magic number",
    message: "An unexplained literal controls behaviour.",
    explanation: {
      what: "A bare numeric literal sets a retry limit.",
      why: "Its meaning isn't obvious and it's duplicated elsewhere.",
      impact: "Inconsistent limits when one copy changes.",
      howToFix: "Name it as a constant.",
    },
    line: {
      ts: (i) => `  if (attempts${i} > 7) throw new Error("gave up");`,
      py: (i) => `    if attempts_${i} > 7:`,
      go: (i) => `	if attempts${i} > 7 {`,
      rs: (i) => `    if attempts${i} > 7 {`,
    },
    fix: {
      ts: (i) => `  if (attempts${i} > MAX_ATTEMPTS) throw new Error("gave up");`,
      py: (i) => `    if attempts_${i} > MAX_ATTEMPTS:`,
      go: (i) => `	if attempts${i} > maxAttempts {`,
      rs: (i) => `    if attempts${i} > MAX_ATTEMPTS {`,
    },
    fixSummary: "Name the constant",
  },
  deprecatedApi: {
    category: "code-smell",
    engine: "review",
    evidence: "deterministic",
    title: "Deprecated API usage",
    message: "This API is deprecated and slated for removal.",
    explanation: {
      what: "A deprecated standard-library call is used.",
      why: "It may be removed or behave inconsistently.",
      impact: "Upgrade friction later.",
      howToFix: "Use the supported replacement.",
    },
    line: {
      ts: (i) => `  const parsed${i} = url.parse(req.url);`,
      py: (i) => `    loop_${i} = asyncio.get_event_loop()`,
      go: (i) => `	body${i}, err := ioutil.ReadAll(resp.Body)`,
      rs: (i) => `    let started${i} = time::precise_time_ns();`,
    },
  },
  duplicated: {
    category: "maintainability",
    engine: "review",
    evidence: "deterministic",
    title: "Duplicated logic",
    message: "The same formatting logic appears in several places.",
    explanation: {
      what: "Currency formatting is re-implemented inline.",
      why: "Copies drift apart over time.",
      impact: "Inconsistent prices shown to customers.",
      howToFix: "Extract one shared helper.",
    },
    line: {
      ts: (i) => `  const formatted${i} = amount.toFixed(2).replace(".", ",");`,
      py: (i) => `    formatted_${i} = f"{amount:.2f}".replace(".", ",")`,
      go: (i) => `	formatted${i} := strings.Replace(fmt.Sprintf("%.2f", amount), ".", ",", 1)`,
      rs: (i) => `    let formatted${i} = format!("{:.2}", amount).replace('.', ",");`,
    },
  },
  nesting: {
    category: "code-smell",
    engine: "review",
    evidence: "deterministic",
    title: "Deeply nested conditionals",
    message: "Four levels of nesting make this branch hard to follow.",
    explanation: {
      what: "Guard checks are nested instead of returning early.",
      why: "Each level adds a path to reason about.",
      impact: "Missed edge cases.",
      howToFix: "Use early returns.",
    },
    line: {
      ts: (i) => `      if (user${i}) { if (user${i}.cart) { if (user${i}.cart.items.length) {`,
      py: (i) => `            if user_${i} and user_${i}.cart and user_${i}.cart.items:`,
      go: (i) => `			if user${i} != nil { if user${i}.Cart != nil {`,
      rs: (i) => `            if let Some(u${i}) = user { if let Some(c${i}) = &u${i}.cart {`,
    },
  },
  todo: {
    category: "code-smell",
    engine: "review",
    evidence: "deterministic",
    title: "TODO left in code",
    message: "Unfinished work is marked but not tracked.",
    explanation: {
      what: "A TODO marks missing behaviour.",
      why: "TODOs in source are easy to forget.",
      impact: "Known gaps ship unnoticed.",
      howToFix: "Track it as an issue or implement it.",
    },
    line: {
      ts: (i) => `  // TODO(${i}): handle partial refunds`,
      py: (i) => `    # TODO(${i}): handle partial refunds`,
      go: (i) => `	// TODO(${i}): handle partial refunds`,
      rs: (i) => `    // TODO(${i}): handle partial refunds`,
    },
  },
} satisfies Record<string, Template>;

export type TemplateId = keyof typeof T;

export interface Placement {
  path: string;
  template: TemplateId;
  severity: Severity;
  /** Attach a proposed fix (only if the template has one for this language). */
  fix?: boolean;
}

const monacoLang: Record<Lang, string> = { ts: "typescript", py: "python", go: "go", rs: "rust" };
const header: Record<Lang, string> = {
  ts: "// Generated mock source — each line below is referenced by a finding.",
  py: "# Generated mock source — each line below is referenced by a finding.",
  go: "// Generated mock source — each line below is referenced by a finding.",
  rs: "// Generated mock source — each line below is referenced by a finding.",
};

/** Turn placements into findings + files (anchors unique per file by construction). */
export function materialize(repoId: string, lang: Lang, placements: Placement[]): { findings: Finding[]; files: RepoFile[] } {
  const lines = new Map<string, string[]>();
  const findings = placements.map((p, n): Finding => {
    const t: Template = T[p.template];
    const i = n + 1;
    const anchor = t.line[lang](i);
    lines.set(p.path, [...(lines.get(p.path) ?? []), anchor]);
    const id = `f_${repoId}_${i}`;
    const fixLine = p.fix ? t.fix?.[lang] : undefined;
    return {
      id,
      repoId,
      engine: t.engine,
      category: t.category,
      severity: p.severity,
      evidence: t.evidence,
      status: "open",
      title: t.title,
      message: t.message,
      filePath: p.path,
      anchor,
      cwe: t.cwe,
      owasp: t.owasp,
      explanation: t.explanation,
      fix: fixLine
        ? { id: `fix_${repoId}_${i}`, findingId: id, filePath: p.path, summary: t.fixSummary ?? "Apply fix", before: anchor, after: fixLine(i), status: "proposed" }
        : undefined,
    };
  });
  const files = [...lines.entries()].map(([path, body]): RepoFile => ({
    path,
    language: path.endsWith(".js") ? "javascript" : monacoLang[lang],
    content: [header[lang], "", ...body.flatMap((l) => [l, ""])].join("\n"),
  }));
  return { findings, files };
}

// ── Generic synthesis for repos without hand-authored findings ─────────────

const cycles: Record<Severity, TemplateId[]> = {
  critical: ["sqli"],
  high: ["authz", "race", "weakHash", "ignoredError", "secret"],
  medium: ["offByOne", "nPlusOne", "duplicated", "nullDeref", "magicNumber"],
  low: ["magicNumber", "deprecatedApi", "verboseError", "nesting"],
  info: ["todo"],
};

const pathBank: Record<Lang, { dirs: string[]; names: string[]; ext: string }> = {
  ts: { dirs: ["src/routes/", "src/lib/", "src/services/", "src/components/"], names: ["orders", "users", "billing", "search", "auth", "cart", "reports", "webhooks"], ext: ".ts" },
  py: { dirs: ["app/api/", "app/services/", "app/models/", "app/jobs/"], names: ["orders", "users", "billing", "search", "auth", "cart", "reports", "webhooks"], ext: ".py" },
  go: { dirs: ["internal/api/", "internal/store/", "internal/worker/", "pkg/"], names: ["orders", "users", "billing", "search", "auth", "cart", "reports", "webhooks"], ext: ".go" },
  rs: { dirs: ["src/routing/", "src/extract/", "src/middleware/", "src/handler/"], names: ["orders", "users", "billing", "search", "auth", "cart", "reports", "webhooks"], ext: ".rs" },
};

export function langFor(language: string): Lang {
  const l = language.toLowerCase();
  if (l === "python") return "py";
  if (l === "go") return "go";
  if (l === "rust") return "rs";
  return "ts";
}

/** Deterministic findings matching `counts` for a repo that has no authored data. */
export function synthesize(repoId: string, language: string, counts: SeverityCounts): { findings: Finding[]; files: RepoFile[] } {
  const lang = langFor(language);
  const bank = pathBank[lang];
  const order: Severity[] = ["critical", "high", "medium", "low", "info"];
  const placements: Placement[] = [];
  for (const sev of order) {
    for (let k = 0; k < counts[sev]; k++) {
      const n = placements.length;
      const file = Math.floor(n / 2); // ~2 findings per file
      // Names vary fastest, then dirs: unique paths for the first 32 files.
      const name = bank.names[file % bank.names.length];
      const dir = bank.dirs[Math.floor(file / bank.names.length) % bank.dirs.length];
      const path = `${dir}${name}${file >= 32 ? `_${Math.floor(file / 32)}` : ""}${bank.ext}`;
      const cycle = cycles[sev];
      placements.push({ path, template: cycle[k % cycle.length], severity: sev, fix: k % 3 === 0 });
    }
  }
  return materialize(repoId, lang, placements);
}
