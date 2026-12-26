import type { Metadata } from "next";
import { Contact, LegalDoc } from "@/components/legal/LegalDoc";

export const metadata: Metadata = { title: "Acceptable Use Policy" };

export default function Page() {
  return (
    <LegalDoc
      title="Acceptable Use Policy"
      intro="CodeVision.ai is for finding and fixing problems in code you are responsible for. It may not be used to harm others."
    >
      <h2>You may</h2>
      <ul>
        <li>Scan repositories you own, or that the owner has allowed you to scan.</li>
        <li>Scan public repositories to learn from them, and report what you find to their maintainers responsibly.</li>
      </ul>

      <h2>You may not</h2>
      <ul>
        <li>Scan code you have no right to scan, or add a private repository you are not allowed to access.</li>
        <li>Use findings, proofs of concept or any part of CodeVision.ai to attack, probe or break into systems you do not own or have written permission to test.</li>
        <li>Publish or sell vulnerabilities found in other people&apos;s code instead of disclosing them responsibly to the owner.</li>
        <li>Try to get around CodeVision.ai&apos;s limits, sandboxes or access controls, or use it to run code against its infrastructure or anyone else&apos;s.</li>
        <li>Upload malware, or code or content you have no right to share.</li>
        <li>Share your account, or use CodeVision.ai in a way that breaks GitHub&apos;s or Google&apos;s terms.</li>
      </ul>

      <h2>What happens if you do</h2>
      <p>Scans can be stopped, repositories removed, and accounts that break this policy suspended or closed.</p>

      <h2>Reporting misuse</h2>
      <p>
        Open an issue on <Contact />. Issues there are public, so describe the problem without personal data, code or secrets.
      </p>
    </LegalDoc>
  );
}
