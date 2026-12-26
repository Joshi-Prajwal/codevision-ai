import type { Metadata } from "next";
import { CallbackScreen } from "@/components/auth/CallbackScreen";

export const metadata: Metadata = { title: "Signing in" };

export default async function Page({ searchParams }: PageProps<"/auth/callback">) {
  const { provider } = await searchParams;
  return <CallbackScreen provider={provider === "github" || provider === "google" ? provider : null} />;
}
