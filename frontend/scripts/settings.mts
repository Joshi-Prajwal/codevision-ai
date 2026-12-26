// Generated copies the API and the docs read: the settings registry's (backend/app/settings_registry.json, docs/settings.md)
// and the symbol parser's rules (backend/app/symbol_rules.json, from src/lib/symbols.ts).
//   node scripts/settings.mts --write   regenerate them (npm run settings:sync)
//   imported by scripts/check.mts       fails when they no longer match their sources
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CATEGORIES, REGISTRY, RENAMED, type SettingDef } from "../src/lib/settings/registry.ts";
import { SYMBOL_RULES } from "../src/lib/symbols.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const BACKEND_JSON = join(root, "backend", "app", "settings_registry.json");
export const DOCS_MD = join(root, "docs", "settings.md");
export const SYMBOL_JSON = join(root, "backend", "app", "symbol_rules.json");

const symbolJson = () => JSON.stringify({ generatedFrom: "frontend/src/lib/symbols.ts", rules: SYMBOL_RULES }, null, 2) + "\n";

export function backendJson(): string {
  // labels are UI text; the API needs only what validates.
  const withoutLabels = (key: string, value: unknown) => (key === "labels" ? undefined : value);
  return JSON.stringify({ generatedFrom: "frontend/src/lib/settings/registry.ts", renamed: RENAMED, settings: REGISTRY }, withoutLabels, 2) + "\n";
}

const allowed = (d: SettingDef): string => {
  switch (d.type) {
    case "boolean":
      return "true / false";
    case "enum":
      return d.values.map((v) => `\`${v}\``).join(", ");
    case "integer":
      return d.oneOf ? d.oneOf.join(", ") : `${d.min}–${d.max}`;
    case "string":
      return `text, up to ${d.maxLength} characters`;
    case "enumList":
      return `list of ${d.values.map((v) => `\`${v}\``).join(", ")}`;
    case "stringList":
      return `list of up to ${d.maxItems} repositories`;
    case "pathMap":
      return `"owner/name" → absolute folder path`;
    case "keybindings":
      return "edited in the keyboard shortcuts editor";
  }
};

export function docsMarkdown(): string {
  const lines = [
    "# Settings",
    "",
    "Generated from `frontend/src/lib/settings/registry.ts` by `npm run settings:sync`; do not edit by hand.",
    "Every setting is stored per user on the server (`GET`/`PUT /settings`) and applies at once. The settings editor",
    "(Settings → Settings) and the settings JSON show every setting below except the internal ones.",
    "",
  ];
  for (const c of CATEGORIES) {
    const defs = (REGISTRY as readonly SettingDef[]).filter((d) => d.category === c);
    if (!defs.length) continue;
    lines.push(`## ${c}`, "", "| Key | Default | Allowed | Description |", "|---|---|---|---|");
    for (const d of defs) {
      const note = d.internal ? " _(internal: not in the editor or the JSON)_" : d.scope === "repository" ? " _(per repository)_" : "";
      lines.push(`| \`${d.key}\` | \`${JSON.stringify(d.default)}\` | ${allowed(d)} | **${d.title}.** ${d.description}${note} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** [path, what it should contain] for each generated copy. */
export const GENERATED: [string, () => string][] = [
  [BACKEND_JSON, backendJson],
  [DOCS_MD, docsMarkdown],
  [SYMBOL_JSON, symbolJson],
];

export function staleCopies(): string[] {
  return GENERATED.filter(([path, make]) => {
    try {
      return readFileSync(path, "utf8").replace(/\r\n/g, "\n") !== make();
    } catch {
      return true;
    }
  }).map(([path]) => path);
}

if (process.argv.includes("--write")) {
  for (const [path, make] of GENERATED) writeFileSync(path, make());
  console.log(`settings: wrote ${GENERATED.map(([p]) => p.slice(root.length + 1)).join(", ")}`);
}
