"""Search across the repository: text and regular expressions over the scanned copy (masked), grouped by file with the
branch and commit; globs, limits and skipped files said honestly; a catastrophic pattern is stopped at the deadline."""

import pytest
from ai_helpers import build_world
from conftest import FRONT, sign_in

from app import search, search_worker

SECRET = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"


@pytest.fixture
def world(client, tmp_path):
    w = build_world(client, tmp_path, who="search")
    (w.root / "src").mkdir()
    (w.root / "src" / "orders.py").write_text("def total(order):\n    return sum(i.price for i in order)  # TODO tax\n\nTOTAL = 3\n")
    (w.root / "src" / "config.py").write_text(f'TOKEN = "{SECRET}"\npassword = "correct-horse-battery"\n')
    (w.root / "node_modules").mkdir()
    (w.root / "node_modules" / "lib.js").write_text("// TODO vendored\n")
    (w.root / "logo.bin").write_bytes(b"\x89PNG\0\0TODO")
    (w.root / "big.txt").write_text("TODO\n" * (search_worker.MAX_FILE_BYTES // 5 + 10))
    return w


def find(client, w, **body):
    return client.post(f"/repos/{w.repo_id}/search", json={"query": "TODO", **body}, headers=FRONT)


def test_text_search_groups_by_file_with_the_commit_and_says_what_it_skipped(client, world):
    r = find(client, world)
    assert r.status_code == 200, r.text
    out = r.json()
    assert (out["branch"], out["commit"]) == ("main", "abc1234")
    assert [f["path"] for f in out["files"]] == ["src/orders.py"]
    m = out["files"][0]["matches"][0]
    assert (m["line"], m["column"], m["length"]) == (2, 43, 4) and m["preview"][m["start"] : m["end"]] == "TODO"
    assert out["total"] == 1 and out["truncated"] is False
    assert out["skipped"]["binary"] == 1 and out["skipped"]["tooLarge"] == ["big.txt"] and out["skipped"]["vendored"] == 1


def test_case_whole_word_regex_and_globs(client, world):
    names = lambda r: {(f["path"], f["count"]) for f in r.json()["files"]}  # noqa: E731
    assert names(find(client, world, query="total")) == {("src/orders.py", 2)}  # case-insensitive by default
    assert names(find(client, world, query="total", matchCase=True)) == {("src/orders.py", 1)}
    assert names(find(client, world, query="tota", wholeWord=True)) == set()
    assert names(find(client, world, query=r"def \w+\(", regex=True)) == {("app.py", 2), ("src/orders.py", 1)}  # (app.py: the scanned file every world has)
    assert names(find(client, world, query="=", include="src/*.py", exclude="config.py")) == {("src/orders.py", 1)}
    assert names(find(client, world, query="=", include="*.md")) == set()
    r = find(client, world, query="(unclosed", regex=True)
    assert r.status_code == 422 and r.json()["detail"].startswith("That isn't a valid regular expression: missing ), unterminated subpattern")


def test_no_secret_is_ever_found_or_shown(client, world):
    for q in (SECRET, SECRET[:12], "correct-horse"):
        assert find(client, world, query=q).json()["total"] == 0, q
    out = find(client, world, query="TOKEN|password", regex=True).json()
    text = repr(out)
    assert out["total"] == 2 and SECRET not in text and "correct-horse" not in text


def test_a_catastrophic_pattern_is_stopped_at_the_deadline_with_an_honest_error(client, world, monkeypatch):
    (world.root / "src" / "slow.txt").write_text("a" * 40 + "!\n")
    monkeypatch.setattr(search, "DEADLINE_SECONDS", 2.0)
    r = find(client, world, query="(a+)+$", regex=True)
    assert r.status_code == 422
    assert r.json()["detail"].startswith("The search took longer than 2 seconds and was stopped. A regular expression with nested repeats")


def test_the_result_cap_truncates_and_says_so(client, world, monkeypatch):
    (world.root / "src" / "many.py").write_text("x\n" * 50)
    monkeypatch.setattr(search_worker, "MAX_RESULTS", 10)  # (a spawned child would import its own copy, so run in-process)
    out = search_worker.run(str(world.root), ["src/many.py"], "x", 0)
    assert out["total"] == 10 and out["truncated"] is True


def test_globs():
    assert search.glob_regex("*.py").match("a/b/c.py") and not search.glob_regex("*.py").match("c.pyc")
    assert search.glob_regex("src/**/*.ts").match("src/a/b/x.ts") and search.glob_regex("src/**/*.ts").match("src/x.ts")
    assert search.glob_regex("tests").match("tests/test_a.py") and not search.glob_regex("tests").match("src/tests_util.py")
    assert search.glob_regex("a?.js").match("ab.js") and not search.glob_regex("a?.js").match("a/b.js")


def test_someone_elses_repository_and_bad_input(client, world):
    assert client.post(f"/repos/{world.repo_id}/search", json={"query": "TODO"}).status_code == 403  # CSRF: no Origin
    assert find(client, world, query="").status_code == 422
    assert find(client, world, include=",".join(["*.py"] * 21)).status_code == 422
    client.cookies.clear()
    sign_in(client, "search-intruder")
    assert find(client, world).status_code == 404
