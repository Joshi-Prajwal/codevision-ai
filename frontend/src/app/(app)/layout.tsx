import { Guard } from "@/components/auth/Guard";
import { AppShell } from "@/components/shell/AppShell";

export default function AppLayout({ children }: LayoutProps<"/">) {
  return (
    <Guard mode="private">
      <AppShell>{children}</AppShell>
    </Guard>
  );
}
