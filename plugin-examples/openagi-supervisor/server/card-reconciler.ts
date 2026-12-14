import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { z } from "zod";
import type { card } from "../shared/contracts";
import type { OpenAGI } from "./openagi";
import { redactSecrets, resolveLocalOpenAiKey } from "./themes-coordinator";

type PaseoApi = PluginHandlerContext["paseo"];
type CardItem = z.infer<typeof card>;

const PASEO_KEY_RE = /^paseo:([^.]+)\.(.+)$/;
const REFRESH_THROTTLE_MS = 5_000;
const DISMISS_SUPPRESS_TTL_MS = 10 * 60_000;
const MEMO_TTL_MS = 30 * 60_000;

interface MemoizedVerdict {
  marker: string;
  relevant: boolean;
  checkedAt: number;
}

const dismissedUntil = new Map<string, number>();
const verdictMemo = new Map<string, MemoizedVerdict>();
let lastReconcileAt = 0;
let inflightReconcile: Promise<Set<string>> | null = null;

function pruneCaches(now: number) {
  for (const [k, until] of dismissedUntil) {
    if (until <= now) dismissedUntil.delete(k);
  }
  if (verdictMemo.size > 200) {
    for (const [k, entry] of verdictMemo) {
      if (now - entry.checkedAt > MEMO_TTL_MS) verdictMemo.delete(k);
    }
  }
}

function markCardDismissed(c: CardItem, api: OpenAGI) {
  const until = Date.now() + DISMISS_SUPPRESS_TTL_MS;
  dismissedUntil.set(c.id, until);
  if (c.questionId) {
    dismissedUntil.set(`question:${c.questionId}`, until);
  }
  const rawQid =
    c.questionId || (c.id.startsWith("question:") ? c.id.slice("question:".length) : null);
  if (rawQid) {
    void api
      .request(`/fleet/api/questions/${encodeURIComponent(rawQid)}`, { dismiss: true })
      .catch(() => {});
  } else if (!c.id.startsWith("pref:")) {
    void api
      .request(`/fleet/api/cards/${encodeURIComponent(c.id)}/act`, { op: "dismiss" })
      .catch(() => {});
  }
}

function isSuppressed(c: CardItem, now: number): boolean {
  const byId = dismissedUntil.get(c.id);
  if (byId && byId > now) return true;
  if (c.questionId) {
    const byQid = dismissedUntil.get(`question:${c.questionId}`);
    if (byQid && byQid > now) return true;
  }
  return false;
}

function isPrMergeCard(c: CardItem): boolean {
  return (
    c.kind === "merge_ready" ||
    c.kind === "pr_ready" ||
    c.kind === "preference" ||
    c.primaryAction?.op === "merge"
  );
}

async function judgeRelevanceBatch(
  items: Array<{
    cardId: string;
    memoKey: string;
    marker: string;
    headline: string;
    summary: string;
    decision: string;
    noticedAt: string | null;
    sessionStatus: string;
    recentTail: string;
  }>,
): Promise<Map<string, boolean> | null> {
  const apiKey = await resolveLocalOpenAiKey();
  if (!apiKey || items.length === 0) return null;

  const capped = items.slice(0, 8);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_500);
  timer.unref?.();

  try {
    const res = await fetch("https://api.openai.com/v1/decisions", {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-6-luna",
        input: JSON.stringify({
          watched_cards: capped.map((item, idx) => ({
            idx,
            headline: redactSecrets(item.headline).slice(0, 200),
            summary: redactSecrets(item.summary).slice(0, 360),
            decision_needed: redactSecrets(item.decision).slice(0, 260),
            card_created_at: item.noticedAt,
            session_status: item.sessionStatus,
            recent_tail: redactSecrets(item.recentTail).slice(0, 1400),
          })),
        }),
        questions: capped.map((_, idx) => ({
          type: "predicate",
          name: `c${idx}_relevant`,
          instructions:
            `Look at \`watched_cards[${idx}]\`. Given \`recent_tail\` and \`session_status\`, is this card's question or blocker ` +
            `STILL unanswered, current, and worthwhile to ask the owner right now — as opposed to out-of-date because the owner ` +
            `already followed up in the chat, the coding session already moved past it or finished the task, or the blocker was resolved?`,
        })),
      }),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => null)) as {
      answers?: Array<{ name?: string; probability?: number }>;
    } | null;
    if (!res.ok || !Array.isArray(json?.answers)) return null;
    const verdicts = new Map<string, boolean>();
    capped.forEach((item, idx) => {
      const ans = json.answers?.find((a) => a.name === `c${idx}_relevant`);
      if (typeof ans?.probability === "number" && Number.isFinite(ans.probability)) {
        verdicts.set(item.cardId, ans.probability >= 0.42);
      }
    });
    return verdicts;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function reconcileWatchedCards(
  paseo: PaseoApi,
  api: OpenAGI,
  cards: CardItem[],
): Promise<CardItem[]> {
  if (cards.length === 0) return cards;
  const now = Date.now();
  pruneCaches(now);

  const visible = cards.filter((c) => !isSuppressed(c, now));
  if (visible.length === 0) return [];

  const candidateCards = visible
    .filter((c) => !isPrMergeCard(c) && Boolean(c.threadKey || c.threadKeys?.[0]))
    .slice(0, 10);
  if (candidateCards.length === 0) return visible;

  if (now - lastReconcileAt < REFRESH_THROTTLE_MS && !inflightReconcile) {
    return visible.filter((c) => {
      const memo = verdictMemo.get(`${c.id}::${c.noticedAt ?? ""}`);
      return memo ? memo.relevant : true;
    });
  }

  if (!inflightReconcile) {
    lastReconcileAt = now;
    inflightReconcile = (async () => {
      const newlyDropped = new Set<string>();
      try {
        const directory = await Promise.race([
          paseo.hosts.list(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_800)),
        ]);
        if (!directory) return newlyDropped;

        const hostClients = new Map<string, Promise<PaseoApi>>();
        const getClient = (serverId: string): Promise<PaseoApi> | null => {
          if (serverId === directory.self.serverId) return Promise.resolve(paseo);
          const online = directory.hosts.some(
            (h) => h.serverId === serverId && h.enabled && h.status === "online",
          );
          if (!online) return null;
          let existing = hostClients.get(serverId);
          if (!existing) {
            existing = paseo.hosts.client(serverId);
            hostClients.set(serverId, existing);
          }
          return existing;
        };

        const toJudge: Parameters<typeof judgeRelevanceBatch>[0] = [];

        await Promise.all(
          candidateCards.map(async (c) => {
            const rawKey = (c.threadKey ?? c.threadKeys?.[0] ?? "").trim();
            const m = PASEO_KEY_RE.exec(rawKey);
            if (!m) return;
            const [, serverId, agentId] = m;
            const clientPromise = getClient(serverId!);
            if (!clientPromise) return;

            try {
              const targetApi = await Promise.race([
                clientPromise,
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_800)),
              ]);
              if (!targetApi) return;
              const ref = targetApi.agents.ref(agentId!);
              await Promise.race([
                ref.refresh(),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_800)),
              ]);
              const snap = ref.current();
              if (!snap) return;

              if (snap.archivedAt) {
                newlyDropped.add(c.id);
                markCardDismissed(c, api);
                return;
              }

              const permCount = Array.isArray(snap.pendingPermissions)
                ? snap.pendingPermissions.length
                : 0;
              const isPermissionCard =
                c.id.startsWith("agent-card:") ||
                c.kind === "permission" ||
                /\b(?:permission\s+prompt|approve\s+tool|allow\s+command)\b/i.test(c.headline);
              if (isPermissionCard && permCount === 0) {
                newlyDropped.add(c.id);
                markCardDismissed(c, api);
                return;
              }

              const marker = `${snap.status}:${snap.updatedAt ?? ""}:${permCount}`;
              const memoKey = `${c.id}::${c.noticedAt ?? ""}`;
              const memo = verdictMemo.get(memoKey);
              if (memo && memo.marker === marker) {
                if (!memo.relevant) newlyDropped.add(c.id);
                return;
              }

              const noticedMs = c.noticedAt ? Date.parse(c.noticedAt) : NaN;
              const updatedMs = snap.updatedAt ? Date.parse(snap.updatedAt) : NaN;
              const unchangedSinceNoticed =
                Number.isFinite(noticedMs) &&
                Number.isFinite(updatedMs) &&
                updatedMs <= noticedMs + 1_500;
              if (unchangedSinceNoticed) {
                verdictMemo.set(memoKey, { marker, relevant: true, checkedAt: Date.now() });
                return;
              }

              const tail = await Promise.race([
                ref.timeline.refetch({ direction: "tail", limit: 10 }),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_200)),
              ]);
              if (!tail) return;

              const msgEntries = (tail.entries ?? []).filter(
                (e) => e.item?.type === "user_message" || e.item?.type === "assistant_message",
              );
              if (Number.isFinite(noticedMs)) {
                const directOwnerFollowUp = msgEntries.some((e) => {
                  if (e.item.type !== "user_message") return false;
                  const txt = String(e.item.text ?? "").trim();
                  if (txt.startsWith("[OpenAGI supervisor]")) return false;
                  const ts = e.timestamp ? Date.parse(e.timestamp) : NaN;
                  return Number.isFinite(ts) && ts > noticedMs + 1_000;
                });
                if (directOwnerFollowUp && snap.status === "running") {
                  verdictMemo.set(memoKey, { marker, relevant: false, checkedAt: Date.now() });
                  newlyDropped.add(c.id);
                  markCardDismissed(c, api);
                  return;
                }
              }

              const recentTail = msgEntries
                .slice(-6)
                .map((e) => {
                  const role = e.item.type === "user_message" ? "user" : "assistant";
                  const txt = String((e.item as { text?: string }).text ?? "")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 280);
                  return `[${role}${e.timestamp ? ` @ ${e.timestamp}` : ""}]: ${txt}`;
                })
                .join("\n");

              if (!recentTail) {
                verdictMemo.set(memoKey, { marker, relevant: true, checkedAt: Date.now() });
                return;
              }

              toJudge.push({
                cardId: c.id,
                memoKey,
                marker,
                headline: c.headline,
                summary: c.summary || c.brief?.whatChanged || "",
                decision: c.brief?.decision || c.recommendation || c.headline,
                noticedAt: c.noticedAt ?? null,
                sessionStatus: snap.status,
                recentTail,
              });
            } catch {
              // Fail open on individual session errors.
            }
          }),
        );

        if (toJudge.length > 0) {
          const verdicts = await judgeRelevanceBatch(toJudge);
          for (const item of toJudge) {
            const relevant = verdicts?.get(item.cardId) ?? true;
            verdictMemo.set(item.memoKey, {
              marker: item.marker,
              relevant,
              checkedAt: Date.now(),
            });
            if (!relevant) {
              newlyDropped.add(item.cardId);
              const targetCard = candidateCards.find((c) => c.id === item.cardId);
              if (targetCard) markCardDismissed(targetCard, api);
            }
          }
        }
      } finally {
        inflightReconcile = null;
      }
      return newlyDropped;
    })();
  }

  try {
    const dropped = await Promise.race([
      inflightReconcile,
      new Promise<Set<string>>((resolve) => setTimeout(() => resolve(new Set()), 2_800)),
    ]);
    return visible.filter((c) => {
      if (dropped.has(c.id)) return false;
      const memo = verdictMemo.get(`${c.id}::${c.noticedAt ?? ""}`);
      return memo ? memo.relevant : true;
    });
  } catch {
    return visible;
  }
}
