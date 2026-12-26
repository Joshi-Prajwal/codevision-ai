from functools import cached_property
from pathlib import Path
from typing import Literal

from cryptography.fernet import Fernet, MultiFernet
from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Config comes from the environment only. backend/.env.local is loaded for local dev;
    real environment variables override it. The LLM_* values are for the internal review
    engine only: they never reach the frontend, logs or the command line."""

    model_config = SettingsConfigDict(env_file=Path(__file__).parents[1] / ".env.local", extra="ignore")

    # production: docs off, secrets checked at startup (app/startup_checks.py), only the configured hosts answered. An https
    # BACKEND_URL counts as production too, so a forgotten setting can't leave a public server in development mode.
    app_env: Literal["development", "production"] = "development"
    database_url: str
    session_secret: str
    fernet_key: str
    fernet_old_keys: str = ""  # comma-separated, only during a rotation (docs/security/key-rotation.md)
    frontend_url: str
    backend_url: str
    # Scan queue (RQ) and live events (pub/sub).
    redis_url: str = "redis://localhost:6379/0"
    # Scans without a separate worker: the API starts an embedded scan worker thread (app/worker.py), and runs any job no
    # worker has taken within a few seconds itself (app/runner.py). false = only `python -m app.worker` runs scans.
    embedded_worker: bool = True
    # When an engine's container can't run here (no Docker, engine not installed, endpoint too small for the security
    # engine), the stage asks the model directly instead (app/direct.py). false = the stage fails and says why.
    builtin_analysis: bool = True
    # auto = the engines' containers when they can run, else the built-in analysis; builtin = always the built-in analysis
    # (no Docker, no engine installs; fast and predictable, but no sandbox proof).
    analysis_engine: Literal["auto", "builtin"] = "auto"
    github_client_id: str = ""
    github_client_secret: str = ""
    google_client_id: str = ""
    google_client_secret: str = ""
    # Shallow clones, one folder per repository. Must stay outside the project and any synced folder.
    clones_dir: Path = Path.home() / ".codevision" / "clones"
    # Code Review engine (OpenAI-compatible endpoint). Empty key = review stage skipped, honestly.
    llm_api_key: str = ""
    llm_api_base: str = "https://api.groq.com/openai/v1"
    llm_model: str = ""
    # Free-tier friendly limits: most important files first, a few per engine run.
    review_max_files: int = 12
    review_files_per_batch: int = 3
    review_token_budget: int = 200_000  # per scan, across all batches

    # Security engine (Strix). Its model endpoints come from the provider chain (app/providers.py); these tune the run.
    security_engine_enabled: bool = True  # SECURITY_ENGINE_ENABLED=false turns the security engine off for every scan
    security_llm_interval: float = 2.0  # minimum seconds between model requests (free-tier friendly pace)
    security_max_turns: int = 40  # model rounds per agent (Strix --max-turns): the step/iteration cap
    security_timeout_minutes: int = 25  # wall clock for the whole stage
    security_max_files: int = 150  # files handed to the engine, most important first
    security_max_bytes: int = 1_500_000  # and their total size
    security_sandbox_memory: str = "2g"  # the engine's sandbox container limits
    security_sandbox_cpus: float = 2.0
    security_sandbox_pids: int = 512
    security_sandbox_network: str = ""  # optional Docker network for the sandbox (Linux hosts: see engines/strix/README.md)
    security_cli: str = ""  # path to the strix executable; blank = the engine venv (python -m app.security install)

    # The engine Workers and their sandbox (app/engine). Each Worker can be turned off by name; the kill switch stops
    # every engine job at once. The Auditor's build phase is the only place a container gets network, and it can be
    # turned off on its own (then the Auditor audits the plain checkout, uncompiled).
    engine_kill_switch: bool = False  # ENGINE_KILL_SWITCH=true: refuse to start any engine Worker (the rules still run)
    engine_reviewer_enabled: bool = True  # ENGINE_REVIEWER_ENABLED
    engine_attacker_enabled: bool = True  # ENGINE_ATTACKER_ENABLED (the security engine; SECURITY_ENGINE_ENABLED also gates it)
    engine_auditor_enabled: bool = False  # ENGINE_AUDITOR_ENABLED: off by default (needs Docker and a build)
    engine_auditor_build: bool = True  # ENGINE_AUDITOR_BUILD=false: skip the build phase, audit the plain checkout
    engine_max_parallel: int = 1  # how many Workers the Lead runs at once (both are Docker- and model-heavy: 1 by default)
    engine_auditor_max_steps: int = 30  # the Auditor's structured-action step cap per scan
    engine_auditor_token_budget: int = 120_000  # tokens one Auditor run may spend (prompt + completion, from usage)
    engine_auditor_build_minutes: int = 20  # wall clock for the Auditor's build phase
    engine_auditor_timeout_minutes: int = 15  # wall clock for the Auditor's offline audit phase
    engine_sandbox_cpus: float = 2.0
    engine_sandbox_memory: str = "2g"
    engine_sandbox_pids: int = 512
    engine_sandbox_disk: str = ""  # per-container writable-layer cap (e.g. "2g"); blank where the storage driver can't
    engine_sandbox_timeout_seconds: int = 1500
    # Where the job gateway listens. Docker Desktop (Windows, macOS) forwards host.docker.internal to the host's loopback,
    # so 127.0.0.1 is reachable from the job gate and from nothing outside this machine. On Linux, host.docker.internal is
    # the Docker bridge address: set this to that address (e.g. 172.17.0.1) so the gate can reach the gateway.
    engine_gateway_bind: str = "127.0.0.1"

    # The kill switch (app/killswitch.py): stops new scans and every model call. An admin can also set it at /admin/kill-switch.
    kill_switch: bool = False
    # Rate limits (app/ratelimit.py). RATE_LIMIT_SCALE multiplies every budget. TRUSTED_PROXIES: comma-separated addresses or
    # networks of the reverse proxy; X-Forwarded-For is believed only from these. Empty: only the peer's address counts.
    rate_limit_enabled: bool = True
    rate_limit_scale: float = 1.0
    trusted_proxies: str = ""
    # Scan caps. Concurrent counts scans queued or running. The global queue is the most scans waiting or running on this server.
    scans_per_user_per_day: int = 30
    scans_concurrent_per_user: int = 1
    scans_global_queue: int = 40
    # Who may run the security engine on a public server: comma-separated verified emails. Outside production everyone may.
    # In production an empty list means admins only (the engine runs model-driven tools in a sandbox and spends the most).
    security_engine_allowed_emails: str = ""
    # How long clones and logs are kept once unused (python -m app.retention).
    retention_clone_days: int = 30
    retention_log_days: int = 90
    retention_audit_days: int = 365

    # The chat assistant (app/agent, Beta). AGENT_BETA_ENABLED=false turns it off everywhere; AGENT_AUTO_APPROVE_ENABLED=false
    # keeps every session in Manual (no Assisted or Full auto). Limits are per session or per message.
    agent_beta_enabled: bool = True
    agent_auto_approve_enabled: bool = True
    agent_max_steps: int = 6  # model steps per message in Manual and Assisted auto
    agent_max_steps_full_auto: int = 20  # and in Full auto
    agent_token_budget: int = 30_000  # tokens one session may spend (prompt + completion, from each answer's usage)
    agent_pr_cap: int = 3  # pull requests one session may open (a session can set 1 to 10)
    agent_turn_timeout_seconds: int = 180  # wall clock for one message's steps
    agent_model_timeout_seconds: int = 30  # one model endpoint's answer; an endpoint that stays silent longer is skipped
    head_poll_seconds: float = 4.0  # how often a watched branch's head is asked of GitHub (2 to 30; an unchanged branch is a free 304)
    agent_turn_input_tokens: int = 16_000  # what one model step of the assistant may send, the context of the turn included
    agent_summary_every: int = 12  # older messages (past the window) that start a new rolling summary
    agent_max_open_sessions: int = 5  # per user; starting another closes the oldest

    # Usage limits (app/limits.py): model tokens per account over a rolling 5-hour and a rolling 7-day window, per lane
    # ("scan": code review and security; "assistant": the chat assistant). An admin can override them per account.
    usage_limit_scan_5h: int = 400_000
    usage_limit_scan_7d: int = 2_000_000
    usage_limit_assistant_5h: int = 150_000
    usage_limit_assistant_7d: int = 600_000

    # The admin panel (/admin): accounts whose verified email is listed here (comma separated). Empty = no admins.
    admin_emails: str = ""

    # Feedback email (app/mail.py). Without SMTP_HOST feedback is only stored and shown in the admin panel.
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_user: str = ""
    smtp_password: str = ""
    smtp_from: str = ""
    feedback_admin_email: str = ""  # who receives the notification about new feedback

    @property
    def admins(self) -> set[str]:
        return {e.strip().lower() for e in self.admin_emails.split(",") if e.strip()}

    @property
    def smtp_configured(self) -> bool:
        return bool(self.smtp_host and self.smtp_from)

    @field_validator("frontend_url", "backend_url")
    @classmethod
    def _no_trailing_slash(cls, url: str) -> str:
        return url.rstrip("/")

    @property
    def security_engine_users(self) -> set[str]:
        return {e.strip().lower() for e in self.security_engine_allowed_emails.split(",") if e.strip()}

    @property
    def secure_cookies(self) -> bool:
        return self.backend_url.startswith("https://")

    @property
    def production(self) -> bool:
        return self.app_env == "production" or self.secure_cookies

    @cached_property
    def fernet(self) -> MultiFernet:
        """FERNET_KEY encrypts; FERNET_OLD_KEYS still decrypt, while `python -m app.rotate_keys` moves everything to the new one."""
        return MultiFernet([Fernet(k.strip()) for k in [self.fernet_key, *self.fernet_old_keys.split(",")] if k.strip()])


settings = Settings()
