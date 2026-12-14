import type { PluginServerContext } from "@getpaseo/plugin/server";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  actCard,
  activeSummarySchema,
  approveChatAction,
  batchCards,
  card,
  chatHistory,
  delivery,
  dispatchGoal,
  hierarchy,
  history,
  type ImageAttachment,
  modelsList,
  pulse,
  question,
  scan,
  search,
  send,
  setMode,
  startSession,
  status,
  superviseThread,
  syncThemes,
  target,
  taskComplete,
  taskCreate,
  tasksList,
  updatePreferences,
  workspaces,
} from "./shared/contracts";
import { reconcileWatchedCards } from "./server/card-reconciler";
import { FastSupervisorChat } from "./server/fast-supervisor-chat";
import {
  handleFallbackStartSession,
  handleFallbackWorkspaces,
  handleLegacyActCard,
  handleLegacySearch,
  readLocalPreferences,
  saveLocalPreferences,
  setProviderPriorityResolver,
  superviseWithPaseoFallback,
} from "./server/legacy-compat";
import {
  handleDirectChatHistory,
  handleDirectDispatchGoal,
  handleDirectHierarchy,
  handleDirectSyncThemes,
  invalidateDirectHierarchyCache,
} from "./server/themes-coordinator";
import { OpenAGI, OpenAGIEventWatcher, OpenAGIHttpError } from "./server/openagi";
import { normalizeProviderPriority } from "./shared/provider-priority";
import { Outbox } from "./server/outbox";

const OPAQUE_WORKSPACE_RE =
  /^(?:paseo chat|wks_[0-9a-f]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{6,})$/i;
const OPAQUE_HEADLINE_PREFIX_RE =
  /^(?:wks_[0-9a-f]+|Paseo chat|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{6,}):\s*/i;
const INTERNAL_AUDIT_REASON_RE =
  /\b(?:head\s+oid|matching\s+head|predates\s+the\s+\d|matches\s+the\s+ask|askedHead)\b/i;

function stripSystemTags(raw: string): string {
  return raw
    .replace(
      /<(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)\b[\s\S]*?(?:<\/(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)>|$)/gi,
      " ",
    )
    .replace(/<[^>]{1,120}>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanWorkspace(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === "string" ? stripSystemTags(raw) : "";
  if (!trimmed || OPAQUE_WORKSPACE_RE.test(trimmed)) return null;
  return trimmed;
}

function deriveCardProjectName(
  c: { repo?: string | null; workspace?: string | null },
  linked?: { workspace?: string | null; repo?: string | null },
): string {
  const repo = String(c.repo ?? linked?.repo ?? "").trim();
  if (repo) {
    const seg = repo.split("/").filter(Boolean).at(-1);
    if (seg) return seg;
  }
  const ws = cleanWorkspace(c.workspace) ?? linked?.workspace ?? "";
  if (ws) {
    const clean = ws.replace(/\/+$/, "");
    const base = clean.includes("/") ? clean.split("/").filter(Boolean).at(-1) : clean;
    if (base && base !== "Workspace" && base !== "workspace") return base;
  }
  return "general";
}

function cleanTitleText(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === "string" ? stripSystemTags(raw) : "";
  if (!trimmed || OPAQUE_WORKSPACE_RE.test(trimmed)) return null;
  if (/^you are working inside conductor\b/i.test(trimmed)) return null;
  return trimmed;
}

function cleanHeadline(headline: string, fallbackTitle?: string | null): string {
  const raw = stripSystemTags(headline);
  if (!OPAQUE_HEADLINE_PREFIX_RE.test(raw)) return raw || "Needs review";
  const rest = raw.replace(OPAQUE_HEADLINE_PREFIX_RE, "").trim();
  const cleanFallback = cleanTitleText(fallbackTitle);
  if (cleanFallback) {
    return rest ? `${cleanFallback}: ${rest}` : cleanFallback;
  }
  return rest || "Needs review";
}

function cleanRecommendation(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || INTERNAL_AUDIT_REASON_RE.test(trimmed)) return null;
  return trimmed;
}

const TRIVIAL_CONTINUATION_RE =
  /^(?:\[openagi supervisor\]|continue\b|resume(?:\s+working)?\.?$|yes\.?$|no\.?$|ok(?:ay)?\.?$|go ahead\.?$|proceed\.?$|status\??$|done\.?$|got it\.?$|allow\.?$)/i;

function buildFallbackBrief(c: {
  kind?: string | null;
  headline: string;
  sessionTitle?: string | null;
  summary?: string | null;
  agentSummary?: string | null;
  prRef?: string | null;
  ciState?: string | null;
  mergeState?: string | null;
  prContext?: { bodySummary?: string | null } | null;
  recentMessages?: Array<{ role: string; text: string }>;
}) {
  const substantiveUser = (c.recentMessages ?? [])
    .filter((m) => m.role === "user" && m.text.trim())
    .map((m) => stripSystemTags(m.text))
    .find((txt) => txt && !TRIVIAL_CONTINUATION_RE.test(txt.trim()));
  const context = substantiveUser
    ? substantiveUser.slice(0, 220)
    : c.sessionTitle
      ? c.sessionTitle
      : null;
  const currentState =
    c.kind === "merge_ready" || c.kind === "pr_ready"
      ? c.ciState === "PENDING" || c.ciState === "IN_PROGRESS"
        ? `PR ${c.prRef ?? ""} open · CI checks still running`
        : `Code complete · ${c.prRef ?? "PR"} open · CI green — paused at merge gate`
      : c.kind === "ci_failed"
        ? `${c.prRef ?? "PR"} blocked on ${c.mergeState === "DIRTY" ? "merge conflicts" : "failing CI"}`
        : "Paused at a decision checkpoint — waiting for your call";
  const whatChanged =
    c.prContext?.bodySummary?.trim() || c.summary?.trim() || c.agentSummary?.trim() || null;
  let decision = c.headline;
  if (c.kind === "merge_ready" || c.kind === "pr_ready") {
    decision =
      c.ciState === "PENDING" || c.ciState === "IN_PROGRESS"
        ? `Checks are still running on ${c.prRef ?? "this PR"}. Watch CI or wait before merging.`
        : `Approve & merge ${c.prRef ?? "this PR"} now, merge & deploy, or reply with changes.`;
  } else if (c.kind === "ci_failed") {
    decision =
      c.mergeState === "DIRTY"
        ? `Have the session rebase ${c.prRef ?? "this PR"} onto base and re-verify.`
        : `Have the session fix failing checks on ${c.prRef ?? "this PR"}, or reply with guidance.`;
  }
  return { context, currentState, whatChanged, decision };
}

function buildFallbackReplies(kind?: string | null, hasRecommendation = false): string[] {
  if (kind === "preference") return [];
  if (kind === "merge_ready" || kind === "pr_ready") {
    return [
      "Rebase on latest main and re-verify",
      "Run a quick staging smoke check first",
      "Hold merge for now — I'll review shortly",
    ];
  }
  if (kind === "ci_failed") {
    return [
      "Fix the failing checks and push an updated commit",
      "Rebase onto latest main and re-run verification",
    ];
  }
  return [
    ...(hasRecommendation ? ["Proceed with the recommended option above"] : []),
    "Approved — finish all remaining in-scope items",
    "Hold off — tell me what's still unverified first",
  ];
}

function parsePaseoThreadKey(
  raw: string | null | undefined,
): { serverId: string; agentId: string } | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed.startsWith("paseo:")) return null;
  const rest = trimmed.slice("paseo:".length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot >= rest.length - 1) return null;
  return { serverId: rest.slice(0, dot), agentId: rest.slice(dot + 1) };
}

function formatFallbackTitle(key: string): string {
  const paseo = parsePaseoThreadKey(key);
  if (paseo) return `Paseo session · ${paseo.agentId.slice(0, 8)}`;
  const colon = key.indexOf(":");
  if (colon > 0 && colon < key.length - 1) {
    const provider = key.slice(0, colon);
    const shortId = key.slice(colon + 1, colon + 9);
    return `${provider.charAt(0).toUpperCase()}${provider.slice(1)} session · ${shortId}`;
  }
  return key;
}

const rawThreadSchema = z.object({
  key: z.string(),
  title: z.string().nullable().optional(),
  workspace: z.string().nullable().optional(),
  repo: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  agentStatus: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  health: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  lastAgentText: z.string().nullable().optional(),
  lastActivityAt: z.string().nullable().optional(),
  requiresAttention: z.boolean().optional(),
  attentionReason: z.string().nullable().optional(),
  muted: z.union([z.boolean(), z.string(), z.null()]).optional(),
  watch: z
    .object({
      group: z.string().nullable().optional(),
      waitingOn: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  pushPreview: z
    .object({
      action: z.string().optional(),
      playbook: z.string().nullable().optional(),
      reason: z.string().nullable().optional(),
      message: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  live: z.boolean().optional(),
  pr: z
    .object({
      ref: z.string().nullable().optional(),
      url: z.string().nullable().optional(),
      title: z.string().nullable().optional(),
      bodySummary: z.string().nullable().optional(),
      additions: z.number().nullable().optional(),
      deletions: z.number().nullable().optional(),
      changedFiles: z.number().nullable().optional(),
      files: z.array(z.string()).optional(),
      ci: z.object({ state: z.string().nullable().optional() }).nullable().optional(),
    })
    .nullable()
    .optional(),
  openChat: target.optional(),
});

const rawPreferencesSchema = z.object({
  autoApprove: z.boolean().optional(),
  mergePolicy: z.string().optional(),
  cadence: z.string().optional(),
  autoSlices: z.union([z.array(z.string()), z.record(z.string(), z.string())]).optional(),
  providerPriority: z
    .array(z.object({ provider: z.string(), model: z.string().optional() }))
    .optional(),
  paseoFailoverOwner: z.string().optional(),
});

const rawAutonomySchema = z.object({
  handledCount: z.number().optional(),
  handledToday: z.number().optional(),
  totalDecisions: z.number().optional(),
  autonomousPercent: z.number().optional(),
  autonomyPercent: z.number().optional(),
  recentActions: z
    .array(
      z.object({
        id: z.string(),
        slice: z.string().nullable().optional(),
        summary: z.string().nullable().optional(),
        vetoed: z.boolean().optional(),
        reverted: z.boolean().optional(),
      }),
    )
    .optional(),
});

const rawStateSchema = z.object({
  mode: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
  running: z.boolean().optional(),
  lastTickAt: z.string().nullable().optional(),
  lastError: z
    .union([z.string(), z.object({ message: z.string().optional() }), z.null()])
    .optional(),
  questions: z.array(question).optional(),
  cards: z.array(card).optional(),
  preferences: rawPreferencesSchema.optional(),
  autonomy: rawAutonomySchema.optional(),
  activeSummary: activeSummarySchema.passthrough().optional(),
  catchUpSummary: z.string().nullable().optional(),
  snapshot: z
    .object({
      threads: z.array(rawThreadSchema).optional(),
    })
    .nullable()
    .optional(),
});

function errorText(raw: unknown): string | null {
  if (typeof raw === "string") return raw.trim() || null;
  if (raw && typeof raw === "object" && "message" in raw && typeof raw.message === "string") {
    return raw.message.trim() || null;
  }
  return null;
}

export default function contribute(server: PluginServerContext) {
  const api = new OpenAGI();
  const watcher = new OpenAGIEventWatcher(api);
  const pluginDataDir = join(
    process.env.PASEO_HOME || join(homedir(), ".paseo"),
    "plugin-data",
    "openagi-supervisor",
  );
  const outbox = new Outbox(join(pluginDataDir, "outbox"), api, () => watcher.bump());
  const fastChat = new FastSupervisorChat(pluginDataDir, api, () => watcher.bump());
  // OpenAGI's providerPriority preference decides which provider the plugin's own
  // fallback session starts use; the local copy covers an unreachable hub.
  setProviderPriorityResolver(async () => {
    try {
      const raw = rawStateSchema.parse(await api.request("/fleet/api/state"));
      if (raw.preferences?.providerPriority?.length)
        return normalizeProviderPriority(raw.preferences.providerPriority);
    } catch {
      // Use the local copy.
    }
    return normalizeProviderPriority((await readLocalPreferences(pluginDataDir)).providerPriority);
  });

  server.handle(status, async (_input, context) => {
    const [raw, localPrefs] = await Promise.all([
      api.request("/fleet/api/state").then((res) => rawStateSchema.parse(res)),
      readLocalPreferences(pluginDataDir),
    ]);
    const rawThreads = raw.snapshot?.threads ?? [];
    const rawThreadByKey = new Map(rawThreads.map((t) => [t.key, t]));
    const threads = rawThreads.map((t) => {
      const ws = cleanWorkspace(t.workspace);
      const cleanTitle = cleanTitleText(t.title) || ws || formatFallbackTitle(t.key);
      const parsedPaseo = parsePaseoThreadKey(t.key);
      const openChat = t.openChat
        ? parsedPaseo && (!t.openChat.serverId || !t.openChat.agentId)
          ? {
              ...t.openChat,
              serverId: t.openChat.serverId ?? parsedPaseo.serverId,
              agentId: t.openChat.agentId ?? parsedPaseo.agentId,
            }
          : t.openChat
        : parsedPaseo
          ? {
              app: "paseo",
              url: null,
              label: `${cleanTitle} (Paseo)`,
              serverId: parsedPaseo.serverId,
              agentId: parsedPaseo.agentId,
              note: null,
            }
          : null;
      return {
        key: t.key,
        title: cleanTitle,
        workspace: ws,
        repo: t.repo ?? null,
        branch: t.branch ?? null,
        agentStatus: t.agentStatus ?? null,
        state: t.state ?? null,
        health: t.health ?? null,
        watchGroup: t.watch?.group ?? null,
        requiresAttention: Boolean(t.requiresAttention),
        attentionReason: t.attentionReason ?? null,
        pushAvailable: Boolean(t.pushPreview),
        pushReason: t.pushPreview?.reason ?? null,
        muted: Boolean(t.muted),
        reason: t.reason ?? null,
        lastAgentText: t.lastAgentText ?? null,
        lastActivityAt: t.lastActivityAt ?? null,
        prRef: t.pr?.ref ?? null,
        prUrl: t.pr?.url ?? null,
        ciState: t.pr?.ci?.state ?? null,
        live: Boolean(t.live || t.agentStatus === "running" || t.state === "running"),
        openChat,
      };
    });
    const threadByKey = new Map(threads.map((t) => [t.key, t]));
    const questions = raw.questions ?? [];
    const fallbackCards: Array<z.infer<typeof card>> = questions
      .filter((q) => q.kind !== "completed")
      .map((q) => {
        const linked = q.threadKey ? threadByKey.get(q.threadKey) : undefined;
        const rawLinked = q.threadKey ? rawThreadByKey.get(q.threadKey) : undefined;
        const parsedPaseo = parsePaseoThreadKey(q.threadKey);
        const cleanOptions = (q.options ?? []).filter(
          (opt) => !["dismiss", "open thread", "opened"].includes(opt.trim().toLowerCase()),
        );
        const isReady = q.kind === "ready";
        return {
          id: `question:${q.id}`,
          questionId: q.id,
          kind: isReady ? "merge_ready" : "agent_decision",
          kindLabel: isReady ? "PR ready" : "Needs your decision",
          headline: cleanHeadline(q.title || linked?.title || "Needs review", linked?.title),
          sessionTitle: linked?.title ?? null,
          summary: q.body ?? null,
          agentSummary: linked?.lastAgentText ?? null,
          recommendation: null,
          threadKey: q.threadKey ?? null,
          repo: linked?.repo ?? null,
          branch: linked?.branch ?? null,
          workspace: linked?.workspace ?? null,
          prRef: q.prRef ?? linked?.prRef ?? null,
          prUrl: linked?.prUrl ?? null,
          ciState: linked?.ciState ?? null,
          options: cleanOptions,
          primaryAction: isReady
            ? { op: "merge", label: "Merge PR" }
            : cleanOptions[0]
              ? { op: "answer", label: cleanOptions[0], value: cleanOptions[0] }
              : null,
          secondaryAction: cleanOptions[1]
            ? { op: "answer", label: cleanOptions[1], value: cleanOptions[1] }
            : { op: "defer", label: "Later" },
          extraActions: cleanOptions
            .slice(2, 4)
            .map((opt) => ({ op: "answer", label: opt, value: opt })),
          prContext: rawLinked?.pr
            ? {
                ref: rawLinked.pr.ref ?? null,
                url: rawLinked.pr.url ?? null,
                title: rawLinked.pr.title ?? null,
                bodySummary: rawLinked.pr.bodySummary ?? null,
                additions: rawLinked.pr.additions ?? null,
                deletions: rawLinked.pr.deletions ?? null,
                changedFiles: rawLinked.pr.changedFiles ?? null,
                files: rawLinked.pr.files ?? [],
                ciState: rawLinked.pr.ci?.state ?? null,
              }
            : null,
          openChat:
            linked?.openChat ??
            (parsedPaseo
              ? {
                  app: "paseo",
                  url: null,
                  label: "Paseo chat",
                  serverId: parsedPaseo.serverId,
                  agentId: parsedPaseo.agentId,
                  note: null,
                }
              : null),
        };
      });
    const sourceCards = Array.isArray(raw.cards)
      ? raw.cards.filter((c) => c.needsYou !== false && c.kind !== "completed")
      : fallbackCards;
    const rawCards = sourceCards.map((c) => {
      const linked = c.threadKey ? threadByKey.get(c.threadKey) : undefined;
      const parsedPaseo = parsePaseoThreadKey(c.threadKey ?? c.threadKeys?.[0]);
      const resolvedOpenChat = c.openChat
        ? parsedPaseo && (!c.openChat.serverId || !c.openChat.agentId)
          ? {
              ...c.openChat,
              serverId: c.openChat.serverId ?? parsedPaseo.serverId,
              agentId: c.openChat.agentId ?? parsedPaseo.agentId,
            }
          : c.openChat
        : (linked?.openChat ??
          (parsedPaseo
            ? {
                app: "paseo",
                url: null,
                label: `${c.sessionTitle ?? linked?.title ?? "Paseo chat"} (Paseo)`,
                serverId: parsedPaseo.serverId,
                agentId: parsedPaseo.agentId,
                note: null,
              }
            : null));
      const resources = (c.resources ?? []).map((res) => {
        if (!res.serverId && !res.agentId) {
          const p = parsePaseoThreadKey(res.threadKey ?? c.threadKey);
          if (p) return { ...res, serverId: p.serverId, agentId: p.agentId };
        }
        return res;
      });
      const sessionTitle = cleanTitleText(c.sessionTitle) ?? linked?.title ?? null;
      const headline = cleanHeadline(c.headline, sessionTitle);
      const agentSummary = c.agentSummary ?? linked?.lastAgentText ?? null;
      const cleanedRec = cleanRecommendation(c.recommendation);
      const effectiveRec =
        cleanedRec ||
        (c.kind === "merge_ready" || c.kind === "pr_ready"
          ? `Recommend: Merge ${c.prRef ?? "this PR"} after reviewing the diff — CI is green.`
          : c.kind === "ci_failed"
            ? `Recommend: Do not merge yet — have the agent fix CI/conflicts first.`
            : c.options?.[0]
              ? `Recommend: "${c.options[0]}" if the context & caveats above look right.`
              : null);
      return {
        ...c,
        headline,
        sessionTitle,
        agentSummary,
        recommendation: effectiveRec,
        brief:
          c.brief ??
          buildFallbackBrief({
            ...c,
            headline,
            sessionTitle,
            agentSummary,
          }),
        suggestedReplies:
          c.canReply === false || !c.threadKey
            ? []
            : c.suggestedReplies && c.suggestedReplies.length > 0
              ? c.suggestedReplies.filter(
                  (s) => Boolean(effectiveRec) || !/recommendation/i.test(s),
                )
              : buildFallbackReplies(c.kind, Boolean(effectiveRec)),
        workspace: cleanWorkspace(c.workspace) ?? linked?.workspace ?? null,
        project:
          typeof (c as { project?: unknown }).project === "string" &&
          (c as { project: string }).project.trim()
            ? (c as { project: string }).project.trim()
            : deriveCardProjectName(c, linked),
        openChat: resolvedOpenChat,
        resources,
      };
    });
    const cards = await reconcileWatchedCards(context.paseo, api, rawCards);
    const active = threads.filter((t) => t.state !== "excluded" && t.state !== "done");
    const activeSummary = raw.activeSummary
      ? {
          running: raw.activeSummary.running,
          waitingCi: raw.activeSummary.waitingCi,
          needsYou: cards.length,
          total: raw.activeSummary.total,
        }
      : {
          running: active.filter((t) => t.state === "running" || t.state === "local-verify").length,
          waitingCi: active.filter((t) => t.state === "waiting-ci").length,
          needsYou: cards.length,
          total: active.length,
        };

    const rawAutoSlices = raw.preferences?.autoSlices;
    const normalizedAutoSlices = Array.isArray(rawAutoSlices)
      ? rawAutoSlices
      : rawAutoSlices && typeof rawAutoSlices === "object"
        ? Object.entries(rawAutoSlices)
            .filter(([, mode]) => mode === "auto")
            .map(([slice]) => slice)
            .sort()
        : (localPrefs.autoSlices ?? []);
    const handledCount = raw.autonomy?.handledCount ?? raw.autonomy?.handledToday ?? 0;
    const autonomousPercent = raw.autonomy?.autonomousPercent ?? raw.autonomy?.autonomyPercent ?? 0;
    const resolvedAutoApprove =
      typeof localPrefs.autoApprove === "boolean"
        ? localPrefs.autoApprove
        : typeof raw.preferences?.autoApprove === "boolean"
          ? raw.preferences.autoApprove
          : true;

    return {
      revision: watcher.currentRevision(),
      mode: raw.mode ?? "observe",
      enabled: Boolean(raw.enabled),
      running: Boolean(raw.running),
      lastTickAt: raw.lastTickAt ?? null,
      cards,
      questions,
      threads,
      preferences: {
        autoApprove: resolvedAutoApprove,
        mergePolicy: raw.preferences?.mergePolicy ?? localPrefs.mergePolicy ?? "manual_confirm",
        cadence: raw.preferences?.cadence ?? localPrefs.cadence ?? "balanced",
        autoSlices: normalizedAutoSlices,
        providerPriority: normalizeProviderPriority(
          raw.preferences?.providerPriority ?? localPrefs.providerPriority,
        ),
        paseoFailoverOwner: (raw.preferences?.paseoFailoverOwner === "openagi"
          ? "openagi"
          : "auto-resume") as "auto-resume" | "openagi",
        ...(localPrefs.supervisorModel ? { supervisorModel: localPrefs.supervisorModel } : {}),
      },
      autonomy: {
        handledCount,
        totalDecisions: raw.autonomy?.totalDecisions ?? handledCount,
        autonomousPercent,
        recentActions: (raw.autonomy?.recentActions ?? []).map((item) => ({
          id: item.id,
          slice: item.slice ?? null,
          summary: item.summary ?? null,
          vetoed: item.vetoed ?? item.reverted ?? false,
        })),
      },
      activeSummary,
      catchUpSummary: raw.catchUpSummary ?? null,
      error: errorText(raw.lastError),
    };
  });

  server.handle(pulse, ({ since }) => watcher.waitForChange(since));

  async function actSingleCard(
    id: string,
    op: string,
    value: string | undefined,
    paseo: Parameters<typeof handleLegacyActCard>[0]["paseo"],
    images?: ImageAttachment[],
  ) {
    if (images && images.length > 0) {
      return handleLegacyActCard({
        api,
        paseo,
        dataDir: pluginDataDir,
        id,
        op,
        value,
        images,
      });
    }
    try {
      const rawRes = (await api.request(`/fleet/api/cards/${encodeURIComponent(id)}/act`, {
        op,
        ...(value !== undefined ? { value } : {}),
      })) as {
        result?: { ok?: boolean; status?: string; detail?: string; message?: string };
        ok?: boolean;
        status?: string;
        detail?: string;
        message?: string;
      };
      const outcome = rawRes.result ?? rawRes;
      const statusVal = outcome.status ?? null;
      const halted = statusVal === "halted" || statusVal === "blocked";
      if (halted && (op === "reply" || op === "answer" || op === "fix_ci")) {
        const directFallback = await handleLegacyActCard({
          api,
          paseo,
          dataDir: pluginDataDir,
          id,
          op,
          value,
        });
        if (directFallback.ok) return directFallback;
      }
      return {
        ok: outcome.ok !== false && !halted,
        status: statusVal,
        message: outcome.detail ?? outcome.message ?? null,
      };
    } catch (err) {
      if (err instanceof OpenAGIHttpError && err.status === 404) {
        return handleLegacyActCard({
          api,
          paseo,
          dataDir: pluginDataDir,
          id,
          op,
          value,
        });
      }
      throw err;
    }
  }

  server.handle(actCard, async ({ id, op, value, images }, context) => {
    const res = await actSingleCard(id, op, value, context.paseo, images);
    watcher.bump();
    return res;
  });

  server.handle(superviseThread, async ({ key, action, text, prRef, images }, context) => {
    const encodedKey = encodeURIComponent(key);
    if (action === "mute") {
      await api.request(`/fleet/api/threads/${encodedKey}/mute`, { hours: 24 });
      watcher.bump();
      return { ok: true, status: "muted", message: "Muted session for 24h." };
    }
    if (action === "unmute") {
      await api.request(`/fleet/api/threads/${encodedKey}/unmute`, {});
      watcher.bump();
      return { ok: true, status: "unmuted", message: "Unmuted session." };
    }
    if (action === "push") {
      const pushed = await superviseWithPaseoFallback({
        api,
        paseo: context.paseo,
        key,
        action: "push",
        images,
      });
      watcher.bump();
      return pushed;
    }

    let message = "";
    if (action === "continue") {
      message =
        "Continue where you stopped, finish the remaining verification in scope, and report concise status.";
    } else if (action === "fix_ci") {
      message = `Checks or mergeability need attention${prRef ? ` on ${prRef}` : ""}. Please inspect the failing checks or rebase conflicts, fix them in scope, and push an updated commit.`;
    } else if (action === "merge_deploy") {
      message = `Owner approved: once checks are green${prRef ? ` on ${prRef}` : ""}, proceed with merge, any post-merge deployment, and smoke verification in scope, then report back when healthy.`;
    } else if (action === "wrap_up") {
      message =
        "Give a concise wrap-up check: what shipped, whether any PR or deploy is still open, and whether anything still needs my decision.";
    } else {
      message = (text ?? "").trim();
    }

    if (!message && (!images || images.length === 0)) {
      return {
        ok: false,
        status: "blocked",
        message: "Enter a message or attach an image to send.",
      };
    }

    const delivered = await superviseWithPaseoFallback({
      api,
      paseo: context.paseo,
      key,
      action,
      message,
      images,
    });
    watcher.bump();
    return delivered;
  });

  server.handle(setMode, async ({ mode }) => {
    const res = (await api.request("/fleet/api/mode", { mode })) as { mode?: string };
    watcher.bump();
    return { ok: true, mode: res.mode ?? mode };
  });

  server.handle(updatePreferences, async (patch) => {
    await saveLocalPreferences(pluginDataDir, patch);
    try {
      await api.request("/fleet/api/preferences", patch);
    } catch (err) {
      if (!(err instanceof OpenAGIHttpError && (err.status === 404 || err.status === 400))) {
        // Keep local preference persisted even if remote hub is unreachable.
      }
    }
    watcher.bump();
    return { ok: true };
  });

  server.handle(scan, async () => {
    invalidateDirectHierarchyCache();
    await api.request("/fleet/api/scan", {});
    watcher.bump();
    return { ok: true };
  });

  server.handle(history, async ({ before, channel }) => {
    if (await fastChat.hasLocalKey()) {
      return history.output.parse(await fastChat.getHistory(before, channel));
    }
    return history.output.parse(
      await api.request(
        `/conversations/supervisor/messages?limit=50${before ? `&before=${encodeURIComponent(before)}` : ""}`,
      ),
    );
  });

  server.handle(modelsList, async () => {
    const localPrefs = await readLocalPreferences(pluginDataDir);
    const models = await fastChat.getAvailableModels();
    const currentModel =
      localPrefs.supervisorModel || process.env.OPENAGI_SUPERVISOR_MODEL?.trim() || "gpt-6.2-sol";
    return modelsList.output.parse({ currentModel, models });
  });

  server.handle(search, async ({ query }, context) => {
    try {
      return search.output.parse(
        await api.request(`/fleet/api/search?query=${encodeURIComponent(query)}&limit=30`),
      );
    } catch (err) {
      if (err instanceof OpenAGIHttpError && err.status === 404) {
        return search.output.parse(await handleLegacySearch({ api, paseo: context.paseo, query }));
      }
      throw err;
    }
  });

  server.handle(
    send,
    async ({ id, text, focusedCardId, channel, project, model, images }, context) => {
      if (await fastChat.hasLocalKey()) {
        const localPrefs = await readLocalPreferences(pluginDataDir);
        const autoApprove = localPrefs.autoApprove ?? true;
        const chosenModel =
          model?.trim() ||
          localPrefs.supervisorModel ||
          process.env.OPENAGI_SUPERVISOR_MODEL?.trim() ||
          "gpt-6.2-sol";
        if (model?.trim() && model.trim() !== localPrefs.supervisorModel) {
          await saveLocalPreferences(pluginDataDir, { supervisorModel: model.trim() });
        }
        return await fastChat.enqueue({
          id,
          text,
          focusedCardId,
          channel,
          project,
          model: chosenModel,
          images,
          paseo: context.paseo,
          autoApprove,
          getOpenCards: async () => {
            const st = rawStateSchema.parse(await api.request("/fleet/api/state"));
            return await reconcileWatchedCards(context.paseo, api, st.cards ?? []);
          },
          actCardFn: (cid, cop, cval, cimgs) => actSingleCard(cid, cop, cval, context.paseo, cimgs),
        });
      }
      await api.request("/conversations/supervisor/messages?limit=1");
      return outbox.enqueue(id, text, focusedCardId);
    },
  );

  server.handle(approveChatAction, async ({ actionId }, context) => {
    const res = await fastChat.approveAction(actionId, context.paseo, (cid, cop, cval, cimgs) =>
      actSingleCard(cid, cop, cval, context.paseo, cimgs),
    );
    watcher.bump();
    return res;
  });

  server.handle(delivery, async ({ id, channel, sinceSeq }) => {
    if (await fastChat.hasLocalKey()) {
      const fast = await fastChat.waitForDelivery({ id, channel, sinceSeq });
      if (fast.id || sinceSeq !== undefined) return fast;
    }
    return await outbox.status(id);
  });

  server.handle(batchCards, async ({ op, filter, cardIds, value }, context) => {
    try {
      const rawRes = (await api.request("/fleet/api/cards/batch", {
        op,
        ...(filter !== undefined ? { filter } : {}),
        ...(cardIds !== undefined ? { cardIds } : {}),
        ...(value !== undefined ? { value } : {}),
      })) as {
        result?: {
          ok?: boolean;
          total?: number;
          succeeded?: number;
          halted?: number;
          detail?: string;
        };
      };
      const outcome = rawRes.result ?? {};
      watcher.bump();
      return {
        ok: outcome.ok !== false,
        total: outcome.total ?? 0,
        succeeded: outcome.succeeded ?? 0,
        halted: outcome.halted ?? 0,
        message: outcome.detail ?? null,
      };
    } catch (err) {
      if (
        !(
          err instanceof OpenAGIHttpError &&
          (err.status === 404 || err.code === "main-pairing-required")
        )
      ) {
        throw err;
      }
      // Per-card fallback via /fleet/api/state + /fleet/api/cards/:id/act when the
      // main hub has not yet updated to expose /fleet/api/cards/batch directly.
      const rawState = (await api.request("/fleet/api/state")) as {
        cards?: Array<{
          id: string;
          questionId?: string | null;
          kind?: string;
          prRef?: string | null;
          ciState?: string | null;
          mergeState?: string | null;
          primaryAction?: { op?: string; label?: string } | null;
        }>;
      };
      const openCards = Array.isArray(rawState.cards) ? rawState.cards : [];
      const normOp = op.trim().toLowerCase();
      const cardOp = normOp === "merge_green" ? "merge" : normOp;
      let targets = cardIds?.length
        ? cardIds
            .map((cid) => openCards.find((c) => c.id === cid || c.questionId === cid))
            .filter((c): c is NonNullable<typeof c> => Boolean(c))
        : [...openCards];

      if (normOp === "merge_green" || filter === "green_prs") {
        targets = targets.filter(
          (c) =>
            Boolean(c.prRef) &&
            (c.kind === "merge_ready" || c.kind === "pr_ready") &&
            c.primaryAction?.op === "merge" &&
            c.primaryAction?.label === "Merge PR" &&
            !["FAILURE", "ERROR", "PENDING", "IN_PROGRESS"].includes(
              String(c.ciState ?? "").toUpperCase(),
            ) &&
            String(c.mergeState ?? "").toUpperCase() !== "DIRTY",
        );
      } else if (filter === "ci_failed" || (normOp === "fix_ci" && !cardIds?.length)) {
        targets = targets.filter((c) => c.kind === "ci_failed" || c.primaryAction?.op === "fix_ci");
      } else if (filter === "questions" || filter === "non_pr") {
        targets = targets.filter(
          (c) => c.kind !== "merge_ready" && c.kind !== "pr_ready" && c.kind !== "ci_failed",
        );
      }

      targets = targets.slice(0, 25);
      let succeeded = 0;
      let halted = 0;
      for (const c of targets) {
        const res = await actSingleCard(c.id, cardOp, value, context.paseo);
        if (res.ok) succeeded += 1;
        else halted += 1;
      }
      watcher.bump();
      return {
        ok: halted === 0,
        total: targets.length,
        succeeded,
        halted,
        message:
          targets.length === 0
            ? "No open decision cards matched that batch filter."
            : `Processed ${targets.length} card${targets.length === 1 ? "" : "s"}: ${succeeded} succeeded${halted ? `, ${halted} halted` : ""}.`,
      };
    }
  });

  server.handle(workspaces, async ({ query }, context) => {
    try {
      const q = query?.trim() ? `?query=${encodeURIComponent(query.trim())}&limit=30` : "?limit=30";
      return workspaces.output.parse(await api.request(`/fleet/api/workspaces${q}`));
    } catch {
      return workspaces.output.parse(await handleFallbackWorkspaces(context.paseo, query ?? ""));
    }
  });

  server.handle(startSession, async (input, context) => {
    const direct = await handleFallbackStartSession(context.paseo, input);
    if (direct.ok) {
      invalidateDirectHierarchyCache();
      watcher.bump();
      return direct;
    }
    try {
      const rawRes = (await api.request("/fleet/api/sessions/start", input)) as {
        session?: {
          key?: string;
          serverId?: string;
          agentId?: string;
          title?: string | null;
          workspace?: string;
        };
      };
      const s = rawRes.session;
      watcher.bump();
      return {
        ok: Boolean(s?.key),
        key: s?.key,
        serverId: s?.serverId,
        agentId: s?.agentId,
        title: s?.title ?? null,
        message: s?.workspace
          ? `Started Paseo session in ${s.workspace}.`
          : "Started Paseo session.",
      };
    } catch {
      return direct;
    }
  });

  server.handle(hierarchy, async ({ project }, context) => {
    let openCards: Array<{ id: string; threadKey?: string | null; prRef?: string | null }> = [];
    try {
      const st = rawStateSchema.parse(await api.request("/fleet/api/state"));
      const reconciled = await reconcileWatchedCards(context.paseo, api, st.cards ?? []);
      openCards = reconciled;
    } catch {
      // State is optional when computing Paseo hierarchy.
    }
    return hierarchy.output.parse(
      await handleDirectHierarchy(context.paseo, { project, openCards }),
    );
  });

  server.handle(chatHistory, async ({ key, limit }, context) => {
    if (key.trim().startsWith("paseo:")) {
      return chatHistory.output.parse(
        await handleDirectChatHistory(context.paseo, key, limit ?? 20),
      );
    }
    try {
      const encoded = encodeURIComponent(key.trim());
      const qs = `?limit=${Math.min(50, Math.max(1, limit ?? 20))}`;
      const raw = (await api.request(`/fleet/api/threads/${encoded}/transcript${qs}`)) as {
        transcript?: unknown;
      };
      return chatHistory.output.parse(raw.transcript);
    } catch {
      return chatHistory.output.parse(
        await handleDirectChatHistory(context.paseo, key, limit ?? 20),
      );
    }
  });

  server.handle(dispatchGoal, async (input, context) => {
    const direct = await handleDirectDispatchGoal(context.paseo, input);
    if (input.mode !== "preview") watcher.bump();
    return dispatchGoal.output.parse(direct);
  });

  server.handle(syncThemes, async (input, context) => {
    let raw: { result?: Record<string, unknown> };
    try {
      raw = (await api.request("/fleet/api/themes/sync", input)) as typeof raw;
    } catch (err) {
      if (
        err instanceof OpenAGIHttpError &&
        err.status !== 404 &&
        err.code !== "main-pairing-required"
      ) {
        return {
          ok: false,
          dryRun: Boolean(input.dryRun),
          plannedCount: 0,
          appliedCount: 0,
          failedCount: 0,
          message: err.message,
          assignments: [],
        };
      }
      const direct = await handleDirectSyncThemes(context.paseo, input);
      if (!input.dryRun) watcher.bump();
      return syncThemes.output.parse(direct);
    }
    if (!input.dryRun) watcher.bump();
    return syncThemes.output.parse(raw.result);
  });

  server.handle(tasksList, async (input) => {
    const q = input?.queue ? encodeURIComponent(input.queue) : "user";
    const res = (await api.request(`/tasks?queue=${q}`)) as { tasks?: unknown[] };
    return tasksList.output.parse({ tasks: Array.isArray(res?.tasks) ? res.tasks : [] });
  });

  server.handle(taskCreate, async (input) => {
    const task = await api.request("/tasks", { ...input, queue: "user", source: "supervisor" });
    watcher.bump();
    return taskCreate.output.parse({ ok: true, task });
  });

  server.handle(taskComplete, async ({ id }) => {
    await api.request(`/tasks/${encodeURIComponent(id)}/complete`, {});
    watcher.bump();
    return taskComplete.output.parse({ ok: true, id });
  });

  return () => {
    watcher.close();
    outbox.close();
    fastChat.close();
  };
}
