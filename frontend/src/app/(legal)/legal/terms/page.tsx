import type { Metadata } from "next";
import Link from "next/link";
import { Contact, LegalDoc } from "@/components/legal/LegalDoc";

export const metadata: Metadata = { title: "Terms of Service" };

export default function Page() {
  return (
    <LegalDoc
      title="Terms of Service"
      intro="These Terms cover your use of CodeVision.ai. By signing in you accept them. When they change, CodeVision.ai asks you to accept the new version before you continue, and records the version you accepted."
    >
      <h2>1. What CodeVision.ai does</h2>
      <p>
        CodeVision.ai reads source code from GitHub repositories you add, analyses it with automated engines and deterministic rules, and shows findings, explanations and
        suggested fixes. The results are automated: they can be incomplete or wrong, and a scan with no findings does not mean the code is secure.
      </p>

      <h2>2. Your account</h2>
      <ul>
        <li>You sign in with GitHub or Google. You are responsible for activity under your account and for keeping those accounts secure.</li>
        <li>One person, one account: sign-in methods with the same verified email are joined to one account.</li>
      </ul>

      <h2>3. Code you add</h2>
      <ul>
        <li>
          Add only code you own or have permission to scan; you confirm this each time you add a repository. See the <Link href="/legal/acceptable-use">Acceptable Use Policy</Link>.
        </li>
        <li>You keep all rights to your code. CodeVision.ai copies, stores and processes it only to provide the service to you.</li>
        <li>
          Where your code goes depends on the privacy mode you choose for each repository (Cloud, Hybrid or Local), as described in the{" "}
          <Link href="/legal/privacy">Privacy Policy</Link>.
        </li>
      </ul>

      <h2>4. Fixes and your repositories</h2>
      <p>
        CodeVision.ai never changes your code on its own. A suggested fix becomes a branch and a pull request on GitHub only after you approve it, and it is merged only if you merge
        it. Review every change before you merge it.
      </p>

      <h2>5. Availability</h2>
      <p>
        CodeVision.ai is provided as it is and as available, without warranties. Features may change, pause or end, and accounts that break these Terms may be suspended.
      </p>

      <h2>6. Ending your account</h2>
      <p>
        You can export your data and delete your account at any time in Settings → Security. Deletion removes your data as described in the Privacy Policy. Branches and pull
        requests already created on GitHub stay there; remove them on GitHub if you want them gone.
      </p>

      <h2>7. Contact</h2>
      <p>
        Questions about these Terms: open an issue on <Contact />. Issues there are public, so don&apos;t include personal data, code or secrets.
      </p>
    </LegalDoc>
  );
}
