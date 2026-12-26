"""A finding's text never says the same sentence twice: repeated sentences in engine and model text are dropped when the
finding or its explanation is stored (old rows are cleaned when the panel renders them, in the frontend)."""

import json
import uuid
from types import SimpleNamespace

from ai_helpers import build_world
from conftest import sql

from app import assist, pipeline
from app.db import SessionLocal

REPEATED = "The query is built from user input. The query is built from user input. Use a bound parameter."


def test_a_repeated_sentence_is_dropped_and_the_rest_keeps_its_spacing():
    assert assist.dedupe_sentences(REPEATED) == "The query is built from user input. Use a bound parameter."
    assert assist.dedupe_sentences("First line here, long enough.\n\nSecond one is different!  first LINE here, long enough") == "First line here, long enough.\n\nSecond one is different!"
    assert assist.dedupe_sentences("See e.g. this. See e.g. this.") == "See e.g. this. See e.g. this."  # too short to judge: kept
    assert assist.dedupe_sentences("Call `os.environ.get()` here. It reads os.environ.") == "Call `os.environ.get()` here. It reads os.environ."
    assert assist.dedupe_sentences("") == ""


def test_an_explanation_from_the_model_is_stored_without_repeats():
    raw = json.dumps({"problem": REPEATED, "why_it_matters": "It matters a great deal. It matters a great deal.", "attacker_view": "", "how_to_fix": "Bind it."})
    out = assist.parse_explanation(raw, "review")
    assert out.what == "The query is built from user input. Use a bound parameter." and out.why == "It matters a great deal."


def test_findings_are_stored_without_repeated_sentences(client, tmp_path):
    world = build_world(client, tmp_path, who="dedupe")
    job = SimpleNamespace(id=uuid.UUID(world.job_id), repository_id=uuid.UUID(world.repo_id))
    draft = {
        "engine": "review", "category": "bug", "rule_id": None, "cwe": None, "owasp": None, "severity": "low", "evidence_tier": "ai_suggestion",
        "title": "Repeated", "message": REPEATED, "file_path": "app.py", "start_line": 10, "end_line": 10, "start_col": 1, "end_col": 5,
        "code_snippet": "def other():", "fingerprint": "fp-dedupe-1", "raw": {},
        "explanation": {"what": REPEATED, "why": "Why it is bad, really bad. Why it is bad, really bad.", "impact": "", "how_to_fix": "Bind it."},
    }
    client.portal.call(pipeline.store_findings, job, [draft], SessionLocal)
    message = client.portal.call(sql, "select message from findings where fingerprint = 'fp-dedupe-1'")
    what, why = json.loads(client.portal.call(sql, "select json_build_array(what, why)::text from ai_explanations e join findings f on f.id = e.finding_id where f.fingerprint = 'fp-dedupe-1'"))
    assert message == what == "The query is built from user input. Use a bound parameter."
    assert why == "Why it is bad, really bad."
