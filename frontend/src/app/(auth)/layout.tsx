// Full-screen routes (no app shell): login, OAuth callback, onboarding.
export default function AuthLayout({ children }: LayoutProps<"/">) {
  return <div className="bg-grid relative flex min-h-dvh flex-col text-text">{children}</div>;
}
