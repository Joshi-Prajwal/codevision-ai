import type { Metadata } from "next";
import { FixReview } from "@/components/workspace/FixReview";

export const metadata: Metadata = { title: "Fix review" };

export default async function Page({ params }: PageProps<"/workspace/fix/[findingId]">) {
  const { findingId } = await params;
  return <FixReview findingId={decodeURIComponent(findingId)} />;
}
