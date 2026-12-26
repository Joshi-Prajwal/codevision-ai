import type { Metadata } from "next";
import { NotFoundScreen } from "@/components/notfound/NotFoundScreen";

// Catches every unknown route (full screen, no app shell).
export const metadata: Metadata = { title: { absolute: "Page not found · CodeVision" } };

export default function NotFound() {
  return <NotFoundScreen />;
}
