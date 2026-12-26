import { EvidenceBadge, SeverityBadge } from "@/components/ui";
import { cn } from "@/lib/cn";

// Decorative only (aria-hidden): a faded IDE behind the sign-in card, per the auth design.

type Seg = [text: string, kind?: "k" | "s" | "c"];
const code: Seg[][] = [
  [["from", "k"], [" app.db "], ["import", "k"], [" db"]],
  [["from", "k"], [" app.models "], ["import", "k"], [" Invoice"]],
  [],
  [["logger = logging.getLogger(__name__)"]],
  [],
  [["def", "k"], [" "], ["fetch_invoices", "s"], ["(customer_id: str, status: str):"]],
  [['    """Return invoices for a customer filtered by status."""', "c"]],
  [["    conn = db.get_connection()"]],
  [["    cursor = conn.cursor()"]],
  [["    query = "], ["f\"SELECT * FROM invoices WHERE customer_id = '{customer_id}' AND status = '{status}'\"", "s"]],
  [["    cursor.execute(query)"]],
  [["    rows = cursor.fetchall()"]],
  [["    "], ["return", "k"], [" [Invoice.from_row(r) "], ["for", "k"], [" r "], ["in", "k"], [" rows]"]],
  [],
  [["def", "k"], [" "], ["mark_paid", "s"], ["(invoice_id: int, amount_cents: int):"]],
  [["    "], ["with", "k"], [" db.transaction() "], ["as", "k"], [" tx:"]],
];
const FLAGGED = 9; // index of the SQL line
const FIRST_LINE = 31;
const segClass = { k: "text-syntax-keyword", s: "text-syntax-string", c: "text-syntax-comment" };

const tree: [label: string, depth: number, count?: number, sev?: "critical" | "high"][] = [
  ["▾ services", 0],
  ["▾ billing", 1],
  ["invoice_query.py", 2, 1, "critical"],
  ["ledger.py", 2],
  ["webhooks.py", 2, 2, "high"],
  ["▸ auth", 1],
  ["▸ api", 0],
  ["▸ tests", 0],
  ["pyproject.toml", 0],
];

export function AuthBackdrop() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      <div className="absolute top-1/2 left-1/2 hidden h-[708px] w-[1200px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-border bg-bg opacity-50 lg:flex">
        {/* tabs */}
        <div className="flex h-9 shrink-0 border-b border-border bg-surface font-mono text-callout text-muted">
          <div className="w-12 border-r border-border" />
          <div className="flex w-60 items-center border-r border-border px-4 font-sans text-caption font-semibold tracking-wider text-dim">EXPLORER</div>
          <div className="flex items-center gap-2 border-t border-accent bg-bg px-4 text-text">
            invoice_query.py <span className="size-1.5 rounded-full bg-error" />
          </div>
          <div className="flex items-center px-4">ledger.py</div>
          <div className="flex items-center border-x border-border px-4">session.py</div>
        </div>
        <div className="flex min-h-0 flex-1">
          <div className="w-12 border-r border-border bg-surface" />
          {/* explorer */}
          <div className="w-60 border-r border-border bg-surface py-3 font-mono text-callout leading-[26px] text-muted">
            {tree.map(([label, depth, count, sev]) => (
              <div
                key={label}
                style={{ paddingLeft: 16 + depth * 16 }}
                className={cn("flex justify-between pr-4", count === 1 && "bg-hover text-text")}
              >
                {label}
                {count && <span className={sev === "critical" ? "text-sev-critical" : "text-sev-high"}>{count}</span>}
              </div>
            ))}
          </div>
          {/* editor */}
          <div className="min-w-0 flex-1 overflow-hidden py-4 font-mono text-body leading-6 text-text">
            {code.map((line, i) => (
              <div
                key={i}
                className={cn("flex whitespace-pre", i === FLAGGED && "bg-error/8 shadow-[inset_2px_0_0_var(--error)]")}
              >
                <span className={cn("w-14 shrink-0 pr-5 text-right", i === FLAGGED ? "text-error" : "text-dim")}>{FIRST_LINE + i}</span>
                <span className={i === FLAGGED ? "underline decoration-error decoration-wavy underline-offset-4" : undefined}>
                  {line.map(([text, kind], j) => (
                    <span key={j} className={kind && segClass[kind]}>
                      {text}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </div>
          {/* findings */}
          <div className="flex w-75 flex-col gap-3 border-l border-border bg-surface p-3.5">
            <div className="flex justify-between text-caption font-semibold tracking-wider text-dim">
              FINDINGS <span className="font-mono font-normal text-muted">3</span>
            </div>
            <div className="flex flex-col gap-2 rounded-md border border-error/30 bg-elevated p-3">
              <div className="flex gap-1.5">
                <SeverityBadge severity="critical" />
                <EvidenceBadge evidence="validated" />
              </div>
              <div className="text-body font-semibold">SQL injection via f-string query</div>
              <div className="font-mono text-caption text-muted">invoice_query.py:40</div>
            </div>
            {["Webhook signature not verified", "Replay window exceeds 5 min"].map((t) => (
              <div key={t} className="flex flex-col gap-1.5 rounded-md border border-border px-3 py-2.5">
                <span className="text-caption font-semibold text-sev-high">High</span>
                <span className="text-callout">{t}</span>
              </div>
            ))}
          </div>
        </div>
        <div className="flex h-6.5 shrink-0 items-center gap-5 border-t border-border bg-surface px-3.5 font-mono text-caption text-muted">
          <span>main</span>
          <span>a3f9c21</span>
          <span className="text-sev-critical">1 critical</span>
          <span className="text-sev-high">2 high</span>
          <span className="ml-auto">Ln 40, Col 58</span>
        </div>
      </div>
      <div className="vignette absolute inset-0" />
    </div>
  );
}
