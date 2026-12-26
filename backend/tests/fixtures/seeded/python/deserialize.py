# Planted: insecure deserialization (CWE-502). Covered by the deterministic rules (py-unsafe-load).
import pickle


def load(data: bytes):
    return pickle.loads(data)  # BUG: unpickling attacker-controlled data can run code
