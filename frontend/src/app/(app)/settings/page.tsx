import type { Metadata } from "next";
import { SettingsPage } from "@/components/settings/SettingsPage";

export const metadata: Metadata = { title: "Settings" };

export default async function Page({ searchParams }: PageProps<"/settings">) {
  const { section, json, setting } = await searchParams;
  return <SettingsPage initialSection={typeof section === "string" ? section : undefined} initialJson={json === "1"} initialSetting={typeof setting === "string" ? setting : undefined} />;
}
