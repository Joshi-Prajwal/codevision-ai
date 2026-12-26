import { loader } from "@monaco-editor/react";

// The editor is served by this app (public/monaco, copied from node_modules by scripts/copy-monaco.mjs), not a CDN,
// so it loads offline and on networks that block CDNs. Imported for its side effect before any editor mounts.
loader.config({ paths: { vs: "/monaco/vs" } });
