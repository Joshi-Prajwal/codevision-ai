import type { Metadata } from "next";
import Link from "next/link";
import { Contact, LegalDoc } from "@/components/legal/LegalDoc";

export const metadata: Metadata = { title: "Privacy Policy" };

export default function Page() {
  return (
    <LegalDoc
      title="Privacy Policy"
      intro="Exactly what CodeVision.ai stores, where your code goes in each privacy mode, how long data is kept, and how to export or delete it."
    >
      <h2>1. What is stored</h2>
      <ul>
        <li>
          <strong>Account:</strong> your name, profile picture address and verified email from GitHub or Google; each sign-in method (provider, its account id, the email it gave
          and whether it was verified, your GitHub login, when it was linked); when you joined and last signed in; whether you finished onboarding; your settings.
        </li>
        <li>
          <strong>Sessions:</strong> a fingerprint (SHA-256) of each sign-in cookie and when it expires. The cookie itself is never stored.
        </li>
        <li>
          <strong>GitHub token:</strong> if you connect GitHub, its access token, encrypted at rest, and the scopes GitHub granted. It is never shown in the app, never exported
          and never sent anywhere except to GitHub.
        </li>
        <li>
          <strong>Repository details:</strong> owner and name, address, default branch, public or private, language, size, description, stars, last push time, its privacy mode
          and any baseline you set.
        </li>
        <li>
          <strong>Repository files:</strong> a shallow copy of each repository you add, kept on the server so the workspace can show it, with dependencies, build output and
          binaries removed. It is replaced on every scan and deleted with the repository. The copies the engines read during a scan have secrets masked and are deleted when
          the scan ends.
        </li>
        <li>
          <strong>Scans and findings:</strong> each scan&apos;s status, branch, commit, which engines ran and their outcome, and its log lines; every finding with its file, lines,
          the code it points at, title, explanation, severity, evidence tier, any rule that also matched it and, for proven issues, the proof of concept. Secrets found in code
          are masked before anything is stored.
        </li>
        <li>
          <strong>Fixes:</strong> suggested changes (diffs, secrets masked), your decisions, the branches and pull requests created on GitHub with their state, and, for
          troubleshooting, a masked copy of any model answer that was refused.
        </li>
        <li>
          <strong>Assistant (Beta):</strong> each conversation with the assistant: your messages and its answers, every step it took (the tool, its arguments and a short
          result), its plans, the approval mode you chose and who approved each step. Secrets are masked before any of it is stored.
        </li>
        <li>
          <strong>Model use:</strong> how many model tokens were used for your account per day, and whether a cloud or the local model answered. No text is kept with it.
        </li>
        <li>
          <strong>Reports:</strong> a stored summary for each report you build. PDF, SARIF, CSV and JSON files are generated when you download them and are not kept.
        </li>
        <li>
          <strong>Consents:</strong> the version of the Terms you accepted and when, and each time you confirmed you own a repository or may scan it.
        </li>
        <li>
          <strong>Audit log:</strong> actions that link, change or delete things (for example adding a sign-in method, approving a fix, removing a repository, exporting your
          data): who, what, when, the request id, the page origin and your browser&apos;s user agent.
        </li>
        <li>
          <strong>In your browser:</strong> your preferences (theme, editor, panel sizes) in local storage, and a copy of your profile for the open tab in session storage. There
          are no advertising or analytics trackers.
        </li>
      </ul>

      <h2>2. Where your code goes</h2>
      <p>Secrets are masked before any text is sent to an analysis model. What goes beyond the server depends on the privacy mode of each repository:</p>
      <ul>
        <li>
          <strong>Cloud:</strong> masked files and excerpts are sent to cloud AI model providers that analyse them. Providers that may only see public code never receive a
          private repository.
        </li>
        <li>
          <strong>Hybrid:</strong> reading your code, explanations and the assistant&apos;s answers run on a model next to CodeVision.ai. The verifier and fix proposals send masked,
          size-capped excerpts to a cloud provider, never a whole file. For a private repository that needs your permission and a provider approved for private code. If the local
          model stops, nothing moves to the cloud unless you choose Run in Cloud for that scan.
        </li>
        <li>
          <strong>Local:</strong> no code is sent to any cloud AI provider. Only the local model and the deterministic rules run.
        </li>
        <li>
          <strong>GitHub</strong> receives the requests needed to list, read and clone your repositories and, when you approve a fix, to create a branch and a pull request.{" "}
          <strong>Google</strong> is used for sign-in only.
        </li>
      </ul>
      <p>CodeVision.ai does not sell your data and does not train models on your code. Cloud providers handle the requests they receive under their own terms.</p>

      <h2>3. How long data is kept</h2>
      <ul>
        <li>Account, repositories, scans, findings, fixes, assistant conversations, reports, model use counts, consents and the audit log: until you remove the repository or delete your account.</li>
        <li>Sessions: 30 days, or until you sign out.</li>
        <li>Short-lived caches (a GitHub connection check for one minute, a repository preview for up to ten minutes): in memory only.</li>
        <li>
          After you delete your account, one record stays: that an account was deleted, when, and how many repositories and scans went. It holds no name or email.
        </li>
        <li>This prototype makes no automatic backups.</li>
      </ul>

      <h2>4. Export and deletion</h2>
      <ul>
        <li>
          <strong>Export my data</strong> (Settings → Security) downloads, as JSON, your account, sign-in methods, settings, consents, repositories, scans and their logs,
          findings, explanations, fixes, assistant conversations, reports, model use counts and your audit log. Access tokens are never included and secrets stay masked.
        </li>
        <li>
          <strong>Delete my account and data</strong> (Settings → Security, after you type a confirmation) removes your account, repositories, the copies of their files,
          scans, findings, fixes, assistant conversations, reports, model use counts, sign-in methods, consents, sessions, scan scratch files, cached answers and the stored GitHub token. Branches and pull requests on
          GitHub are not touched, and CodeVision.ai stays listed in your GitHub settings until you revoke it there.
        </li>
        <li>Removing one repository deletes its copy of the files and all its scans at once.</li>
        <li>
          You can disconnect GitHub or Google in Settings → Connections (one way to sign in always remains). How your code is shared is set per repository; see{" "}
          <Link href="/legal/security">Security</Link>.
        </li>
      </ul>

      <h2>5. Contact</h2>
      <p>
        Questions about your data: open an issue on <Contact />. Issues there are public, so don&apos;t include personal data, code or secrets; use Export my data and Delete my
        account for anything about your own account.
      </p>
    </LegalDoc>
  );
}
