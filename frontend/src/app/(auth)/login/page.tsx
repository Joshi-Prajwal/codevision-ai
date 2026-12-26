import type { Metadata } from "next";
import { Guard } from "@/components/auth/Guard";
import { LoginScreen, type SignInProblemParam } from "@/components/auth/LoginScreen";
import { REQUEST_ID } from "@/lib/errors";

export const metadata: Metadata = { title: "Sign in" };

export default async function Page({ searchParams }: PageProps<"/login">) {
  // `?error=github|google` is how the OAuth callback reports a failed sign-in. `?problem=unreachable|server` (with the provider and,
  // for a server answer, the request id as `ref`) is how the callback reports that the CodeVision server itself didn't answer well.
  const { error, problem, provider, ref } = await searchParams;
  const initialError = error === "github" || error === "google" ? error : null;
  const kind: SignInProblemParam["kind"] | null = problem === "server" ? "server" : problem === "unreachable" ? "unreachable" : null;
  const initialProblem =
    kind !== null
      ? { kind, provider: provider === "google" ? ("google" as const) : ("github" as const), ref: typeof ref === "string" && REQUEST_ID.test(ref) ? ref : null }
      : null;
  return (
    <Guard mode="guest">
      <LoginScreen initialError={initialError} initialProblem={initialProblem} />
    </Guard>
  );
}
