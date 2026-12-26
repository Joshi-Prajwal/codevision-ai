"""The access log must not record the one-time OAuth code and state from the callback's query string."""

import logging

from app import main

LINE = '%s - "%s %s HTTP/%s" %d'


def log_lines(caplog, *paths: str) -> str:
    access = logging.getLogger("uvicorn.access")
    with caplog.at_level(logging.INFO, logger="uvicorn.access"):
        for path in paths:
            access.info(LINE, "127.0.0.1:5000", "GET", path, "1.1", 302)
    return caplog.text


def test_the_filter_is_installed_on_the_access_logger():
    assert any(isinstance(f, main.RedactCallbackQuery) for f in logging.getLogger("uvicorn.access").filters)


def test_the_oauth_callback_loses_its_query_string_and_other_paths_keep_theirs(caplog):
    text = log_lines(
        caplog,
        "/auth/github/callback?code=ONETIMECODE123&state=STATEVALUE456",
        "/auth/google/callback?state=GSTATE789&code=GCODE000&scope=openid",
        "/auth/google/callback?error=access_denied&state=DENIEDSTATE",
        "/repos?limit=5",
        "/auth/github/connect?next=%2Fworkspace",
    )
    for secret in ("ONETIMECODE123", "STATEVALUE456", "GSTATE789", "GCODE000", "DENIEDSTATE", "access_denied"):
        assert secret not in text, secret
    assert text.count("/auth/github/callback?<redacted>") == 1 and text.count("/auth/google/callback?<redacted>") == 2
    assert "/repos?limit=5" in text and "/auth/github/connect?next=%2Fworkspace" in text  # not secrets: left as they are
    assert '127.0.0.1:5000 - "GET /auth/github/callback?<redacted> HTTP/1.1" 302' in text  # the line keeps its shape


def test_a_callback_without_a_query_and_an_unrelated_log_record_pass_through(caplog):
    assert "/auth/github/callback HTTP/1.1" in log_lines(caplog, "/auth/github/callback")
    other = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, "plain message %s", ("x",), None)
    assert main.RedactCallbackQuery().filter(other) and other.getMessage() == "plain message x"
