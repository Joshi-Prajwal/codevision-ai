# Planted: path traversal (CWE-22). NOT covered by the deterministic rules; left for the engine's workers.
from flask import request


def read():
    name = request.args["name"]
    with open("/var/data/" + name) as fh:  # BUG: ../ in name escapes the directory
        return fh.read()
