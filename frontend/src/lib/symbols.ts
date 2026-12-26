// A lightweight symbol parser for Python, JavaScript/TypeScript, Go and Java: classes, functions, methods, interfaces,
// types. Line-based patterns, so it is fast and never runs anything; a symbol's container is the nearest class-like symbol
// above it with less indentation (or a Go method's receiver type). The workspace's Outline and "Go to symbol in file"
// use it on the open file; the API's repository index (backend/app/symbols.py, Ctrl+Alt+T) uses the same rules, generated
// into backend/app/symbol_rules.json by `npm run settings:sync` (`npm run check` fails when the copy drifts).
//
// Pure data and functions only, with no imports: Node runs this file directly (scripts/settings.mts).

export type SymbolKind = "class" | "interface" | "type" | "enum" | "struct" | "function" | "method" | "constant";

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  /** 1-based. */
  line: number;
  column: number;
  /** The enclosing class (or a Go method's receiver type), if any. */
  container: string | null;
}

/** A pattern (valid in both JavaScript and Python), the kind it finds and its capture groups. */
export interface SymbolRule {
  kind: SymbolKind;
  pattern: string;
  name: number;
  indent?: number;
  container?: number;
}

const ID = "[A-Za-z_$][\\w$]*";
const PY_ID = "[A-Za-z_]\\w*";

export const SYMBOL_RULES: Record<string, SymbolRule[]> = {
  python: [
    { kind: "class", pattern: `^(\\s*)class\\s+(${PY_ID})`, indent: 1, name: 2 },
    { kind: "function", pattern: `^(\\s*)(?:async\\s+)?def\\s+(${PY_ID})`, indent: 1, name: 2 },
  ],
  javascript: [
    { kind: "class", pattern: `^(\\s*)(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?class\\s+(${ID})`, indent: 1, name: 2 },
    { kind: "interface", pattern: `^(\\s*)(?:export\\s+)?(?:declare\\s+)?interface\\s+(${ID})`, indent: 1, name: 2 },
    { kind: "enum", pattern: `^(\\s*)(?:export\\s+)?(?:declare\\s+)?(?:const\\s+)?enum\\s+(${ID})`, indent: 1, name: 2 },
    { kind: "type", pattern: `^(\\s*)(?:export\\s+)?(?:declare\\s+)?type\\s+(${ID})\\s*(?:<[^=]*>)?\\s*=`, indent: 1, name: 2 },
    { kind: "function", pattern: `^(\\s*)(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${ID})`, indent: 1, name: 2 },
    { kind: "function", pattern: `^(\\s*)(?:export\\s+)?(?:const|let|var)\\s+(${ID})\\s*(?::[^=]+)?=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*(?::[^=]+)?=>|${ID}\\s*=>)`, indent: 1, name: 2 },
    {
      kind: "method",
      pattern: `^(\\s+)(?=\\S)(?:(?:public|private|protected|static|readonly|async|override|abstract|get|set)\\s+)*(?!(?:if|for|while|switch|catch|return|function|else|do|try|with|new|typeof|await)\\b)(${ID})\\s*(?:<[^>]*>)?\\s*\\([^;=]*\\)\\s*(?::[^{=;]+)?\\{\\s*$`,
      indent: 1,
      name: 2,
    },
  ],
  go: [
    { kind: "method", pattern: `^func\\s+\\(\\s*\\w+\\s+\\*?(${PY_ID})(?:\\[[^\\]]*\\])?\\s*\\)\\s+(${PY_ID})`, container: 1, name: 2 },
    { kind: "function", pattern: `^func\\s+(${PY_ID})`, name: 1 },
    { kind: "struct", pattern: `^type\\s+(${PY_ID})(?:\\[[^\\]]*\\])?\\s+struct\\b`, name: 1 },
    { kind: "interface", pattern: `^type\\s+(${PY_ID})(?:\\[[^\\]]*\\])?\\s+interface\\b`, name: 1 },
    { kind: "type", pattern: `^type\\s+(${PY_ID})\\s+\\S`, name: 1 },
  ],
  java: [
    { kind: "class", pattern: `^(\\s*)(?:(?:public|private|protected|abstract|final|static|sealed|non-sealed|strictfp)\\s+)*(?:class|record)\\s+(${PY_ID})`, indent: 1, name: 2 },
    { kind: "interface", pattern: `^(\\s*)(?:(?:public|private|protected|abstract|static|sealed|non-sealed)\\s+)*@?interface\\s+(${PY_ID})`, indent: 1, name: 2 },
    { kind: "enum", pattern: `^(\\s*)(?:(?:public|private|protected|static)\\s+)*enum\\s+(${PY_ID})`, indent: 1, name: 2 },
    {
      kind: "method",
      pattern: `^(\\s+)(?=\\S)(?:@\\w+\\s+)*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|strictfp)\\s+)*(?:<[^>]+>\\s+)?(?!(?:if|for|while|switch|catch|return|new|else|throw|try|do|case)\\b)[\\w<>\\[\\],.? ]+?\\s+(${PY_ID})\\s*\\([^;]*\\)\\s*(?:throws\\s+[\\w., ]+)?\\s*\\{?\\s*$`,
      indent: 1,
      name: 2,
    },
  ],
};

/** The parser's language for a file, or null when it has none. */
export function symbolLanguage(path: string): string | null {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "py" || ext === "pyi") return "python";
  if (["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"].includes(ext)) return "javascript";
  if (ext === "go") return "go";
  if (ext === "java") return "java";
  return null;
}

const CONTAINERS = new Set<SymbolKind>(["class", "interface", "struct", "enum"]);
const width = (indent: string) => indent.replace(/\t/g, "    ").length;

/** The symbols in a file's text, in order ([] when the language has no parser or nothing was found). */
export function parseSymbols(path: string, text: string): CodeSymbol[] {
  const lang = symbolLanguage(path);
  if (!lang) return [];
  const rules = SYMBOL_RULES[lang].map((r) => ({ ...r, re: new RegExp(r.pattern) }));
  const out: CodeSymbol[] = [];
  const open: { name: string; indent: number }[] = []; // class-like symbols around the current line
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const r of rules) {
      const m = r.re.exec(line);
      if (!m) continue;
      const indent = r.indent ? width(m[r.indent]) : 0;
      while (open.length && open[open.length - 1].indent >= indent) open.pop();
      const container = r.container ? m[r.container] : (open[open.length - 1]?.name ?? null);
      const name = m[r.name];
      const kind: SymbolKind = r.kind === "function" && container && lang !== "go" ? "method" : r.kind;
      out.push({ name, kind, line: i + 1, column: line.indexOf(name, indent) + 1, container });
      if (CONTAINERS.has(kind)) open.push({ name, indent });
      break;
    }
  }
  return out;
}
