"use client";

import { useEffect, useRef, useState } from "react";
import Editor, { type Monaco, type OnMount } from "@monaco-editor/react";
import { ArrowLeft, Save } from "lucide-react";
import { EditorSkeleton } from "@/components/states";
import { Button, Kbd, toast } from "@/components/ui";
import { EDITOR_THEME, baseEditorOptions, defineCodeVisionTheme, editorOptionsFrom, useEditorSettings } from "@/components/workspace/monacoTheme";
import { EDITABLE, SETTING, isDefault, jsonSchema } from "@/lib/settings/registry";
import { patchProblems, saveSettings, type SettingsPatch } from "@/lib/settings/save";
import { useApp } from "@/store/app";
import { currentValues } from "@/store/settings";
import "@/lib/monacoLoader";

// Settings (JSON): the settings you changed from their defaults, as JSON, in an editor that validates against a schema
// generated from the registry (inline errors as you type). Saving refuses invalid JSON, unknown keys and invalid values
// with the reason for each, so nothing is silently dropped; a setting removed from the JSON goes back to its default.

const MODEL_PATH = "codevision-settings.json"; // the schema applies to this model only, never to a repository's files
const SCHEMA_URI = "https://codevision.invalid/settings.schema.json";

/** The JSON shown: every editable setting that differs from its default, in registry order. */
function currentJson(): string {
  const values = currentValues() as unknown as Record<string, unknown>;
  const changed = Object.fromEntries(EDITABLE.filter((d) => !isDefault(d, values[d.key])).map((d) => [d.key, values[d.key]]));
  return JSON.stringify(changed, null, 2) + "\n";
}

/** "line 3, column 7" for a character offset. */
function where(text: string, offset: number): string {
  const before = text.slice(0, offset).split("\n");
  return `line ${before.length}, column ${before[before.length - 1].length + 1}`;
}

/** The patch the JSON describes, or the reasons it can't be saved. */
export function patchFromJson(text: string): { patch: SettingsPatch } | { problems: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const at = e instanceof Error ? /position (\d+)/.exec(e.message) : null;
    return { problems: [`This isn't valid JSON${at ? ` (${where(text, Number(at[1]))})` : ""}: ${e instanceof Error ? e.message.replace(/ in JSON at position \d+.*$/, "") : "it can't be read"}.`] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { problems: ["The settings must be one JSON object: { \"key\": value, ... }."] };
  const obj = parsed as Record<string, unknown>;
  const values = currentValues() as unknown as Record<string, unknown>;
  const problems: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const def = SETTING[k];
    if (def?.internal) problems.push(`${k} is kept by CodeVision and isn't edited here.`);
    else if (def?.confirmOn && v === true && values[k] !== true) problems.push(`${k} needs your confirmation: turn it on in the settings editor.`);
    else if (k === "analysis.liveTargetTesting" && v === true && LIVE) problems.push(`${k} isn't available: the security engine analyses source code only.`);
  }
  const wrong = patchProblems(obj);
  if (wrong) problems.push(...wrong.split("; ").map((p) => `${p}.`));
  if (problems.length) return { problems };
  const patch: Record<string, unknown> = {};
  for (const d of EDITABLE) {
    if (d.key in obj) {
      if (JSON.stringify(obj[d.key]) !== JSON.stringify(values[d.key])) patch[d.key] = obj[d.key];
    } else if (!isDefault(d, values[d.key])) patch[d.key] = null; // removed from the JSON: back to the default
  }
  return { patch: patch as SettingsPatch };
}

export function SettingsJson({ onClose }: { onClose: () => void }) {
  const theme = useApp((s) => s.theme);
  const editorOptions = editorOptionsFrom(useEditorSettings());
  const [saved, setSaved] = useState(currentJson);
  const [text, setText] = useState(saved);
  const [problems, setProblems] = useState<string[]>([]);
  const [markers, setMarkers] = useState(0);
  const [busy, setBusy] = useState(false);
  const saveRef = useRef<() => void>(() => {});
  const markerListener = useRef<{ dispose: () => void } | null>(null);
  useEffect(() => () => markerListener.current?.dispose(), []);
  const dirty = text !== saved;

  const save = async () => {
    const result = patchFromJson(text);
    if ("problems" in result) return setProblems(result.problems);
    setProblems([]);
    const keys = Object.keys(result.patch);
    if (!keys.length) return toast("Nothing to save", { tone: "info", description: "The JSON matches your settings." });
    setBusy(true);
    try {
      await saveSettings(result.patch);
      const next = currentJson();
      setSaved(next);
      setText(next);
      toast(keys.length === 1 ? "1 setting saved" : `${keys.length} settings saved`, { tone: "success" });
    } catch (e) {
      setProblems([`Not saved: ${e instanceof Error ? e.message : "the account refused it"}.`]);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    saveRef.current = () => void save();
  });

  const beforeMount = (monaco: Monaco) => {
    defineCodeVisionTheme(monaco, theme === "dark");
    // (monaco.json in this version; monaco.languages.json in older ones)
    const json = (monaco as unknown as { json?: Monaco["languages"]["json"] }).json ?? monaco.languages.json;
    json.jsonDefaults.setDiagnosticsOptions({
      validate: true,
      allowComments: false,
      trailingCommas: "error",
      enableSchemaRequest: false,
      schemaValidation: "error",
      schemas: [{ uri: SCHEMA_URI, fileMatch: [MODEL_PATH], schema: jsonSchema() }],
    });
  };
  const onMount: OnMount = (editor, monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current());
    const count = () => setMarkers(monaco.editor.getModelMarkers({ resource: editor.getModel()?.uri }).length);
    markerListener.current = monaco.editor.onDidChangeMarkers(count);
    editor.focus();
  };

  return (
    <>
      <header className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-title-2 font-semibold tracking-[-0.01em]">Settings (JSON)</h2>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" icon={ArrowLeft} onClick={onClose}>
              {dirty ? "Discard and go back" : "Back to settings"}
            </Button>
            <Button size="sm" variant="primary" icon={Save} loading={busy} disabled={!dirty} onClick={() => void save()}>
              Save
            </Button>
          </div>
        </div>
        <p className="text-body text-muted">
          The settings you changed from their defaults. Remove a line to reset it; <Kbd>Ctrl</Kbd>+<Kbd>S</Kbd> saves. In the editor, <Kbd>Ctrl</Kbd>+<Kbd>M</Kbd> lets <Kbd>Tab</Kbd>{" "}
          move focus out.
        </p>
      </header>

      <div className="overflow-hidden rounded-md border border-border bg-bg">
        <Editor
          height="min(60vh, 460px)"
          path={MODEL_PATH}
          defaultLanguage="json"
          value={text}
          theme={EDITOR_THEME}
          loading={<EditorSkeleton />}
          beforeMount={beforeMount}
          onMount={onMount}
          onChange={(v) => setText(v ?? "")}
          options={{
            ...baseEditorOptions,
            ...editorOptions,
            glyphMargin: false,
            minimap: { enabled: false },
            tabSize: 2,
            insertSpaces: true,
            detectIndentation: false,
            ariaLabel: "Settings JSON. Ctrl+S saves.",
          }}
        />
      </div>

      <div aria-live="polite" className="flex flex-col gap-1.5">
        {problems.length > 0 && (
          <div role="alert" className="flex flex-col gap-1 rounded-md border border-error/30 bg-error/8 px-4 py-3">
            <p className="text-body font-medium text-error">Not saved: fix {problems.length === 1 ? "this" : `these ${problems.length}`} first.</p>
            <ul className="flex list-disc flex-col gap-0.5 pl-5 text-callout text-text">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-callout text-dim">
          {markers ? `${markers === 1 ? "1 problem" : `${markers} problems`} in the editor (underlined; hover for the reason).` : "No problems found by the schema."}{" "}
          {dirty ? "Unsaved changes." : "Saved."}
        </p>
      </div>
    </>
  );
}
