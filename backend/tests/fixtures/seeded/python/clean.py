# Clean: no planted bug. The deterministic rules must report NOTHING here (false-positive check).
import hashlib
import sqlite3


def get_user(conn: sqlite3.Connection, user_id: str):
    cur = conn.cursor()
    cur.execute("SELECT * FROM users WHERE id = ?", (user_id,))  # parameterised: safe
    return cur.fetchone()


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()  # a content digest, not a password
