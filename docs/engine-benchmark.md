# Engine benchmark

Run on 2026-11-05 against the seeded-bug fixtures (`backend/tests/fixtures/seeded`, version 1), in **live model** mode.

> These numbers describe these fixtures only. They are **not** a general accuracy claim, and nothing in the product or the rest of the docs states one. The fixtures plant one bug per class in Python and JavaScript/TypeScript, with clean files for false positives; the expected list was written before any engine ran and is not changed to flatter the results.

The default run uses fake model servers, so the Worker rows below test the pipeline (parsing, placement, coverage, dedupe), not model quality. The deterministic rule pack is measured for real and is the acceptance gate: it must find every planted bug in the classes it claims to cover and report zero false positives on the clean files.

| analysis | recall (found / planted) | false positives | time (s) | coverage |
|---|---|---|---|---|
| rules (deterministic) | 9/9 | 0 | 0.02 | — |
| auditor (fake model) | 14/14 | 0 | 1.02 | 0% |
| combined (rules + fake) | 14/14 | 0 | 1.02 | 0% |
| review (live model) | 8/14 | 0 | 5.84 | — |
| security (live model) | 8/14 | 0 | 5.17 | — |

Not found:
- review (live model): command-injection (python/cmdi.py), hardcoded-secret (python/secret.py), insecure-deserialization (python/deserialize.py), xss (javascript/xss.js), hardcoded-secret (javascript/secret.ts), weak-crypto (javascript/weakcrypto.js)
- security (live model): command-injection (python/cmdi.py), insecure-deserialization (python/deserialize.py), xss (javascript/xss.js), command-injection (javascript/cmdi.js), path-traversal (javascript/pathtrav.ts), ssrf (javascript/ssrf.ts)

## Reading the table

- The rules row counts only the classes the rule pack claims to cover (`rules: true` in `expected.json`); path traversal, IDOR and SSRF are left to the model workers, so they are not counted against it.
- The fake-model rows are told the planted bugs: their recall shows the pipeline kept and placed every reported finding, not that a model would find them.
- Coverage is what a worker actually opened. The fake auditor reports findings without reading any file, so its honest coverage is 0%; the rules row has no coverage figure because the rule pack reads every file.

## History

- 2026-10-22: the first run reported **2 false positives** on the clean files. The password-hash rules read the word "password" in a trailing comment (`# a content digest, not a password`). The rules were changed to read code only — string contents blanked, trailing comments cut — and `js-random-token` got the same fix. The clean files were **not** changed to make this pass; they still carry that comment, as a regression guard.
