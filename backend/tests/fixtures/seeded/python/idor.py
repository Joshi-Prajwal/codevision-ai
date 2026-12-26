# Planted: insecure direct object reference / missing authorization (CWE-639). NOT covered by the rules.
from flask import request


def invoice(db):
    invoice_id = request.args["id"]
    # BUG: returns any invoice by id, without checking it belongs to the current user
    return db.query("invoices").get(invoice_id)
