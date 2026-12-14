import { useCallback } from "react";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Supervisor } from "./client/supervisor";

function SupervisorItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const open = useCallback(() => openScreen({ screenId: "supervisor" }), [openScreen]);
  return <SidebarRow icon="Bot" active={currentScreen?.screenId === "supervisor"} onPress={open} />;
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "supervisor", title: "OpenAGI Supervisor", Component: Supervisor });
  client.addSidebarHeaderItem({ id: "supervisor", title: "Supervisor", Component: SupervisorItem });
  client.addCommandCenterItem({
    id: "supervisor",
    title: "Open OpenAGI Supervisor",
    icon: "Bot",
    context: "global",
    keywords: ["needs input", "decisions", "fleet"],
    onSelect: ({ openScreen }) => openScreen({ screenId: "supervisor" }),
  });
  return () => {};
}
