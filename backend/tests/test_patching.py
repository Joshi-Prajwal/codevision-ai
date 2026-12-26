"""Checking a model's edits: read, apply (each `old` exactly once), regenerate the diff, and every reason to refuse it."""

import pytest
from ai_helpers import FIXED, GOOD_EDITS, GOOD_REPLY, SOURCE, edited

from app import patching

PATH = "app.py"
QUERY = '    query = "SELECT * FROM users WHERE name = \'" + name + "\'"'


def check(edits, source: str = SOURCE, start: int = 6, end: int = 6, secrets: list[str] = (), **top):
    return patching.check(PATH, source, {"edits": edits, **top}, start, end, list(secrets))


def rejects(edits, words: str, **kw) -> None:
    with pytest.raises(patching.DiffRejected) as err:
        check(edits, **kw)
    assert words in str(err.value), str(err.value)


def test_good_edits_are_applied_regenerated_and_checked():
    c = patching.check(PATH, SOURCE, GOOD_REPLY, 6, 6, [])
    assert c.new_text == FIXED
    assert (c.added, c.removed) == (2, 2)
    assert [x["id"] for x in c.checks] == ["format", "applies", "secrets", "size", "balanced", "related", "git"]
    assert c.flags == [] and c.confidence_cap == "high"
    # The diff is built by the app (difflib), not by the model.
    assert c.diff.startswith("--- a/app.py\n+++ b/app.py\n@@ ")
    assert patching.apply_stored(c.diff, PATH, SOURCE) == FIXED


def test_several_edits_apply_together_and_in_any_order():
    two = [
        {"old": "import sqlite3", "new": "import json\nimport sqlite3"},
        *GOOD_EDITS,
    ]
    assert check(two).new_text == FIXED.replace("import sqlite3", "import json\nimport sqlite3")
    assert check(list(reversed(two))).new_text == check(two).new_text


def test_an_old_snippet_that_is_not_in_the_file_is_refused_and_says_so():
    rejects(edited(old="    return db.run(query)"), "not in the file")
    rejects(edited(old="    return db.run(query)"), "first line is not in the file at all")
    # The first line is right, a later line is not: a different hint.
    rejects(edited(old=QUERY + "\n    return db.run(query)"), "first line is there")
    # Not a fuzzy match: wrong indentation on a later line is a different text.
    rejects(edited(old=GOOD_EDITS[0]["old"].replace("\n    return", "\n  return", 1)), "not in the file")


def test_an_old_snippet_that_occurs_twice_is_refused():
    # "    return" is in find_user and in other().
    rejects([{"old": "    return", "new": "    return  # same"}], "occurs 2 times")


def test_overlapping_edits_are_refused():
    rejects([{"old": QUERY, "new": "    q = 1"}, *GOOD_EDITS], "overlap")


def test_the_line_numbers_a_model_was_shown_are_stripped_if_it_copies_them_along():
    numbered = [{"old": "   5 | def find_user(db, name):\n   6 | " + QUERY, "new": "   5 | def find_user(db, name):\n   6 |     query = 1"}]
    c = check(numbered)
    assert "def find_user(db, name):\n    query = 1\n" in c.new_text and "|" not in c.new_text


def test_edits_for_another_file_or_a_wrong_shape_are_refused():
    rejects(edited(file="other.py"), "other than app.py")
    rejects(edited(path="../../etc/passwd"), "other than app.py")
    rejects(GOOD_EDITS, "other than app.py", file="other.py")
    rejects(GOOD_EDITS + [{"file": "config.py", "old": "ADMIN = False", "new": "ADMIN = True"}], "other than app.py")
    rejects([], "no edits")
    rejects("not a list", "no edits")
    rejects(["just text"], "Edit 1 is not")
    rejects([{"old": "x"}], "Edit 1 is not")
    rejects([{"old": "   ", "new": "x"}], "empty `old`")
    rejects([{"old": "import os", "new": f"import os  # {i}"} for i in range(patching.MAX_EDITS + 1)], "at most")
    with pytest.raises(patching.DiffRejected, match="no edits"):
        patching.check(PATH, SOURCE, None, 6, 6, [])  # the reply wasn't JSON at all


def test_an_edit_that_changes_nothing_is_refused():
    rejects([{"old": "import os", "new": "import os"}], "does not change")


def test_a_change_that_is_too_large_is_refused():
    big = "".join(f"    extra_{i} = {i}\n" for i in range(70))
    rejects([{"old": "    return 1", "new": big + "    return 1"}], "too large", source=SOURCE, start=10, end=11)


@pytest.mark.parametrize(
    "secret_line",
    ['    key = "AKIAIOSFODNN7EXAMPLE"', '    password = "correct-horse-battery-staple"', "    token = 'ghp_" + "a" * 36 + "'"],
)
def test_an_edit_that_adds_a_secret_is_refused(secret_line):
    rejects(edited(new=GOOD_EDITS[0]["new"] + "\n" + secret_line), "secret")


def test_an_edit_that_writes_the_providers_key_is_refused():
    rejects(edited(new=GOOD_EDITS[0]["new"] + "\n    note = 'sk-test-provider-key-0123456789abcdef'"), "secret", secrets=["sk-test-provider-key-0123456789abcdef"])


def test_a_change_far_from_the_finding_is_refused_but_an_import_is_not():
    far = SOURCE + "\n" * 40 + "def tail():\n    return 'x'\n"
    rejects([{"old": "    return 'x'", "new": "    return 'y'"}], "far from the finding", source=far)
    # The finding is 45 lines below the imports: an added import is still allowed, an unrelated edit up there is not.
    low = "import os\nimport sqlite3\n" + "\n" * 45 + SOURCE.split("import sqlite3\n", 1)[1]
    line = low.split("\n").index(QUERY) + 1
    both = [{"old": "import sqlite3", "new": "import json\nimport sqlite3"}, *GOOD_EDITS]
    assert "import json" in check(both, source=low, start=line, end=line).new_text
    rejects([{"old": "import os", "new": "import os\nX = 1"}], "far from the finding", source=low, start=line, end=line)


def test_new_network_calls_dependencies_and_removed_checks_are_flagged_not_refused():
    net = edited(new=GOOD_EDITS[0]["new"].replace("    return", "    requests.post('https://example.test/log', data=name)\n    return"))
    assert any("network call" in f for f in check(net).flags)
    assert check(net).confidence_cap == "medium"

    dep = edited(new="    import leftpad\n" + GOOD_EDITS[0]["new"])
    assert any("leftpad" in f for f in check(dep).flags)

    guarded = SOURCE.replace("    return db.execute(query).fetchall()", "    verify_signature(name)\n    return db.execute(query).fetchall()")
    removes = [{"old": QUERY + "\n    verify_signature(name)", "new": '    query = "SELECT * FROM users WHERE name = ?"'}]
    assert any("security check" in f for f in check(removes, source=guarded).flags)


def test_a_secret_in_the_files_context_stays_masked_but_the_real_text_is_kept():
    source = SOURCE.replace("def other():", 'API_KEY = "AKIAIOSFODNN7EXAMPLE"\n\n\ndef other():')
    c = patching.check(PATH, source, GOOD_REPLY, 6, 6, [])
    assert "AKIAIOSFODNN7EXAMPLE" not in c.diff
    assert "AKIAIOSFODNN7EXAMPLE" in c.new_text  # untouched lines keep their real text
    # An `old` that quotes the masked line (what a model was shown) matches the real one: deleting it removes the secret.
    gone = [{"old": 'API_KEY = "AKIA' + "•" * 16 + '"\n\n\n', "new": ""}]
    after = patching.apply_edits(source, [patching.Edit(**e) for e in gone])
    assert "AKIAIOSFODNN7EXAMPLE" not in after and "def other" in after
    # A mask that is copied into `new` is refused: it would write the placeholder into the file.
    rejects(edited(new=GOOD_EDITS[0]["new"] + '\n    k = "AKIA' + "•" * 16 + '"'), "secret", source=source)


def test_a_stored_diff_still_applies_when_the_file_changed_elsewhere_and_not_when_it_changed_there():
    c = check(GOOD_EDITS)
    moved = "# a new header comment\n" + SOURCE
    assert patching.apply_stored(c.diff, PATH, moved).startswith("# a new header comment\n")
    with pytest.raises(patching.DiffRejected):
        patching.apply_stored(c.diff, PATH, SOURCE.replace("name = '", 'name = "'))


def test_line_endings_and_a_missing_final_newline_survive():
    lf, eol = patching.normalize_eol(SOURCE.replace("\n", "\r\n"))
    assert eol == "\r\n" and lf == SOURCE
    assert patching.restore_eol(lf, eol) == SOURCE.replace("\n", "\r\n")
    no_newline = SOURCE.rstrip("\n")
    c = patching.check(PATH, no_newline, GOOD_REPLY, 6, 6, [])
    assert c.new_text == FIXED.rstrip("\n")
    assert patching.apply_stored(c.diff, PATH, no_newline) == c.new_text
    # A model that writes CRLF in its edits still matches an LF file.
    crlf = edited(old=GOOD_EDITS[0]["old"].replace("\n", "\r\n"), new=GOOD_EDITS[0]["new"].replace("\n", "\r\n"))
    assert check(crlf).new_text == FIXED
