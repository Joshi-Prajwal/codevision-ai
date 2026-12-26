"""Fix branch names take whole words from their title: a word is never cut in the middle."""

from app.agent import changeset
from app import github_write, workingcopy


def test_whole_words_only_within_the_limit():
    assert github_write.branch_slug("Fix SQL injection in the orders endpoint handler", "x") == "fix-sql-injection-in-the"
    for title in ("Fix SQL injection in the orders endpoint handler", "Escape HTML in templates/profile and settings pages", "a b c d e f g h i j k l m n o p"):
        slug = github_write.branch_slug(title, "x")
        words = title.lower().replace("/", " ").split()
        assert len(slug) <= github_write.BRANCH_WORDS and all(w in words for w in slug.split("-")), (title, slug)


def test_a_first_word_too_long_or_no_words_gives_the_fallback():
    assert github_write.branch_slug("Supercalifragilisticexpialidociousness wins", "changes") == "changes"
    assert github_write.branch_slug("!!! ???", "change-set") == "change-set"


def test_change_sets_and_working_copy_commits_use_it():
    assert changeset._slug("Every SQL injection in the API layer") == "every-sql-injection-in-the"
    assert workingcopy._slug("Refactor the payment retry logic carefully") == "refactor-the-payment-retry"
    assert workingcopy._slug("") == "changes"
