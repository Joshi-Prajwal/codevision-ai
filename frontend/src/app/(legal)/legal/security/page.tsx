import type { Metadata } from "next";
import Link from "next/link";
import { Contact, LegalDoc } from "@/components/legal/LegalDoc";

export const metadata: Metadata = { title: "Security" };

export default function Page() {
  return (
    <LegalDoc title="Security" intro="How CodeVision.ai protects your account and your code. No system is perfectly secure; this page describes what the software does.">
      <h2>Your account</h2>
      <ul>
        <li>Sign-in is GitHub or Google OAuth only, with state and PKCE checks. There are no passwords to leak.</li>
        <li>The session cookie is HttpOnly and SameSite=Lax (and Secure over HTTPS); only a fingerprint of it is stored, so signing out really ends it.</li>
        <li>Requests that change data must come from the app&apos;s own origin. Destructive actions need an explicit confirmation and are written to an audit log.</li>
        <li>GitHub tokens are encrypted at rest, never sent to the browser and never exported.</li>
      </ul>

      <h2>Your code</h2>
      <ul>
        <li>Repository content is treated as data, never as instructions to the analysis engines.</li>
        <li>Repositories are cloned with git hooks, configuration, credential helpers and symbolic links disabled. Nothing from a clone is run on the server itself.</li>
        <li>
          Secrets found in code are masked before they are stored, shown, exported or sent to any analysis model. The engines read a masked copy of your code, deleted when the
          scan ends.
        </li>
        <li>
          A server can run the analysis in containers, or use the built-in analysis, which only reads the code and runs nothing from it. The workspace&apos;s status bar says which.
          In containers, the code review engine runs in a resource-limited container with a read-only copy of the code and no network access except to the configured model endpoints. The security
          engine runs its checks, including any proof of concept, inside its own sandbox container, which is removed afterwards.
        </li>
        <li>
          You choose per repository whether code may go to cloud models: Cloud, Hybrid or Local. See the <Link href="/legal/privacy">Privacy Policy</Link>.
        </li>
        <li>Fixes are never applied on their own: each one is a diff you approve, which becomes a pull request you merge.</li>
      </ul>

      <h2>Reporting a vulnerability</h2>
      <p>
        Open an issue on <Contact /> saying that you found a security problem, without exploit details or secrets: the issue is public, and a private way to share the details
        will be arranged there. Don&apos;t test against other people&apos;s accounts or data.
      </p>
    </LegalDoc>
  );
}
