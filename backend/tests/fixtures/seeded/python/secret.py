# Planted: a hard-coded credential (CWE-798). Covered by the deterministic rules (secret-token-shape).
# The value is a FAKE, non-working token of the Stripe shape; it is not a real key.
STRIPE_KEY = "sk_live_FAKE0000abcd1234efgh5678"


def charge():
    return STRIPE_KEY
