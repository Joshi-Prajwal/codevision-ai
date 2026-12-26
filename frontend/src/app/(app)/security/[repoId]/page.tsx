import type { Metadata } from "next";
import { SecurityReport } from "@/components/security/SecurityReport";

export const metadata: Metadata = { title: "Security Report" };

export default async function Page({ params }: PageProps<"/security/[repoId]">) {
  const { repoId } = await params;
  return <SecurityReport repoId={decodeURIComponent(repoId)} />;
}
