"""Every vendored engine folder keeps its upstream licence and a VENDORED.md saying where the code came from."""

from pathlib import Path

ENGINES = Path(__file__).resolve().parents[2] / "engines"
OURS = {"job-gate"}  # CodeVision's own images, not vendored code


def test_every_vendored_engine_has_its_licence_and_record():
    folders = [f for f in ENGINES.iterdir() if f.is_dir() and f.name not in OURS]
    assert {f.name for f in folders} >= {"open-code-review", "strix", "oss-scanner"}
    for folder in folders:
        licence, record = folder / "LICENSE", folder / "VENDORED.md"
        assert licence.is_file(), f"{folder.name} has no LICENSE"
        assert "Apache License" in licence.read_text(encoding="utf-8")[:400], f"{folder.name}: not the Apache-2.0 text"
        assert record.is_file(), f"{folder.name} has no VENDORED.md"
        text = record.read_text(encoding="utf-8")
        for field in ("Upstream", "Retrieved", "Commit", "Licence", "What was kept", "What was removed", "Local modifications"):
            assert field in text, f"{folder.name}/VENDORED.md does not say {field!r}"


def test_the_hosted_scanner_is_not_claimed():
    text = (ENGINES / "oss-scanner" / "VENDORED.md").read_text(encoding="utf-8")
    assert "is not vendored here and is not reproduced" in text and "not affiliated" in text
    assert not (ENGINES / "oss-scanner" / "projects").exists()
