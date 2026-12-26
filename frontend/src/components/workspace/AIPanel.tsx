"use client";

import { Bug, MessageSquare, X } from "lucide-react";
import { IconButton, TabPanel, Tabs, type TabItem } from "@/components/ui";
import { useApp } from "@/store/app";
import { useWorkspace, type AiTab } from "@/store/workspace";
import { ChatPanel } from "./ChatPanel";
import { FindingsPanel } from "./FindingsPanel";

export function AIPanel() {
  const setPanel = useApp((s) => s.setPanel);
  const tab = useWorkspace((s) => s.aiTab);
  const setTab = useWorkspace((s) => s.setAiTab);
  const openCount = useWorkspace((s) => s.findings.filter((f) => f.status === "open").length);
  const tabs: TabItem<AiTab>[] = [
    { id: "findings", label: "Findings", icon: Bug, count: openCount },
    { id: "chat", label: "Chat", icon: MessageSquare },
  ];
  return (
    <aside aria-label="AI review" className="flex h-full w-full min-w-0 flex-col">
      <div className="glass-base flex h-10 shrink-0 items-center gap-2 border-b border-border pr-2 pl-3">
        <Tabs idPrefix="ai" label="AI review" tabs={tabs} value={tab} onChange={setTab} size="sm" className="flex-1" />
        <IconButton icon={X} label="Close AI panel" size="sm" tooltipSide="left" onClick={() => setPanel("ai", false)} />
      </div>
      <TabPanel idPrefix="ai" id={tab} className="min-h-0 flex-1 bg-surface -outline-offset-2">
        {tab === "findings" ? <FindingsPanel /> : <ChatPanel />}
      </TabPanel>
    </aside>
  );
}
