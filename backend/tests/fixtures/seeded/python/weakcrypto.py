# Planted: weak password hashing (CWE-916). Covered by the deterministic rules (py-weak-password-hash).
import hashlib


def hash_password(password: str) -> str:
    return hashlib.md5(password.encode()).hexdigest()  # BUG: fast, unsalted hash for a password
