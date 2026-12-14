import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ResumeNotice, ResumeSettings } from "./client/view";
import { retryView } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "auto-resume",
    title: "Auto-resume",
    icon: "Clock",
    Component: ResumeSettings,
  });
  client.addCommandCenterItem({
    id: "settings",
    title: "Auto-resume settings",
    icon: "Clock",
    keywords: ["limits", "retry", "capacity"],
    context: "global",
    onSelect: ({ openSettings }) => openSettings("auto-resume"),
  });
  client.addTimelineRenderer({
    kind: "resume",
    version: 1,
    schema: retryView,
    Component: ResumeNotice,
  });
  return () => {};
}
