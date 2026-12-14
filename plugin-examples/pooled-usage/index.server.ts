import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema } from "./shared/input.js";
import { PoolSource } from "./server/source.js";

export default function contribute(server: PluginServerContext) {
  const source = new PoolSource(join(homedir(), ".config", "paseo-pooled-usage.json"));
  for (const provider of ["claude", "codex"] as const)
    server.registerUsageSource({
      id: `${provider}-pool`,
      label: provider === "claude" ? "Claude pool" : "Codex pool",
      icon: `${provider}.svg`,
      input: inputSchema,
      discover: (scope) => source.discover(scope, provider),
      fetch: (input) => {
        const parsed = inputSchema.parse(input);
        if (parsed.configPath !== source.configPath || parsed.provider !== provider)
          throw new Error("Pool source mismatch");
        return source.fetch(provider);
      },
    });
  return () => {};
}
