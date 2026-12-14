import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const searchRpc = defineRpc({
  name: "conversations.search",
  input: z.object({ query: z.string().max(300), includeArchived: z.boolean().default(false) }),
  output: z.object({
    results: z.array(
      z.object({
        agentId: z.string(),
        title: z.string(),
        provider: z.string(),
        archived: z.boolean(),
        snippet: z.string(),
        score: z.number(),
      }),
    ),
    total: z.number(),
    indexed: z.number(),
    unavailable: z.number(),
    indexing: z.boolean(),
    error: z.string().nullable(),
  }),
});
