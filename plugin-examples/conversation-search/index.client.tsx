import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ConversationSearch } from "./client/search";

export default function contribute(client: PluginClientContext) {
  // Retain existing deep links; Paseo Groups exposes this RPC inside the normal Search panel.
  client.addScreen({ id: "search", title: "Search conversations", Component: ConversationSearch });
  return () => {};
}
