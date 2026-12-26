import type { Metadata } from "next";
import { SecurityCenter } from "@/components/security/SecurityCenter";

export const metadata: Metadata = { title: "Security Center" };

export default function Page() {
  return <SecurityCenter />;
}
