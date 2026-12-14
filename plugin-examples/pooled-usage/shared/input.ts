import { z } from "zod";
export const providerSchema = z.enum(["claude", "codex"]);
export type Provider = z.infer<typeof providerSchema>;
export const inputSchema = z.object({ configPath: z.string(), provider: providerSchema });
