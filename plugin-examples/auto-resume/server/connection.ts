import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Snapshot } from "./scheduler";

const configSchema = z.object({
  target: z.string().min(1),
  serverId: z.string().min(1),
  sdkRoot: z.string().startsWith("/"),
});

// The lifecycle hook API exists only inside callbacks. A normal local SDK connection lets
// saved timers run after restart, even when no app or other agent is active.
export function connection(configPath: string) {
  const config = configSchema.parse(JSON.parse(readFileSync(configPath, "utf8")));
  const paseoHome = dirname(dirname(dirname(configPath)));
  // Load the host's installed SDK after the IPC handshake. Bundling another copy of its
  // protocol into this plugin creates a 10 MB startup message on hosts with large registries.
  async function open() {
    const sdkRequire = createRequire(join(config.sdkRoot, "package.json"));
    const { createPaseoApi }: typeof import("@getpaseo/client") = sdkRequire("@getpaseo/client");
    const { createHostClient }: typeof import("@getpaseo/client/node") =
      sdkRequire("@getpaseo/client/node");
    // Keep the server's ambient process types out of client/plugin typechecking.
    const { readLocalCredentialForTarget } = z
      .object({
        readLocalCredentialForTarget: z.function({
          input: z.tuple([z.string(), z.string()]),
          output: z.string().nullable(),
        }),
      })
      .parse(sdkRequire("@getpaseo/server/daemon-control"));
    const client = createHostClient(config.target, {
      clientId: "paseo-auto-resume",
      suppressSendErrors: true,
      localCredential: () => readLocalCredentialForTarget(paseoHome, config.target) ?? undefined,
    });
    return { client, api: createPaseoApi(client) };
  }
  let session: ReturnType<typeof open> | null = null;
  async function connected() {
    session ??= open();
    const { client, api } = await session;
    await client.connect();
    if (client.getLastServerInfoMessage()?.serverId !== config.serverId)
      throw new Error("Auto-resume host identity mismatch");
    return api;
  }
  // Null when this host can switch a chat's provider. The daemon advertises the feature, and
  // the installed SDK must carry the third `setAgentModel` argument: an older SDK silently drops
  // it and would change the model on the same provider instead of switching.
  async function fallbackSupport(): Promise<string | null> {
    await connected();
    const { client } = await session!;
    const features: unknown = client.getLastServerInfoMessage()?.features;
    const advertised =
      typeof features === "object" &&
      features !== null &&
      "agentProviderSwitch" in features &&
      features.agentProviderSwitch === true;
    if (!advertised)
      return "This Paseo host does not support switching a chat's provider (needs 0.18 or newer).";
    if (!String(client.setAgentModel).includes("switchToProvider"))
      return "The Paseo SDK in this plugin's sdkRoot is too old to switch providers. Point sdkRoot at a 0.18 or newer install.";
    return null;
  }
  return {
    check: connected,
    async snapshot(agentId: string): Promise<Snapshot | null> {
      const api = await connected();
      const result = await api.agents.ref(agentId).refresh();
      if (!result) return null;
      const agent = result.agent;
      const workspace = agent.workspaceId
        ? await api.workspaces.ref(agent.workspaceId).refresh()
        : null;
      const inactive = agent.status === "error" || agent.status === "closed";
      const quiet =
        !agent.activeTurn &&
        !agent.archivedAt &&
        !agent.internal &&
        !agent.providerUnavailable &&
        agent.pendingPermissions.length === 0 &&
        !!agent.persistence &&
        !!workspace &&
        !workspace.archivingAt;
      const eligible = inactive && quiet;
      return {
        title: agent.title ?? agent.id,
        provider: agent.provider,
        workspaceId: agent.workspaceId ?? null,
        lastUserMessageAt: agent.lastUserMessageAt,
        lastError: agent.lastError ?? "",
        eligible,
        // A provider switch leaves the chat idle, which `eligible` deliberately excludes.
        settled: (inactive || agent.status === "idle") && quiet,
        archived: !!agent.archivedAt || !!workspace?.archivingAt,
        model: agent.model ?? null,
      };
    },
    fallbackSupport,
    async switchProvider(agentId: string, provider: string, model: string) {
      const reason = await fallbackSupport();
      if (reason) throw new Error(reason);
      const { client } = await session!;
      // The bundled types are older than the runtime SDK, so type the call narrowly.
      const switching = client as unknown as {
        setAgentModel(agentId: string, model: string | null, provider: string): Promise<void>;
      };
      await switching.setAgentModel(agentId, model, provider);
    },
    async send(agentId: string, messageId: string) {
      const api = await connected();
      await api.agents
        .ref(agentId)
        .send(
          "The previous turn stopped because of a temporary provider capacity or usage limit. Resume the unfinished work from the saved conversation. Check what already completed before repeating any action; do not repeat completed external actions.",
          { messageId, activeTurnBehavior: "steer" },
        );
    },
    async close() {
      if (!session) return;
      const { client, api } = await session;
      await api.dispose();
      await client.close();
    },
  };
}
