import type { Metadata } from "next";
import { Guard } from "@/components/auth/Guard";
import { OnboardingScreen } from "@/components/auth/OnboardingScreen";

export const metadata: Metadata = { title: "Get started" };

export default function Page() {
  return (
    <Guard mode="onboarding">
      <OnboardingScreen />
    </Guard>
  );
}
