import Link from "next/link";
import type { ReactNode } from "react";
import { LAST_UPDATED, TERMS_VERSION } from "@/lib/legal";

export const LEGAL_PAGES = [
  { href: "/legal/terms", title: "Terms of Service" },
  { href: "/legal/privacy", title: "Privacy Policy" },
  { href: "/legal/acceptable-use", title: "Acceptable Use" },
  { href: "/legal/security", title: "Security" },
] as const;

export const CONTACT_URL = "https://github.com/Joshi-Prajwal/codevision-ai/issues";

/** The project's issue tracker, the one place to ask questions or raise a concern about these pages. */
export function Contact({ children = "the project's GitHub issues page" }: { children?: ReactNode }) {
  return (
    <a href={CONTACT_URL} target="_blank" rel="noopener noreferrer">
      {children}
      <span className="sr-only"> (opens GitHub in a new tab)</span>
    </a>
  );
}

const updated = new Date(`${LAST_UPDATED}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** One legal page: title, when it last changed and the Terms version in force, the sections, and the project note. */
export function LegalDoc({ title, intro, children }: { title: string; intro: string; children: ReactNode }) {
  return (
    <article className="flex flex-col gap-7">
      <header className="flex flex-col gap-2.5 border-b border-border pb-6">
        <h1 className="text-large-title font-semibold tracking-tight">{title}</h1>
        <p className="max-w-[68ch] text-body leading-relaxed text-muted">{intro}</p>
        <p className="font-mono text-callout text-dim">
          Last updated <time dateTime={LAST_UPDATED}>{updated}</time> · Terms version {TERMS_VERSION}
        </p>
      </header>
      <div className="flex max-w-[72ch] flex-col gap-5 text-body leading-relaxed text-muted [&_a]:text-link [&_a]:underline [&_a]:decoration-link/40 [&_a]:underline-offset-2 [&_a:hover]:decoration-link [&_code]:font-mono [&_code]:text-[0.9em] [&_h2]:mt-3 [&_h2]:text-title-3 [&_h2]:font-semibold [&_h2]:text-text [&_li]:ml-5 [&_li]:list-disc [&_strong]:text-text [&_ul]:flex [&_ul]:flex-col [&_ul]:gap-1.5">
        {children}
      </div>
      <p className="border-t border-border pt-5 text-callout text-dim">CodeVision.ai is an open-source project in prototype stage.</p>
    </article>
  );
}

export function LegalFooter() {
  return (
    <footer className="border-t border-border bg-surface">
      <nav aria-label="Legal" className="mx-auto flex max-w-[920px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-4 text-callout text-muted sm:px-6">
        {LEGAL_PAGES.map((p) => (
          <Link key={p.href} href={p.href} className="rounded-xs transition-colors hover:text-text">
            {p.title}
          </Link>
        ))}
        <a href={CONTACT_URL} target="_blank" rel="noopener noreferrer" className="rounded-xs transition-colors hover:text-text sm:ml-auto">
          Contact: GitHub issues
          <span className="sr-only"> (opens GitHub in a new tab)</span>
        </a>
      </nav>
    </footer>
  );
}
