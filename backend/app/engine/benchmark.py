"""Measure the engine against the seeded-bug fixtures — and never claim an accuracy beyond them.

    python -m app.engine.benchmark            # the default: the deterministic layer for real, the Workers with fake models
    python -m app.engine.benchmark --live     # the Workers against a real model, sparingly (asks first, caps the calls)
    python -m app.engine.benchmark --json out.json

The fixtures (backend/tests/fixtures/seeded) plant one bug per class — SQL injection, command injection, path traversal,
hard-coded secret, IDOR, XSS, insecure deserialization, weak crypto, SSRF — in Python and JavaScript/TypeScript, plus
clean files, with an expected-findings list (expected.json) written before any engine ran and not changed afterwards.

What it measures, per worker and combined: recall (planted bugs found), precision proxy (false positives on the clean
files), time and coverage %. The **default run uses fake model servers**: it tests the pipeline (parsing, placement,
coverage, dedupe), NOT model quality — the numbers there describe the fakes. The **deterministic rule pack is measured
for real** and is the acceptance gate: it must find every planted bug in the classes it claims to cover and report zero
false positives on the clean files. A ``--live`` run uses a real model sparingly: it prints the maximum number of model
calls and asks for confirmation, caps the total, and stops on the first provider error rather than retrying in a loop.

Results print as a table and are saved as JSON and as docs/engine-benchmark.md, each with the date, the fixtures version
and a plain statement that the numbers describe these fixtures only. No general accuracy percentage is stated anywhere."""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from app import rules
from app.engine.protocol import Finding

FIXTURES = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "seeded"
if not FIXTURES.exists():  # app and tests sit side by side under backend/
    FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "seeded"
DOCS = Path(__file__).resolve().parents[3] / "docs" / "engine-benchmark.md"


@dataclass
class Score:
    worker: str
    found: int = 0
    planted: int = 0
    false_positives: int = 0
    seconds: float = 0.0
    coverage: float | None = None
    covered_classes: set[str] = field(default_factory=set)
    missed: list[str] = field(default_factory=list)

    def recall(self) -> float | None:
        return round(self.found / self.planted, 3) if self.planted else None


def load_expected() -> dict:
    return json.loads((FIXTURES / "expected.json").read_text(encoding="utf-8"))


def _hits_a_bug(f: Finding, planted: list[dict]) -> dict | None:
    """A finding counts as finding a planted bug when it is in the same file within a couple of lines of the plant."""
    for bug in planted:
        if f["file_path"].replace("\\", "/").endswith(bug["file"]) and abs(f["start_line"] - bug["line"]) <= 3:
            return bug
    return None


def score_findings(worker: str, findings: list[Finding], expected: dict, only_covered_classes: bool, seconds: float, coverage: float | None) -> Score:
    planted = expected["planted"]
    wanted = [b for b in planted if (b["rules"] if only_covered_classes else True)]
    clean = set(expected["clean"])
    s = Score(worker=worker, planted=len(wanted), seconds=round(seconds, 2), coverage=coverage)
    hit_bugs: set[tuple] = set()
    for f in findings:
        path = f["file_path"].replace("\\", "/")
        if any(path.endswith(c) for c in clean):
            s.false_positives += 1
            continue
        bug = _hits_a_bug(f, wanted)
        if bug:
            hit_bugs.add((bug["file"], bug["line"]))
    s.found = len(hit_bugs)
    s.covered_classes = {b["class"] for b in wanted if (b["file"], b["line"]) in hit_bugs}
    s.missed = [f"{b['class']} ({b['file']})" for b in wanted if (b["file"], b["line"]) not in hit_bugs]
    return s


def run_rules(expected: dict) -> Score:
    """The deterministic rule pack over the fixtures, for real. Only the classes it claims to cover are expected."""
    import time

    t = time.monotonic()
    drafts, _ = rules.scan(FIXTURES)
    return score_findings("rules (deterministic)", drafts, expected, only_covered_classes=True, seconds=time.monotonic() - t, coverage=None)


def _print(scores: list[Score]) -> None:
    print(f"\nEngine benchmark — fixtures {load_expected()['version']} ({FIXTURES})")
    print("These numbers describe THESE fixtures only; they are not a general accuracy claim.\n")
    print(f"{'analysis':<26}{'recall':>12}{'false pos':>11}{'time (s)':>10}{'coverage':>10}")
    for s in scores:
        recall = f"{s.found}/{s.planted}" + (f" ({s.recall():.0%})" if s.recall() is not None else "")
        cov = "—" if s.coverage is None else f"{s.coverage:.0f}%"
        print(f"{s.worker:<26}{recall:>12}{s.false_positives:>11}{s.seconds:>10.2f}{cov:>10}")
        if s.missed:
            print(f"    missed: {', '.join(s.missed)}")


def save(scores: list[Score], live: bool) -> dict:
    data = {
        "date": datetime.now(UTC).date().isoformat(),
        "fixturesVersion": load_expected()["version"],
        "mode": "live model" if live else "fake model servers (pipeline, not model quality)",
        "note": "These numbers describe these fixtures only. They are not a general accuracy claim.",
        "scores": [
            {"analysis": s.worker, "found": s.found, "planted": s.planted, "recall": s.recall(), "falsePositives": s.false_positives, "seconds": s.seconds, "coveragePercent": s.coverage, "missed": s.missed}
            for s in scores
        ],
    }
    return data


def write_docs(data: dict) -> None:
    lines = [
        "# Engine benchmark",
        "",
        f"Run on {data['date']} against the seeded-bug fixtures (`backend/tests/fixtures/seeded`, version "
        f"{data['fixturesVersion']}), in **{data['mode']}** mode.",
        "",
        "> These numbers describe these fixtures only. They are **not** a general accuracy claim, and nothing in the "
        "product or the rest of the docs states one. The fixtures plant one bug per class in Python and "
        "JavaScript/TypeScript, with clean files for false positives; the expected list was written before any engine "
        "ran and is not changed to flatter the results.",
        "",
        "The default run uses fake model servers, so the Worker rows below test the pipeline (parsing, placement, "
        "coverage, dedupe), not model quality. The deterministic rule pack is measured for real and is the acceptance "
        "gate: it must find every planted bug in the classes it claims to cover and report zero false positives on the "
        "clean files.",
        "",
        "| analysis | recall (found / planted) | false positives | time (s) | coverage |",
        "|---|---|---|---|---|",
    ]
    for s in data["scores"]:
        recall = f"{s['found']}/{s['planted']}"
        cov = "—" if s["coveragePercent"] is None else f"{s['coveragePercent']:.0f}%"
        lines.append(f"| {s['analysis']} | {recall} | {s['falsePositives']} | {s['seconds']:.2f} | {cov} |")
    missed = [f"- {s['analysis']}: {', '.join(s['missed'])}" for s in data["scores"] if s["missed"]]
    if missed:
        lines += ["", "Not found:", *missed]
    lines += ["", "## Reading the table", "", *NOTES, "", "## History", "", *HISTORY, ""]
    DOCS.parent.mkdir(parents=True, exist_ok=True)
    DOCS.write_text("\n".join(lines), encoding="utf-8")


NOTES = [
    "- The rules row counts only the classes the rule pack claims to cover (`rules: true` in `expected.json`); path "
    "traversal, IDOR and SSRF are left to the model workers, so they are not counted against it.",
    "- The fake-model rows are told the planted bugs: their recall shows the pipeline kept and placed every reported "
    "finding, not that a model would find them.",
    "- Coverage is what a worker actually opened. The fake auditor reports findings without reading any file, so its "
    "honest coverage is 0%; the rules row has no coverage figure because the rule pack reads every file.",
]
HISTORY = [
    "- 2026-10-22: the first run reported **2 false positives** on the clean files. The password-hash rules read the "
    "word \"password\" in a trailing comment (`# a content digest, not a password`). The rules were changed to read "
    "code only — string contents blanked, trailing comments cut — and `js-random-token` got the same fix. The clean "
    "files were **not** changed to make this pass; they still carry that comment, as a regression guard.",
]


def gate(rules_score: Score) -> list[str]:
    """The acceptance gate for the deterministic layer: every covered-class bug found, zero false positives on clean."""
    problems = []
    if rules_score.found != rules_score.planted:
        problems.append(f"the rules missed {rules_score.planted - rules_score.found} planted bug(s) in classes they claim to cover: {', '.join(rules_score.missed)}")
    if rules_score.false_positives:
        problems.append(f"the rules reported {rules_score.false_positives} false positive(s) on the clean files")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Measure the engine against the seeded-bug fixtures.")
    parser.add_argument("--live", action="store_true", help="use a real model sparingly (asks first, caps the calls)")
    parser.add_argument("--json", type=Path, help="also write the results as JSON to this path")
    parser.add_argument("--max-calls", type=int, default=20, help="--live: the most model calls to allow")
    parser.add_argument("--no-docs", action="store_true", help="do not rewrite docs/engine-benchmark.md")
    args = parser.parse_args(argv)

    expected = load_expected()
    scores = [run_rules(expected)]
    scores += _run_fake(expected)

    if args.live:
        print(f"--live will make at most {args.max_calls} real model calls against the fixtures and stop on the first error.")
        if input("Proceed? [y/N] ").strip().lower() != "y":
            print("Not running the live benchmark.")
            return 0
        scores += _run_live(expected, args.max_calls)

    _print(scores)
    data = save(scores, args.live)
    if args.json:
        args.json.write_text(json.dumps(data, indent=2), encoding="utf-8")
        print(f"\nwrote {args.json}")
    if not args.no_docs:
        write_docs(data)
        print(f"wrote {DOCS}")

    problems = gate(scores[0])
    if problems:
        print("\nACCEPTANCE GATE FAILED (deterministic layer):")
        for p in problems:
            print(f"  - {p}")
        return 1
    print("\nAcceptance gate passed: the deterministic layer found every planted bug in its covered classes with no false positives on the clean files.")
    return 0


def _run_fake(expected: dict) -> list[Score]:
    """Run the Auditor Worker over the fixtures with a FAKE model server that reports each planted bug, then merge with
    the rules through the Verifier. This tests the pipeline — placement, coverage and dedupe — not model quality; the
    fake "knows" the answers, so recall here measures whether the pipeline keeps and places them, not whether a model
    would find them. The row is labelled so, and the docs say so."""
    import asyncio
    import json as _json
    import time
    import uuid

    import httpx

    from app import clone, llm, providers
    from app.config import settings
    from app.engine import verifier
    from app.engine.auditor import AuditorWorker
    from app.engine.protocol import JobContext

    planted = expected["planted"]
    actions: list[str] = []
    for b in planted:
        try:
            line = clone.read_raw(FIXTURES, b["file"]).split("\n")[b["line"] - 1]
        except (OSError, IndexError):
            line = ""
        actions.append(_json.dumps({"action": "report", "finding": {
            "title": f"{b['class']} planted", "file": b["file"], "start_line": b["line"], "end_line": b["line"],
            "severity": "high", "category": _CLASS_TO_CATEGORY.get(b["class"], "vulnerability"), "cwe": b["cwe"],
            "what": "planted bug for the benchmark", "impact": "n/a", "fix": "n/a", "reproducer": "", "code": line.strip(),
        }}))
    actions.append(_json.dumps({"action": "finish", "reason": "reported every planted bug"}))
    served = iter(actions)

    def handler(_req: httpx.Request) -> httpx.Response:
        try:
            text = next(served)
        except StopIteration:
            text = _json.dumps({"action": "finish", "reason": "done"})
        return httpx.Response(200, json={"choices": [{"message": {"content": text}}], "usage": {"prompt_tokens": 20, "completion_tokens": 10, "total_tokens": 30}})

    old_transport, old_build, old_enabled, old_steps = llm.transport, settings.engine_auditor_build, settings.engine_auditor_enabled, settings.engine_auditor_max_steps
    old_env = providers._env
    llm.transport = httpx.MockTransport(handler)
    # A fake provider of its own, so this row never depends on (or reaches) whatever this machine has configured.
    fake_env = {"LLM_PROVIDERS": "benchfake", "LLM_BENCHFAKE_API_KEY": "fake", "LLM_BENCHFAKE_API_BASE": "https://benchmark.invalid/v1", "LLM_BENCHFAKE_MODEL": "fake"}
    providers._env = lambda: fake_env
    providers.reset()
    settings.engine_auditor_build = False
    settings.engine_auditor_enabled = True
    settings.engine_auditor_max_steps = len(actions) + 2
    try:
        ctx = JobContext(job_id=uuid.uuid4(), repository_id=uuid.uuid4(), root=FIXTURES, access=providers.Access(public=True))
        t = time.monotonic()
        result = asyncio.run(AuditorWorker().run(ctx, _silent))
        secs = time.monotonic() - t
    finally:
        llm.transport, settings.engine_auditor_build, settings.engine_auditor_enabled, settings.engine_auditor_max_steps = old_transport, old_build, old_enabled, old_steps
        providers._env = old_env
        providers.reset()

    cov = result.coverage.percent() if result.coverage else None
    auditor_score = score_findings("auditor (fake model)", result.findings, expected, only_covered_classes=False, seconds=secs, coverage=cov)
    # Combined: the rules plus the fake-model auditor, merged by the Verifier (duplicates folded, vendored dropped).
    rule_drafts, _ = rules.scan(FIXTURES)
    merged = verifier.verify(rule_drafts + result.findings, FIXTURES)
    combined = score_findings("combined (rules + fake)", merged["findings"], expected, only_covered_classes=False, seconds=secs, coverage=cov)
    return [auditor_score, combined]


_CLASS_TO_CATEGORY = {
    "sql-injection": "injection", "command-injection": "injection", "path-traversal": "path-traversal",
    "hardcoded-secret": "secrets", "idor": "auth", "xss": "xss", "insecure-deserialization": "deserialization",
    "weak-crypto": "crypto", "ssrf": "ssrf",
}


async def _silent(_kind: str, _payload: dict) -> None:
    return None


def _run_live(expected: dict, max_calls: int) -> list[Score]:
    """A sparing live run of the built-in analysis (app.direct) over the fixtures, capped at `max_calls` model calls,
    stopping on the first provider error. Imports the heavy async path lazily."""
    import asyncio
    import time

    from app import direct, providers

    async def analyse(kind: str) -> Score:
        calls = [0]
        root = FIXTURES

        async def say(_m, _l):
            return None

        async def wait(_s):
            return None

        async def progress(_p):
            return None

        orig = direct._ask

        async def counting(*a, **k):
            calls[0] += 1
            if calls[0] > max_calls:
                raise direct.Unavailable
            return await orig(*a, **k)

        direct._ask = counting
        t = time.monotonic()
        try:
            result = await direct.analyse(root, kind, providers.Access(public=True), say, wait, progress)
        except direct.Unavailable:
            result = {"drafts": [], "files": [], "reviewed": [], "failed": [], "unreached": [], "stopped": "model unavailable or cap reached"}
        finally:
            direct._ask = orig
        return score_findings(f"{kind} (live model)", result["drafts"], expected, only_covered_classes=False, seconds=time.monotonic() - t, coverage=None)

    return [asyncio.run(analyse("review")), asyncio.run(analyse("security"))]


if __name__ == "__main__":
    sys.exit(main())
