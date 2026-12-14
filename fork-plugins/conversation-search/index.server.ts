import type { PluginServerContext } from "@getpaseo/plugin/server";
import { searchRpc } from "./shared/search";
import { search, disposeSearch } from "./server/search";
export default function contribute(server: PluginServerContext) {
  server.handle(searchRpc, ({ query, includeArchived }, context) =>
    search(query, includeArchived, context),
  );
  return disposeSearch;
}
