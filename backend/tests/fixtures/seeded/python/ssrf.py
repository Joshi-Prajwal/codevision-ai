# Planted: server-side request forgery (CWE-918). NOT covered by the deterministic rules; left for the workers.
import requests
from flask import request


def fetch():
    url = request.args["url"]
    return requests.get(url).text  # BUG: fetches any URL the caller gives, including internal ones
