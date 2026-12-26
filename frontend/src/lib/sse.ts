// The assistant's event stream (server-sent events), read with its failure cases: an event split across reads, a last event
// without its trailing blank line, a connection that drops, and one that goes silent. Plain TypeScript, no app imports, so
// `npm run check` exercises it in Node.

import { localizeMessages } from "./format.ts";
import type { AssistantEvent } from "./types";

/** A stream that ended without the assistant's "done": the connection dropped, went silent, or closed early. The turn may
 * still have finished on the server: its answer is stored, and getAssistantSession reads it back. */
export class AssistantStreamError extends Error {
  kind: "dropped" | "stalled" | "ended";

  constructor(kind: "dropped" | "stalled" | "ended") {
    super(
      kind === "stalled"
        ? "The connection went quiet, so CodeVision stopped waiting. The assistant's answer is saved when it finishes."
        : "The connection dropped before the assistant finished. Its answer is saved when it finishes.",
    );
    this.kind = kind;
  }
}

/** How long the stream may stay silent before the app stops waiting (the server says it is still working every few seconds). */
export const ASSISTANT_STALL_MS = 45_000;

/** Read server-sent events: one `data: {...}` line per event, events separated by a blank line. An event split across reads
 * is joined; a last event without its trailing blank line is still read. Resolves with whether "done" arrived; throws
 * AssistantStreamError when the connection drops or stays silent for `stallMs`. */
export async function readAssistantEvents(body: ReadableStream<Uint8Array>, onEvent: (e: AssistantEvent) => void, stallMs = ASSISTANT_STALL_MS): Promise<boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;
  const take = (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const e = localizeMessages(JSON.parse(line.slice(6)) as AssistantEvent); // times inside messages, in the viewer's zone
      if (e.type === "done") done = true;
      onEvent(e);
    }
  };
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<"stalled">((resolve) => (timer = setTimeout(() => resolve("stalled"), stallMs)));
    let next: ReadableStreamReadResult<Uint8Array> | "stalled";
    try {
      next = await Promise.race([reader.read(), stalled]);
    } catch {
      throw new AssistantStreamError("dropped");
    } finally {
      clearTimeout(timer);
    }
    if (next === "stalled") {
      void reader.cancel().catch(() => {});
      throw new AssistantStreamError("stalled");
    }
    if (next.done) break;
    buffer += decoder.decode(next.value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      take(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 2);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) take(buffer);
  return done;
}
