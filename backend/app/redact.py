"""Nothing secret reaches a log line, and a log line stays one line.

`install()` puts a log record factory in front of every logger in the process (the API's, uvicorn's, httpx's, the worker's),
so no handler or logger can be forgotten: each message, its arguments and any exception trace are rendered and masked when
the record is made. Masked: Authorization and Cookie values, session cookies, OAuth codes and states, tokens and keys in
query strings, and the shapes of provider keys, GitHub tokens, JWTs, Fernet tokens and private keys. Carriage returns and
newlines in a message are escaped, so text from a request can't forge a log line."""

import logging
import re
import traceback

MASK = "[redacted]"

_PATTERNS = [
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)", re.S), MASK),
    (re.compile(r"(?i)\b(authorization|proxy-authorization|x-api-key|x-goog-api-key|api-key)(\"?'?\s*[:=]\s*\"?'?)(?:(?:bearer|basic|token)\s+)?[^\s\"',;&]+"), rf"\1\2{MASK}"),
    (re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}"), rf"\1 {MASK}"),
    (re.compile(r"(?i)\b(cookie|set-cookie)(\"?'?\s*[:=]\s*)[^\r\n]+"), rf"\1\2{MASK}"),
    (re.compile(r"(?i)((?:__host-)?cv_(?:session|oauth))=[^\s;,&\"']+"), rf"\1={MASK}"),
    (re.compile(r"(?i)([?&;\s\"'](?:code|state|token|access_token|refresh_token|id_token|client_secret|key|api_key|apikey|password|secret|sig|signature)=)[^\s&;\"'#]+"), rf"\1{MASK}"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}"), MASK),  # JWT
    (re.compile(r"\bgAAAAA[A-Za-z0-9_-]{20,}=*"), MASK),  # Fernet token
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b"), MASK),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{16,}"), MASK),
    (re.compile(r"\b(?:gsk|xai|pplx|csk)[_-][A-Za-z0-9_-]{16,}"), MASK),
    (re.compile(r"\bnvapi-[A-Za-z0-9_-]{16,}"), MASK),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{30,}"), MASK),
    (re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}"), MASK),
    (re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"), MASK),
    (re.compile(r"\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}"), MASK),
    (re.compile(r"\bcv-[A-Za-z0-9_-]{32}\b"), MASK),  # a job gateway's one-time token
]
_CALLBACK_QUERY = re.compile(r"(/auth/[a-z]+/callback)\?\S*")  # the whole query: every value in it is one-time
MAX_LINE = 20_000


def scrub(text: str) -> str:
    """`text` with everything secret-shaped masked."""
    text = _CALLBACK_QUERY.sub(rf"\1?{MASK}", text)
    for pattern, repl in _PATTERNS:
        text = pattern.sub(repl, text)
    return text


def one_line(text: str) -> str:
    """Escape what could start a new log line."""
    return text.replace("\r", "\\r").replace("\n", "\\n")


def clean(record: logging.LogRecord) -> logging.LogRecord:
    """Mask one record in place. uvicorn's access formatter unpacks `args`, so that record keeps its tuple."""
    if record.name == "uvicorn.access" and isinstance(record.args, tuple):
        record.args = tuple(one_line(scrub(a)) if isinstance(a, str) else a for a in record.args)
    else:
        try:
            message = record.getMessage()
        except Exception:  # noqa: BLE001 - a bad format string must not lose the line, nor let what it carried through
            message = f"{record.msg!r} {record.args!r}"
        record.msg, record.args = one_line(scrub(message))[:MAX_LINE], None
    if record.exc_info and record.exc_info[0] is not None:
        record.exc_text = scrub("".join(traceback.format_exception(*record.exc_info)).rstrip())  # a trace keeps its lines
        record.exc_info = None
    if record.stack_info:
        record.stack_info = scrub(record.stack_info)
    return record


def install() -> None:
    """Idempotent: every record made from now on is masked."""
    current = logging.getLogRecordFactory()
    if getattr(current, "masks_secrets", False):
        return

    def factory(*args, **kwargs) -> logging.LogRecord:
        return clean(current(*args, **kwargs))

    factory.masks_secrets = True  # type: ignore[attr-defined]
    logging.setLogRecordFactory(factory)
    logging.getLogger("httpx").setLevel(logging.WARNING)  # at INFO it logs every request URL
    logging.getLogger("httpcore").setLevel(logging.WARNING)
