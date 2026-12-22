import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const FALLBACK_PROVIDERS = ["claude", "codex", "antigravity"] as const;
export const failureReason = z.enum(["quota", "capacity", "rate_limit"]);
export const fallbackTarget = z.object({
  provider: z.enum(FALLBACK_PROVIDERS),
  model: z.string().min(1),
});
export const fallbackConfig = z.object({
  enabled: z.boolean(),
  // Highest priority first.
  priority: z.array(fallbackTarget).min(1).max(FALLBACK_PROVIDERS.length),
  // Same-provider retries after a capacity or rate-limit failure before moving down.
  capacityRetriesBeforeFallback: z.number().int().min(0).max(10),
  // A chat stays on a fallback provider at least this long before moving back up.
  minDwellMinutes: z
    .number()
    .int()
    .min(0)
    .max(24 * 60),
});
export type FallbackConfig = z.infer<typeof fallbackConfig>;
export const DEFAULT_FALLBACK: FallbackConfig = {
  enabled: true,
  priority: [
    { provider: "codex", model: "gpt-6.3-astra" },
    { provider: "claude", model: "claude-opus-5-6" },
    { provider: "antigravity", model: "gemini-4-neon" },
  ],
  capacityRetriesBeforeFallback: 1,
  minDwellMinutes: 20,
};
export const fallbackState = z.object({
  home: z.string(),
  current: z.string(),
  switchedAt: z.number(),
  reason: failureReason,
});
export const fallbackChat = fallbackState.extend({
  agentId: z.string(),
  title: z.string(),
  currentModel: z.string().nullable(),
});
export type FallbackChat = z.infer<typeof fallbackChat>;

export const retryView = z.object({
  id: z.string(),
  agentId: z.string(),
  title: z.string(),
  provider: z.string(),
  reason: failureReason,
  nextAt: z.number(),
  timing: z.enum(["provider", "backoff"]),
  attempts: z.number().int().nonnegative(),
  state: z.enum(["waiting", "sending", "resuming", "uncertain", "canceled", "completed"]),
  note: z.string(),
  // Present when the plugin moved this chat to another provider.
  fallback: fallbackState.optional(),
});
export type RetryView = z.infer<typeof retryView>;
export const status = defineRpc({
  name: "resume.status",
  input: z.object({}),
  output: z.object({
    enabled: z.boolean(),
    error: z.string().nullable(),
    retries: z.array(retryView),
    // Optional so a newer view still reads an older server's reply.
    fallback: z
      .object({
        config: fallbackConfig,
        supported: z.boolean(),
        // Optional: a server before dual-host switching does not send it.
        restores: z.boolean().optional(),
        reason: z.string().nullable(),
        error: z.string().nullable(),
        chats: z.array(fallbackChat),
      })
      .optional(),
  }),
});
export const setFallback = defineRpc({
  name: "resume.fallback.set",
  input: z.object({
    enabled: z.boolean().optional(),
    priority: z.array(fallbackTarget).min(1).max(FALLBACK_PROVIDERS.length).optional(),
    capacityRetriesBeforeFallback: fallbackConfig.shape.capacityRetriesBeforeFallback.optional(),
    minDwellMinutes: fallbackConfig.shape.minDwellMinutes.optional(),
  }),
  output: z.object({}),
});
export const cancel = defineRpc({
  name: "resume.cancel",
  input: z.object({ id: z.string() }),
  output: z.object({}),
});
export const enable = defineRpc({
  name: "resume.enable",
  input: z.object({ enabled: z.boolean() }),
  output: z.object({}),
});
