import type { Metadata } from "next";
import { ScanOverviewPage } from "@/components/overview/ScanOverviewPage";

export const metadata: Metadata = { title: "Scan overview" };

export default async function Page({ params }: PageProps<"/repo/[id]">) {
  const { id } = await params;
  return <ScanOverviewPage repoId={decodeURIComponent(id)} />;
}
