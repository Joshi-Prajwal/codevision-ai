import Link from "next/link";
import { LogoMark } from "@/components/ui";
import { LegalFooter } from "@/components/legal/LegalDoc";

// Terms, Privacy, Acceptable Use, Security: static, server-rendered, readable signed in or not.
export default function LegalLayout({ children }: LayoutProps<"/">) {
  return (
    <div className="flex min-h-dvh flex-col bg-bg text-text">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex h-13 max-w-[920px] items-center gap-4 px-4 sm:px-6">
          <Link href="/" aria-label="CodeVision.ai home" className="flex items-center gap-2.5 rounded-md py-1">
            <LogoMark size={22} />
            <span className="text-title-3 font-semibold tracking-tight">
              CodeVision<span className="font-medium text-dim">.ai</span>
            </span>
          </Link>
        </div>
      </header>
      <main id="main" className="mx-auto w-full min-w-0 max-w-[920px] flex-1 px-4 py-8 sm:px-6 sm:py-10">
        {children}
      </main>
      <LegalFooter />
    </div>
  );
}
