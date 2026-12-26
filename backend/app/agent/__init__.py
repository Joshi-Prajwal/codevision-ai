"""The chat assistant (Beta): a coding assistant inside the chat panel that reads the repository through a fixed set of tools,
plans, proposes validated fixes and, with the developer's permission, carries them through to pull requests.

It is its own API (mounted under /agent) so it can become a separate service later, and it reuses, never duplicates, what
the rest of the app already does: the provider chain with privacy modes and token budgets, masking, fix generation and
its checks, the approve flow that opens a pull request, undo, re-check and the audit log.

    policy.py    approval modes, the hard ceilings and who decides each tool call
    tools.py     the allow-listed tools: argument schemas, scoping to the session's repository, and their handlers
    protocol.py  the system prompt and the one-JSON-object-per-step protocol the model must follow
    loop.py      the bounded step loop (steps, tokens, wall clock, stop) that streams events
    router.py    the HTTP API (/agent/...)"""
