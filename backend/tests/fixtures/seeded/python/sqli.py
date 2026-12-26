# Planted: SQL injection (CWE-89). Covered by the deterministic rules (py-sql-string).
import sqlite3


def get_user(conn: sqlite3.Connection, user_id: str):
    cur = conn.cursor()
    cur.execute("SELECT * FROM users WHERE id = " + user_id)  # BUG: value joined into the SQL text
    return cur.fetchone()
