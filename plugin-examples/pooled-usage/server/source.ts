import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import {
  hashAccountKey,
  type UsageAccount,
  type UsageReport,
  type UsageScope,
} from "@getpaseo/plugin/server/usage";
import type { Provider } from "../shared/input.js";
import { Management } from "./management.js";
import { fetchPool } from "./usage.js";

const absoluteCommand = z.string().regex(/^\/[A-Za-z0-9_./-]+$/);
const configSchema = z.object({
  baseUrl: z.url(),
  transport: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("local"), credentialPath: z.string() }),
    z.object({
      kind: z.literal("ssh"),
      host: z
        .string()
        .regex(/^[A-Za-z0-9_.@-]+$/)
        .refine((v) => !v.startsWith("-")),
      node: absoluteCommand,
      collector: absoluteCommand,
    }),
  ]),
});
const windowSchema = z.object({
  id: z.string(),
  label: z.string(),
  shortLabel: z.string().optional(),
  summary: z.boolean().optional(),
  usedPct: z.number().nullable().optional(),
  remainingPct: z.number().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
});
const availableSchema = z.object({
  status: z.literal("available"),
  planLabel: z.string().optional(),
  windows: z.array(windowSchema),
  details: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        value: z.string(),
        tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
      }),
    )
    .optional(),
  balances: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        remaining: z.number().nullable().optional(),
        unit: z.enum(["usd", "credits", "requests", "tokens"]),
      }),
    )
    .optional(),
});
const execute = promisify(execFile);

function endpoint(url: string): string | null {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}`;
  } catch {
    return null;
  }
}
export async function usesPool(
  scope: UsageScope,
  provider: Provider,
  baseUrl: string,
): Promise<boolean> {
  if (scope.kind === "global") return true;
  if (scope.provider !== provider) return false;
  let address: string | undefined =
    provider === "claude" ? scope.env.ANTHROPIC_BASE_URL : scope.env.OPENAI_BASE_URL;
  if (
    provider === "claude" &&
    [scope.env.CLAUDE_CODE_USE_BEDROCK, scope.env.CLAUDE_CODE_USE_VERTEX].some((v) =>
      /^(1|true|yes)$/i.test(v ?? ""),
    )
  )
    return false;
  if (!address && provider === "codex") {
    const home =
      scope.env.CODEX_HOME || join(scope.env.HOME || scope.env.USERPROFILE || homedir(), ".codex");
    try {
      const config = z
        .object({
          model_provider: z.string(),
          model_providers: z.record(z.string(), z.object({ base_url: z.string().optional() })),
        })
        .parse(parseToml(await readFile(join(home, "config.toml"), "utf8")));
      address = config.model_providers[config.model_provider]?.base_url;
    } catch {
      return false;
    }
  }
  return !!address && endpoint(address) !== null && endpoint(address) === endpoint(baseUrl);
}

export class PoolSource {
  constructor(readonly configPath: string) {}
  private async config() {
    return configSchema.parse(JSON.parse(await readFile(this.configPath, "utf8")));
  }
  async discover(scope: UsageScope, provider: Provider): Promise<UsageAccount[]> {
    const config = await this.config();
    if (!(await usesPool(scope, provider, config.baseUrl))) return [];
    return [
      {
        key: hashAccountKey(`${endpoint(config.baseUrl)}:${provider}`),
        label: "Load balancer",
        harness: "CLIProxyAPI",
        input: { configPath: this.configPath, provider },
      },
    ];
  }
  async fetch(provider: Provider): Promise<UsageReport> {
    try {
      const config = await this.config();
      if (config.transport.kind === "local")
        return await fetchPool(
          new Management(config.baseUrl, config.transport.credentialPath),
          provider,
        );
      const remote = config.transport;
      const result = await execute(
        "ssh",
        [
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=5",
          remote.host,
          remote.node,
          remote.collector,
          provider,
        ],
        { timeout: 18_000, maxBuffer: 2_000_000 },
      );
      const report = availableSchema.safeParse(JSON.parse(result.stdout));
      return report.success
        ? report.data
        : {
            status: "error",
            error:
              "Load-balancer quota is unavailable on its host. Open Usage on that host for details.",
          };
    } catch {
      return {
        status: "error",
        error:
          "Unable to read load-balancer usage. Check the host connection and pool configuration.",
      };
    }
  }
}
