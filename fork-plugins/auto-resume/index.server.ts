import type { PluginServerContext, PluginHookContext } from "@getpaseo/plugin/server";
import { homedir } from "node:os";
import { join } from "node:path";
import { setInterval, clearInterval } from "node:timers";
import { cancel, enable, setFallback, status } from "./shared/contracts";
import { connection } from "./server/connection";
import { Scheduler } from "./server/scheduler";

export default function contribute(server: PluginServerContext) {
  const directory = join(
    process.env.PASEO_HOME || join(homedir(), ".paseo"),
    "plugin-data",
    "auto-resume",
  );
  const transport = connection(join(directory, "connection.json"));
  let pluginApi: PluginHookContext["paseo"] | null = null;
  const scheduler = new Scheduler(join(directory, "schedule.json"), {
    ...transport,
    async publish(record) {
      if (!pluginApi) return;
      await pluginApi.agents.ref(record.agentId).timeline.append({
        type: "plugin",
        id: "auto-resume",
        kind: "resume",
        version: 1,
        data: record,
      });
    },
  });
  server.handle(status, async (_, { paseo }) => {
    pluginApi = paseo;
    await transport.check();
    return scheduler.status();
  });
  server.handle(cancel, async ({ id }, { paseo }) => {
    pluginApi = paseo;
    await scheduler.cancel(id);
    return {};
  });
  server.handle(enable, async ({ enabled }, { paseo }) => {
    pluginApi = paseo;
    await scheduler.enable(enabled);
    return {};
  });
  server.handle(setFallback, async (input, { paseo }) => {
    pluginApi = paseo;
    await scheduler.setFallback(input);
    return {};
  });
  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    pluginApi = paseo;
    if (outcome.kind === "failed") {
      if (!["claude", "codex", "antigravity"].includes(agent.provider)) return;
      await scheduler.failure({
        agentId: agent.id,
        turnId,
        message: `${outcome.error.code ?? ""} ${outcome.error.message}`,
      });
    } else await scheduler.activity(agent.id, outcome.kind);
  });
  server.addHook("agent.turn.before", async ({ agent }) => {
    await scheduler.activity(agent.id, "started");
  });
  server.addHook("agent.archive.after", async ({ agent }) => {
    await scheduler.activity(agent.id, "archived");
  });
  server.addHook("agent.permission.before", async ({ agent }) => {
    await scheduler.activity(agent.id, "permission");
  });
  server.addHook("workspace.archive.after", async ({ workspace }) => {
    await scheduler.archiveWorkspace(workspace.id);
  });
  const timer = setInterval(() => {
    void scheduler.tick().catch(() => {
      console.error("Auto-resume could not advance its saved schedule.");
    });
  }, 15_000);
  return async () => {
    clearInterval(timer);
    await scheduler.close();
    await transport.close();
  };
}
