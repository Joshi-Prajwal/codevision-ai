import type { Metadata } from "next";
import { ReportRoute } from "@/components/reports/ReportRoute";

export const metadata: Metadata = { title: "Final report" };

export default async function Page({ params, searchParams }: PageProps<"/reports/[id]">) {
  const { id } = await params;
  const { print, view } = await searchParams;
  return <ReportRoute repoId={decodeURIComponent(id)} autoPrint={print === "1"} view={typeof view === "string" ? view : undefined} />;
}
