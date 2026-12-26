import type { Metadata } from "next";
import Link from "next/link";
import { LegalDoc } from "@/components/legal/LegalDoc";

export const metadata: Metadata = { title: "Connect a local model" };

// Linked from "Needs a local model" (Add repository, a repository's privacy mode, the assistant's mode picker, Settings). Setting
// names only, never a value; no model, provider or product is named, and no address.
export default function Page() {
  return (
    <LegalDoc title="Connect a local model" intro="Hybrid and Local run on a model server you control. Until one is connected they can't be chosen, and Cloud stays the default.">
      <h2>What the modes do</h2>
      <ul>
        <li>
          <strong>Cloud:</strong> everything runs in the cloud, as masked excerpts. The local model is never used.
        </li>
        <li>
          <strong>Hybrid:</strong> reading your code, triage, the coverage map, explanations and the assistant&apos;s answers run on the local model. The verifier and fix proposals go to the cloud.
        </li>
        <li>
          <strong>Local:</strong> everything runs on the local model. Nothing reaches the cloud, and no cloud key is used.
        </li>
      </ul>

      <h2>What a local model server must offer</h2>
      <ul>
        <li>The common chat-completions HTTP API, with streaming, and a list of its models.</li>
        <li>A model loaded and ready. A model that can call tools gets the most out of CodeVision; one that can&apos;t still works, with structured answers in scans and plain answers in the assistant.</li>
        <li>An address on this computer or your private network. CodeVision refuses a public address, so that &quot;local&quot; stays true.</li>
      </ul>

      <h2>Connecting one (whoever runs the CodeVision server)</h2>
      <p>Everything goes in <code>backend/.env.local</code>. The app never asks for an address.</p>
      <ul>
        <li><code>LLM_LOCAL_MODEL</code>: the name of the loaded model. Setting it is what turns the connection on.</li>
        <li><code>LLM_LOCAL_API_BASE</code>: where the server answers, if not at the usual local address.</li>
        <li><code>LLM_LOCAL_API_KEY</code>: only if your server asks for one.</li>
        <li><code>LLM_LOCAL_CONTEXT_TOKENS</code>: how much the model holds, if its server doesn&apos;t report it. Without either, CodeVision assumes a small context.</li>
        <li><code>LLM_LOCAL_TIMEOUT_SECONDS</code>: how long one request may take.</li>
        <li><code>LLM_LOCAL_MAX_CONCURRENCY</code>: requests at once. The default is 1, because a laptop runs one at a time.</li>
      </ul>
      <p>
        Restart the CodeVision API and worker, then open Settings, Analysis. The Local model card shows the status, the response time and the context size. Test connection runs one tiny request to see whether the
        model works and can use tools.
      </p>

      <h2>Windows notes</h2>
      <ul>
        <li>CodeVision&apos;s API runs on your computer, so it reaches a server on the same computer directly. If you run the API in Docker, use <code>host.docker.internal</code> as the host.</li>
        <li>The engines&apos; sandboxes never reach the model server themselves. They go through a gateway on the host, for that job only, with no key and no other network.</li>
        <li>Leave the model server running while a scan runs. If your firewall asks, allow it on private networks only.</li>
      </ul>

      <h2>What Hybrid sends to the cloud</h2>
      <p>
        Only two kinds of step: the verifier&apos;s second look at the most severe findings, and fix proposals. Each sends a masked excerpt around one finding: at most half the file, never a whole file, and a file too short for
        that is not sent at all. Each scan has a cap, and only this part counts against your cloud limits. A private repository sends nothing until you allow it, and then only to a service approved for private code.
      </p>

      <h2>What never leaves your machine</h2>
      <ul>
        <li>Secrets: they are masked before any request, in every mode, local requests included.</li>
        <li>In Local mode: everything. In Hybrid: whole files, and every file with no finding.</li>
        <li>Your GitHub token and your keys: the model never sees them.</li>
      </ul>

      <h2>If the local model stops</h2>
      <p>
        Nothing moves to the cloud by itself. A scan waits as &quot;Waiting for local model&quot;, and Retry starts it again once the model is back. In Hybrid you can also choose Run in Cloud for that one scan, and that choice is
        recorded.
      </p>

      <h2>What to expect</h2>
      <p>
        A local model is only as good as the model you load. A small one finds less and misses more than a large cloud model, and it can be much slower. Its findings stay AI suggestions. The security engine needs a large context:
        with a smaller one it says so and offers Code Review only. The full list of limits is in the project&apos;s known limits.
      </p>
      <p>
        <Link href="/workspace">Back to CodeVision</Link>
      </p>
    </LegalDoc>
  );
}
