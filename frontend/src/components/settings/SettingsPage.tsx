"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  Bell,
  ChevronDown,
  Cpu,
  Download,
  ExternalLink,
  KeyRound,
  Keyboard,
  Link2,
  Lock,
  LogOut,
  MessageSquare,
  Minus,
  Monitor,
  Palette,
  Plus,
  ScanSearch,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UserRound,
} from "lucide-react";
import { Avatar, Badge, Button, Checkbox, ErrorState, EvidenceBadge, GitHubMark, GoogleMark, Modal, SeverityBadge, Skeleton, Switch, severityMeta, toast } from "@/components/ui";
import * as api from "@/services/api";
import { timeAgo } from "@/lib/format";
import type { AccountInfo, AuthProvider, Engine, HealthDetails, Severity, UsageReport } from "@/lib/types";
import { saveSettings } from "@/lib/settings/save";
import { KeyboardShortcutsEditor } from "./KeyboardShortcutsEditor";
import { SettingsEditor } from "./SettingsEditor";
import { useSave } from "./useSave";
import { cn } from "@/lib/cn";
import { useApp, type ThemePref } from "@/store/app";
import { EDITOR_FONTS, FONT_SIZE, lineHeightFor, useSettings, type EditorFont } from "@/store/settings";
import { MODE_NOTES } from "@/components/repos/ModeChoice";
import { ReconnectGitHub } from "@/components/workspace/GitHubTrouble";
import type { GitHubPermissions } from "@/lib/types";
import { markGlassTouched } from "@/lib/glass";
import { GlassNote, GlassPreview, GlassSlider } from "./GlassEffect";
import { UsageLimitsPanels } from "./UsageLimits";
import { LocalModelCard } from "./LocalModelCard";
import { FeedbackForm } from "./FeedbackForm";

export type SectionId = "profile" | "connections" | "all" | "keyboard" | "appearance" | "analysis" | "notifications" | "usage" | "security" | "feedback";

const SECTIONS: { id: SectionId; label: string; icon: typeof UserRound }[] = [
  { id: "profile", label: "Profile", icon: UserRound },
  { id: "connections", label: "Connections", icon: Link2 },
  { id: "all", label: "All settings", icon: SlidersHorizontal },
  { id: "keyboard", label: "Keyboard shortcuts", icon: Keyboard },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "analysis", label: "Analysis", icon: ScanSearch },
  { id: "notifications", label: "Notifications", icon: Bell },
  { id: "usage", label: "Usage and limits", icon: Activity },
  { id: "security", label: "Security", icon: Lock },
  { id: "feedback", label: "Send feedback", icon: MessageSquare },
];

const isSection = (v: string | undefined): v is SectionId => SECTIONS.some((s) => s.id === v);
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "—");

// ── Form building blocks ─────────────────────────────────────

function SectionHead({ title, intro }: { title: string; intro: string }) {
  return (
    <header className="flex flex-col gap-1.5">
      <h2 className="text-title-2 font-semibold tracking-[-0.01em]">{title}</h2>
      <p className="text-body text-muted">{intro}</p>
    </header>
  );
}

function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cn("animate-rise divide-y divide-border rounded-md border border-border bg-surface", className)}>{children}</section>;
}

/** A labeled setting: title + help on the left, control on the right (stacks on narrow). */
function Row({ label, help, children, id, indent }: { label: string; help?: ReactNode; children: ReactNode; id: string; indent?: boolean }) {
  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4", indent && "sm:pl-19")}>
      <div className="flex min-w-0 max-w-xl flex-col gap-1">
        <span id={`${id}-label`} className="text-body font-medium">
          {label}
        </span>
        {help && (
          <span id={`${id}-help`} className="text-callout leading-relaxed text-muted">
            {help}
          </span>
        )}
      </div>
      {children}
    </div>
  );
}

function Select<T extends string>({ id, value, options, onChange, mono }: { id: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; mono?: boolean }) {
  return (
    <span className="relative w-full sm:w-48">
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-help`}
        className={cn(
          "h-8.5 w-full appearance-none rounded-field border border-border bg-bg pr-8 pl-3 text-body text-text outline-none transition-colors hover:border-border-strong focus-visible:border-focus",
          mono && "font-mono",
        )}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown size={14} className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-dim" aria-hidden />
    </span>
  );
}

/** Radio group styled as a segmented control. Arrow keys move the selection. */
function Segmented<T extends string>({ id, value, options, onChange }: { id: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = (i + d + options.length) % options.length;
    onChange(options[next].value);
    refs.current[next]?.focus();
  };
  return (
    <div role="radiogroup" aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} className="flex rounded-md border border-border bg-bg p-0.5">
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          tabIndex={value === o.value ? 0 : -1}
          onClick={() => onChange(o.value)}
          onKeyDown={(e) => onKey(e, i)}
          className={cn(
            "h-7 rounded-sm px-2.5 text-callout font-medium whitespace-nowrap transition-colors",
            value === o.value ? "bg-active text-text shadow-sm" : "text-muted hover:text-text",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Stepper({ id, value, min, max, onChange, unit }: { id: string; value: number; min: number; max: number; onChange: (v: number) => void; unit: string }) {
  const btn = "flex size-8.5 items-center justify-center text-muted transition-colors hover:bg-hover hover:text-text disabled:pointer-events-none disabled:opacity-40";
  return (
    <div className="flex w-full items-center gap-3 sm:w-auto">
      <input
        type="range"
        min={min}
        max={max}
        step={1}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-labelledby={`${id}-label`}
        aria-valuetext={`${value} ${unit}`}
        className="h-1 w-full cursor-pointer accent-(--accent) sm:w-28"
      />
      <div role="group" aria-labelledby={`${id}-label`} className="flex shrink-0 items-center overflow-hidden rounded-md border border-border bg-bg">
        <button type="button" aria-label="Smaller" disabled={value <= min} onClick={() => onChange(value - 1)} className={btn}>
          <Minus size={13} aria-hidden />
        </button>
        <output aria-live="polite" className="w-14 border-x border-border text-center font-mono text-body leading-8.5">
          {value} {unit}
        </output>
        <button type="button" aria-label="Larger" disabled={value >= max} onClick={() => onChange(value + 1)} className={btn}>
          <Plus size={13} aria-hidden />
        </button>
      </div>
    </div>
  );
}

function Toggle({ id, checked, onChange, disabled }: { id: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <Switch id={id} checked={checked} onChange={onChange} disabled={disabled} aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} />;
}

// ── Page ─────────────────────────────────────────────────────

/** "v1.2.0" for a release; a build name such as "development" as it is (not "vdevelopment"). */
const versionLabel = (v?: string) => (!v ? "…" : /^\d/.test(v) ? `v${v}` : v);

export function SettingsPage({ initialSection, initialJson, initialSetting }: { initialSection?: string; initialJson?: boolean; initialSetting?: string }) {
  const router = useRouter();
  const [section, setSection] = useState<SectionId>(isSection(initialSection) ? initialSection : "connections");
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // The command palette can deep-link a section while the page is open.
  const [json, setJson] = useState(!!initialJson && initialSection === "all");
  const [lastInitial, setLastInitial] = useState(`${initialSection}:${initialJson}`);
  if (`${initialSection}:${initialJson}` !== lastInitial) {
    setLastInitial(`${initialSection}:${initialJson}`);
    if (isSection(initialSection)) setSection(initialSection);
    setJson(!!initialJson && initialSection === "all");
  }

  const [accountError, setAccountError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    api.getAccount().then(
      (a) => live && (setAccount(a), setAccountError(false)),
      () => live && setAccountError(true),
    );
    return () => {
      live = false;
    };
  }, [attempt]);
  const retryAccount = () => {
    setAccountError(false);
    setAttempt((n) => n + 1);
  };

  const go = (id: SectionId) => {
    setSection(id);
    setJson(false);
    router.replace(`/settings?section=${id}`, { scroll: false });
  };
  const openJson = (open: boolean) => {
    setJson(open);
    router.replace(`/settings?section=all${open ? "&json=1" : ""}`, { scroll: false });
  };
  const onNavKey = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
    const to = e.key === "Home" ? 0 : e.key === "End" ? SECTIONS.length - 1 : d ? (i + d + SECTIONS.length) % SECTIONS.length : -1;
    if (to < 0) return;
    e.preventDefault();
    go(SECTIONS[to].id);
    tabRefs.current[to]?.focus();
  };

  return (
    <div className="flex min-h-full flex-col lg:flex-row">
      {/* Sub-nav: a column on desktop, a scrolling row on narrow widths */}
      <aside className="flex shrink-0 flex-col border-border lg:w-64 lg:border-r">
        <div className="flex items-baseline justify-between gap-3 px-4 pt-6 pb-3 sm:px-6 lg:pt-7">
          <h1 className="text-title-1 font-semibold tracking-[-0.01em]">Settings</h1>
          <span className="font-mono text-caption text-dim lg:hidden">{versionLabel(account?.version)}</span>
        </div>
        <div
          role="tablist"
          aria-label="Settings sections"
          aria-orientation="vertical"
          className="flex gap-1 overflow-x-auto border-b border-border px-3 pb-2 [scrollbar-width:none] sm:px-5 lg:flex-col lg:overflow-visible lg:border-0 lg:px-3"
        >
          {SECTIONS.map((s, i) => {
            const active = s.id === section;
            return (
              <button
                key={s.id}
                ref={(el) => {
                  tabRefs.current[i] = el;
                }}
                id={`settings-tab-${s.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`settings-panel-${s.id}`}
                tabIndex={active ? 0 : -1}
                onClick={() => go(s.id)}
                onKeyDown={(e) => onNavKey(e, i)}
                className={cn(
                  "flex h-9 shrink-0 items-center gap-2.5 rounded-md px-3 text-body whitespace-nowrap transition-colors",
                  active ? "bg-accent/12 font-medium text-text" : "text-muted hover:bg-hover hover:text-text",
                )}
              >
                <s.icon size={15} className={active ? "text-link" : undefined} aria-hidden />
                {s.label}
              </button>
            );
          })}
        </div>
        <p className="mt-auto hidden px-6 py-5 font-mono text-caption text-dim lg:block">
          {versionLabel(account?.version)} · workspace {account?.workspace ?? "…"}
        </p>
      </aside>

      <div
        role="tabpanel"
        id={`settings-panel-${section}`}
        aria-labelledby={`settings-tab-${section}`}
        tabIndex={-1}
        className="min-w-0 flex-1 px-4 py-6 outline-none sm:px-10 sm:py-8"
      >
        <div key={section} className="flex max-w-[760px] animate-fade flex-col gap-6">
          {section === "profile" && <ProfileSection />}
          {section === "connections" &&
            (accountError ? <AccountError title="Connections" onRetry={retryAccount} /> : <ConnectionsSection account={account} onAccount={setAccount} />)}
          {section === "all" && <SettingsEditor key={initialSetting} json={json} onJson={openJson} setting={initialSetting} />}
          {section === "keyboard" && <KeyboardShortcutsEditor />}
          {section === "appearance" && <AppearanceSection />}
          {section === "analysis" && <AnalysisSection />}
          {section === "notifications" && <NotificationsSection />}
          {section === "usage" && <UsageSection />}
          {section === "security" && (accountError ? <AccountError title="Security" onRetry={retryAccount} /> : <SecuritySection account={account} onAccount={setAccount} />)}
          {section === "feedback" && (
            <>
              <SectionHead title="Send feedback" intro="Report a bug, ask for a feature, or tell us anything else. The team reads every report." />
              <FeedbackForm appVersion={account?.version ?? ""} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Profile ──────────────────────────────────────────────────

function ProfileSection() {
  const router = useRouter();
  const user = useApp((s) => s.user);
  const signOut = useApp((s) => s.signOut);
  return (
    <>
      <SectionHead title="Profile" intro="Your identity comes from the account you signed in with." />
      <Panel>
        {user ? (
          <div className="flex flex-wrap items-center gap-4 px-5 py-5">
            <Avatar name={user.name} src={user.avatarUrl} size="lg" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="text-title-3 font-semibold">{user.name}</p>
              <p className="font-mono text-body text-muted">@{user.login}</p>
              {user.email && <p className="text-body text-muted">{user.email}</p>}
            </div>
            <Badge>Signed in with {user.provider === "github" ? "GitHub" : "Google"}</Badge>
          </div>
        ) : (
          <div className="flex items-center gap-4 px-5 py-5">
            <Skeleton className="size-14 rounded-full" />
            <Skeleton className="h-4 w-48" />
          </div>
        )}
        <Row id="profile-managed" label="Name and avatar" help={`Managed by ${user?.provider === "google" ? "Google" : "GitHub"}. Update them there and they refresh at your next sign-in.`}>
          <span className="text-callout text-dim">read-only</span>
        </Row>
        <Row id="profile-signout" label="Sign out" help="Ends this session on this device.">
          <Button
            variant="outline"
            icon={LogOut}
            onClick={async () => {
              await signOut();
              router.push("/login");
            }}
          >
            Sign out
          </Button>
        </Row>
      </Panel>
    </>
  );
}

// ── Connections ──────────────────────────────────────────────

const LINK_ERRORS: Record<string, string> = {
  in_use: "That account already signs in to another CodeVision account, so it wasn't linked here. Nothing was changed.",
  cancelled: "Connecting was cancelled. Nothing was changed.",
  not_configured: "That sign-in isn't set up on this server.",
  signed_out: "Your session ended before connecting finished. Sign in and try again.",
};
const PROVIDER_NAME = { github: "GitHub", google: "Google" } as const;

function ConnectionsSection({ account, onAccount }: { account: AccountInfo | null; onAccount: (a: AccountInfo) => void }) {
  const save = useSave();
  const router = useRouter();
  const user = useApp((s) => s.user);
  const repos = useApp((s) => s.repos);
  const defaultBranch = useSettings((s) => s["git.defaultBranch"]);
  const [methods, setMethods] = useState<api.SignInMethod[] | null>(null);
  const [scopesOpen, setScopesOpen] = useState(false);
  // Every GitHub permission, why it is asked for, and whether the connection has it (app.scopes), read when the list opens.
  const [perms, setPerms] = useState<GitHubPermissions | null>(null);
  const loadPerms = () => api.getGitHubPermissions().then(setPerms, () => setPerms(null));
  const openScopes = () => {
    setScopesOpen(true);
    void loadPerms();
  };
  const [confirm, setConfirm] = useState<AuthProvider | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.listSignInMethods().then((m) => live && setMethods(m), () => live && setMethods([]));
    // Back from the provider's consent screen (live): say what happened, once.
    const q = new URLSearchParams(window.location.search);
    const linked = q.get("linked");
    const failed = q.get("link_error");
    if (linked === "github" || linked === "google") toast(`${PROVIDER_NAME[linked]} connected`, { tone: "success", description: "You can now sign in with it too." });
    if (failed) toast("Couldn't connect", { tone: "error", description: LINK_ERRORS[failed] ?? "Nothing was changed." });
    if (linked || failed) router.replace("/settings?section=connections", { scroll: false });
    return () => {
      live = false;
    };
  }, [router]);

  if (!account || !user) return <SectionSkeleton title="Connections" />;
  const gh = account.github;
  const ghConnected = user.githubConnected && gh.connected;
  const branches = [...new Set(["main", "master", "develop", ...repos.flatMap((r) => r.branches)])].filter((b) => !b.includes("/")).slice(0, 8);
  const lastOne = (methods?.length ?? 0) <= 1;
  const missing = (["github", "google"] as const).filter((p) => methods && !methods.some((m) => m.provider === p));

  const disconnect = async (provider: AuthProvider) => {
    setBusy(`off-${provider}`);
    try {
      const next = await api.disconnectSignIn(provider);
      useApp.setState({ user: next });
      setMethods(await api.listSignInMethods());
      onAccount(await api.getAccount());
      toast(`${PROVIDER_NAME[provider]} disconnected`, {
        description: provider === "github" ? "Private repositories can no longer be read until you reconnect." : "You can no longer sign in with it.",
        tone: "success",
      });
      setConfirm(null);
    } catch (e) {
      toast(`Couldn't disconnect ${PROVIDER_NAME[provider]}`, { description: (e as Error).message, tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  const connect = async (provider: AuthProvider) => {
    setBusy(`on-${provider}`);
    const next = await api.connectSignIn(provider);
    useApp.setState({ user: next });
    setMethods(await api.listSignInMethods());
    onAccount(await api.getAccount());
    setBusy(null);
    toast(`${PROVIDER_NAME[provider]} connected`, { tone: "success" });
  };

  return (
    <>
      <SectionHead title="Connections" intro="Accounts CodeVision uses to read repositories, post reviews and sign you in." />

      {/* Sign-in methods: one account per person */}
      <Panel>
        <div className="flex flex-col gap-1 px-5 py-4">
          <h3 className="text-body font-medium">Sign-in methods</h3>
          <p className="text-callout leading-relaxed text-muted">
            Every way you can sign in to this one account. Signing in with GitHub or Google using the same verified email joins this account instead of creating a new one.
          </p>
        </div>
        <ul aria-label="Sign-in methods" className="divide-y divide-border">
          {methods === null && (
            <li className="px-5 py-3.5">
              <Skeleton className="h-4 w-56" />
            </li>
          )}
          {methods?.map((m) => {
            const Mark = m.provider === "github" ? GitHubMark : GoogleMark;
            return (
              <li key={m.provider} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-bg">
                  <Mark size={16} />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-body font-medium">{PROVIDER_NAME[m.provider]}</span>
                  <span className="truncate font-mono text-callout text-muted">
                    {m.login ? `@${m.login}` : (m.email ?? "")} · linked {day(m.linkedAt)}
                  </span>
                </div>
                {lastOne ? (
                  <Badge>Only way to sign in</Badge>
                ) : (
                  <Button variant="ghost" size="sm" onClick={() => setConfirm(m.provider)}>
                    Disconnect {PROVIDER_NAME[m.provider]}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
        {missing.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 px-5 py-3.5">
            {missing.map((p) => (
              <Button key={p} variant="outline" size="sm" icon={Link2} loading={busy === `on-${p}`} onClick={() => void connect(p)}>
                Connect {PROVIDER_NAME[p]}
              </Button>
            ))}
          </div>
        )}
      </Panel>

      {/* GitHub: repository access */}
      <Panel className="[animation-delay:60ms]">
        <div role="group" aria-label="GitHub connection" className="flex flex-wrap items-start gap-4 px-5 py-5">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-md border border-border bg-bg">
            <GitHubMark size={20} />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <p className="flex items-center gap-2.5">
              <span className="text-title-3 font-semibold">GitHub</span>
              {ghConnected && gh.health === "reconnect" ? (
                <Badge tone="warning">Reconnect needed</Badge>
              ) : ghConnected && gh.health === "unknown" ? (
                <Badge>Couldn&apos;t check</Badge>
              ) : ghConnected ? (
                <Badge tone="success">
                  <span className="size-1.5 rounded-full bg-success" aria-hidden />
                  Connected
                </Badge>
              ) : (
                <Badge>Not connected</Badge>
              )}
            </p>
            {ghConnected ? (
              <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-callout text-muted">
                <span className="text-text">@{gh.login}</span>
                {/* Only what is known: live mode has no organisation list or connection date. */}
                {gh.orgs.length > 0 && (
                  <>
                    <span className="text-border" aria-hidden>·</span>
                    <span>orgs: {gh.orgs.join(", ")}</span>
                  </>
                )}
                {gh.connectedAt && (
                  <>
                    <span className="text-border" aria-hidden>·</span>
                    <span>connected {day(gh.connectedAt)}</span>
                  </>
                )}
              </p>
            ) : (
              <p className="text-callout text-muted">Connect GitHub to review your private repositories and open fix pull requests.</p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {ghConnected ? (
              <>
                {gh.health === "reconnect" && (
                  <Button variant="primary" size="sm" icon={Link2} loading={busy === "on-github"} onClick={() => void connect("github")}>
                    Reconnect GitHub
                  </Button>
                )}
                <Button variant="secondary" size="sm" icon={KeyRound} onClick={openScopes}>
                  Permissions
                </Button>
                <a
                  href="https://github.com/settings/connections/applications"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border-strong px-2.5 text-callout text-text transition-colors hover:bg-hover"
                >
                  Manage access
                  <ExternalLink size={12} aria-hidden />
                  <span className="sr-only">(opens GitHub in a new tab)</span>
                </a>
                <Button variant="danger" size="sm" onClick={() => setConfirm("github")}>
                  Disconnect
                </Button>
              </>
            ) : (
              <Button variant="primary" size="sm" icon={Link2} loading={busy === "on-github"} onClick={() => void connect("github")}>
                Connect GitHub
              </Button>
            )}
          </div>
        </div>
        {ghConnected && gh.health && gh.health !== "connected" && (
          <p role="status" className="border-t border-border px-5 py-3 text-callout leading-relaxed text-muted">
            {gh.health === "reconnect"
              ? (gh.healthMessage ?? "GitHub rejected the saved access token.") + " Private repositories, fix pull requests and Undo need it."
              : "GitHub didn't answer just now, so the connection couldn't be checked. Try again in a minute."}
          </p>
        )}
        <Row
          id="gh-approval"
          label="Require approval before pushing fixes"
          indent
          help={
            <>
              <Lock size={11} className="mr-1 inline align-[-1px]" aria-hidden />
              Always on. Every fix is a diff you review — Approve, Reject or Review again. CodeVision never pushes on its own.
            </>
          }
        >
          <Toggle id="gh-approval" checked disabled onChange={() => {}} />
        </Row>
        <Row id="gh-branch" label="Default branch to review" help="Used when a pull request has no base set." indent>
          <Select id="gh-branch" mono value={defaultBranch} options={branches.map((b) => ({ value: b, label: b }))} onChange={(b) => save({ "git.defaultBranch": b }, "Default branch")} />
        </Row>
      </Panel>

      <p className="text-callout leading-relaxed text-dim">
        CodeVision signs in with GitHub or Google only — there are no passwords. Repository content is only ever read, by engines running in isolated containers, and is never used as instructions.
      </p>

      <Modal
        open={scopesOpen}
        onClose={() => setScopesOpen(false)}
        title="GitHub permissions"
        description="Each permission CodeVision can ask GitHub for, why, and whether your connection has it. One used by a single feature is asked for only when you first use that feature."
        footer={<Button onClick={() => setScopesOpen(false)}>Done</Button>}
      >
        {!perms ? (
          <Skeleton className="h-40" />
        ) : (
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
            {perms.features.map((f) => (
              <li key={f.id} className="flex flex-col gap-1.5 px-3.5 py-3">
                <span className="flex flex-wrap items-center gap-1.5">
                  {f.scopes.map((sc) => (
                    <code key={sc} className="w-fit rounded-xs border border-border bg-bg px-1.5 py-0.5 font-mono text-callout">
                      {sc}
                    </code>
                  ))}
                  <Badge tone={f.granted ? "success" : "neutral"}>{f.granted ? "Granted" : f.atSignIn ? "Not granted" : "Asked when first used"}</Badge>
                </span>
                <span className="text-body text-muted">{f.why}</span>
                {!f.granted && perms.connected && (
                  <span>
                    <ReconnectGitHub feature={f.atSignIn ? undefined : f.id} label={f.atSignIn ? "Reconnect GitHub" : "Grant it now"} onGranted={() => void loadPerms()} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Modal>

      <Modal
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={`Disconnect ${confirm ? PROVIDER_NAME[confirm] : ""}?`}
        description={
          confirm === "github"
            ? "You can no longer sign in with GitHub, and CodeVision stops reading your private repositories and can't open fix pull requests until you reconnect. Your review history stays."
            : "You can no longer sign in with Google. Your repositories and review history stay."
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy === `off-${confirm}`} onClick={() => confirm && void disconnect(confirm)}>
              Disconnect
            </Button>
          </>
        }
      >
        {confirm && lastOne && methods?.some((m) => m.provider === confirm) && (
          <p className="rounded-md border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-body text-warning">
            {PROVIDER_NAME[confirm]} is your only way to sign in. Connect another sign-in method first.
          </p>
        )}
      </Modal>
    </>
  );
}

// ── Appearance ───────────────────────────────────────────────

const THEMES: { value: ThemePref; label: string }[] = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "system", label: "System" },
];

/** A tiny mock of the IDE in a fixed theme (tokens --pv-*). */
function ThemeThumb({ tone }: { tone: "dark" | "light" }) {
  const v = tone === "dark" ? { bg: "bg-(--pv-dark-bg)", panel: "bg-(--pv-dark-panel)", line: "bg-(--pv-dark-line)" } : { bg: "bg-(--pv-light-bg)", panel: "bg-(--pv-light-panel)", line: "bg-(--pv-light-line)" };
  return (
    <span className={cn("flex h-full", v.bg)}>
      <span className="flex w-2/5 flex-col gap-1.5 p-2.5">
        <span className={cn("h-1 w-4/5 rounded-full", v.line)} />
        <span className={cn("h-1 w-3/5 rounded-full", v.line)} />
        <span className="h-1 w-3/5 rounded-full bg-accent" />
      </span>
      <span className={cn("flex flex-1 flex-col gap-1.5 p-2.5", v.panel)}>
        <span className={cn("h-1 w-3/5 rounded-full", v.line)} />
        <span className="h-1 w-2/5 rounded-full bg-ai" />
        <span className={cn("h-1 w-4/5 rounded-full", v.line)} />
      </span>
    </span>
  );
}

function AppearanceSection() {
  const save = useSave();
  const themePref = useApp((s) => s.themePref);
  const editorFont = useSettings((s) => s["editor.fontFamily"]);
  const fontSize = useSettings((s) => s["editor.fontSize"]);
  const reduceMotion = useSettings((s) => s["workbench.reduceMotion"]);
  const glassEffect = useSettings((s) => s["workbench.glassEffect"]);
  const themeRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const labelId = useId();

  const pickTheme = (pref: ThemePref) => {
    const label = THEMES.find((t) => t.value === pref)!.label;
    saveSettings({ "workbench.colorTheme": pref }).then(
      () => toast(`Theme: ${label}`, { tone: "success" }),
      (e: unknown) => toast("Couldn't save the theme", { tone: "error", description: e instanceof Error ? e.message : undefined }),
    );
  };
  const onThemeKey = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = (i + d + THEMES.length) % THEMES.length;
    pickTheme(THEMES[next].value);
    themeRefs.current[next]?.focus();
  };

  const fontStack = typeof document === "undefined" ? undefined : EDITOR_FONTS[editorFont].stack();

  return (
    <>
      <SectionHead title="Appearance" intro="Changes apply instantly and sync across your devices." />

      <Panel>
        <div className="flex flex-col gap-4 px-5 py-5">
          <div className="flex flex-col gap-1">
            <span id={labelId} className="text-body font-medium">
              Theme
            </span>
            <span className="text-callout text-muted">System follows your OS setting.</span>
          </div>
          <div role="radiogroup" aria-labelledby={labelId} className="grid gap-3 sm:grid-cols-3">
            {THEMES.map((t, i) => {
              const on = themePref === t.value;
              return (
                <button
                  key={t.value}
                  ref={(el) => {
                    themeRefs.current[i] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  onClick={() => pickTheme(t.value)}
                  onKeyDown={(e) => onThemeKey(e, i)}
                  className={cn(
                    "flex flex-col gap-2.5 rounded-md border p-2.5 text-left transition-colors",
                    on ? "border-accent ring-1 ring-accent" : "border-border hover:border-border-strong",
                  )}
                >
                  <span className="relative h-24 overflow-hidden rounded-sm border border-border">
                    {t.value === "system" ? (
                      <span className="absolute inset-0 flex">
                        <span className="relative w-1/2 overflow-hidden">
                          <span className="absolute inset-y-0 left-0 w-[200%]">
                            <ThemeThumb tone="dark" />
                          </span>
                        </span>
                        <span className="relative w-1/2 overflow-hidden">
                          <span className="absolute inset-y-0 right-0 w-[200%]">
                            <ThemeThumb tone="light" />
                          </span>
                        </span>
                      </span>
                    ) : (
                      <span className="absolute inset-0">
                        <ThemeThumb tone={t.value} />
                      </span>
                    )}
                  </span>
                  <span className="flex items-center gap-2 px-0.5 text-body font-medium">
                    <span className={cn("flex size-3.5 items-center justify-center rounded-full border", on ? "border-accent" : "border-border-stronger")} aria-hidden>
                      {on && <span className="size-1.75 rounded-full bg-accent" />}
                    </span>
                    {t.label}
                    {t.value === "system" && <Monitor size={13} className="ml-auto text-dim" aria-hidden />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </Panel>

      <Panel className="[animation-delay:60ms]">
        <Row id="editor-font" label="Editor font" help="Used for code, diffs and the terminal.">
          <Select
            id="editor-font"
            mono
            value={editorFont}
            options={(Object.keys(EDITOR_FONTS) as EditorFont[]).map((f) => ({ value: f, label: EDITOR_FONTS[f].label }))}
            onChange={(f) => save({ "editor.fontFamily": f }, "Editor font")}
          />
        </Row>
        <div>
          <Row id="font-size" label="Editor font size" help="Line height scales with size.">
            <Stepper id="font-size" value={fontSize} min={FONT_SIZE.min} max={FONT_SIZE.max} unit="px" onChange={(v) => save({ "editor.fontSize": v }, "Font size")} />
          </Row>
          {/* Live preview at the chosen font and size */}
          <figure className="mx-5 mb-5 overflow-hidden rounded-md border border-border bg-bg">
            <figcaption className="flex items-center justify-between border-b border-border px-3.5 py-1.5 font-mono text-caption text-dim">
              <span>preview · app/auth.py</span>
              <span>
                {fontSize}px / {lineHeightFor(fontSize)}px
              </span>
            </figcaption>
            <pre
              tabIndex={0}
              className="overflow-x-auto px-3.5 py-3 transition-[font-size,line-height] duration-150 ease-out"
              style={{ fontFamily: fontStack, fontSize, lineHeight: `${lineHeightFor(fontSize)}px` }}
              aria-label="Code preview"
            >
              <code>
                <span className="mr-5 inline-block w-5 text-right text-dim select-none">39</span>
                <span className="text-(--syntax-keyword)">def</span> <span className="text-(--syntax-function)">decode_token</span>
                <span className="text-muted">(</span>token<span className="text-muted">:</span> <span className="text-(--syntax-type)">str</span>
                <span className="text-muted">) -&gt;</span> <span className="text-(--syntax-type)">dict</span>
                <span className="text-muted">:</span>
                {"\n"}
                <span className="mr-5 inline-block w-5 text-right text-dim select-none">40</span>
                {"    "}
                <span className="text-(--syntax-keyword)">return</span> jwt<span className="text-muted">.</span>
                <span className="text-(--syntax-function)">decode</span>
                <span className="text-muted">(</span>token<span className="text-muted">,</span> SECRET<span className="text-muted">,</span> algorithms
                <span className="text-muted">=[</span>
                <span className="text-(--syntax-string)">&quot;HS256&quot;</span>
                <span className="text-muted">],</span> leeway<span className="text-muted">=</span>
                <span className="text-(--syntax-number)">30</span>
                <span className="text-muted">)</span>
              </code>
            </pre>
          </figure>
        </div>
        <div>
          <Row id="glass-effect" label="Glass effect" help="How frosted the shell, menus and dialogs look: 0 % is fully solid. Code and long text always stay solid.">
            <GlassSlider id="glass-effect" value={glassEffect} onChange={(v) => { markGlassTouched(); save({ "workbench.glassEffect": v }, "Glass effect"); }} />
          </Row>
          <GlassNote value={glassEffect} />
          <GlassPreview />
        </div>
        <Row id="reduce-motion" label="Reduce motion" help="Turns off panel transitions, pulsing status dots and the streaming caret.">
          <Toggle id="reduce-motion" checked={reduceMotion} onChange={(v) => save({ "workbench.reduceMotion": v }, "Reduce motion")} />
        </Row>
      </Panel>
    </>
  );
}

// ── Analysis ─────────────────────────────────────────────────

const THRESHOLDS: { value: Severity; label: string }[] = [
  { value: "info", label: "All" },
  { value: "low", label: "Low+" },
  { value: "medium", label: "Medium+" },
  { value: "high", label: "High+" },
  { value: "critical", label: "Critical" },
];

function AnalysisSection() {
  const save = useSave();
  const engines = useSettings((s) => s["analysis.defaultEngines"]);
  const minSeverity = useSettings((s) => s["analysis.severityToShow"]);
  const liveTargets = useSettings((s) => s["analysis.liveTargetTesting"]);
  const rulePack = useSettings((s) => s["analysis.rulePack"]);
  const assistantEnabled = useSettings((s) => s["assistant.enabled"]);
  const assistantAutoModes = useSettings((s) => s["assistant.autoModes"]);
  const autoUpdate = useSettings((s) => s["git.autoUpdateAfterMerge"]);
  const privacyMode = useSettings((s) => s["privacy.defaultMode"]);
  const cloudFallback = useSettings((s) => s["privacy.cloudFallback"]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [owns, setOwns] = useState(false);

  const toggleEngine = (e: Engine, on: boolean) => {
    const next = on ? [...new Set([...engines, e])] : engines.filter((x) => x !== e);
    if (next.length === 0) {
      toast("Keep at least one engine on", { tone: "error" });
      return;
    }
    save({ "analysis.defaultEngines": next }, "Default engines");
  };

  return (
    <>
      <SectionHead title="Analysis" intro="Defaults for new scans and what the workspace shows." />

      <Panel>
        <Row id="engine-review" label="Code review" help="Bugs, code smells and maintainability — the review engine.">
          <Toggle id="engine-review" checked={engines.includes("review")} onChange={(v) => toggleEngine("review", v)} />
        </Row>
        <Row id="engine-security" label="Security" help="Vulnerabilities — the security engine. Where the server has a sandbox, it also tries to prove them.">
          <Toggle id="engine-security" checked={engines.includes("security")} onChange={(v) => toggleEngine("security", v)} />
        </Row>
        <Row id="rule-pack" label="Deterministic rules" help="A small set of pattern rules (no model) that run after the engines on every scan. They cover only a few common patterns.">
          <Toggle id="rule-pack" checked={rulePack} onChange={(v) => save({ "analysis.rulePack": v }, "Deterministic rules")} />
        </Row>
        <Row id="assistant-enabled" label="Assistant (Beta)" help="The coding assistant in the chat panel. It reads the repository, proposes checked fixes and opens pull requests only with your approval.">
          <Toggle id="assistant-enabled" checked={assistantEnabled} onChange={(v) => save({ "assistant.enabled": v }, "Assistant")} />
        </Row>
        <Row id="assistant-auto" label="Allow the assistant's auto modes" help="Off keeps every session in Manual: each costly or writing step waits for your click. On lets you turn on Assisted or Full auto per session, after a confirmation." indent>
          <Toggle id="assistant-auto" checked={assistantAutoModes} disabled={!assistantEnabled} onChange={(v) => save({ "assistant.autoModes": v }, "Assistant auto modes")} />
        </Row>
        <Row id="auto-update" label="Update to latest after a fix is merged" help="When Refresh from GitHub sees a CodeVision fix pull request merged, scan the new commit right away: only the changed files are reviewed again, and nothing is marked Resolved without a re-check.">
          <Toggle id="auto-update" checked={autoUpdate} onChange={(v) => save({ "git.autoUpdateAfterMerge": v }, "Update after merge")} />
        </Row>
        <Row id="privacy-mode" label="Default privacy mode" help={<>{MODE_NOTES[privacyMode]} Used for public repositories you add; a private repository always asks.</>}>
          <Segmented
            id="privacy-mode"
            value={privacyMode}
            options={[
              { value: "cloud", label: "Cloud" },
              { value: "hybrid", label: "Hybrid" },
              { value: "local", label: "Local" },
            ]}
            onChange={(v) => save({ "privacy.defaultMode": v }, "Default privacy mode")}
          />
        </Row>
        {privacyMode === "hybrid" && (
          <Row id="cloud-fallback" indent label="Allow cloud steps for private code by default" help="The verifier and fix proposals may send masked, size-capped excerpts of a private repository to a cloud service approved for private code.">
            <Toggle id="cloud-fallback" checked={cloudFallback} onChange={(v) => save({ "privacy.cloudFallback": v }, "Cloud steps")} />
          </Row>
        )}
        <Row
          id="threshold"
          label="Severity to show"
          help={
            minSeverity === "info" ? (
              "The workspace shows every finding. Reports always include every finding."
            ) : (
              <>
                The workspace hides findings below <span className={cn("font-medium", severityMeta[minSeverity].text)}>{severityMeta[minSeverity].label}</span>. Reports always
                include every finding.
              </>
            )
          }
        >
          <Segmented id="threshold" value={minSeverity} options={THRESHOLDS} onChange={(v) => save({ "analysis.severityToShow": v }, "Severity threshold")} />
        </Row>
        <Row
          id="live-targets"
          label="Test live apps I own"
          help={
            LIVE
              ? "Not available: the security engine analyses source code only and never probes a deployed app."
              : "Off by default. When on, the security engine may probe a deployed app you confirm you own. Pasted repositories are always analysed as source only."
          }
        >
          <Toggle
            id="live-targets"
            disabled={LIVE}
            checked={LIVE ? false : liveTargets}
            onChange={(v) => {
              if (v) {
                setOwns(false);
                setConfirmOpen(true);
              } else save({ "analysis.liveTargetTesting": false }, "Live-app testing");
            }}
          />
        </Row>
      </Panel>

      <aside className="flex animate-rise gap-3.5 rounded-md border border-border bg-bg p-4.5 [animation-delay:60ms]">
        <Cpu size={18} className="mt-0.5 shrink-0 text-muted" aria-hidden />
        <div className="flex flex-col gap-1">
          <p className="text-body font-medium">CodeVision&apos;s analysis engine runs internally</p>
          <p className="text-callout leading-relaxed text-muted">
            It&apos;s a hybrid engine — partly local, partly inside isolated containers — managed by CodeVision. There is no model or key to configure. Secrets found in your code are masked
            before anything is analysed.
          </p>
        </div>
      </aside>

      <LocalModelCard />

      <Modal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title="Test live apps you own?"
        description="The security engine will send test requests to deployed apps you point it at. Only do this for apps you own or have written permission to test."
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={ShieldCheck}
              disabled={!owns}
              onClick={() => {
                save({ "analysis.liveTargetTesting": true }, "Live-app testing");
                setConfirmOpen(false);
              }}
            >
              Turn on
            </Button>
          </>
        }
      >
        <Checkbox checked={owns} onChange={setOwns}>
          I own these apps or have written permission to test them.
        </Checkbox>
      </Modal>
    </>
  );
}

// ── Notifications ────────────────────────────────────────────

function NotificationsSection() {
  const save = useSave();
  const notify = {
    scanCompleted: useSettings((s) => s["notifications.scanCompleted"]),
    criticalFinding: useSettings((s) => s["notifications.criticalFinding"]),
    validationDone: useSettings((s) => s["notifications.validationDone"]),
  };
  const set = (key: keyof typeof notify, on: boolean) => save({ [`notifications.${key}`]: on }, "Notifications");
  return (
    <>
      <SectionHead title="Notifications" intro="In-app only — the bell and toasts. No email or push notifications." />
      <Panel>
        <Row id="n-scan" label="Scan completed" help="When a queued repository finishes both engines.">
          <Toggle id="n-scan" checked={notify.scanCompleted} onChange={(v) => set("scanCompleted", v)} />
        </Row>
        <Row id="n-critical" label="Critical finding" help={LIVE ? "When a finished scan reports a critical issue." : "As soon as a scan reports a critical issue, even mid-scan."}>
          <Toggle id="n-critical" checked={notify.criticalFinding} onChange={(v) => set("criticalFinding", v)} />
        </Row>
        <Row id="n-validation" label="Validation done" help="When a sandbox validation of a finding or fix finishes.">
          <Toggle id="n-validation" checked={notify.validationDone} onChange={(v) => set("validationDone", v)} />
        </Row>
      </Panel>
    </>
  );
}

// ── Security ─────────────────────────────────────────────────

const DELETE_PHRASE = "delete my account";

function SecuritySection({ account, onAccount }: { account: AccountInfo | null; onAccount: (a: AccountInfo) => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const typedId = useId();
  if (!account) return <SectionSkeleton title="Security" />;
  const others = account.sessions.filter((s) => !s.current);

  const revoke = async (id: string | "others") => {
    setBusy(id);
    const sessions = id === "others" ? await api.revokeOtherSessions() : await api.revokeSession(id);
    onAccount({ ...account, sessions });
    setBusy(null);
    toast(id === "others" ? "Signed out of other sessions" : "Session signed out", { tone: "success" });
  };

  return (
    <>
      <SectionHead title="Security" intro="Where you're signed in, and your account." />
      <Panel>
        <div className="flex items-center justify-between gap-3 px-5 py-4">
          <h3 className="text-body font-medium">Active sessions</h3>
          <Button variant="outline" size="sm" icon={LogOut} disabled={others.length === 0} loading={busy === "others"} onClick={() => revoke("others")}>
            Sign out other sessions
          </Button>
        </div>
        <ul aria-label="Active sessions" className="divide-y divide-border">
          {LIVE && account.sessions.length === 0 && (
            <li className="px-5 py-3.5 text-callout text-muted">A list of your sessions isn&apos;t available yet. Sign out from the account menu to end this one.</li>
          )}
          {account.sessions.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
              <Monitor size={16} className="shrink-0 text-muted" aria-hidden />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-body">{s.device}</span>
                <span className="text-callout text-muted">
                  {s.location} · {s.current ? "active now" : `last active ${timeAgo(s.lastActiveAt)}`}
                </span>
              </div>
              {s.current ? (
                <Badge tone="neutral">This device</Badge>
              ) : (
                <Button variant="ghost" size="sm" loading={busy === s.id} onClick={() => revoke(s.id)}>
                  Sign out
                </Button>
              )}
            </li>
          ))}
        </ul>
      </Panel>

      <Panel className="[animation-delay:40ms]">
        <Row
          id="export-data"
          label="Export my data"
          help={
            <>
              Everything stored about you as JSON: account, sign-in methods, settings, repositories, scans, findings, fixes, reports, consents and your audit log. Access
              tokens are never included and secrets stay masked.{!LIVE && " This prototype exports its sample data."}
            </>
          }
        >
          <Button
            variant="outline"
            icon={Download}
            loading={busy === "export"}
            onClick={async () => {
              setBusy("export");
              try {
                await api.exportMyData();
                toast("Your data was downloaded", { tone: "success" });
              } catch (e) {
                toast("Couldn't export your data", { tone: "error", description: (e as Error).message });
              } finally {
                setBusy(null);
              }
            }}
          >
            Export my data
          </Button>
        </Row>
      </Panel>

      <section aria-labelledby="danger-title" className="animate-rise rounded-md border border-error/35 bg-error/[.04] [animation-delay:60ms]">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4.5">
          <div className="flex max-w-xl flex-col gap-1">
            <h3 id="danger-title" className="text-body font-semibold text-error">
              Delete my account and data
            </h3>
            <p id="danger-help" className="text-callout leading-relaxed text-muted">
              Permanently removes your CodeVision account and everything stored for it. This can&apos;t be undone. Branches and pull requests on GitHub are not touched.
            </p>
          </div>
          <Button
            variant="danger"
            icon={Trash2}
            aria-describedby="danger-help"
            onClick={() => {
              setTyped("");
              setDeleteOpen(true);
            }}
          >
            Delete my account
          </Button>
        </div>
      </section>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        icon={Trash2}
        title="Delete your account and all its data?"
        description="This can't be undone. Export your data first if you want a copy."
        width={560}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={typed.trim().toLowerCase() !== DELETE_PHRASE}
              loading={busy === "delete"}
              onClick={async () => {
                setBusy("delete");
                try {
                  await api.deleteAccount();
                  useApp.setState({ user: null });
                  toast("Your account and data were deleted", { tone: "success" });
                  router.push("/login");
                } catch (e) {
                  toast("Couldn't delete your account", { tone: "error", description: (e as Error).message });
                  setBusy(null);
                }
              }}
            >
              Delete everything
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3.5 text-body leading-relaxed text-muted">
          <p>Deleted at once:</p>
          <ul className="flex list-disc flex-col gap-1 pl-5">
            <li>your account, sign-in methods, settings, consents and sessions</li>
            <li>every repository you added, the copies of their files, and all scans, findings, explanations, fixes and reports</li>
            <li>scan scratch files and cached answers, and the stored GitHub access token</li>
          </ul>
          <p>
            Kept: one minimal audit record that an account was deleted (no name or email). <strong className="text-text">Not touched:</strong> branches and pull requests
            CodeVision opened on GitHub. Close or delete them on GitHub if you want them gone.
          </p>
          <label htmlFor={typedId} className="flex flex-col gap-1.5 text-text">
            <span>
              Type <span className="font-mono">{DELETE_PHRASE}</span> to confirm
            </span>
            <input
              id={typedId}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="h-9 rounded-field border border-border-strong bg-bg px-3 font-mono text-body text-text outline-none focus-visible:border-focus"
            />
          </label>
        </div>
      </Modal>
    </>
  );
}

function AccountError({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <>
      <SectionHead title={title} intro="Your linked accounts and sessions couldn't be loaded." />
      <ErrorState
        title="Couldn't load your account"
        description="Nothing was changed. Check your connection and try again."
        onRetry={onRetry}
        className="rounded-md border border-border bg-surface"
      />
    </>
  );
}

function SectionSkeleton({ title }: { title: string }) {
  return (
    <div className="flex flex-col gap-4" role="status" aria-busy="true" aria-label={`Loading ${title}`}>
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-3.5 w-80 max-w-full" />
      <Skeleton className="h-40 rounded-md" />
      <Skeleton className="h-28 rounded-md" />
    </div>
  );
}

// ── Usage ────────────────────────────────────────────────────

const FIX_LABEL: Record<string, string> = {
  suggested: "Suggested",
  approved: "Approved",
  pr_opened: "Pull request open",
  merged: "Merged",
  closed: "Closed",
  reverted: "Reverted",
  discarded: "Discarded",
  rejected: "Rejected",
  superseded: "Superseded",
  failed: "Failed",
  no_fix: "No fix found",
};
const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];

/** "keys available 2 of 3": how many model keys could answer right now (a key resting after a limit, or rejected, is not). */
const keysHint = (k?: { available: number; total: number }) => (!k ? undefined : k.total ? `keys available ${k.available} of ${k.total}` : "no keys configured");
const seconds = (s: number | null) => (s === null ? "—" : s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);
const percent = (r: number | null) => (r === null ? "—" : `${(r * 100).toFixed(r < 0.1 && r > 0 ? 1 : 0)}%`);
const compact = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const shortDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

/** Every day of the period, oldest first (UTC dates, as the API counts them). */
function periodDays(since: string, days: number): string[] {
  const start = Date.parse(`${since}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => new Date(start + i * 86_400_000).toISOString().slice(0, 10));
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-5 py-4">
      <span className="text-callout text-muted">{label}</span>
      <span className="font-mono text-title-1 leading-tight font-semibold tabular-nums">{value}</span>
      {hint && <span className="text-caption text-dim">{hint}</span>}
    </div>
  );
}

/** One series per day as bars on a shared baseline, a hover tooltip per bar, and the numbers as a table. */
function DayBars({ title, days, values, max, unit }: { title: string; days: string[]; values: number[]; max: number; unit: (n: number) => string }) {
  const top = Math.max(1, max);
  return (
    <figure className="flex flex-col gap-2 px-5 py-4">
      <figcaption className="flex items-baseline justify-between gap-3">
        <span className="text-body font-medium">{title}</span>
        <span className="font-mono text-caption text-dim">max {unit(max)}</span>
      </figcaption>
      <div role="img" aria-label={`${title}: ${unit(values.reduce((a, b) => a + b, 0))} over ${days.length} days`} className="flex h-24 items-end gap-0.5 border-b border-border">
        {values.map((v, i) => (
          <div key={days[i]} className="group relative flex h-full flex-1 items-end">
            {v > 0 && <div className="w-full rounded-t-[4px] bg-muted" style={{ height: `${Math.max(4, (v / top) * 100)}%` }} />}
            <span className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 glass-popover rounded-sm border border-border px-2 py-1 font-mono text-caption whitespace-nowrap text-text group-hover:block">
              {shortDay(days[i])} · {unit(v)}
            </span>
          </div>
        ))}
      </div>
      <div className="flex justify-between font-mono text-caption text-dim">
        <span>{shortDay(days[0])}</span>
        <span className="font-sans">Days in UTC: counts are kept per UTC day</span>
        <span>{shortDay(days[days.length - 1])}</span>
      </div>
      <details className="text-callout">
        <summary className="cursor-pointer text-muted hover:text-text">Show as a table</summary>
        <table className="mt-2 w-full max-w-xs font-mono text-callout">
          <thead>
            <tr className="text-left text-muted">
              <th className="py-1 font-medium">Day</th>
              <th className="py-1 text-right font-medium">{title}</th>
            </tr>
          </thead>
          <tbody>
            {days.map((d, i) =>
              values[i] > 0 ? (
                <tr key={d} className="border-t border-border">
                  <td className="py-1">{d}</td>
                  <td className="py-1 text-right tabular-nums">{unit(values[i])}</td>
                </tr>
              ) : null,
            )}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

function CountRow({ label, count }: { label: ReactNode; count: number }) {
  return (
    <div className="flex items-center justify-between gap-4 px-5 py-2.5">
      {label}
      <span className="font-mono text-body tabular-nums">{count}</span>
    </div>
  );
}

type HealthTone = "success" | "warning" | "error" | "neutral";

function healthRows(h: HealthDetails): { name: string; tone: HealthTone; text: string }[] {
  const w = h.worker;
  const worker: { tone: HealthTone; text: string } =
    w.registered === null
      ? { tone: "neutral", text: "Unknown (Redis didn't answer)" }
      : w.registered > 0
        ? { tone: "success", text: `Running${w.lastHeartbeatSeconds !== null ? ` · heartbeat ${w.lastHeartbeatSeconds}s ago` : ""}` }
        : w.apiRunsScans
          ? { tone: "neutral", text: "No separate worker: the API runs scans" }
          : { tone: "warning", text: "No worker running: scans wait in the queue" };
  const answering = (ok: boolean): { tone: HealthTone; text: string } => (ok ? { tone: "success", text: "Answering" } : { tone: "error", text: "Not answering" });
  return [
    { name: "Database", ...answering(h.database === "ok") },
    { name: "Redis (queue and live updates)", ...answering(h.redis === "ok") },
    { name: "Scan worker", ...worker },
    {
      name: "Docker (engine containers)",
      ...(h.engine?.sandbox === "not used"
        ? { tone: "neutral" as const, text: "Not used: this server uses the built-in analysis" }
        : h.docker === "ok"
        ? { tone: "success" as const, text: "Running" }
        : { tone: "warning" as const, text: h.docker === "not installed" ? "Not installed: the built-in analysis is used" : "Not running: the built-in analysis is used" }),
    },
    {
      name: "Local model",
      ...(h.localModel === "available"
        ? { tone: "success" as const, text: "Answering" }
        : h.localModel === "not detected"
          ? { tone: "neutral" as const, text: "Not responding" }
          : { tone: "neutral" as const, text: "Not set up" }),
    },
  ];
}

function UsageSection() {
  const [data, setData] = useState<UsageReport | null>(null);
  const [health, setHealth] = useState<HealthDetails | "failed" | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    api.getUsage().then(
      (d) => live && (setData(d), setFailed(false)),
      () => live && setFailed(true),
    );
    api.getHealthDetails().then(
      (h) => live && setHealth(h),
      () => live && setHealth("failed"),
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  const intro = "Your plan and usage limits, and your scans, findings, fixes and model use, from what CodeVision has stored for your account.";
  if (failed)
    return (
      <>
        <SectionHead title="Usage and limits" intro={intro} />
        <ErrorState
          title="Couldn't load your usage"
          description="Nothing was changed. Check your connection and try again."
          onRetry={() => {
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
          className="rounded-md border border-border bg-surface"
        />
      </>
    );
  if (!data) return <SectionSkeleton title="Usage and limits" />;

  const days = periodDays(data.since, data.days);
  const scansBy = new Map(data.scans.perDay.map((d) => [d.day, d.count]));
  const tokensBy = new Map(data.tokens.perDay.map((d) => [d.day, d]));
  const cloud = days.map((d) => tokensBy.get(d)?.cloud ?? 0);
  const local = days.map((d) => tokensBy.get(d)?.local ?? 0);
  const tokenMax = Math.max(0, ...cloud, ...local);
  const tiers = data.findings.byTier;
  const fixes = Object.entries(data.fixes.byStatus).filter(([, n]) => n > 0);
  const s = data.scans;
  const repos = data.findings.repositories;

  return (
    <>
      <SectionHead title="Usage and limits" intro={intro} />
      {!LIVE && data.sample && (
        <p className="flex items-center gap-2 text-callout text-muted">
          <Badge tone="warning">Sample data</Badge> Mock mode: these numbers are not from a real account.
        </p>
      )}
      {data.limits && <UsageLimitsPanels limits={data.limits} />}

      <Panel>
        <div className="grid grid-cols-2 sm:grid-cols-4">
          <Stat label={`Scans, last ${data.days} days`} value={String(s.total)} hint={`${s.finished} finished`} />
          <Stat label="Average duration" value={seconds(s.averageSeconds)} hint={s.done ? `of ${s.done} completed` : "no completed scans"} />
          <Stat label="Failed" value={percent(s.failureRate)} hint={s.finished ? `${s.failed} of ${s.finished} finished` : "nothing finished yet"} />
          <Stat label="Cancelled" value={percent(s.cancelRate)} hint={s.finished ? `${s.cancelled} of ${s.finished} finished` : "nothing finished yet"} />
        </div>
        <Row id="usage-queue" label="Queue now" help="Your scans waiting for a worker, and the ones running.">
          <span className="font-mono text-body tabular-nums">
            {data.queue.queued} queued · {data.queue.running} running
          </span>
        </Row>
        {s.total ? (
          <DayBars
            title="Scans per day"
            days={days}
            values={days.map((d) => scansBy.get(d) ?? 0)}
            max={Math.max(0, ...data.scans.perDay.map((d) => d.count))}
            unit={(n) => `${n} scan${n === 1 ? "" : "s"}`}
          />
        ) : (
          <p className="px-5 py-4 text-body text-muted">No scans in the last {data.days} days.</p>
        )}
      </Panel>

      <Panel>
        <div className="px-5 pt-4 pb-3">
          <h3 className="text-body font-medium">Open findings</h3>
          <p className="text-callout text-muted">
            {repos ? `From the latest completed scan of each of your ${repos} scanned repositor${repos === 1 ? "y" : "ies"}.` : "No completed scans yet, so there is nothing to count."}
          </p>
        </div>
        {repos > 0 && (
          <div className="grid sm:grid-cols-2">
            <div className="flex flex-col py-1.5">
              <CountRow label={<EvidenceBadge evidence="deterministic" />} count={tiers.deterministic} />
              <CountRow label={<EvidenceBadge evidence="ai" />} count={tiers.ai_suggestion} />
              <CountRow label={<EvidenceBadge evidence="validated" />} count={tiers.validated} />
            </div>
            <div className="flex flex-col border-border py-1.5 max-sm:border-t sm:border-l">
              {SEVERITIES.map((sev) => (
                <CountRow key={sev} label={<SeverityBadge severity={sev} />} count={data.findings.bySeverity[sev] ?? 0} />
              ))}
            </div>
          </div>
        )}
      </Panel>

      <Panel>
        <div className="px-5 pt-4 pb-3">
          <h3 className="text-body font-medium">Fixes</h3>
          <p className="text-callout text-muted">{fixes.length ? "Every fix suggested for your findings, by where it stands." : "No fixes suggested yet."}</p>
        </div>
        {fixes.length > 0 && (
          <div className="flex flex-col py-1.5">
            {fixes.map(([status, n]) => (
              <CountRow key={status} label={<span className="text-body">{FIX_LABEL[status] ?? status.replace(/_/g, " ")}</span>} count={n} />
            ))}
          </div>
        )}
      </Panel>

      <Panel>
        <div className="px-5 pt-4 pb-3">
          <h3 className="text-body font-medium">Model tokens</h3>
          <p className="text-callout text-muted">
            What the analysis engine used for your scans, explanations, fixes and chat, per day: on cloud endpoints, and on the local
            model on this server. {data.tokens.countedSince ? `Counted since ${data.tokens.countedSince}.` : "Nothing counted yet."}
          </p>
        </div>
        <div className="grid grid-cols-2">
          <Stat label="Cloud" value={compact(data.tokens.cloud)} hint={keysHint(data.keys?.cloud)} />
          <Stat label="Local" value={compact(data.tokens.local)} hint={`no cloud limit · ${keysHint(data.keys?.local)}`} />
        </div>
        {tokenMax > 0 && (
          <>
            <DayBars title="Cloud tokens per day" days={days} values={cloud} max={tokenMax} unit={compact} />
            <DayBars title="Local tokens per day" days={days} values={local} max={tokenMax} unit={compact} />
          </>
        )}
      </Panel>

      <Panel>
        <div className="px-5 pt-4 pb-3">
          <h3 className="text-body font-medium">System health</h3>
          <p className="text-callout text-muted">Whether each part of CodeVision answers right now.</p>
        </div>
        {health === null ? (
          <div className="px-5 py-3" role="status" aria-busy="true" aria-label="Checking system health">
            <Skeleton className="h-16 rounded-md" />
          </div>
        ) : health === "failed" ? (
          <p className="px-5 py-3 text-body text-muted">Couldn&apos;t check: the API didn&apos;t answer.</p>
        ) : (
          <div className="flex flex-col py-1.5">
            {healthRows(health).map((r) => (
              <div key={r.name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 py-2.5">
                <span className="text-body">{r.name}</span>
                <Badge tone={r.tone}>{r.text}</Badge>
              </div>
            ))}
          </div>
        )}
      </Panel>
    </>
  );
}
