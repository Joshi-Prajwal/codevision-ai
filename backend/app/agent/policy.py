"""Approval modes and hard ceilings: who decides whether a tool call runs.

Three approval modes, per session (a new session always starts in Manual):

    manual    every costly or writing tool waits for the developer's click
    assisted  read-only tools, re-check and fix proposals run without asking (they cost tokens, never touch GitHub);
              opening a pull request and undo still wait for a click
    full      also works through a fix-all plan by itself and PREPARES every pull request: each one is queued as a one-click
              "Approve and open pull request" card (up to the session's pull-request cap) and the turn carries on. It never
              opens a pull request by itself, and never undoes, merges or closes anything.

No mode opens a pull request without the developer's approval of that one pull request (or that one change set): the
approve flows refuse to open anything without an approval record for exactly that content (app.approvals), and only the
developer's click makes one. The one-shot fix (fix_findings) follows the mode up to its change set (Manual asks before it
plans; the auto modes plan and build without asking); the change set then needs that approval in every mode.

Hard ceilings no setting, mode or prompt can lift: the tools below are the only ones that exist. There is no merge, shell,
network, repository or account deletion, settings change or reading outside the clone, and GitHub is written to only
through the existing approve flow (app.fixes.approve), which writes only codevision/fix-* branches and their pull requests.
The approval mode itself changes only through the API with the developer's confirmation (router.set_approval_mode); nothing
said in the conversation or found in the repository can change it."""

from dataclasses import dataclass

from app import github_write

MODES = ("manual", "assisted", "full")

READ_ONLY = ("list_findings", "get_finding", "read_file", "search_repo", "get_report_summary", "list_fixes")
COSTLY = ("recheck_finding", "propose_fix", "fix_findings")  # cost tokens, never write to GitHub
WRITES = ("open_pull_request", "undo_fix")  # GitHub, through the existing approve and undo flows
TOOLS = READ_ONLY + COSTLY + WRITES

# What is never a tool, said to the model and the developer alike.
CEILINGS = (
    "never opens a pull request without your approval of that pull request",
    "never merges, closes or approves a pull request on its own (undo is always yours to approve)",
    "never writes to your default branch: only codevision/fix-* branches and their pull requests, through CodeVision's approve flow",
    "never deletes a repository or an account, and never changes your settings",
    "never runs a shell command or makes network calls of its own",
    "never reads anything outside this repository's scanned copy",
)

FIX_BRANCH_PREFIX = "codevision/fix-"

CONFIRMATIONS = {
    "assisted": (
        "In Assisted auto, the assistant may, without asking: read this repository's scanned copy, findings, fixes and report; "
        "re-check findings; and propose fixes (these use model tokens but never touch GitHub). It still asks before every pull "
        "request and every undo."
    ),
    "full": (
        "In Full auto, the assistant may, without asking: everything Assisted auto allows, work through a fix-all plan, and "
        "prepare a pull request for each fix that CodeVision's checks validated, up to this session's pull-request cap and token "
        "budget. Each prepared pull request waits as a one-click card: it opens only when you approve it. It stops and asks when "
        "anything is unclear, a check fails or a step fails twice in a row. It never undoes, merges or closes anything by itself."
    ),
}


def confirmation_text(mode: str) -> str | None:
    """The exact statement the developer confirms to turn this mode on (None: Manual needs no confirmation)."""
    if mode not in CONFIRMATIONS:
        return None
    return CONFIRMATIONS[mode] + " It can never: " + "; ".join(CEILINGS) + "."


@dataclass
class FixFacts:
    """What Full auto checks about a fix before opening its pull request without asking."""

    status: str
    confidence: str | None
    checks_passed: bool  # every check of app.patching passed and none flagged anything to verify
    branch_prefix: str = github_write.PREFIX


@dataclass
class Decision:
    run: bool  # run now without asking
    approval: bool  # wait for the developer's click
    reason: str = ""  # why it waits (or why it is refused)
    refused: bool = False  # not an allowed tool, never runs


def decide(tool: str, approval_mode: str, *, auto_allowed: bool, fix: FixFacts | None = None, prepared: int = 0,
           pr_cap: int = 0, tokens_used: int = 0, token_budget: int = 0, failures: int = 0) -> Decision:
    """Whether a tool call runs now, waits for approval, or is refused. `auto_allowed`: the server switch and the user's own
    setting both allow auto modes (when not, every session behaves as Manual). `prepared`: pull requests this session has
    already prepared (queued, approved or opened), which the cap limits. A pull request NEVER runs without approval."""
    if tool not in TOOLS:
        return Decision(False, False, f"{tool!r} is not one of the assistant's tools", refused=True)
    if tool in READ_ONLY:
        return Decision(True, False)
    mode = approval_mode if auto_allowed and approval_mode in MODES else "manual"
    if tool == "undo_fix":
        return Decision(False, True, "Undo always waits for your approval")
    if failures >= 2 and mode != "manual":
        return Decision(False, True, "Two steps failed in a row, so the assistant asks before going on")
    if tool in COSTLY:
        return Decision(mode in ("assisted", "full"), mode == "manual", "" if mode != "manual" else "Manual: every costly step waits for you")
    # open_pull_request: prepared and queued, never opened without the developer's click.
    if prepared >= pr_cap:
        return Decision(False, False, f"This session's pull-request cap ({pr_cap}) is reached: no more pull requests are prepared in this session", refused=True)
    note = pr_note(fix)
    if mode == "full":
        return Decision(False, True, f"Full auto prepared it: it opens only when you approve it{f' ({note})' if note else ''}")
    return Decision(False, True, f"Opening a pull request waits for your approval{f' ({note})' if note else ''}")


def pr_note(fix: FixFacts | None) -> str | None:
    """What the developer should know before approving this pull request (None: the fix is fresh and every check passed)."""
    if fix is None:
        return "the fix couldn't be found"
    if fix.status != "suggested":
        return f"the fix is {fix.status.replace('_', ' ')}, not a fresh suggestion"
    if fix.branch_prefix != FIX_BRANCH_PREFIX:
        return "the target branch would not be a codevision/fix-* branch"
    if not fix.checks_passed:
        return "a check on this fix failed or flagged something to verify"
    if fix.confidence != "high":
        return f"{fix.confidence or 'unknown'} confidence: read the diff carefully"
    return None
