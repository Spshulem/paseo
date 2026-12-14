import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { providerSchema } from "../shared/input.js";
import { Management } from "./management.js";
import { fetchPool } from "./usage.js";

try {
  const provider = providerSchema.parse(process.argv[2]);
  const config = z
    .object({
      baseUrl: z.url(),
      transport: z.object({ kind: z.literal("local"), credentialPath: z.string() }),
    })
    .parse(JSON.parse(await readFile(join(homedir(), ".config/paseo-pooled-usage.json"), "utf8")));
  const report = await fetchPool(
    new Management(config.baseUrl, config.transport.credentialPath),
    provider,
  );
  process.stdout.write(JSON.stringify(report));
} catch {
  process.stdout.write(
    JSON.stringify({ status: "error", error: "Load-balancer quota unavailable" }),
  );
}
