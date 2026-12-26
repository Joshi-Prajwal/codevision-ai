"use client";

import { useEffect, useRef } from "react";
import { toast } from "@/components/ui";
import { saveSettings, type SettingsPatch } from "@/lib/settings/save";

/** Apply locally at once, mirror to the account, and confirm with one toast per burst of edits. */
export function useSave() {
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const t = timers.current;
    return () => t.forEach(clearTimeout);
  }, []);
  return (patch: SettingsPatch, what: string) => {
    clearTimeout(timers.current.get(what));
    // The toast only claims "saved" once the account actually has it.
    const saved = saveSettings(patch).then(
      () => true,
      (e: unknown) => {
        toast(`Couldn't save ${what.toLowerCase()}`, { tone: "error", description: e instanceof Error ? e.message : undefined });
        return false;
      },
    );
    timers.current.set(
      what,
      setTimeout(() => void saved.then((ok) => ok && toast(`${what} saved`, { tone: "success" })), 450),
    );
  };
}
