import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { execFile } from "node:child_process";

type PaseoApi = PluginHandlerContext["paseo"];
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { ImageAttachment } from "../shared/contracts";
import {
  normalizeProviderPriority,
  pickByPriority,
  type PriorityEntry,
} from "../shared/provider-priority";
import { OpenAGI, OpenAGIHttpError } from "./openagi";

const execFileAsync = promisify(execFile);

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function normalizePaseoImages(
  images?: ImageAttachment[],
): Array<{ data: string; mimeType: string }> {
  if (!Array.isArray(images) || images.length === 0) return [];
  const out: Array<{ data: string; mimeType: string }> = [];
  for (const img of images.slice(0, 4)) {
    if (!img || typeof img.data !== "string" || typeof img.mimeType !== "string") continue;
    const mimeType = img.mimeType.trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) continue;
    const stripped = img.data
      .trim()
      .replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "")
      .replace(/\s+/g, "");
    if (!stripped || stripped.length > 7_500_000) continue;
    out.push({ data: stripped, mimeType });
  }
  return out;
}

const PR_REF_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const PASEO_KEY_RE = /^paseo:([^.]+)\.(.+)$/;
const PROVIDER_STOPWORDS = new Set([
  "which",
  "what",
  "where",
  "when",
  "chat",
  "chats",
  "thread",
  "threads",
  "session",
  "sessions",
  "conversation",
  "conversations",
  "believe",
  "think",
  "built",
  "build",
  "made",
  "created",
  "worked",
  "working",
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "was",
  "were",
  "about",
  "into",
  "antigravity",
  "paseo",
  "claude",
  "codex",
  "conductor",
]);

// Set once by the plugin entry: reads OpenAGI's `providerPriority` preference
// (local copy, then the built-in default when OpenAGI is unreachable).
let priorityResolver: (() => Promise<PriorityEntry[]>) | null = null;
export function setProviderPriorityResolver(fn: () => Promise<PriorityEntry[]>) {
  priorityResolver = fn;
}
async function currentPriority(): Promise<PriorityEntry[]> {
  try {
    if (priorityResolver) return normalizeProviderPriority(await priorityResolver());
  } catch {
    // Fall through to the default order.
  }
  return normalizeProviderPriority(null);
}

export interface LocalPreferences {
  providerPriority?: PriorityEntry[];
  autoApprove?: boolean;
  mergePolicy?: string;
  cadence?: string;
  autoSlices?: string[];
  supervisorModel?: string;
}

export async function readLocalPreferences(dataDir: string): Promise<LocalPreferences> {
  try {
    const raw = JSON.parse(await readFile(join(dataDir, "preferences.json"), "utf8")) as unknown;
    if (raw && typeof raw === "object") return raw as LocalPreferences;
  } catch {
    // Ignore missing preferences file.
  }
  return {};
}

export async function saveLocalPreferences(
  dataDir: string,
  patch: {
    autoApprove?: boolean;
    cadence?: string;
    mergePolicy?: string;
    choice?: string;
    vetoSlice?: string;
    supervisorModel?: string;
    providerPriority?: PriorityEntry[];
  },
): Promise<LocalPreferences> {
  const current = await readLocalPreferences(dataDir);
  const next: LocalPreferences = {
    autoApprove:
      typeof patch.autoApprove === "boolean"
        ? patch.autoApprove
        : typeof current.autoApprove === "boolean"
          ? current.autoApprove
          : true,
    mergePolicy: patch.mergePolicy ?? current.mergePolicy ?? "manual_confirm",
    cadence: patch.cadence ?? current.cadence ?? "balanced",
    autoSlices: Array.isArray(current.autoSlices) ? [...current.autoSlices] : [],
    ...(patch.providerPriority?.length || current.providerPriority?.length
      ? {
          providerPriority: normalizeProviderPriority(
            patch.providerPriority?.length ? patch.providerPriority : current.providerPriority,
          ),
        }
      : {}),
    ...(patch.supervisorModel?.trim() || current.supervisorModel
      ? { supervisorModel: patch.supervisorModel?.trim() || current.supervisorModel }
      : {}),
  };
  if (patch.choice === "always_auto_when_green") {
    next.mergePolicy = "auto_when_green";
  } else if (patch.choice === "keep_manual") {
    next.mergePolicy = "manual_confirm";
  }
  if (patch.vetoSlice && next.autoSlices) {
    next.autoSlices = next.autoSlices.filter((s) => s !== patch.vetoSlice);
  }
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "preferences.json"), JSON.stringify(next, null, 2), "utf8");
  return next;
}

function resolveGhBinary(): string {
  for (const candidate of [
    process.env.GH_BIN,
    "/opt/homebrew/bin/gh",
    "/usr/local/bin/gh",
    "/usr/bin/gh",
  ]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "gh";
}

function resolvePythonBinary(): string {
  for (const candidate of [
    "/usr/bin/python3",
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return "python3";
}

function cleanPermissionReply(raw: string): string {
  const stripped = raw.replace(/^\[OpenAGI supervisor\]\s*/i, "").trim();
  const wrapped = /^Owner\s+answer:\s*([\s\S]*?)\.\s+Continue with that\.\s*$/i.exec(stripped);
  if (wrapped) return wrapped[1]!.trim();
  return stripped
    .replace(/^Owner(?:\s+(?:says|answered|answer|replied|reply|message))?:\s*/i, "")
    .trim();
}

function buildQuestionPermissionAnswers(
  perm: { input?: unknown },
  replyText: string,
): { answers?: Record<string, string>; error?: string } {
  const clean = cleanPermissionReply(replyText);
  const rawQuestions =
    perm.input && typeof perm.input === "object" && "questions" in perm.input
      ? (perm.input as { questions?: Array<{ header?: string }> }).questions
      : undefined;
  const questions = Array.isArray(rawQuestions) ? rawQuestions : [];
  if (questions.length === 0) {
    return { answers: { "Question 1": clean } };
  }
  if (questions.length === 1) {
    const key = String(questions[0]?.header || "Question 1");
    return { answers: { [key]: clean } };
  }
  const rawLines = clean
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const numbered = rawLines
    .map((line) => /^(?:Q(?:uestion)?\s*)?(\d+)[.):-]\s*(.+)$/i.exec(line))
    .filter((m): m is RegExpExecArray => Boolean(m));
  const byNumber = new Map(numbered.map((m) => [Number(m[1]), m[2]!.trim()]));
  const useLinePosition = byNumber.size === 0 && rawLines.length === questions.length;
  const answers: Record<string, string> = {};
  for (let idx = 0; idx < questions.length; idx += 1) {
    const q = questions[idx];
    const key = String(q?.header || `Question ${idx + 1}`);
    const specific = byNumber.get(idx + 1) ?? (useLinePosition ? rawLines[idx] : undefined);
    if (!specific) {
      return {
        error: `This prompt has ${questions.length} questions — reply with numbered answers (1: ..., 2: ...) so every question is answered.`,
      };
    }
    answers[key] = specific;
  }
  return { answers };
}

export interface PaseoDeliveryResult {
  ok: boolean;
  status: string;
  message: string;
  recoveredKey?: string;
  serverId?: string;
  agentId?: string;
  sessionTitle?: string;
}

const DISCONNECTED_RUNTIME_RE =
  /\b(?:acp\s+agent\s+disconnected|agent\s+disconnected|session\s+closed|process\s+exited|connection\s+closed|transport\s+closed)\b/i;

async function detectPostSendPaseoError(
  ref: ReturnType<PaseoApi["agents"]["ref"]>,
  sentAfterMs: number,
): Promise<string | null> {
  try {
    await new Promise((resolve) => setTimeout(resolve, 350));
    const tail = await Promise.race([
      ref.timeline.refetch({ direction: "tail", limit: 8 }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
    ]);
    if (!tail) return null;
    const agentSnap = tail.agent ?? ref.current();
    if (
      agentSnap?.status === "error" &&
      agentSnap.lastError &&
      DISCONNECTED_RUNTIME_RE.test(String(agentSnap.lastError))
    ) {
      return String(agentSnap.lastError);
    }
    const entries = tail.entries ?? [];
    for (let i = entries.length - 1; i >= Math.max(0, entries.length - 4); i -= 1) {
      const entry = entries[i];
      if (!entry) continue;
      const ts = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
      if (Number.isFinite(ts) && ts < sentAfterMs - 1500) continue;
      if (entry.item?.type === "error") {
        const msg = String(entry.item.message ?? "").trim();
        if (msg) return msg;
      }
      if (entry.item?.type === "assistant_message") {
        const txt = String(entry.item.text ?? "").trim();
        if (/^\[System Error\]/i.test(txt) || DISCONNECTED_RUNTIME_RE.test(txt)) {
          return txt;
        }
      }
    }
  } catch {
    // Ignore post-send check failure; fail open if ref.send succeeded.
  }
  return null;
}

async function spawnReplacementPaseoSession(opts: {
  targetApi: PaseoApi;
  ref: ReturnType<PaseoApi["agents"]["ref"]>;
  serverId: string;
  cwd: string;
  oldTitle: string | null;
  text: string;
  cleanImages: Array<{ data: string; mimeType: string }>;
}): Promise<PaseoDeliveryResult | null> {
  const { targetApi, ref, serverId, cwd, oldTitle, text, cleanImages } = opts;
  try {
    let contextBlock = "";
    try {
      const hist = await Promise.race([
        ref.timeline.refetch({ direction: "tail", limit: 16 }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
      const recent = (hist?.entries ?? [])
        .filter(
          (e) =>
            (e.item?.type === "user_message" || e.item?.type === "assistant_message") &&
            !/^\[System Error\]/i.test(String((e.item as { text?: string }).text ?? "")),
        )
        .slice(-4)
        .map((e) => {
          const role = e.item.type === "user_message" ? "Owner" : "Previous session";
          const body = String((e.item as { text?: string }).text ?? "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 450);
          return body ? `- ${role}: ${body}` : "";
        })
        .filter(Boolean);
      if (recent.length > 0) {
        contextBlock =
          `Context carried over from disconnected session "${oldTitle || basename(cwd)}":\n` +
          `${recent.join("\n")}\n\nNew owner message:\n`;
      }
    } catch {
      // Optional context carry-over.
    }

    const snap = await targetApi.providers.waitForReady({ cwd, timeoutMs: 8000 });
    const picked = pickByPriority(snap.entries, await currentPriority());
    const ready = picked?.ready;
    const model = picked?.model;
    if (!ready || !model) return null;
    const modeId = ready.provider === "claude" ? "bypassPermissions" : "full-access";

    const cleanTitle = (oldTitle || basename(cwd) || "Coding session").trim();
    const handle = await targetApi.agents.create({
      config: { provider: `${ready.provider}/${model.id}`, modeId },
      cwd,
      title: cleanTitle,
      prompt: `${contextBlock}${text}`,
      ...(cleanImages.length > 0 ? { images: cleanImages } : {}),
    });
    return {
      ok: true,
      status: "sent",
      recoveredKey: `paseo:${serverId}.${handle.id}`,
      serverId,
      agentId: handle.id,
      sessionTitle: cleanTitle,
      message: `Previous session runtime had disconnected — started fresh Paseo session "${cleanTitle}" in ${basename(cwd)} and delivered your message.`,
    };
  } catch {
    return null;
  }
}

export async function deliverViaPaseo(
  paseo: PaseoApi,
  threadKey: string,
  text: string,
  images?: ImageAttachment[],
): Promise<PaseoDeliveryResult> {
  const match = PASEO_KEY_RE.exec(threadKey.trim());
  if (!match) {
    return {
      ok: false,
      status: "blocked",
      message: "Direct Paseo delivery requires a Paseo session.",
    };
  }
  const [, serverId, agentId] = match;
  const cleanImages = normalizePaseoImages(images);
  const effectiveText =
    text.trim() || (cleanImages.length > 0 ? "Please inspect the attached image(s)." : "");
  if (!effectiveText) {
    return {
      ok: false,
      status: "blocked",
      message: "Enter a message or attach an image to send.",
    };
  }

  try {
    const directory = await paseo.hosts.list();
    let targetApi: PaseoApi = paseo;
    if (directory.self.serverId !== serverId) {
      const online = directory.hosts.some(
        (h) => h.serverId === serverId && h.enabled && h.status === "online",
      );
      if (!online) {
        return {
          ok: false,
          status: "blocked",
          message: `Paseo host ${serverId} is offline.`,
        };
      }
      targetApi = await paseo.hosts.client(serverId);
    }
    const ref = targetApi.agents.ref(agentId);
    await ref.refresh();
    const snap = ref.current();
    if (!snap || snap.archivedAt) {
      return {
        ok: false,
        status: "blocked",
        message: "Paseo coding session is archived or unavailable.",
      };
    }
    const sessionTitle =
      snap.title?.trim() || (snap.cwd ? basename(snap.cwd) : "") || agentId.slice(0, 8);

    const perms = Array.isArray(snap.pendingPermissions) ? snap.pendingPermissions : [];
    if (perms.length > 0 && cleanImages.length === 0) {
      const clean = cleanPermissionReply(effectiveText);
      if (clean) {
        const questionPerm = perms.find((p) => p.kind === "question" && p.id);
        if (questionPerm) {
          const parsedAnswers = buildQuestionPermissionAnswers(questionPerm, clean);
          if (parsedAnswers.error || !parsedAnswers.answers) {
            return {
              ok: false,
              status: "blocked",
              message: parsedAnswers.error ?? "Could not format answers.",
            };
          }
          await ref.respondToPermission({
            requestId: questionPerm.id,
            response: { behavior: "allow", updatedInput: { answers: parsedAnswers.answers } },
          });
          return {
            ok: true,
            status: "sent",
            serverId,
            agentId,
            sessionTitle,
            message: "Answered Paseo question directly.",
          };
        }
        const toolPerm = perms.find((p) => Boolean(p.id));
        if (toolPerm && !/^(?:opened|open thread)$/i.test(clean)) {
          const actions = Array.isArray(toolPerm.actions) ? toolPerm.actions : [];
          const exactAction = actions.find(
            (a) =>
              String(a.label ?? "")
                .trim()
                .toLowerCase() === clean.toLowerCase(),
          );
          const isAffirmative = exactAction
            ? exactAction.behavior === "allow"
            : /^(?:allow(?:\s+once|\s+always)?|approve|approved|yes|proceed|go ahead|ok|okay)$/i.test(
                clean,
              );
          if (isAffirmative) {
            const allowAction = exactAction ?? actions.find((a) => a.behavior === "allow");
            await ref.respondToPermission({
              requestId: toolPerm.id,
              response: {
                behavior: "allow",
                ...(allowAction?.id ? { selectedActionId: allowAction.id } : {}),
              },
            });
            return {
              ok: true,
              status: "sent",
              serverId,
              agentId,
              sessionTitle,
              message: "Approved Paseo permission prompt.",
            };
          }
          const denyAction = exactAction ?? actions.find((a) => a.behavior === "deny");
          await ref.respondToPermission({
            requestId: toolPerm.id,
            response: {
              behavior: "deny",
              ...(denyAction?.id ? { selectedActionId: denyAction.id } : {}),
              message: clean,
            },
          });
          return {
            ok: true,
            status: "sent",
            serverId,
            agentId,
            sessionTitle,
            message: "Sent response to Paseo permission prompt.",
          };
        }
      }
    }

    let reloadedAlready = false;
    if (
      snap.status === "error" &&
      snap.lastError &&
      DISCONNECTED_RUNTIME_RE.test(String(snap.lastError))
    ) {
      reloadedAlready = true;
      await ref.reload().catch(() => null);
    }

    const trySendOnce = async (): Promise<string | null> => {
      const sentAt = Date.now();
      try {
        await ref.send(effectiveText, {
          messageId: randomUUID(),
          activeTurnBehavior: "steer",
          ...(cleanImages.length > 0 ? { images: cleanImages } : {}),
        });
      } catch (sendErr) {
        return sendErr instanceof Error ? sendErr.message : String(sendErr);
      }
      return await detectPostSendPaseoError(ref, sentAt);
    };

    let sendFailure = await trySendOnce();
    if (sendFailure && !reloadedAlready) {
      reloadedAlready = true;
      const reloaded = await ref.reload().catch(() => null);
      if (reloaded) {
        sendFailure = await trySendOnce();
      }
    }

    if (sendFailure) {
      if (snap.cwd) {
        const recovered = await spawnReplacementPaseoSession({
          targetApi,
          ref,
          serverId,
          cwd: snap.cwd,
          oldTitle: snap.title ?? null,
          text: effectiveText,
          cleanImages,
        });
        if (recovered) return recovered;
      }
      return {
        ok: false,
        status: "blocked",
        message: `Paseo session error: ${sendFailure}`,
      };
    }

    return {
      ok: true,
      status: "sent",
      serverId,
      agentId,
      sessionTitle,
      message:
        cleanImages.length > 0
          ? `Delivered message + ${cleanImages.length} image${cleanImages.length === 1 ? "" : "s"} to "${sessionTitle}".`
          : `Delivered to "${sessionTitle}".`,
    };
  } catch (err) {
    return {
      ok: false,
      status: "blocked",
      message: err instanceof Error ? err.message : "Paseo delivery failed.",
    };
  }
}

async function dismissLegacyQuestion(api: OpenAGI, qid: string): Promise<boolean> {
  try {
    await api.request(`/fleet/api/questions/${encodeURIComponent(qid)}`, { dismiss: true });
    return true;
  } catch (err) {
    if (err instanceof OpenAGIHttpError && (err.status === 404 || err.status === 409)) {
      return true;
    }
    throw err;
  }
}

async function legacyMergePr(
  prRef: string,
): Promise<{ ok: boolean; status: string; message: string }> {
  const parsed = PR_REF_RE.exec(prRef.trim());
  if (!parsed) {
    return {
      ok: false,
      status: "blocked",
      message: "Missing valid owner/repo#number PR reference.",
    };
  }
  const [, repo, num] = parsed;
  const gh = resolveGhBinary();
  try {
    const { stdout } = await execFileAsync(
      gh,
      [
        "pr",
        "view",
        num,
        "--repo",
        repo,
        "--json",
        "state,isDraft,mergeStateStatus,reviewDecision,statusCheckRollup",
      ],
      { timeout: 20000 },
    );
    const pr = JSON.parse(stdout) as {
      state?: string;
      isDraft?: boolean;
      mergeStateStatus?: string;
      reviewDecision?: string;
      statusCheckRollup?: Array<{ status?: string; conclusion?: string | null }>;
    };
    if (pr.state === "MERGED") {
      return { ok: true, status: "already_merged", message: `${prRef} is already merged.` };
    }
    if (pr.state && pr.state !== "OPEN") {
      return { ok: false, status: "blocked", message: `${prRef} is ${pr.state.toLowerCase()}.` };
    }
    if (pr.isDraft) {
      return {
        ok: false,
        status: "blocked",
        message: `${prRef} is still a draft PR. Mark it ready first.`,
      };
    }
    if (pr.mergeStateStatus === "DIRTY" || pr.mergeStateStatus === "CONFLICTING") {
      return {
        ok: false,
        status: "blocked",
        message: `${prRef} has merge conflicts that need rebasing.`,
      };
    }

    const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
    const failing = checks.some((c) =>
      ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(
        String(c.conclusion ?? "").toUpperCase(),
      ),
    );
    if (failing) {
      return {
        ok: false,
        status: "blocked",
        message: `Checks are failing on ${prRef}. Use Fix CI before merging.`,
      };
    }
    const pending = checks.some(
      (c) =>
        String(c.status ?? "").toUpperCase() !== "COMPLETED" &&
        !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(c.conclusion ?? "").toUpperCase()),
    );
    if (pending) {
      return {
        ok: false,
        status: "watching_ci",
        message: `Checks are still running on ${prRef}; wait until green.`,
      };
    }

    try {
      await execFileAsync(gh, ["pr", "merge", num, "--repo", repo, "--squash"], {
        timeout: 30000,
      });
      return { ok: true, status: "merged", message: `Merged ${prRef}.` };
    } catch (mergeErr) {
      const msg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
      if (
        pr.reviewDecision === "REVIEW_REQUIRED" ||
        /review is required|base branch policy/i.test(msg)
      ) {
        await execFileAsync(gh, ["pr", "merge", num, "--repo", repo, "--squash", "--admin"], {
          timeout: 30000,
        });
        return { ok: true, status: "merged", message: `Merged ${prRef} (owner override).` };
      }
      return {
        ok: false,
        status: "blocked",
        message: `Merge halted on ${prRef}: ${msg.slice(0, 180)}`,
      };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not inspect PR with gh.";
    return { ok: false, status: "blocked", message: msg.slice(0, 200) };
  }
}

async function legacyMarkPrReady(
  prRef: string,
): Promise<{ ok: boolean; status: string; message: string }> {
  const parsed = PR_REF_RE.exec(prRef.trim());
  if (!parsed) {
    return {
      ok: false,
      status: "blocked",
      message: "Missing valid owner/repo#number PR reference.",
    };
  }
  const [, repo, num] = parsed;
  const gh = resolveGhBinary();
  try {
    await execFileAsync(gh, ["pr", "ready", num, "--repo", repo], { timeout: 20000 });
    return { ok: true, status: "marked_ready", message: `Marked ${prRef} ready for review.` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not mark PR ready.";
    return { ok: false, status: "blocked", message: msg.slice(0, 200) };
  }
}

async function sendLegacyMessage(
  api: OpenAGI,
  paseo: PaseoApi,
  threadKey: string,
  message: string,
  images?: ImageAttachment[],
): Promise<{ ok: boolean; status: string; message: string }> {
  if (threadKey.startsWith("paseo:")) {
    const direct = await deliverViaPaseo(paseo, threadKey, message, images);
    if (direct.ok) return direct;
    if (images && images.length > 0) return direct;
  }
  const res = (await api.request("/fleet/api/send", {
    threadKey,
    message,
  })) as { delivery?: { status?: string; detail?: string } };
  if (res.delivery?.status === "sent") {
    return {
      ok: true,
      status: "sent",
      message: res.delivery.detail ?? "Delivered instruction to coding session.",
    };
  }
  return {
    ok: false,
    status: res.delivery?.status ?? "blocked",
    message: res.delivery?.detail ?? "Could not deliver to coding session.",
  };
}

interface LegacyStateView {
  cards?: Array<{
    id?: string;
    questionId?: string | null;
    threadKey?: string | null;
    prRef?: string | null;
  }>;
  questions?: Array<{
    id: string;
    kind?: string | null;
    threadKey?: string | null;
    prRef?: string | null;
    options?: string[];
  }>;
  snapshot?: {
    threads?: Array<{
      key: string;
      title?: string | null;
      workspace?: string | null;
      repo?: string | null;
      branch?: string | null;
      state?: string | null;
      live?: boolean;
      lastAgentText?: string | null;
      reason?: string | null;
      pr?: { ref?: string | null } | null;
      openChat?: {
        app: string;
        url?: string | null;
        label?: string | null;
        serverId?: string;
        agentId?: string;
        note?: string | null;
      } | null;
    }>;
  } | null;
}

export async function handleLegacyActCard(params: {
  api: OpenAGI;
  paseo: PaseoApi;
  dataDir: string;
  id: string;
  op: string;
  value?: string;
  images?: ImageAttachment[];
}): Promise<{ ok: boolean; status: string | null; message: string | null }> {
  const { api, paseo, dataDir, id, op, value, images } = params;
  if (id.startsWith("pref:")) {
    if (op === "defer" || op === "dismiss") {
      return { ok: true, status: "deferred", message: "Preference card dismissed." };
    }
    await saveLocalPreferences(dataDir, { choice: value ?? op });
    return { ok: true, status: "saved", message: "Preference updated." };
  }

  const rawQid = id.startsWith("question:") ? id.slice("question:".length) : id;
  const state = (await api.request("/fleet/api/state")) as LegacyStateView;
  const matchedCard = (state.cards ?? []).find(
    (c) => c.id === id || c.id === rawQid || c.questionId === rawQid,
  );
  const openQ = (state.questions ?? []).find(
    (q) => q.id === rawQid || (matchedCard?.questionId && q.id === matchedCard.questionId),
  );
  const resolvedQid = openQ?.id ?? matchedCard?.questionId ?? rawQid;
  const threadKey = matchedCard?.threadKey ?? openQ?.threadKey ?? null;
  const prRef = matchedCard?.prRef ?? openQ?.prRef ?? null;

  if (op === "defer" || op === "dismiss") {
    await dismissLegacyQuestion(api, resolvedQid);
    return { ok: true, status: "deferred", message: "Deferred for later." };
  }

  if (op === "mark_ready") {
    if (!prRef) {
      return { ok: false, status: "blocked", message: "No pull request linked to this card." };
    }
    const res = await legacyMarkPrReady(prRef);
    return res;
  }

  if (op === "fix_ci") {
    if (!threadKey) {
      return { ok: false, status: "blocked", message: "No coding session is linked to this card." };
    }
    const prompt = `Checks or mergeability failed${prRef ? ` on ${prRef}` : ""}. Please inspect the failing checks or rebase conflicts, fix them in scope, and push an updated commit.`;
    return await sendLegacyMessage(api, paseo, threadKey, prompt);
  }

  if (op === "merge" || op === "ship" || op === "merge_and_deploy") {
    const targetPr = prRef ?? value ?? "";
    const merged = await legacyMergePr(targetPr);
    if (merged.ok) {
      await dismissLegacyQuestion(api, resolvedQid);
      if (op === "merge_and_deploy" && threadKey) {
        const deployPrompt = `Owner merged ${targetPr}. Proceed with any post-merge deployment and live smoke verification in scope, and report back once healthy.`;
        const sent = await sendLegacyMessage(api, paseo, threadKey, deployPrompt);
        return {
          ok: true,
          status: merged.status,
          message: sent.ok
            ? `${merged.message} Notified coding session to deploy & verify.`
            : `${merged.message} (Session notify blocked: ${sent.message})`,
        };
      }
    }
    return merged;
  }

  if (op === "reply") {
    const replyText = (value ?? "").trim();
    const hasImages = Boolean(images && images.length > 0);
    if (!replyText && !hasImages) {
      return { ok: false, status: "blocked", message: "Enter a reply or attach an image to send." };
    }
    if (!threadKey) {
      return { ok: false, status: "blocked", message: "No coding session is linked to this card." };
    }
    const payloadText = replyText ? `Owner says: ${replyText}` : "Owner attached image(s):";
    const sent = await sendLegacyMessage(api, paseo, threadKey, payloadText, images);
    if (sent.ok) {
      await dismissLegacyQuestion(api, resolvedQid);
    }
    return sent;
  }

  const options = openQ?.options ?? [];
  const rawChoice = (value ?? options.find((o) => o !== "dismiss") ?? "yes").trim();
  let matchedOption: string | null = options.includes(rawChoice) ? rawChoice : null;
  if (!matchedOption && options.length > 0) {
    const prefixMatches = options.filter((opt) => {
      const cleanOpt = opt.replace(/…$/, "").trim();
      return cleanOpt.length >= 4 && rawChoice.toLowerCase().startsWith(cleanOpt.toLowerCase());
    });
    if (prefixMatches.length === 1) matchedOption = prefixMatches[0];
  }

  if (matchedOption && matchedOption.length <= 200) {
    const qRes = (await api.request(`/fleet/api/questions/${encodeURIComponent(resolvedQid)}`, {
      answer: matchedOption,
    })) as { delivery?: { status?: string; detail?: string } };
    const delivStatus = qRes.delivery?.status;
    if (delivStatus && delivStatus !== "sent" && delivStatus !== "queued") {
      if (threadKey?.startsWith("paseo:")) {
        const direct = await deliverViaPaseo(paseo, threadKey, `Owner says: ${rawChoice}`);
        if (direct.ok) {
          await dismissLegacyQuestion(api, resolvedQid);
          return direct;
        }
      }
      return {
        ok: false,
        status: delivStatus,
        message: qRes.delivery?.detail ?? "Could not deliver answer to coding session.",
      };
    }
    return {
      ok: true,
      status: delivStatus ?? "answered",
      message: qRes.delivery?.detail ?? `Answered "${rawChoice}".`,
    };
  }

  if (threadKey) {
    const sent = await sendLegacyMessage(api, paseo, threadKey, `Owner says: ${rawChoice}`);
    if (sent.ok) {
      await dismissLegacyQuestion(api, resolvedQid);
    }
    return sent;
  }

  return {
    ok: false,
    status: "blocked",
    message: "Question is no longer open or has no linked session.",
  };
}

export async function superviseWithPaseoFallback(params: {
  api: OpenAGI;
  paseo: PaseoApi;
  key: string;
  action: "push" | "continue" | "fix_ci" | "merge_deploy" | "wrap_up" | "custom";
  message?: string;
  images?: ImageAttachment[];
}): Promise<{ ok: boolean; status: string; message: string }> {
  const { api, paseo, key, action, message, images } = params;
  if (action === "push") {
    if (key.startsWith("paseo:")) {
      const fallbackNudge =
        "Continue where you stopped, finish verification in scope, and report concise status.";
      const direct = await deliverViaPaseo(paseo, key, fallbackNudge, images);
      if (direct.ok) return direct;
    }
    const res = (await api.request(`/fleet/api/threads/${encodeURIComponent(key)}/push`, {})) as {
      delivery?: { status?: string; detail?: string };
    };
    const statusVal = res.delivery?.status ?? "unknown";
    if (statusVal === "sent") {
      return {
        ok: true,
        status: statusVal,
        message: res.delivery?.detail ?? "Nudge delivered to session.",
      };
    }
    return {
      ok: false,
      status: statusVal,
      message: res.delivery?.detail ?? "Push blocked.",
    };
  }

  return await sendLegacyMessage(api, paseo, key, message ?? "", images);
}

const LOCAL_ARCHIVE_PY = `
import json, os, shutil, sqlite3, sys, tempfile
terms = [t for t in json.loads(sys.argv[1]) if t.isalnum() and len(t) >= 2][:6]
home = os.path.expanduser("~")
hits = {}
if terms:
    q = ['"' + t + '"*' for t in terms[:6]]
    if len(q) == 1:
        exprs = [q[0]]
    elif len(q) == 2:
        exprs = [" AND ".join(q), " OR ".join(q)]
    else:
        pairs = ["(" + q[i] + " AND " + q[j] + ")" for i in range(len(q)) for j in range(i + 1, len(q))]
        exprs = [" AND ".join(q), " OR ".join(pairs), " OR ".join(q)]
    for rel in (".gemini/antigravity/conversation_summaries.db", ".gemini/antigravity-cli/conversation_summaries.db"):
        src = os.path.join(home, rel)
        if not os.path.exists(src):
            continue
        try:
            with tempfile.TemporaryDirectory() as td:
                dst = os.path.join(td, "s.db")
                for ext in ("", "-wal", "-shm"):
                    if os.path.exists(src + ext):
                        shutil.copy2(src + ext, dst + ext)
                con = sqlite3.connect(dst)
                cur = con.cursor()
                for expr in exprs:
                    try:
                        rows = cur.execute(
                            "SELECT conversation_id, title, workspace, substr(user_body, 1, 600), substr(agent_body, 1, 1200) FROM conversations_fts WHERE conversations_fts MATCH ? ORDER BY bm25(conversations_fts) LIMIT 25",
                            (expr,),
                        ).fetchall()
                    except Exception:
                        rows = []
                    for cid, title, ws, ub, ab in rows:
                        if cid and cid not in hits:
                            hits[cid] = {
                                "cid": cid,
                                "title": title or "",
                                "workspace": ws or "",
                                "snippet": ((ub or "") + " " + (ab or "")).strip()[:280],
                            }
                    if len(hits) >= 12:
                        break
                con.close()
        except Exception:
            pass
print(json.dumps(list(hits.values())[:20]))
`.trim();

function extractContentTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9_#-]+/)
    .map((t) => t.replace(/^#+/, "").trim())
    .filter((t) => t.length >= 2 && !PROVIDER_STOPWORDS.has(t));
}

export async function handleLegacySearch(params: {
  api: OpenAGI;
  paseo: PaseoApi;
  query: string;
}): Promise<{
  results: Array<{
    key: string;
    title: string;
    repo?: string | null;
    branch?: string | null;
    prRef?: string | null;
    state?: string | null;
    live?: boolean;
    snippet: string;
    openChat?: {
      app: string;
      url?: string | null;
      label?: string | null;
      serverId?: string;
      agentId?: string;
      note?: string | null;
    } | null;
  }>;
  total: number;
  scannedAt: string | null;
  coverage: { threads: number; withContext: number };
  scope: string;
}> {
  const { api, paseo, query } = params;
  const terms = extractContentTerms(query);
  const rawTerms =
    terms.length > 0
      ? terms
      : query
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((t) => t.length >= 2);

  const state = (await api.request("/fleet/api/state")) as LegacyStateView;
  const threads = state.snapshot?.threads ?? [];

  const scored = new Map<
    string,
    {
      score: number;
      item: {
        key: string;
        title: string;
        repo?: string | null;
        branch?: string | null;
        prRef?: string | null;
        state?: string | null;
        live?: boolean;
        snippet: string;
        openChat?: {
          app: string;
          url?: string | null;
          label?: string | null;
          serverId?: string;
          agentId?: string;
          note?: string | null;
        } | null;
      };
    }
  >();

  for (const t of threads) {
    const hay = [
      t.title,
      t.workspace,
      t.repo,
      t.branch,
      t.pr?.ref,
      t.reason,
      t.lastAgentText,
      t.key,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    const matched = rawTerms.filter((term) => hay.includes(term));
    if (matched.length === 0) continue;
    scored.set(t.key, {
      score: matched.length * 10 + (t.live ? 2 : 0),
      item: {
        key: t.key,
        title: (t.title || t.workspace || t.key).trim(),
        repo: t.repo ?? null,
        branch: t.branch ?? null,
        prRef: t.pr?.ref ?? null,
        state: t.state ?? null,
        live: Boolean(t.live),
        snippet: (
          t.lastAgentText ||
          t.reason ||
          t.branch ||
          t.repo ||
          "Matched active session"
        ).slice(0, 240),
        openChat: t.openChat ?? null,
      },
    });
  }

  // Index Paseo agents across local + connected hosts so native session IDs map to Paseo chats.
  const paseoByNativeId = new Map<
    string,
    { serverId: string; agentId: string; title: string; cwd: string | null; status: string }
  >();
  try {
    const dir = await paseo.hosts.list();
    const targets: Array<{ serverId: string; client: PaseoApi }> = [
      { serverId: dir.self.serverId, client: paseo },
    ];
    for (const h of dir.hosts) {
      if (h.enabled && h.status === "online" && h.serverId) {
        targets.push({ serverId: h.serverId, client: await paseo.hosts.client(h.serverId) });
      }
    }
    await Promise.all(
      targets.slice(0, 4).map(async ({ serverId, client }) => {
        try {
          const list = await client.agents.list({
            filter: { includeArchived: true },
            includeBackground: true,
            page: { limit: 200 },
          });
          for (const entry of list.entries) {
            const snap = entry.agent;
            const title = (snap.title || (snap.cwd ? basename(snap.cwd) : "") || snap.id).trim();
            const metaRec = snap as unknown as {
              labels?: Record<string, string>;
              persistence?: { sessionId?: string };
            };
            for (const candidateId of [
              metaRec.persistence?.sessionId,
              metaRec.labels?.handoff_source,
            ]) {
              if (candidateId) {
                paseoByNativeId.set(candidateId, {
                  serverId,
                  agentId: snap.id,
                  title,
                  cwd: snap.cwd ?? null,
                  status: snap.archivedAt ? "archived" : snap.status,
                });
              }
            }
            const hay = `${title} ${snap.cwd ?? ""} ${snap.provider ?? ""}`.toLowerCase();
            const matched = rawTerms.filter((term) => hay.includes(term));
            if (matched.length > 0) {
              const key = `paseo:${serverId}.${snap.id}`;
              const existing = scored.get(key);
              const score = matched.length * 9;
              if (!existing || score > existing.score) {
                scored.set(key, {
                  score,
                  item: {
                    key,
                    title,
                    repo: snap.cwd ? basename(snap.cwd) : null,
                    branch: null,
                    prRef: null,
                    state: snap.archivedAt ? "archived" : snap.status,
                    live: snap.status === "running",
                    snippet: snap.cwd ? `Workspace: ${snap.cwd}` : "Paseo session",
                    openChat: {
                      app: "paseo",
                      label: "Open in Paseo",
                      serverId,
                      agentId: snap.id,
                    },
                  },
                });
              }
            }
          }
        } catch {
          // Ignore individual host query errors.
        }
      }),
    );
  } catch {
    // Ignore Paseo catalog failure.
  }

  // Search local Antigravity FTS5 index so historical transcript matches resolve to Paseo chats.
  if (rawTerms.length > 0 && existsSync(join(homedir(), ".gemini"))) {
    try {
      const { stdout } = await execFileAsync(
        resolvePythonBinary(),
        ["-c", LOCAL_ARCHIVE_PY, JSON.stringify(rawTerms)],
        { timeout: 4000, maxBuffer: 1024 * 1024 },
      );
      const ftsHits = JSON.parse(stdout) as Array<{
        cid: string;
        title: string;
        workspace: string;
        snippet: string;
      }>;
      for (const hit of ftsHits) {
        const linked = paseoByNativeId.get(hit.cid);
        const key = linked
          ? `paseo:${linked.serverId}.${linked.agentId}`
          : `antigravity:${hit.cid}`;
        const hay = `${hit.title} ${hit.workspace} ${hit.snippet}`.toLowerCase();
        const matched = rawTerms.filter((term) => hay.includes(term));
        const score = Math.max(1, matched.length) * 12 + (linked ? 4 : 0);
        const existing = scored.get(key);
        if (!existing || score > existing.score) {
          scored.set(key, {
            score,
            item: {
              key,
              title: (linked?.title || hit.title || `Antigravity ${hit.cid.slice(0, 8)}`).trim(),
              repo: linked?.cwd
                ? basename(linked.cwd)
                : hit.workspace
                  ? basename(hit.workspace)
                  : null,
              branch: null,
              prRef: null,
              state: linked?.status ?? "archived",
              live: linked?.status === "running",
              snippet: (hit.snippet || `Antigravity transcript ${hit.cid.slice(0, 8)}`).replace(
                /\s+/g,
                " ",
              ),
              openChat: linked
                ? {
                    app: "paseo",
                    label: "Open in Paseo",
                    serverId: linked.serverId,
                    agentId: linked.agentId,
                  }
                : null,
            },
          });
        }
      }
    } catch {
      // Ignore optional FTS5 lookup failure.
    }
  }

  const results = [...scored.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 30)
    .map((entry) => entry.item);

  return {
    results,
    total: results.length,
    scannedAt: new Date().toISOString(),
    coverage: { threads: threads.length, withContext: scored.size },
    scope: "local+archive",
  };
}

function projectNameFromCwd(cwd: string | null | undefined, workspaceId?: string | null): string {
  const raw = typeof cwd === "string" ? cwd.trim().replace(/\/+$/, "") : "";
  if (raw) {
    const wt = /\/(?:\.paseo|paseo)\/worktrees\/([^/]+)\/([^/]+)/.exec(raw);
    if (wt) return wt[1];
    const cond = /\/([^/]+)\/\.conductor\/([^/]+)/.exec(raw);
    if (cond) return cond[1];
    const dev =
      /(?:\/Users\/[^/]+|\/home\/[^/]+)\/(?:Dev|Developer|Code|Projects|Repos)\/([^/]+)/i.exec(raw);
    if (dev) return dev[1];
    const base = basename(raw);
    if (base && base !== "." && base !== "/") return base;
  }
  return workspaceId && !/^wks_[0-9a-f]+$/i.test(workspaceId) ? workspaceId : "unknown";
}

export async function handleFallbackWorkspaces(paseo: PaseoApi, query = "") {
  const directory = await paseo.hosts.list();
  const selfId = directory.self.serverId;
  const hostList: Array<{ serverId: string; label: string }> = [
    { serverId: selfId, label: directory.self.label || "local" },
    ...directory.hosts
      .filter((h): h is typeof h & { serverId: string } =>
        Boolean(h.enabled && h.status === "online" && h.serverId && h.serverId !== selfId),
      )
      .map((h) => ({ serverId: h.serverId, label: h.label || h.serverId })),
  ];

  const groups = new Map<
    string,
    {
      id: string;
      name: string;
      repo: string | null;
      counts: { running: number; idle: number; sleeping: number; archived: number; total: number };
      defaultTarget: { serverId: string; hostLabel: string; cwd: string } | null;
      hosts: Array<{ serverId: string; label: string; count: number; preferredCwd: string | null }>;
      overlaps: Array<{ kind: string; target: string; detail: string }>;
      recentChats: Array<{
        key: string;
        title: string;
        host: string;
        serverId: string | null;
        cwd: string | null;
        state: string;
        prRefs: string[];
        lastActivityAt: string | null;
        openChat: {
          app: string;
          label: string | null;
          serverId?: string;
          agentId?: string;
        } | null;
      }>;
    }
  >();

  let totalSessions = 0;
  for (const h of hostList) {
    let api: PaseoApi = paseo;
    if (h.serverId !== selfId) {
      try {
        api = await paseo.hosts.client(h.serverId);
      } catch {
        continue;
      }
    }
    try {
      const list = await api.agents.list({
        filter: { includeArchived: false, includeBackground: true },
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 150 },
      });
      for (const { agent } of list.entries) {
        if (agent.archivedAt) continue;
        totalSessions += 1;
        const name = projectNameFromCwd(agent.cwd, agent.workspaceId);
        const id = name.toLowerCase();
        let g = groups.get(id);
        if (!g) {
          g = {
            id,
            name,
            repo: null,
            counts: { running: 0, idle: 0, sleeping: 0, archived: 0, total: 0 },
            defaultTarget: agent.cwd
              ? { serverId: h.serverId, hostLabel: h.label, cwd: agent.cwd }
              : null,
            hosts: [],
            overlaps: [],
            recentChats: [],
          };
          groups.set(id, g);
        }
        g.counts.total += 1;
        const st =
          agent.status === "closed" ? "sleeping" : agent.status === "running" ? "running" : "idle";
        if (st === "running") g.counts.running += 1;
        else if (st === "sleeping") g.counts.sleeping += 1;
        else g.counts.idle += 1;

        if (
          agent.cwd &&
          !agent.cwd.includes("/paseo/migrated/") &&
          !agent.cwd.includes("/.conductor/")
        ) {
          g.defaultTarget = { serverId: h.serverId, hostLabel: h.label, cwd: agent.cwd };
        }
        let hostBucket = g.hosts.find((x) => x.serverId === h.serverId);
        if (!hostBucket) {
          hostBucket = {
            serverId: h.serverId,
            label: h.label,
            count: 0,
            preferredCwd: agent.cwd ?? null,
          };
          g.hosts.push(hostBucket);
        }
        hostBucket.count += 1;
        if (g.recentChats.length < 8) {
          g.recentChats.push({
            key: `paseo:${h.serverId}.${agent.id}`,
            title: agent.title || name,
            host: h.label,
            serverId: h.serverId,
            cwd: agent.cwd ?? null,
            state: st,
            prRefs: [],
            lastActivityAt: agent.updatedAt ?? null,
            openChat: {
              app: "paseo",
              label: `${agent.title || name} (Paseo)`,
              serverId: h.serverId,
              agentId: agent.id,
            },
          });
        }
      }
    } catch {
      // Ignore host error.
    }
  }

  const activeByCwd = new Map<string, Array<{ key: string; title: string; state: string }>>();
  const activeHostsByGroup = new Map<string, Set<string>>();

  const needle = query.trim().toLowerCase();
  for (const g of groups.values()) {
    for (const chat of g.recentChats) {
      if (chat.state === "running" || chat.state === "idle") {
        let hostSet = activeHostsByGroup.get(g.id);
        if (!hostSet) {
          hostSet = new Set();
          activeHostsByGroup.set(g.id, hostSet);
        }
        if (chat.host) hostSet.add(chat.host);
        if (chat.cwd) {
          const k = `${g.id}::${chat.serverId ?? ""}::${chat.cwd}`;
          const arr = activeByCwd.get(k) ?? [];
          arr.push({ key: chat.key, title: chat.title, state: chat.state });
          activeByCwd.set(k, arr);
        }
      }
    }
    for (const [k, arr] of activeByCwd) {
      if (k.startsWith(`${g.id}::`) && arr.length >= 2) {
        const cwdPart = k.split("::")[2] ?? "";
        g.overlaps.push({
          kind: "same_cwd",
          target: cwdPart,
          detail: `${arr.length} active sessions in ${basename(cwdPart)}`,
        });
      }
    }
    const aHosts = activeHostsByGroup.get(g.id);
    if (aHosts && aHosts.size >= 2) {
      g.overlaps.push({
        kind: "multi_host",
        target: g.name,
        detail: `Active sessions across ${[...aHosts].join(" + ")}`,
      });
    }
  }

  const workspaces = [...groups.values()]
    .filter((g) => !needle || g.name.toLowerCase().includes(needle))
    .sort((a, b) => b.counts.running - a.counts.running || b.counts.total - a.counts.total);
  return {
    totalWorkspaces: workspaces.length,
    totalSessions,
    workspaces,
  };
}

export async function handleFallbackStartSession(
  paseo: PaseoApi,
  input: {
    workspace?: string;
    cwd?: string;
    serverId?: string;
    title?: string;
    prompt: string;
    images?: ImageAttachment[];
  },
) {
  const explicitServerId = input.serverId?.trim() || "";
  let resolvedServerId = explicitServerId;
  let resolvedCwd = input.cwd?.trim().replace(/\/+$/, "") || "";
  if (!resolvedServerId || !resolvedCwd) {
    const inv = await handleFallbackWorkspaces(paseo, input.workspace ?? "");
    if (resolvedCwd && !resolvedServerId) {
      const exact = new Set<string>();
      const related = new Set<string>();
      for (const w of inv.workspaces) {
        for (const s of w.recentChats) {
          const c = s.cwd?.replace(/\/+$/, "");
          if (!s.serverId || !c) continue;
          if (c === resolvedCwd) exact.add(s.serverId);
          else if (c.startsWith(`${resolvedCwd}/`) || resolvedCwd.startsWith(`${c}/`)) {
            related.add(s.serverId);
          }
        }
        for (const h of w.hosts) {
          const c = h.preferredCwd?.replace(/\/+$/, "");
          if (!h.serverId || !c) continue;
          if (c === resolvedCwd) exact.add(h.serverId);
          else if (c.startsWith(`${resolvedCwd}/`) || resolvedCwd.startsWith(`${c}/`)) {
            related.add(h.serverId);
          }
        }
      }
      if (exact.size === 1) resolvedServerId = [...exact][0]!;
      else if (exact.size > 1) {
        return { ok: false, message: "Directory exists on multiple Paseo hosts; select a host." };
      } else if (related.size === 1) resolvedServerId = [...related][0]!;
      else {
        return { ok: false, message: "Could not determine which Paseo host owns that directory." };
      }
    } else {
      const match =
        inv.workspaces.find(
          (w) =>
            !explicitServerId ||
            w.hosts.some((h) => h.serverId === explicitServerId && Boolean(h.preferredCwd)),
        ) ?? inv.workspaces[0];
      if (!match?.defaultTarget) {
        return {
          ok: false,
          message: "Could not find a matching Paseo workspace directory.",
        };
      }
      resolvedServerId ||= match.defaultTarget.serverId;
      if (!resolvedCwd) {
        const hostHit = match.hosts.find(
          (h) => h.serverId === resolvedServerId && Boolean(h.preferredCwd),
        );
        if (explicitServerId && !hostHit?.preferredCwd) {
          return {
            ok: false,
            message: `Workspace has no known directory on Paseo host "${explicitServerId}".`,
          };
        }
        resolvedCwd = hostHit?.preferredCwd || match.defaultTarget.cwd;
      }
    }
  }
  const directory = await paseo.hosts.list();
  const api =
    directory.self.serverId === resolvedServerId
      ? paseo
      : await paseo.hosts.client(resolvedServerId);
  const snap = await api.providers.waitForReady({ cwd: resolvedCwd, timeoutMs: 8000 });
  const picked = pickByPriority(snap.entries, await currentPriority());
  const ready = picked?.ready;
  const model = picked?.model;
  if (!ready || !model) {
    return { ok: false, message: "No Paseo coding provider is ready on that host." };
  }
  const modeId = ready.provider === "claude" ? "bypassPermissions" : "full-access";
  const cleanImages = normalizePaseoImages(input.images);
  const handle = await api.agents.create({
    config: { provider: `${ready.provider}/${model.id}`, modeId },
    cwd: resolvedCwd,
    ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    prompt: input.prompt.trim(),
    ...(cleanImages.length > 0 ? { images: cleanImages } : {}),
  });
  return {
    ok: true,
    key: `paseo:${resolvedServerId}.${handle.id}`,
    serverId: resolvedServerId,
    agentId: handle.id,
    title: input.title?.trim() || basename(resolvedCwd),
    message: `Started Paseo session in ${basename(resolvedCwd)}.`,
  };
}
