"""Whatever is logged, secrets stay out and a line stays a line. Every value here is made up."""

import io
import logging

import pytest

from app import redact

FAKES = {
    "bearer": "Authorization: Bearer abc.DEF-1234567890",
    "basic": "authorization=Basic eC1hY2Nlc3MtdG9rZW46Z2hv",
    "cookie": "Cookie: cv_session=KUfGQ0bRk7; other=1",
    "set-cookie": "set-cookie: __Host-cv_session=KUfGQ0bRk7; Path=/",
    "session": "got cv_oauth=eyJzdGF0ZSI6ImFiYyJ9",
    "oauth code": "GET /auth/github/callback?code=4f3a9b1c&state=zzz HTTP/1.1",
    "query key": "POST https://models.example/v1/chat?key=AAAA1234567890&x=1",
    "query token": "GET /x?access_token=AAAA1234567890 200",
    "openai": "sk-abcdefghijklmnopqrstuvwxyz012345",
    "anthropic": "sk-ant-api03-abcdefghijklmnopqrstuv",
    "github": "gho_abcdefghijklmnopqrstuvwxyz0123456789",
    "github pat": "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz",
    "google": "AIzaSyA1234567890abcdefghijklmnopqrstuv",
    "groq": "gsk_abcdefghijklmnopqrstuvwxyz012345",
    "nvidia": "nvapi-abcdefghijklmnopqrstuvwxyz012345",
    "slack": "xoxb-123456789012-abcdefghijkl",
    "aws": "AKIAABCDEFGHIJKLMNOP",
    "stripe": "sk_live_abcdefghijklmnopqrstuvwx",
    "jwt": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P",
    "fernet": "gAAAAABlabcdefghijklmnopqrstuvwxyz0123456789-_==",
    "pem": "-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END RSA PRIVATE KEY-----",
    "gateway": "cv-AbCdEfGhIjKlMnOpQrStUvWxYz012345",
}
SECRET_PARTS = ["abc.DEF", "eC1hY2Nl", "KUfGQ0bRk7", "eyJzdGF0ZSI6", "4f3a9b1c", "AAAA1234567890", "abcdefghijklmnopqrst", "AIzaSy", "AKIAABCD", "dozjgNry", "MIIEvQIB", "AbCdEfGhIj"]


@pytest.fixture
def captured():
    """A logger of its own, the way a real one is set up: a handler and the plain format."""
    redact.install()
    buffer = io.StringIO()
    handler = logging.StreamHandler(buffer)
    handler.setFormatter(logging.Formatter("%(levelname)s %(message)s"))
    logger = logging.getLogger("codevision.test.redaction")
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False
    yield logger, buffer
    logger.removeHandler(handler)


@pytest.mark.parametrize("name", sorted(FAKES))
def test_a_message_never_shows_it(captured, name):
    logger, buffer = captured
    logger.warning("value: %s", FAKES[name])
    logger.info(FAKES[name])
    out = buffer.getvalue()
    assert redact.MASK in out and not any(s in out for s in SECRET_PARTS)


def test_an_exception_trace_never_shows_it(captured):
    logger, buffer = captured
    try:
        raise ValueError("provider said: " + FAKES["openai"] + " " + FAKES["bearer"])
    except ValueError:
        logger.exception("the call failed")
    out = buffer.getvalue()
    assert "ValueError" in out and "Traceback" in out and not any(s in out for s in SECRET_PARTS)


def test_the_access_log_keeps_its_shape_and_loses_the_code():
    record = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d', ("127.0.0.1:5000", "GET", "/auth/google/callback?code=4f3a9b1c&state=zzz", "1.1", 302), None)
    redact.clean(record)
    assert isinstance(record.args, tuple) and len(record.args) == 5 and record.args[4] == 302
    assert "4f3a9b1c" not in record.getMessage() and record.args[2] == f"/auth/google/callback?{redact.MASK}"


def test_a_forged_line_stays_on_one_line(captured):
    logger, buffer = captured
    logger.warning("name: %s", "x\r\nINFO audit admin.login user=root")
    assert buffer.getvalue().count("\n") == 1 and "\\r\\nINFO audit" in buffer.getvalue()


def test_a_broken_format_string_loses_nothing_and_shows_nothing(captured):
    logger, buffer = captured
    logger.warning("%d %s", "not a number", FAKES["github"])
    assert "abcdefghijklmnopqrst" not in buffer.getvalue()


def test_ordinary_text_is_left_alone():
    plain = "scan 42 finished in 12 s; keyboard=us; encode=utf-8; /repos/abc/file?path=src/app.py"
    assert redact.scrub(plain) == plain


def test_installing_twice_masks_once():
    redact.install()
    factory = logging.getLogRecordFactory()
    redact.install()
    assert logging.getLogRecordFactory() is factory


def test_httpx_does_not_log_urls_at_info():
    redact.install()
    assert logging.getLogger("httpx").level == logging.WARNING
