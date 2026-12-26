"""Shapes of edit that real models actually write, found in live runs: they must be accepted when sound and refused when not."""

import pytest

from app import assist, patching

PATH = "vite.config.ts"
CONFIG = """import path from 'path';

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [react(), tailwindcss()],
    define: {
      'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
"""
DEFINE = "    define: {\n      'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY),\n    },\n"
SERVER = "    },\n    server: {\n      hmr: process.env.DISABLE_HMR !== 'true',\n    },\n"


def check(edits):
    return patching.check(PATH, CONFIG, {"edits": edits}, 7, 9, [])


def test_an_edit_that_deletes_a_closing_bracket_with_its_block_is_refused():
    # What a model really sent: it also removed the `},` that closes `resolve` and the whole `server` block.
    broken = [{"old": DEFINE, "new": "    define: {},\n"}, {"old": SERVER, "new": ""}]
    with pytest.raises(patching.DiffRejected, match="unbalanced"):
        check(broken)


def test_removing_a_whole_block_keeps_the_brackets_matched_and_is_accepted():
    c = check([{"old": DEFINE, "new": ""}])
    assert "GEMINI_API_KEY" not in c.new_text and "balanced" in [x["id"] for x in c.checks]


def test_brackets_in_strings_and_comments_do_not_count():
    assert patching.brackets(["    '{': 1,  // }", 'x = "(" + y  # )']) == (0, 0, 0)
    assert patching.brackets(["if (a) {", "  b[0] = c(d,", "    e)"]) == (1, 0, 0)


def test_a_reply_wrapped_in_a_json_fence_with_words_around_it_is_read():
    raw = 'Here is the fix:\n```json\n{"edits": [{"old": "    define: {\\n", "new": "    define: {  // no env\\n"}], "summary": "x"}\n```\nDone.'
    assert patching.check(PATH, CONFIG, assist.extract_json(raw), 7, 9, []).new_text.count("// no env") == 1


def test_a_reply_that_is_still_a_diff_or_prose_gets_told_the_edits_format():
    for raw in ('{"diff": "--- a/vite.config.ts\\n+++ b/vite.config.ts\\n@@ -1 +1 @@\\n-x\\n+y"}', "I would remove the define block.", "[]"):
        with pytest.raises(patching.DiffRejected, match='"edits" list'):
            patching.check(PATH, CONFIG, assist.extract_json(raw), 7, 9, [])
