"""Database schema (docs/03-TECHNICAL.md §6). No password or credential-hash columns exist
anywhere (Rule 1). Tables for the scan pipeline (repositories, jobs, findings, logs, reports…) live here too."""

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    Date,
    DateTime,
    Enum,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    MetaData,
    PrimaryKeyConstraint,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB, UUID
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    # Deterministic constraint names so Alembic migrations stay diffable.
    metadata = MetaData(
        naming_convention={
            "ix": "ix_%(column_0_label)s",
            "uq": "uq_%(table_name)s_%(column_0_N_name)s",
            "ck": "ck_%(table_name)s_%(constraint_name)s",
            "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
            "pk": "pk_%(table_name)s",
        }
    )


def choice(name: str, *values: str) -> Enum:
    """A text column limited to `values` by a CHECK constraint (easier to extend than a PG enum)."""
    return Enum(*values, name=name, native_enum=False, create_constraint=True, length=32)


def uuid_pk() -> Mapped[uuid.UUID]:
    return mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)


def fk(target: str, **kw: Any) -> Any:
    return mapped_column(UUID(as_uuid=True), ForeignKey(target, ondelete=kw.pop("ondelete", "CASCADE")), index=True, **kw)


def created_at() -> Mapped[datetime]:
    return mapped_column(DateTime(timezone=True), server_default=func.now())


Timestamp = DateTime(timezone=True)


class User(Base):
    __tablename__ = "users"
    __table_args__ = (UniqueConstraint("provider", "provider_user_id"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    name: Mapped[str] = mapped_column(Text)
    email: Mapped[str | None] = mapped_column(Text, index=True)
    avatar_url: Mapped[str | None] = mapped_column(Text)
    provider: Mapped[str] = mapped_column(choice("auth_provider", "github", "google"))
    provider_user_id: Mapped[str] = mapped_column(Text)
    github_login: Mapped[str | None] = mapped_column(Text)
    # Fernet-encrypted with FERNET_KEY; never sent to the frontend.
    github_token_encrypted: Mapped[bytes | None] = mapped_column(LargeBinary)
    # Scopes GitHub granted that token, comma-separated as GitHub reports them (e.g. "repo,user:email").
    github_scopes: Mapped[str | None] = mapped_column(Text)
    onboarded: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # The user's preferences (GET/PUT /settings), validated against app.settings.UserSettings.
    settings: Mapped[dict | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = created_at()
    last_login_at: Mapped[datetime | None] = mapped_column(Timestamp)


class UserIdentity(Base):
    """A sign-in method of an account: one GitHub or Google account linked to one CodeVision user. A user can have several;
    a provider account belongs to at most one user. Linked automatically only on a verified email (app.auth)."""

    __tablename__ = "user_identities"
    __table_args__ = (UniqueConstraint("provider", "provider_user_id"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = fk("users.id")
    provider: Mapped[str] = mapped_column(choice("identity_provider", "github", "google"))
    provider_user_id: Mapped[str] = mapped_column(Text)
    email: Mapped[str | None] = mapped_column(Text)
    email_verified: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    login: Mapped[str | None] = mapped_column(Text)  # the GitHub login (GitHub only)
    linked_at: Mapped[datetime] = created_at()


class Consent(Base):
    """What the user agreed to, and when: the Terms (subject = their version) at first sign-in and at each new version, and
    "I own this code or have permission to scan it" for each repository added (subject = owner/name)."""

    __tablename__ = "consents"

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = fk("users.id")
    kind: Mapped[str] = mapped_column(choice("consent_kind", "terms", "scan_permission"))
    subject: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = created_at()


class Session(Base):
    """Server-side sessions: the cookie holds a random token, the table only its SHA-256."""

    __tablename__ = "sessions"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    user_id: Mapped[uuid.UUID] = fk("users.id")
    expires_at: Mapped[datetime] = mapped_column(Timestamp)  # the absolute limit
    last_seen_at: Mapped[datetime | None] = mapped_column(Timestamp)  # the idle limit counts from here
    created_at: Mapped[datetime] = created_at()


class Repository(Base):
    __tablename__ = "repositories"
    # GitHub names are case-insensitive: one row per repository whatever the spelling (migration 0012).
    __table_args__ = (UniqueConstraint("user_id", "url"), Index("uq_repositories_user_id_lower_url", "user_id", text("lower(url)"), unique=True))

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = fk("users.id")
    source: Mapped[str] = mapped_column(choice("repo_source", "own", "pasted"))
    provider: Mapped[str] = mapped_column(choice("repo_provider", "github"), default="github")
    owner: Mapped[str] = mapped_column(Text)
    name: Mapped[str] = mapped_column(Text)
    url: Mapped[str] = mapped_column(Text)
    default_branch: Mapped[str] = mapped_column(Text)
    is_private: Mapped[bool] = mapped_column(Boolean, default=False)
    language: Mapped[str | None] = mapped_column(Text)
    size_kb: Mapped[int | None] = mapped_column(Integer)
    description: Mapped[str | None] = mapped_column(Text)
    stars: Mapped[int | None] = mapped_column(Integer)
    pushed_at: Mapped[datetime | None] = mapped_column(Timestamp)
    # Folder of the latest successful shallow clone (under CLONES_DIR); null until one finishes.
    clone_path: Mapped[str | None] = mapped_column(Text)
    # The commit each branch's clone is at: {branch: full sha}. A scan sets it, and so does a sync to the branch head (app.headsync).
    clone_commits: Mapped[dict | None] = mapped_column(JSONB)
    # The branch the workspace shows (the branch switcher); null: the branch of the latest scan. Its clone is clone_path.
    viewed_branch: Mapped[str | None] = mapped_column(Text)
    # The findings marked as the baseline: {"fingerprints": [...], "at", "scanId", "commit", "count"}; null when none is set.
    baseline: Mapped[dict | None] = mapped_column(JSONB)
    # Where its code may go (app.providers.Access): cloud | hybrid | local, and in Hybrid whether a cloud fallback may answer.
    privacy_mode: Mapped[str] = mapped_column(choice("privacy_mode", "cloud", "hybrid", "local"), default="cloud", server_default="cloud")
    cloud_fallback: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # False for a private repository whose mode nobody has chosen yet (added before modes existed): it is asked once.
    mode_confirmed: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    # The Auditor's threat model: plain text (masked, size-limited) scoping the audit and the severity rubric; null = none.
    threat_model: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = created_at()


class ScanJob(Base):
    __tablename__ = "scan_jobs"
    __table_args__ = (
        Index("ix_scan_jobs_user_id_status", "user_id", "status"),
        Index("ix_scan_jobs_repository_id_finished_at", "repository_id", "finished_at"),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    repository_id: Mapped[uuid.UUID] = fk("repositories.id")
    user_id: Mapped[uuid.UUID] = fk("users.id")
    branch: Mapped[str] = mapped_column(Text)
    commit_sha: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(
        choice("scan_status", "queued", "waiting_local", "cloning", "reviewing", "security", "validating", "done", "failed", "cancelled"),
        default="queued",
    )
    queue_position: Mapped[int | None] = mapped_column(Integer)
    progress: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    engines: Mapped[list[str]] = mapped_column(ARRAY(Text))
    engine_versions: Mapped[dict | None] = mapped_column(JSONB)
    # Per-stage outcome, e.g. {"review": {"status": "done" | "skipped" | "failed", "message", "files", "reviewed"}}.
    stages: Mapped[dict | None] = mapped_column(JSONB)
    error: Mapped[str | None] = mapped_column(Text)
    # What started it: add (the repository was just added), manual (Scan), rescan (Re-scan).
    trigger: Mapped[str] = mapped_column(Text, default="manual", server_default="manual")
    # How the Code Review stage ran: {"mode": "full" | "incremental", "label", "changed", "reused", "reason", "securityFull"}.
    scan_mode: Mapped[dict | None] = mapped_column(JSONB)
    # Open findings by severity at the moment the scan finished (the trend reads this), set once.
    summary: Mapped[dict | None] = mapped_column(JSONB)
    # When the developer told this Hybrid scan to run in Cloud, because the local model didn't answer. This scan only.
    cloud_override_at: Mapped[datetime | None] = mapped_column(Timestamp)
    queued_at: Mapped[datetime] = created_at()
    started_at: Mapped[datetime | None] = mapped_column(Timestamp)
    finished_at: Mapped[datetime | None] = mapped_column(Timestamp)


class Finding(Base):
    """The unified Finding model (docs/03-TECHNICAL.md §3). Exactly one evidence tier (Rule 4)."""

    __tablename__ = "findings"
    __table_args__ = (Index("ix_findings_scan_job_id_severity", "scan_job_id", "severity"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    scan_job_id: Mapped[uuid.UUID] = fk("scan_jobs.id")
    engine: Mapped[str] = mapped_column(choice("finding_engine", "review", "security"))
    category: Mapped[str] = mapped_column(Text)
    rule_id: Mapped[str | None] = mapped_column(Text)
    cwe: Mapped[str | None] = mapped_column(Text)
    owasp: Mapped[str | None] = mapped_column(Text)
    severity: Mapped[str] = mapped_column(choice("severity", "critical", "high", "medium", "low", "info"))
    evidence_tier: Mapped[str] = mapped_column(choice("evidence_tier", "deterministic", "ai_suggestion", "validated"))
    title: Mapped[str] = mapped_column(Text)
    message: Mapped[str] = mapped_column(Text)
    file_path: Mapped[str] = mapped_column(Text)
    start_line: Mapped[int] = mapped_column(Integer)
    end_line: Mapped[int] = mapped_column(Integer)
    start_col: Mapped[int] = mapped_column(Integer)
    end_col: Mapped[int] = mapped_column(Integer)
    # The exact source text at start_line..end_line (secrets masked): the frontend's anchor.
    code_snippet: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(choice("finding_status", "open", "fixed", "dismissed", "resolved"), default="open")
    # Same code + same kind of issue → same fingerprint, so a dismissal survives a re-scan.
    fingerprint: Mapped[str | None] = mapped_column(Text, index=True)
    dismissed_reason: Mapped[str | None] = mapped_column(choice("dismiss_reason", "fixed", "ignore", "false_positive"))
    dismissed_at: Mapped[datetime | None] = mapped_column(Timestamp)
    # The developer's own words for why it was ignored (masked; shown in reports and exports).
    dismissed_note: Mapped[str | None] = mapped_column(Text)
    # Resolved: a re-check of the default branch no longer found it. Set only from a real re-check.
    resolved_at: Mapped[datetime | None] = mapped_column(Timestamp)
    # A finding that was Resolved and appeared again in a later scan (same fingerprint) is stored open, with this set.
    reopened_at: Mapped[datetime | None] = mapped_column(Timestamp)
    # The last re-check: {"result": "resolved" | "present" | "unavailable", "at", "commit", "line", "checked": [...], "note"}.
    recheck: Mapped[dict | None] = mapped_column(JSONB)
    raw: Mapped[dict | None] = mapped_column(JSONB)  # original engine output, masked
    # Deterministic rules that matched this same finding: [{"ruleId", "title", "message", "cwe"}]. Corroboration only: the
    # finding keeps its own tier and is counted once (a rule hit an engine already reported is never stored as a second finding).
    corroboration: Mapped[list | None] = mapped_column(JSONB)
    # Security engine only: {"steps": …, "code": …, "output": …}, masked. A finding is "validated" only
    # when the engine's sandbox produced and confirmed this proof of concept.
    poc: Mapped[dict | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = created_at()
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now(), onupdate=func.now())


class AiExplanation(Base):
    """What a finding means. Written by the scan's engine ("engine"), or on request by the assistant
    ("assistant"), then cached: the same finding fingerprint over the same file content is never asked twice."""

    __tablename__ = "ai_explanations"

    id: Mapped[uuid.UUID] = uuid_pk()
    finding_id: Mapped[uuid.UUID] = fk("findings.id")
    what: Mapped[str] = mapped_column(Text)  # Problem
    why: Mapped[str] = mapped_column(Text)  # Why it matters
    impact: Mapped[str] = mapped_column(Text)
    how_to_fix: Mapped[str] = mapped_column(Text)
    engine_version: Mapped[str | None] = mapped_column(Text)  # internal only, never shown in UI
    source: Mapped[str] = mapped_column(Text, default="engine", server_default="engine")
    attacker_view: Mapped[str | None] = mapped_column(Text)  # security findings only
    fingerprint: Mapped[str | None] = mapped_column(Text, index=True)  # cache key, with content_hash
    content_hash: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = created_at()
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now(), onupdate=func.now())


class FixSuggestion(Base):
    """A suggested change for one finding: a validated unified diff (secrets masked) for one file, and what
    became of it: rejected, or approved and turned into a branch and pull request on GitHub."""

    __tablename__ = "fix_suggestions"

    id: Mapped[uuid.UUID] = uuid_pk()
    finding_id: Mapped[uuid.UUID] = fk("findings.id")
    file_path: Mapped[str] = mapped_column(Text)
    diff: Mapped[str] = mapped_column(Text)  # unified diff, masked; empty when there is no automatic fix
    status: Mapped[str] = mapped_column(
        choice("fix_status", "suggested", "approved", "pr_opened", "merged", "closed", "reverted", "discarded", "rejected", "failed", "superseded", "no_fix"),
        default="suggested",
    )
    summary: Mapped[str] = mapped_column(Text, default="", server_default="")
    confidence: Mapped[str | None] = mapped_column(Text)  # high | medium | low
    validation: Mapped[dict | None] = mapped_column(JSONB)  # {"checks": [...], "flags": [...], "attempts": n}
    base_commit: Mapped[str | None] = mapped_column(Text)  # the commit the diff was written against
    content_hash: Mapped[str | None] = mapped_column(Text)  # of the file it was written against
    decided_by: Mapped[uuid.UUID | None] = fk("users.id", ondelete="SET NULL", nullable=True)
    decided_at: Mapped[datetime | None] = mapped_column(Timestamp)
    applied_ref: Mapped[str | None] = mapped_column(Text)
    branch: Mapped[str | None] = mapped_column(Text)
    pr_url: Mapped[str | None] = mapped_column(Text)
    pr_number: Mapped[int | None] = mapped_column(Integer)
    # What GitHub says became of the pull request (read by app.revert): the default-branch head the branch was cut from,
    # whether it was merged and as which commit, when it was closed (or discarded), and the pull request that reverts it.
    base_sha: Mapped[str | None] = mapped_column(Text)
    merged: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    merge_sha: Mapped[str | None] = mapped_column(Text)
    closed_at: Mapped[datetime | None] = mapped_column(Timestamp)
    reverted_at: Mapped[datetime | None] = mapped_column(Timestamp)
    revert_pr_url: Mapped[str | None] = mapped_column(Text)
    revert_pr_number: Mapped[int | None] = mapped_column(Integer)
    revert_state: Mapped[str | None] = mapped_column(Text)  # open | merged | closed, as GitHub last said
    branch_exists: Mapped[bool | None] = mapped_column(Boolean)  # null: not looked at yet
    synced_at: Mapped[datetime | None] = mapped_column(Timestamp)
    error: Mapped[str | None] = mapped_column(Text)  # why it failed (or why there is no automatic fix)
    created_at: Mapped[datetime] = created_at()
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now(), onupdate=func.now())


class ScanLog(Base):
    __tablename__ = "scan_logs"
    __table_args__ = (Index("ix_scan_logs_scan_job_id_id", "scan_job_id", "id"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    scan_job_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("scan_jobs.id", ondelete="CASCADE"))
    channel: Mapped[str] = mapped_column(choice("log_channel", "review", "security", "agents", "system"))
    level: Mapped[str] = mapped_column(choice("log_level", "info", "warn", "error"))
    message: Mapped[str] = mapped_column(Text)  # masked
    ts: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now())


class Report(Base):
    __tablename__ = "reports"
    __table_args__ = (UniqueConstraint("scan_job_id", "kind"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    scan_job_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("scan_jobs.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(choice("report_kind", "security", "final"))
    summary: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = created_at()


class ScanCache(Base):
    __tablename__ = "scan_cache"
    __table_args__ = (PrimaryKeyConstraint("repo_url", "commit_sha", "engine_versions_hash"),)

    repo_url: Mapped[str] = mapped_column(Text)
    commit_sha: Mapped[str] = mapped_column(Text)
    engine_versions_hash: Mapped[str] = mapped_column(Text)
    scan_job_id: Mapped[uuid.UUID] = fk("scan_jobs.id")


class AuditLog(Base):
    """Who did what, for actions that destroy data. No foreign keys: a row must outlive what it describes."""

    __tablename__ = "audit_log"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    ts: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now())
    user_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    action: Mapped[str] = mapped_column(Text)  # e.g. "repo.delete", "repo.delete.refused"
    target_id: Mapped[str | None] = mapped_column(Text)
    request_id: Mapped[str | None] = mapped_column(Text)
    origin: Mapped[str | None] = mapped_column(Text)
    detail: Mapped[dict | None] = mapped_column(JSONB)


class ModelUsage(Base):
    """Model tokens spent on an account's behalf, per day and kind of endpoint (cloud or local), from each response's
    usage (app.providers spend → app.usage flush). Never a provider, model or host: only the kind."""

    __tablename__ = "model_usage"
    __table_args__ = (PrimaryKeyConstraint("user_id", "day", "kind"),)

    user_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"))
    day: Mapped[datetime] = mapped_column(Date)
    kind: Mapped[str] = mapped_column(choice("model_kind", "cloud", "local"))
    tokens: Mapped[int] = mapped_column(BigInteger, default=0)


class TokenLedger(Base):
    """Model tokens per account and lane with the time they were spent, for the rolling usage limits (app.limits). A settled
    row is a real count (from each answer's usage, as model_usage); an unsettled one is a reservation held while a call runs."""

    __tablename__ = "token_ledger"
    __table_args__ = (Index("ix_token_ledger_user_lane_at", "user_id", "lane", "at"), Index("ix_token_ledger_provider_lane", "provider", "lane"))

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    # Empty: a call on no account's behalf, or the account has been deleted. Its tokens were still spent of the allowance.
    user_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    provider: Mapped[str | None] = mapped_column(Text, nullable=True)  # internal, never in an answer: set when the call drew on an allowance (app.allowance)
    lane: Mapped[str] = mapped_column(choice("ledger_lane", "scan", "assistant", "local"))  # local: counted here, limited by nothing
    tokens: Mapped[int] = mapped_column(BigInteger)
    settled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now())


class UsageLimitOverride(Base):
    """An admin's per-account limits (tokens); a blank one keeps the server default."""

    __tablename__ = "usage_limit_overrides"

    user_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    scan_5h: Mapped[int | None] = mapped_column(BigInteger)
    scan_7d: Mapped[int | None] = mapped_column(BigInteger)
    assistant_5h: Mapped[int | None] = mapped_column(BigInteger)
    assistant_7d: Mapped[int | None] = mapped_column(BigInteger)
    reason: Mapped[str] = mapped_column(Text)
    set_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now())


class Feedback(Base):
    """A bug report or other feedback from an account (app.feedback). Every text field is masked before it is stored; the
    diagnostics are a fixed set of fields, masked, never a token, key, cookie or repository code."""

    __tablename__ = "feedback"
    __table_args__ = (Index("ix_feedback_status_created_at", "status", "created_at"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = fk("users.id")
    type: Mapped[str] = mapped_column(choice("feedback_type", "bug", "feature", "account", "general"))
    status: Mapped[str] = mapped_column(choice("feedback_status", "new", "in_review", "planned", "done", "closed"), default="new", server_default="new")
    description: Mapped[str] = mapped_column(Text)
    steps: Mapped[str | None] = mapped_column(Text)
    diagnostics: Mapped[dict | None] = mapped_column(JSONB)
    email: Mapped[str | None] = mapped_column(Text)  # the account's email when it was sent (who to reply to)
    # not_configured (no SMTP) | queued | sent | failed: the notification and confirmation emails
    email_status: Mapped[str] = mapped_column(choice("feedback_email", "not_configured", "queued", "sent", "failed"), server_default="not_configured")
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now())
    created_at: Mapped[datetime] = created_at()


class FeedbackAttachment(Base):
    """A screenshot sent with feedback: re-encoded by the server (metadata stripped), PNG, JPEG or WebP, size-capped."""

    __tablename__ = "feedback_attachments"

    id: Mapped[uuid.UUID] = uuid_pk()
    feedback_id: Mapped[uuid.UUID] = fk("feedback.id")
    content_type: Mapped[str] = mapped_column(choice("attachment_type", "image/png", "image/jpeg", "image/webp"))
    data: Mapped[bytes] = mapped_column(LargeBinary)
    size: Mapped[int] = mapped_column(Integer)
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = created_at()


class FeedbackNote(Base):
    """An admin's internal note on a report, or a reply emailed to its sender (kind "reply"). Masked like the report."""

    __tablename__ = "feedback_notes"

    id: Mapped[uuid.UUID] = uuid_pk()
    feedback_id: Mapped[uuid.UUID] = fk("feedback.id")
    author_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))
    kind: Mapped[str] = mapped_column(choice("feedback_note_kind", "note", "reply"))
    text: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = created_at()


class AgentSession(Base):
    """One conversation with the chat assistant (app/agent) about one repository. `mode` is the privacy mode its model calls
    use (never looser than the repository's); `approval_mode` starts Manual for every session and only the API, with the
    user's confirmation, raises it."""

    __tablename__ = "agent_sessions"

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = fk("users.id")
    repository_id: Mapped[uuid.UUID] = fk("repositories.id")
    finding_id: Mapped[uuid.UUID | None] = fk("findings.id", ondelete="SET NULL", nullable=True)
    mode: Mapped[str] = mapped_column(choice("agent_mode", "cloud", "hybrid", "local"))
    approval_mode: Mapped[str] = mapped_column(choice("agent_approval_mode", "manual", "assisted", "full"), default="manual", server_default="manual")
    # Fast / Balanced / Thorough: the session's share of the step cap and token budget, never above the server's ceilings.
    effort: Mapped[str] = mapped_column(choice("agent_effort", "fast", "balanced", "thorough"), default="balanced", server_default="balanced")
    title: Mapped[str | None] = mapped_column(Text)  # the developer's name for it in History; blank = its first message
    summary: Mapped[str | None] = mapped_column(Text)  # the rolling summary of the messages older than the sliding window
    summary_upto: Mapped[datetime | None] = mapped_column(Timestamp)  # the newest message it covers
    token_budget: Mapped[int] = mapped_column(Integer)
    tokens_used: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    pr_cap: Mapped[int] = mapped_column(Integer)
    prs_opened: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    failures: Mapped[int] = mapped_column(Integer, default=0, server_default="0")  # tool failures in a row
    status: Mapped[str] = mapped_column(choice("agent_status", "idle", "running", "waiting", "stopped", "closed"), default="idle", server_default="idle")
    stop_requested: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    created_at: Mapped[datetime] = created_at()
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now(), onupdate=func.now())


class AgentMessage(Base):
    """A user message or the assistant's answer, masked before it is stored."""

    __tablename__ = "agent_messages"

    id: Mapped[uuid.UUID] = uuid_pk()
    session_id: Mapped[uuid.UUID] = fk("agent_sessions.id")
    role: Mapped[str] = mapped_column(choice("agent_role", "user", "assistant"))
    content: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = created_at()


class AgentAction(Base):
    """One tool call: its validated arguments and result summary (masked, size-capped), whether it needed approval, who
    approved it (a person, or the session's approval mode: `auto_approved`) and what happened."""

    __tablename__ = "agent_actions"

    id: Mapped[uuid.UUID] = uuid_pk()
    session_id: Mapped[uuid.UUID] = fk("agent_sessions.id")
    tool: Mapped[str] = mapped_column(Text)
    args: Mapped[dict] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(choice("agent_action_status", "proposed", "approved", "auto_approved", "rejected", "running", "done", "failed"))
    approval_required: Mapped[bool] = mapped_column(Boolean, default=False)
    approved_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    summary: Mapped[str | None] = mapped_column(Text)  # what will happen, as the approval card says it
    result: Mapped[dict | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = created_at()
    decided_at: Mapped[datetime | None] = mapped_column(Timestamp)
    finished_at: Mapped[datetime | None] = mapped_column(Timestamp)


class AgentPlan(Base):
    """A multi-step plan (for example "fix everything high and above"): ordered steps, each with its status."""

    __tablename__ = "agent_plans"

    id: Mapped[uuid.UUID] = uuid_pk()
    session_id: Mapped[uuid.UUID] = fk("agent_sessions.id")
    steps: Mapped[list] = mapped_column(JSONB)  # [{"title", "status": pending|running|done|skipped|failed, "findingId"?, "note"?}]
    created_at: Mapped[datetime] = created_at()
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now(), onupdate=func.now())


class ChangeSet(Base):
    """A one-shot fix by the assistant: one plan and one multi-file set of checked edits, which needs exactly one developer
    approval (in every approval mode) before anything reaches GitHub. Then: one codevision/fix-* branch, one commit per finding
    and one pull request; undo removes the whole pull request. `items` hold each finding's edit as hunks the developer accepts
    or rejects one by one; `dropped` the edits that failed a check (with the reason); `plan` what was fixed, skipped and left
    for a second run. Everything stored here is masked."""

    __tablename__ = "change_sets"

    id: Mapped[uuid.UUID] = uuid_pk()
    session_id: Mapped[uuid.UUID] = fk("agent_sessions.id")
    repository_id: Mapped[uuid.UUID] = fk("repositories.id")
    user_id: Mapped[uuid.UUID] = fk("users.id")
    status: Mapped[str] = mapped_column(
        choice("change_set_status", "building", "ready", "empty", "stopped", "failed", "pr_opened", "patch", "undone"), default="building", server_default="building"
    )
    scope: Mapped[str] = mapped_column(Text)
    plan: Mapped[dict | None] = mapped_column(JSONB)  # {"fix": [...], "skip": [...], "leftover": [...], "files": [...], "source", "summary"}
    items: Mapped[list | None] = mapped_column(JSONB)  # [{"findingId", "fixId", "title", "severity", "file", "summary", "verification", "hunks": [...]}]
    dropped: Mapped[list | None] = mapped_column(JSONB)  # [{"findingId", "title", "file", "reason"}]
    note: Mapped[str | None] = mapped_column(Text)  # why it stopped early, when it did
    branch: Mapped[str | None] = mapped_column(Text)
    pr_url: Mapped[str | None] = mapped_column(Text)
    pr_number: Mapped[int | None] = mapped_column(Integer)
    base_sha: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = created_at()
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now(), onupdate=func.now())


class PrApproval(Base):
    """The developer's approval of ONE pull request before it is opened: a fix, a one-shot change set or a source-control
    commit, bound to a digest of exactly what will be opened. Made only by an endpoint the developer's click calls (never by
    the assistant), used once, and it expires: every path that opens a pull request consumes one first (app.approvals)."""

    __tablename__ = "pr_approvals"

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = fk("users.id")
    kind: Mapped[str] = mapped_column(choice("pr_approval_kind", "fix", "change_set", "working_copy"))
    target_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True))
    digest: Mapped[str] = mapped_column(Text)  # sha256 of what the pull request will contain
    via: Mapped[str] = mapped_column(Text)  # where the click came from: review, assistant, source_control
    created_at: Mapped[datetime] = created_at()
    expires_at: Mapped[datetime] = mapped_column(Timestamp)
    used_at: Mapped[datetime | None] = mapped_column(Timestamp)


class WorkingCopy(Base):
    """A developer's edits to one repository, kept on the server until they are approved into a pull request (the source
    control view): each edited file as masked text, compared with the scanned copy; the hunks staged for the next commit; the
    commit message; the findings the changes fix (from an imported change set); and the last pull request it opened.
    Nothing here reaches GitHub before the developer's approval of exactly the staged changes (app.approvals)."""

    __tablename__ = "working_copies"
    __table_args__ = (UniqueConstraint("user_id", "repository_id"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = fk("users.id")
    repository_id: Mapped[uuid.UUID] = fk("repositories.id")
    base_commit: Mapped[str | None] = mapped_column(Text)  # the scanned commit the edits were made on
    files: Mapped[dict] = mapped_column(JSONB, default=dict)  # {path: {"content": masked text, "staged": [hunk ids]}}
    message: Mapped[str | None] = mapped_column(Text)
    finding_ids: Mapped[list] = mapped_column(JSONB, default=list)
    last_pr: Mapped[dict | None] = mapped_column(JSONB)  # {"number", "url", "branch", "files", "at"}
    created_at: Mapped[datetime] = created_at()
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now(), onupdate=func.now())


class FindingIssue(Base):
    """The GitHub issue opened for a finding (from its preview, on the developer's click). One per repository and finding
    fingerprint, so the same finding in a later scan links this issue instead of opening a duplicate."""

    __tablename__ = "finding_issues"
    __table_args__ = (UniqueConstraint("repository_id", "fingerprint"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = fk("users.id")
    repository_id: Mapped[uuid.UUID] = fk("repositories.id")
    fingerprint: Mapped[str] = mapped_column(Text)
    number: Mapped[int] = mapped_column(Integer)
    url: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = created_at()


class SarifUpload(Base):
    """A scan's findings uploaded to GitHub code scanning as SARIF (after the developer confirmed what becomes visible there),
    and what GitHub last said of it: pending (processing), complete or failed, with its errors."""

    __tablename__ = "sarif_uploads"

    id: Mapped[uuid.UUID] = uuid_pk()
    user_id: Mapped[uuid.UUID] = fk("users.id")
    repository_id: Mapped[uuid.UUID] = fk("repositories.id")
    scan_job_id: Mapped[uuid.UUID | None] = fk("scan_jobs.id", ondelete="SET NULL", nullable=True)
    github_id: Mapped[str] = mapped_column(Text)  # GitHub's id of the upload
    commit_sha: Mapped[str] = mapped_column(Text)
    ref: Mapped[str] = mapped_column(Text)
    results: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(Text, default="pending", server_default="pending")  # pending | complete | failed
    errors: Mapped[list | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = created_at()
    updated_at: Mapped[datetime] = mapped_column(Timestamp, server_default=func.now(), onupdate=func.now())


class EngineRun(Base):
    """One row per scan that ran the CodeVision Engine: each Worker's state, the coverage map and timings. Counters and
    kinds only — never a provider, model or host. Written by the pipeline at the end of a scan (app.engine.record)."""

    __tablename__ = "engine_runs"

    id: Mapped[uuid.UUID] = uuid_pk()
    scan_job_id: Mapped[uuid.UUID] = fk("scan_jobs.id", unique=True)
    workers: Mapped[dict | None] = mapped_column(JSONB)  # {kind: {status, message, findings, seconds, ...}}
    coverage: Mapped[dict | None] = mapped_column(JSONB)  # merged coverage summary (counts, not line lists)
    created_at: Mapped[datetime] = created_at()
