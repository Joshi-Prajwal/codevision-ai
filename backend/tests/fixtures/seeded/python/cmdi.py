# Planted: command injection (CWE-78). Covered by the deterministic rules (py-os-system).
import os


def ping(host: str) -> int:
    return os.system("ping -c1 " + host)  # BUG: the host goes through the shell
