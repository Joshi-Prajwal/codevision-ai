import type { Metadata } from "next";
import { AdminPage } from "@/components/admin/AdminPage";

export const metadata: Metadata = { title: "Admin" };

export default async function Page({ searchParams }: PageProps<"/admin">) {
  const { tab, feedback } = await searchParams;
  return <AdminPage initialTab={typeof tab === "string" ? tab : undefined} initialFeedback={typeof feedback === "string" ? feedback : undefined} />;
}