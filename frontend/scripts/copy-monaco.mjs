// Copies the code editor (monaco-editor's prebuilt files) into public/monaco/vs, so the app serves it itself and the
// editor works without reaching a CDN. Runs before `npm run dev` and `npm run build`; skipped when the copy is current.
//
// Monaco carries its own DOMPurify inside those files, so an npm override alone would only change what `npm audit` reads.
// The copy therefore gets the installed dompurify package (package.json, "overrides") in place of Monaco's older one. When
// Monaco's build no longer looks as expected this stops the build, rather than serve the old sanitizer unnoticed.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Monaco's editor file with its bundled DOMPurify (the factory and the one call to it) replaced by `purify` (purify.min.js). */
export function replaceDomPurify(source, purify) {
  const factories = [...source.matchAll(/function (\w+)\(\)\{let \w+=arguments\.length>0&&[^;]+;const (\w+)=\w+=>\1\(\w+\);if\(\2\.version="\d+\.\d+\.\d+"/g)];
  if (factories.length !== 1) throw new Error(`monaco-editor: expected one bundled DOMPurify, found ${factories.length}`);
  const [{ index: start, 1: factory }] = factories;
  const calls = [...source.matchAll(new RegExp(`\\}var (\\w+)=${factory}\\(\\);`, "g"))];
  if (calls.length !== 1 || calls[0].index < start) throw new Error("monaco-editor: the bundled DOMPurify isn't used the way this script expects");
  const [{ index: end, 0: call, 1: name }] = calls;
  const library = purify.replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n");
  return `${source.slice(0, start)}var ${name}=(()=>{const module={exports:{}},exports=module.exports;${library};return module.exports})();${source.slice(end + call.length)}`;
}

function copy() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const modules = join(root, "node_modules");
  if (!existsSync(join(modules, "monaco-editor", "package.json"))) {
    console.warn("monaco-editor is not installed (run npm install): the code editor will not load");
    return;
  }
  const versionOf = (name) => JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8")).version;
  const version = `${versionOf("monaco-editor")} with DOMPurify ${versionOf("dompurify")}`;
  const dest = join(root, "public", "monaco");
  const stamp = join(dest, "VERSION");
  if (existsSync(stamp) && readFileSync(stamp, "utf8").trim() === version) return;
  rmSync(dest, { recursive: true, force: true });
  cpSync(join(modules, "monaco-editor", "min", "vs"), join(dest, "vs"), { recursive: true });
  const holders = readdirSync(join(dest, "vs"), { recursive: true })
    .map((file) => join(dest, "vs", file))
    .filter((file) => file.endsWith(".js") && readFileSync(file, "utf8").includes("SAFE_FOR_TEMPLATES"));
  if (holders.length !== 1) throw new Error(`monaco-editor: expected DOMPurify in one file, found it in ${holders.length}`);
  const purify = readFileSync(join(modules, "dompurify", "dist", "purify.min.js"), "utf8");
  writeFileSync(holders[0], replaceDomPurify(readFileSync(holders[0], "utf8"), purify));
  writeFileSync(stamp, version);
  console.log(`code editor ${version} copied to public/monaco`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) copy(); // (import.meta.main needs Node 24)
