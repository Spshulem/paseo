import { z } from "zod";
import {
  hashAccountKey,
  toneFromUsedPct,
  windowFromReportedDuration,
  windowFromUsedPct,
  type UsageReport,
  type UsageWindow,
  type UsageDetail,
} from "@getpaseo/plugin/server/usage";
import type { Provider } from "../shared/input.js";
import type { Credential, ManagementApi } from "./management.js";

const pct = z.number().finite().min(0).max(100);
const claudeWindow = z.object({ utilization: pct, resets_at: z.string().nullish() }).nullable();
const codexWindow = z
  .object({
    used_percent: pct,
    limit_window_seconds: z.number().positive().nullish(),
    reset_at: z.number().nullish(),
  })
  .nullable();
const rateLimit = z
  .object({ primary_window: codexWindow.optional(), secondary_window: codexWindow.optional() })
  .nullable();
const profileSchema = z.object({
  account: z.object({ uuid: z.string().min(1), email: z.string().optional() }),
  organization: z.object({
    uuid: z.string().min(1),
    rate_limit_tier: z.string().optional(),
    organization_type: z.string().optional(),
  }),
});
const codexSchema = z.object({
  account_id: z.string().min(1),
  user_id: z.string().optional(),
  email: z.string().optional(),
  plan_type: z.string().optional(),
  rate_limit: rateLimit.optional(),
  additional_rate_limits: z
    .array(
      z.object({
        limit_name: z.string().optional(),
        metered_feature: z.string().optional(),
        rate_limit: rateLimit.optional(),
      }),
    )
    .nullish(),
  code_review_rate_limit: rateLimit.optional(),
  credits: z
    .object({
      balance: z.union([z.number(), z.string()]).optional(),
      unlimited: z.boolean().optional(),
    })
    .nullish(),
});
interface Account {
  key: string;
  label: string;
  plan?: string;
  logins: Credential[];
  windows: UsageWindow[];
  credits?: number;
  error?: string;
}
function iso(value: string | number | null | undefined): string | null {
  if (value == null) return null;
  const time = typeof value === "number" ? value * 1000 : Date.parse(value);
  return Number.isFinite(time) && Math.abs(time) < 8.64e15 ? new Date(time).toISOString() : null;
}
export function claudeWindows(raw: unknown): UsageWindow[] {
  const data = z.record(z.string(), z.unknown()).parse(raw);
  const windows: UsageWindow[] = [];
  for (const [field, id, label, shortLabel] of [
    ["five_hour", "five_hour", "5-hour", "5h"],
    ["seven_day", "weekly", "Weekly", "wk"],
    ["seven_day_opus", "opus:weekly", "Opus · Weekly", "Opus wk"],
    ["seven_day_sonnet", "sonnet:weekly", "Sonnet · Weekly", "Sonnet wk"],
    ["seven_day_oauth_apps", "oauth_apps:weekly", "OAuth apps · Weekly", "OAuth wk"],
    ["seven_day_cowork", "cowork:weekly", "Cowork · Weekly", "Cowork wk"],
  ]) {
    const result = claudeWindow.safeParse(data[field]);
    if (!result.success || !result.data) continue;
    windows.push(
      windowFromUsedPct({
        id,
        label,
        shortLabel,
        utilizationPct: result.data.utilization,
        resetsAt: iso(result.data.resets_at),
      }),
    );
  }
  return windows;
}
export function codexWindows(raw: unknown): UsageWindow[] {
  const data = codexSchema.parse(raw);
  const windows: UsageWindow[] = [];
  const add = (
    limits: z.infer<typeof rateLimit> | undefined,
    scope?: { id: string; label: string },
  ) => {
    for (const slot of ["primary_window", "secondary_window"] as const) {
      const w = limits?.[slot];
      if (!w) continue;
      windows.push(
        windowFromReportedDuration({
          durationSeconds: w.limit_window_seconds ?? null,
          scope,
          unknown: {
            id: slot,
            label: slot === "primary_window" ? "Primary limit" : "Secondary limit",
            shortLabel: slot === "primary_window" ? "primary" : "secondary",
          },
          utilizationPct: w.used_percent,
          resetsAt: iso(w.reset_at),
        }),
      );
    }
  };
  add(data.rate_limit);
  for (const limit of data.additional_rate_limits ?? []) {
    const id = limit.metered_feature || limit.limit_name;
    if (id)
      add(limit.rate_limit, {
        id: `feature:${encodeURIComponent(id)}`,
        label: limit.limit_name || id,
      });
  }
  add(data.code_review_rate_limit, { id: "code_review", label: "Code review" });
  return windows;
}

export async function fetchPool(
  api: ManagementApi,
  provider: Provider,
  now = new Date(),
): Promise<UsageReport> {
  const credentials = [
    ...new Map(
      (await api.credentials())
        .filter((c) => c.provider === provider)
        .map((c) => [c.auth_index, c]),
    ).values(),
  ];
  if (!credentials.length)
    return {
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: `No ${provider} logins are configured in this load balancer.`,
      },
    };
  const accounts = new Map<string, Account>();
  let unidentified = 0;
  const failures: UsageDetail[] = [];
  // Only identity returned by the provider determines shared quota. Filenames and emails do not.
  const identities = await Promise.all(
    credentials.map(async (c) => {
      try {
        if (provider === "claude") {
          const p = profileSchema.parse(await api.upstream(c, "claudeProfile"));
          return {
            c,
            key: hashAccountKey(`${p.account.uuid}:${p.organization.uuid}`),
            label: p.account.email ?? c.name,
            plan: claudePlan(p.organization),
          };
        }
        const raw = await api.upstream(c, "codexUsage");
        const p = codexSchema.parse(raw);
        return {
          c,
          key: hashAccountKey(`${p.account_id}:${p.user_id ?? ""}`),
          label: p.email ?? c.name,
          plan: codexPlan(p.plan_type),
          raw,
        };
      } catch {
        return { c };
      }
    }),
  );
  for (const item of identities) {
    if (!("key" in item) || !item.key) {
      unidentified++;
      failures.push({
        id: `unavailable:${hashAccountKey(item.c.auth_index)}`,
        label: item.c.name,
        value: "Quota/identity unavailable",
        tone: "warning",
      });
      continue;
    }
    let account = accounts.get(item.key);
    if (!account) {
      account = { key: item.key, label: item.label, plan: item.plan, logins: [], windows: [] };
      accounts.set(item.key, account);
    }
    account.logins.push(item.c);
    if (provider === "codex" && "raw" in item && item.raw) mergeCodexObservation(account, item.raw);
  }
  if (provider === "claude")
    await Promise.all(
      [...accounts.values()].map(async (account) => {
        // Prefer the routable login when several credentials belong to the same account.
        const login = [...account.logins].sort(
          (a, b) => Number(a.disabled || a.unavailable) - Number(b.disabled || b.unavailable),
        )[0]!;
        try {
          account.windows = claudeWindows(await api.upstream(login, "claudeUsage"));
        } catch {
          account.error = "Quota unavailable";
        }
      }),
    );
  const unique = [...accounts.values()].sort((a, b) => a.label.localeCompare(b.label));
  return summarizePool(credentials, unique, unidentified, failures, now);
}

function summarizePool(
  credentials: Credential[],
  unique: Account[],
  unidentified: number,
  failures: UsageDetail[],
  now: Date,
): UsageReport {
  const details = poolDetails(credentials, unique, unidentified, now);
  const ids = [...new Set(unique.flatMap((a) => a.windows.map((w) => w.id)))];
  ids.sort((a, b) => Number(b === "weekly") - Number(a === "weekly"));
  const windows = ids.map((id) => {
    const samples = unique.flatMap((a) => {
      const w = a.windows.find((candidate) => candidate.id === id);
      return w && typeof w.usedPct === "number" ? [w] : [];
    });
    const template = samples[0]!;
    const partial = samples.length < unique.length || unidentified > 0;
    const value = samples.reduce((n, w) => n + w.usedPct!, 0) / samples.length;
    return windowFromUsedPct({
      id,
      label: `${template.label} account average (${samples.length}/${unique.length}${unidentified ? ` + ${unidentified} unknown` : ""})`,
      shortLabel: `${template.shortLabel ?? template.label} avg${partial ? ` ${samples.length}/${unique.length}${unidentified ? "+?" : ""}` : ""}`,
      utilizationPct: value,
      summary: id === (ids.includes("weekly") ? "weekly" : ids[0]),
      tone: partial ? "warning" : toneFromUsedPct(value),
    });
  });
  details.push(...unique.flatMap(accountDetails));
  const credited = unique.filter((a) => a.credits !== undefined);
  return {
    status: "available",
    planLabel: `${credentials.length} logins · ${unique.length} accounts${unidentified ? " + unknown" : ""}`,
    windows,
    details: [...details, ...failures],
    balances: credited.length
      ? [
          {
            id: "credits",
            label: `Credits across ${credited.length}/${unique.length} accounts${unidentified ? " + unknown" : ""}`,
            remaining: credited.reduce((n, a) => n + a.credits!, 0),
            unit: "credits",
          },
        ]
      : [],
  };
}

function mergeCodexObservation(account: Account, raw: unknown): void {
  // Duplicate logins share one quota; the conservative observation wins if responses differ.
  const windows = codexWindows(raw);
  for (const w of windows) {
    const old = account.windows.find((x) => x.id === w.id);
    if (!old) account.windows.push(w);
    else if ((w.usedPct ?? 0) > (old.usedPct ?? 0)) Object.assign(old, w);
  }
  const p = codexSchema.parse(raw);
  const credit = p.credits?.balance;
  const balance = credit == null || credit === "" ? NaN : Number(credit);
  if (!p.credits?.unlimited && Number.isFinite(balance) && balance >= 0) account.credits = balance;
}

function poolDetails(
  credentials: Credential[],
  unique: Account[],
  unidentified: number,
  now: Date,
): UsageDetail[] {
  const availableAccounts = unique.filter((a) =>
    a.logins.some((l) => !l.disabled && !l.unavailable),
  ).length;
  const details: UsageDetail[] = [
    {
      id: "coverage",
      label: "Accounts",
      value: `${unique.length} verified · ${credentials.length} logins`,
    },
    {
      id: "routable",
      label: "Routable now",
      value: `${availableAccounts} of ${unique.length} accounts`,
    },
    { id: "method", label: "Average weighting", value: "Equal per account" },
    { id: "capacity", label: "Token allowance", value: "Not additive across plans" },
    { id: "held", label: "Held accounts", value: "Included in average" },
    { id: "missing", label: "Missing usage", value: "Excluded, never zero" },
    { id: "checked", label: "Checked", value: shortDate(now.toISOString()) },
    { id: "resets", label: "Quota resets", value: "Separate per account" },
  ];
  if (unidentified)
    details.push({
      id: "unidentified",
      label: "Unverified logins",
      value: String(unidentified),
      tone: "warning",
    });
  const duplicates = credentials.length - unidentified - unique.length;
  if (duplicates)
    details.push({ id: "duplicates", label: "Shared logins", value: `${duplicates} counted once` });
  if (credentials.every((c) => c.success !== undefined && c.failed !== undefined))
    details.push(
      {
        id: "requests",
        label: "Successful attempts",
        value: String(credentials.reduce((n, c) => n + c.success!, 0)),
      },
      {
        id: "failed_requests",
        label: "Failed attempts",
        value: String(credentials.reduce((n, c) => n + c.failed!, 0)),
      },
      { id: "counter_scope", label: "Attempt counters", value: "Since restart/replacement" },
      { id: "retries", label: "Retry attempts", value: "Included" },
    );
  return details;
}

function accountDetails(account: Account): UsageDetail[] {
  const enabled = account.logins.some((l) => !l.disabled && !l.unavailable);
  const status = enabled ? "Ready" : "Held";
  const details: UsageDetail[] = [
    {
      id: `account:${account.key}`,
      label: account.label,
      value: `${account.plan ?? "Unknown plan"} · ${status}`,
      tone: enabled && !account.error ? "default" : "warning",
    },
  ];
  if (account.logins.length > 1)
    details.push({
      id: `${account.key}:logins`,
      label: account.label,
      value: `${account.logins.length} shared logins`,
    });
  for (const w of account.windows) {
    details.push({
      id: `${account.key}:${w.id}`,
      label: account.label,
      value: `${w.shortLabel ?? w.label}: ${w.usedPct}% used`,
    });
    if (w.resetsAt)
      details.push({
        id: `${account.key}:${w.id}:reset`,
        label: `${w.shortLabel ?? w.label} reset`,
        value: shortDate(w.resetsAt),
      });
  }
  if (!account.windows.length)
    details.push({
      id: `${account.key}:missing`,
      label: account.label,
      value: "Quota unavailable",
      tone: "warning",
    });
  return details;
}

function shortDate(value: string): string {
  return new Date(value).toISOString().slice(5, 16).replace("T", " ") + " UTC";
}

function claudePlan(org: z.infer<typeof profileSchema>["organization"]): string | undefined {
  const tier = org.rate_limit_tier;
  if (org.organization_type === "claude_team") return "Team";
  if (tier?.includes("max")) return `Max ${tier.match(/(\d+x)$/)?.[1] ?? ""}`.trim();
  return org.organization_type?.replace(/^claude_/, "") ?? tier;
}

function codexPlan(plan: string | undefined): string | undefined {
  if (plan === "promax") return "Pro Max";
  if (plan === "pro") return "Pro";
  return plan;
}
