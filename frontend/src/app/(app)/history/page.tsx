import type { Metadata } from "next";
import { HistoryPage } from "@/components/history/HistoryPage";

export const metadata: Metadata = { title: "History" };

export default async function Page({ searchParams }: PageProps<"/history">) {
  const { repo } = await searchParams;
  return <HistoryPage initialRepo={typeof repo === "string" ? repo : undefined} />;
}
