// Provider priority for Paseo sessions this plugin starts. OpenAGI's
// `providerPriority` preference (state.json) is the source of truth; this is the
// same list read back through /fleet/api/state, with the built-in default used
// only when OpenAGI is unreachable and nothing was saved locally.

export type PriorityProvider = "claude" | "codex" | "antigravity";
export type PriorityEntry = { provider: PriorityProvider; model: string };
export type PaseoFailoverOwner = "auto-resume" | "openagi";

export const DEFAULT_PROVIDER_PRIORITY: readonly PriorityEntry[] = [
  { provider: "codex", model: "gpt-6.3-astra" },
  { provider: "claude", model: "claude-opus-5-6" },
  { provider: "antigravity", model: "gemini-4-neon" },
];

function toProvider(value: unknown): PriorityProvider | null {
  const head = String(value ?? "")
    .trim()
    .toLowerCase()
    .split("/")[0];
  if (head === "claude" || head === "claude-code") return "claude";
  if (head === "codex") return "codex";
  if (head === "antigravity" || head === "agy" || head === "gemini") return "antigravity";
  return null;
}

/** Validates an ordered list; unknown providers and duplicates are dropped. Falls back to the default. */
export function normalizeProviderPriority(raw: unknown): PriorityEntry[] {
  const defaults = new Map(DEFAULT_PROVIDER_PRIORITY.map((e) => [e.provider, e.model]));
  const out: PriorityEntry[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const provider = toProvider(
        typeof item === "string" ? item : (item as { provider?: unknown } | null)?.provider,
      );
      if (!provider || out.some((e) => e.provider === provider)) continue;
      const rawModel =
        typeof item === "object" && item ? (item as { model?: unknown }).model : null;
      const model = typeof rawModel === "string" ? rawModel.trim().slice(0, 120) : "";
      out.push({
        provider,
        model:
          model && !(provider === "claude" && /4[-.]7/.test(model))
            ? model
            : defaults.get(provider)!,
      });
    }
  }
  return out.length > 0 ? out : DEFAULT_PROVIDER_PRIORITY.map((e) => ({ ...e }));
}

export type ReadyEntry = {
  status?: string;
  provider: string;
  models?: Array<{ id: string }>;
};

/**
 * Picks the ready provider entry and model to use, walking the priority list in
 * order. A configured model that the host does not list falls back to the first
 * non-4.7 model of that provider. Providers outside the list are a last resort.
 */
export function pickByPriority<E extends ReadyEntry>(
  entries: readonly E[],
  priority: readonly PriorityEntry[],
  opts: { excludeProviders?: readonly string[] } = {},
): { ready: E; model: { id: string } } | null {
  const excluded = new Set(opts.excludeProviders ?? []);
  const ready = entries.filter((e) => e.status === "ready" && !excluded.has(e.provider));
  const usable = (e: E) => (e.models ?? []).filter((m) => !/4[-.]7/.test(m.id));
  for (const want of priority) {
    const entry = ready.find((e) => e.provider === want.provider);
    if (!entry) continue;
    const model =
      entry.models?.find((m) => m.id === want.model) ?? usable(entry)[0] ?? entry.models?.[0];
    if (model) return { ready: entry, model };
  }
  for (const entry of ready) {
    if (entry.provider === "devin") continue;
    const model = usable(entry)[0] ?? entry.models?.[0];
    if (model) return { ready: entry, model };
  }
  return null;
}
