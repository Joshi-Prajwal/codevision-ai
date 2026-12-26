"use client";

import { useEffect, useId, useMemo, useState } from "react";
import Link from "next/link";
import { Braces, ChevronDown, Keyboard, RotateCcw, Search, ShieldCheck } from "lucide-react";
import { Button, Checkbox, IconButton, Modal, Switch } from "@/components/ui";
import { cn } from "@/lib/cn";
import { CATEGORIES, EDITABLE, invalidReason, isDefault, localPathProblem, type SettingCategory, type SettingDef } from "@/lib/settings/registry";
import type { SettingsPatch } from "@/lib/settings/save";
import { useApp } from "@/store/app";
import { useSettings } from "@/store/settings";
import { SettingsJson } from "./SettingsJson";
import { useSave } from "./useSave";

// The settings editor (Settings → All settings), VS Code style: every editable setting in the registry, searchable, by
// category, with a Modified filter, a reset per setting and per category, and the settings JSON one click away.

type Values = Record<string, unknown>;

/** Why a setting can't be changed right now, or null. */
function unavailable(def: SettingDef, values: Values): string | null {
  if (def.key === "analysis.liveTargetTesting" && LIVE) return "Not available: the security engine analyses source code only and never probes a deployed app.";
  if (def.key === "assistant.autoModes" && values["assistant.enabled"] === false) return "Turn on the chat assistant first.";
  return null;
}

const matches = (def: SettingDef, query: string) => {
  const hay = `${def.category} ${def.title} ${def.description} ${def.key}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
};

/** `setting`: a deep link (Configure Editors): that setting's category, scrolled to, with its control focused. */
export function SettingsEditor({ json, onJson, setting }: { json: boolean; onJson: (open: boolean) => void; setting?: string }) {
  const values = useSettings() as unknown as Values;
  const save = useSave();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<SettingCategory | "all">(EDITABLE.find((d) => d.key === setting)?.category ?? "all");
  useEffect(() => {
    if (!setting) return;
    const row = document.querySelector(`[data-setting="${CSS.escape(setting)}"]`);
    row?.scrollIntoView({ block: "center" });
    row?.querySelector<HTMLElement>("button, input, select, textarea")?.focus();
  }, [setting]);
  const [modifiedOnly, setModifiedOnly] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmOn, setConfirmOn] = useState<SettingDef | null>(null);
  const [agreed, setAgreed] = useState(false);

  const modified = useMemo(() => new Set(EDITABLE.filter((d) => !isDefault(d, values[d.key])).map((d) => d.key)), [values]);
  const shown = EDITABLE.filter((d) => (category === "all" || d.category === category) && (!modifiedOnly || modified.has(d.key)) && matches(d, query));
  const inCategory = category === "all" ? [] : EDITABLE.filter((d) => d.category === category && modified.has(d.key));

  if (json) return <SettingsJson onClose={() => onJson(false)} />;

  const change = (def: SettingDef, value: unknown) => {
    if (def.confirmOn && value === true) {
      setAgreed(false);
      return setConfirmOn(def);
    }
    save({ [def.key]: value } as SettingsPatch, def.title);
  };
  const resetCategory = () => {
    save(Object.fromEntries(inCategory.map((d) => [d.key, null])) as SettingsPatch, `${category} settings`);
    setConfirmReset(false);
  };

  return (
    <>
      <header className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-title-2 font-semibold tracking-[-0.01em]">All settings</h2>
          <Button size="sm" variant="outline" icon={Braces} onClick={() => onJson(true)}>
            Open settings (JSON)
          </Button>
        </div>
        <p className="text-body text-muted">Every setting, saved to your account and applied at once. Hover or focus a setting to see its key.</p>
      </header>

      <div className="flex flex-col gap-3">
        <label className="relative block">
          <span className="sr-only">Search settings</span>
          <Search size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-dim" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search settings"
            aria-describedby="settings-count"
            className="h-9 w-full rounded-field border border-border bg-bg pr-3 pl-9 text-body text-text outline-none transition-colors placeholder:text-dim hover:border-border-strong focus-visible:border-focus"
          />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Categories" className="flex min-w-0 flex-1 flex-wrap gap-1">
            {(["all", ...CATEGORIES] as const).map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={category === c}
                onClick={() => setCategory(c)}
                className={cn(
                  "h-7 shrink-0 rounded-md px-2.5 text-callout font-medium whitespace-nowrap transition-colors",
                  category === c ? "bg-accent/12 text-text" : "text-muted hover:bg-hover hover:text-text",
                )}
              >
                {c === "all" ? "All" : c}
              </button>
            ))}
          </div>
          <button
            type="button"
            aria-pressed={modifiedOnly}
            onClick={() => setModifiedOnly((m) => !m)}
            className={cn(
              "h-7 shrink-0 rounded-md border px-2.5 text-callout font-medium transition-colors",
              modifiedOnly ? "border-accent bg-accent/12 text-text" : "border-border text-muted hover:bg-hover hover:text-text",
            )}
          >
            Modified ({modified.size})
          </button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p id="settings-count" aria-live="polite" className="text-callout text-dim">
            {shown.length === 1 ? "1 setting" : `${shown.length} settings`}
            {category !== "all" && ` in ${category}`}
            {modifiedOnly && ", modified only"}
          </p>
          {category !== "all" && (
            <Button size="sm" variant="ghost" icon={RotateCcw} disabled={!inCategory.length} onClick={() => setConfirmReset(true)}>
              Reset all in {category}
            </Button>
          )}
        </div>
      </div>

      {category === "Keyboard" && !modifiedOnly && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-surface px-5 py-4">
          <div className="flex flex-col gap-1">
            <span className="text-body font-medium">Keyboard shortcuts</span>
            <span className="text-callout text-muted">Every command, its shortcut and when it applies.</span>
          </div>
          <Link href="/settings?section=keyboard" className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border-strong px-2.5 text-callout font-medium text-text transition-colors hover:bg-hover">
            <Keyboard size={14} aria-hidden />
            Open keyboard shortcuts
          </Link>
        </section>
      )}

      {shown.length ? (
        <div className="divide-y divide-border rounded-md border border-border bg-surface">
          {shown.map((def) => (
            <SettingRow key={def.key} def={def} value={values[def.key]} modified={modified.has(def.key)} why={unavailable(def, values)} onChange={(v) => change(def, v)} onReset={() => save({ [def.key]: null } as SettingsPatch, def.title)} />
          ))}
        </div>
      ) : (
        category !== "Keyboard" && (
          <p className="rounded-md border border-dashed border-border px-5 py-8 text-center text-body text-muted">
            {modifiedOnly && !query ? "No modified settings here: everything is at its default." : "No settings match your search."}
          </p>
        )
      )}

      <Modal
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        title={`Reset all ${category} settings?`}
        description={`${inCategory.length === 1 ? "1 setting goes" : `${inCategory.length} settings go`} back to the default, on every device: ${inCategory.map((d) => d.title).join(", ")}.`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmReset(false)}>
              Cancel
            </Button>
            <Button variant="primary" icon={RotateCcw} onClick={resetCategory} data-autofocus>
              Reset
            </Button>
          </>
        }
      />

      <Modal
        open={!!confirmOn}
        onClose={() => setConfirmOn(null)}
        title={`Turn on ${confirmOn?.title.toLowerCase()}?`}
        description={confirmOn?.description}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmOn(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={ShieldCheck}
              disabled={!agreed}
              onClick={() => {
                if (confirmOn) save({ [confirmOn.key]: true } as SettingsPatch, confirmOn.title);
                setConfirmOn(null);
              }}
            >
              Turn on
            </Button>
          </>
        }
      >
        <Checkbox checked={agreed} onChange={setAgreed}>
          {confirmOn?.confirmOn}
        </Checkbox>
      </Modal>
    </>
  );
}

function SettingRow({ def, value, modified, why, onChange, onReset }: { def: SettingDef; value: unknown; modified: boolean; why: string | null; onChange: (v: unknown) => void; onReset: () => void }) {
  const id = `setting-${def.key.replaceAll(".", "-")}`;
  const single = def.type !== "pathMap" && def.type !== "stringList" && def.type !== "enumList";
  const Title = single ? "label" : "span";
  return (
    <div data-setting={def.key} className="group relative flex flex-col gap-3 px-5 py-4">
      {modified && <span aria-hidden className="absolute inset-y-3 left-0 w-0.5 rounded-r bg-border-stronger" />}
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 max-w-xl flex-1 flex-col gap-1">
          {/* A real <label> for one control; a list of controls (checkboxes, paths) is a group labelled by it. */}
          <Title id={`${id}-label`} htmlFor={single ? id : undefined} className="text-body font-medium">
            <span className="text-muted">{def.category}: </span>
            {def.title}
            {modified && <span className="ml-2 rounded-xs bg-hover px-1.5 py-px text-caption font-medium text-text">Modified</span>}
          </Title>
          <span id={`${id}-help`} className="text-callout leading-relaxed text-muted">
            {why ?? def.description}
          </span>
          {/* The key, as in the settings JSON: shown on hover and while a control in the row has focus. */}
          <code className="font-mono text-caption text-muted opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">{def.key}</code>
        </div>
        <div className="flex items-center gap-1.5">
          {single && <Control id={id} def={def} value={value} disabled={!!why} onChange={onChange} />}
          <IconButton icon={RotateCcw} label={`Reset ${def.title} to its default`} size="sm" className={cn(!modified && "invisible")} disabled={!modified} onClick={onReset} />
        </div>
      </div>
      {!single && <Control id={id} def={def} value={value} disabled={!!why} onChange={onChange} />}
    </div>
  );
}

const field =
  "h-8.5 rounded-field border border-border bg-bg px-3 text-body text-text outline-none transition-colors hover:border-border-strong focus-visible:border-focus aria-invalid:border-error";

function Control({ id, def, value, disabled, onChange }: { id: string; def: SettingDef; value: unknown; disabled: boolean; onChange: (v: unknown) => void }) {
  const aria = { "aria-labelledby": `${id}-label`, "aria-describedby": `${id}-help` };
  switch (def.type) {
    case "boolean":
      return <Switch id={id} checked={value === true} disabled={disabled} onChange={onChange} {...aria} />;
    case "enum":
      return (
        <span className="relative w-full sm:w-56">
          <select id={id} value={String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={cn(field, "w-full appearance-none pr-8")} {...aria}>
            {def.values.map((v) => (
              <option key={v} value={v}>
                {def.labels?.[v] ?? v}
              </option>
            ))}
          </select>
          <ChevronDown size={14} className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-dim" aria-hidden />
        </span>
      );
    case "integer":
    case "string":
      return <TextField id={id} def={def} value={value} disabled={disabled} onChange={onChange} />;
    case "enumList": {
      const list = Array.isArray(value) ? (value as string[]) : [];
      return (
        <fieldset className="flex flex-wrap gap-x-5 gap-y-2" {...aria}>
          {def.values.map((v) => (
            <Checkbox key={v} checked={list.includes(v)} disabled={disabled || (list.length <= def.minItems && list.includes(v))} onChange={(on) => onChange(on ? [...list, v] : list.filter((x) => x !== v))}>
              {def.labels?.[v] ?? v}
            </Checkbox>
          ))}
        </fieldset>
      );
    }
    case "stringList":
      return <RepoChecklist id={id} value={Array.isArray(value) ? (value as string[]) : []} onChange={onChange} />;
    case "pathMap":
      return <ClonePaths id={id} value={value && typeof value === "object" ? (value as Record<string, string>) : {}} onChange={onChange} />;
    case "keybindings":
      return null;
  }
}

/** A number or text setting: edited as a draft, saved on Enter or leaving the field when valid, with the reason when not. */
function TextField({ id, def, value, disabled, onChange }: { id: string; def: SettingDef & { type: "integer" | "string" }; value: unknown; disabled: boolean; onChange: (v: unknown) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? String(value);
  const parsed = def.type === "integer" ? (/^-?\d+$/.test(shown.trim()) ? Number(shown) : NaN) : shown;
  const why = draft === null ? null : invalidReason(def, parsed);
  const commit = () => {
    if (draft === null || why) return;
    if (parsed !== value) onChange(parsed);
    setDraft(null);
  };
  return (
    <span className="flex w-full flex-col gap-1 sm:w-56">
      <input
        id={id}
        type="text"
        inputMode={def.type === "integer" ? "numeric" : undefined}
        value={shown}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape" && draft !== null) {
            e.preventDefault();
            setDraft(null);
          }
        }}
        aria-labelledby={`${id}-label`}
        aria-describedby={why ? `${id}-error` : `${id}-help`}
        aria-invalid={!!why || undefined}
        className={cn(field, "w-full", def.type === "integer" && "font-mono")}
      />
      {why && (
        <span id={`${id}-error`} className="text-callout text-error">
          {def.title} {why}.
        </span>
      )}
    </span>
  );
}

/** Repositories (of the ones you added) whose pull requests are scanned automatically. */
function RepoChecklist({ id, value, onChange }: { id: string; value: string[]; onChange: (v: unknown) => void }) {
  const repos = useApp((s) => s.repos);
  const others = value.filter((r) => !repos.some((x) => x.id === r)).length;
  if (!repos.length) return <p className="text-callout text-dim">Add a repository first.</p>;
  return (
    <fieldset className="flex flex-col gap-2" aria-labelledby={`${id}-label`}>
      {repos.map((r) => (
        <Checkbox key={r.id} checked={value.includes(r.id)} onChange={(on) => onChange(on ? [...value, r.id] : value.filter((x) => x !== r.id))}>
          <span className="font-mono text-callout">{r.fullName}</span>
        </Checkbox>
      ))}
      {others > 0 && <p className="text-callout text-dim">{others === 1 ? "1 repository" : `${others} repositories`} no longer in your list also stay on.</p>}
    </fieldset>
  );
}

/** Where each repository is cloned on this computer (for Open in VS Code). Saved per repository; empty removes it. */
function ClonePaths({ id, value, onChange }: { id: string; value: Record<string, string>; onChange: (v: unknown) => void }) {
  const repos = useApp((s) => s.repos);
  const names = [...new Set([...repos.map((r) => r.fullName), ...Object.keys(value)])];
  if (!names.length) return <p className="text-callout text-dim">Add a repository first.</p>;
  return (
    <div role="group" aria-labelledby={`${id}-label`} className="flex flex-col gap-2.5">
      {names.map((name) => (
        <ClonePath key={name} repo={name} path={value[name] ?? ""} onSave={(p) => onChange(p ? { ...value, [name]: p } : Object.fromEntries(Object.entries(value).filter(([k]) => k !== name)))} />
      ))}
    </div>
  );
}

function ClonePath({ repo, path, onSave }: { repo: string; path: string; onSave: (path: string) => void }) {
  const inputId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? path;
  const why = draft === null || !draft.trim() ? null : localPathProblem(draft.trim());
  const commit = () => {
    if (draft === null || why) return;
    if (draft.trim() !== path) onSave(draft.trim());
    setDraft(null);
  };
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:gap-3">
      <label htmlFor={inputId} className="pt-2 font-mono text-callout text-muted sm:w-56 sm:shrink-0 sm:truncate">
        {repo}
      </label>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <input
          id={inputId}
          type="text"
          value={shown}
          placeholder="Not set (for example C:\code\repo)"
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && commit()}
          aria-invalid={!!why || undefined}
          aria-describedby={why ? `${inputId}-error` : undefined}
          className={cn(field, "w-full font-mono")}
        />
        {why && (
          <span id={`${inputId}-error`} className="text-callout text-error">
            The path {why}.
          </span>
        )}
      </span>
    </div>
  );
}

