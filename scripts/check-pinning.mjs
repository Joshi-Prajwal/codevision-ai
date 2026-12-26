#!/usr/bin/env node
// Fails when a workflow or an image can change under us: every GitHub Action pinned to a full commit, every image in CI, Compose and
// our own Dockerfiles pinned to a digest, a top-level `permissions:` on every workflow, and no `pull_request_target`.
// Vendored upstream Dockerfiles (engines/strix/src, engines/oss-scanner/templates) stay as they came: docs/security/exceptions.md.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];
const lines = (file) => readFileSync(join(root, file), "utf8").split(/\r?\n/);

const workflows = readdirSync(join(root, ".github/workflows")).filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`);
for (const file of workflows) {
  const text = lines(file);
  if (!text.some((l) => /^permissions:/.test(l))) problems.push(`${file}: no top-level permissions`);
  if (text.some((l) => /write-all/.test(l))) problems.push(`${file}: write-all permissions`);
  text.forEach((line, i) => {
    const where = `${file}:${i + 1}`;
    if (/^\s*pull_request_target\s*:?/.test(line)) problems.push(`${where}: pull_request_target`);
    const uses = line.match(/^\s*(?:-\s+)?uses:\s*([^\s#]+)/);
    if (uses && !uses[1].startsWith("./") && !/@[0-9a-f]{40}$/.test(uses[1])) problems.push(`${where}: ${uses[1]} isn't pinned to a commit`);
    const image = line.match(/^\s*image:\s*([^\s#]+)/);
    if (image && !/@sha256:[0-9a-f]{64}$/.test(image[1])) problems.push(`${where}: ${image[1]} isn't pinned to a digest`);
    for (const m of line.matchAll(/docker run [^|]*?\s((?:[\w.-]+\/)*[\w.-]+[:@][^\s]+)\s/g)) {
      if (!m[1].includes("@sha256:") && !m[1].startsWith("/") && !m[1].includes(":/")) problems.push(`${where}: docker run ${m[1]} isn't pinned to a digest`);
    }
  });
}

lines("docker-compose.yml").forEach((line, i) => {
  const image = line.match(/^\s*image:\s*([^\s#]+)/);
  if (image && !/@sha256:[0-9a-f]{64}$/.test(image[1])) problems.push(`docker-compose.yml:${i + 1}: ${image[1]} isn't pinned to a digest`);
  const port = line.match(/^\s*-\s*"?(\[?[\da-f.:]+\]?:\d+:\d+|\d+:\d+)"?(\s|$)/i);
  if (port && !/^(127\.0\.0\.1|\[::1\]):/.test(port[1])) problems.push(`docker-compose.yml:${i + 1}: a port published beyond this machine`);
  if (/docker\.sock|privileged:\s*true|network_mode:\s*host/.test(line)) problems.push(`docker-compose.yml:${i + 1}: ${line.trim()}`);
});

for (const file of ["engines/job-gate/Dockerfile", "engines/open-code-review/Dockerfile"]) {
  lines(file).forEach((line, i) => {
    if (/^FROM\s/i.test(line) && !/@sha256:[0-9a-f]{64}/.test(line)) problems.push(`${file}:${i + 1}: ${line.trim()} isn't pinned to a digest`);
    if (/curl[^|]*\|\s*(ba)?sh/.test(line)) problems.push(`${file}:${i + 1}: curl piped into a shell`);
  });
}

for (const p of problems) console.log(`::error::${p}`);
if (problems.length) process.exit(1);
console.log(`ok: ${workflows.length} workflow(s), Compose and our Dockerfiles are pinned`);
