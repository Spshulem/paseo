import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";
import type { card, ImageAttachment, target } from "../shared/contracts";
import {
  deliverViaPaseo,
  handleFallbackStartSession,
  normalizePaseoImages,
} from "./legacy-compat";
import type { OpenAGI } from "./openagi";
import {
  getCachedDirectHierarchy,
  handleDirectChatHistory,
  handleDirectDispatchGoal,
  invalidateDirectHierarchyCache,
  redactSecrets,
  resolveLocalOpenAiKey,
} from "./themes-coordinator";

type PaseoApi = PluginHandlerContext["paseo"];
type CardItem = z.infer<typeof card>;
type TargetLink = NonNullable<z.infer<typeof target>>;
type DeliveryState = "queued" | "sending" | "sent" | "uncertain" | "failed";

interface StoredImagePreview {
  id?: string;
  name?: string;
  mimeType: string;
  data?: string;
}

interface PendingActionPayload {
  id: string;
  label: string;
  executed?: boolean;
  kind: "send" | "dispatch" | "start" | "card";
  params: {
    key?: string;
    message?: string;
    project?: string;
    goal?: string;
    workspace?: string;
    cwd?: string;
    serverId?: string;
    title?: string;
    cardId?: string;
    op?: string;
    value?: string;
    images?: ImageAttachment[];
  };
}

export interface FastChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  channel?: string;
  model?: string;
  images?: StoredImagePreview[];
  sessionLinks?: TargetLink[];
  pendingAction?: {
    id: string;
    label: string;
    executed?: boolean;
  } | null;
}

interface PersistedFastChat {
  seeded: boolean;
  messages: FastChatMessage[];
  pendingActions: Record<string, PendingActionPayload>;
}

interface DeliveryJob {
  id: string;
  seq: number;
  state: DeliveryState;
  error: string | null;
  channel: string;
  model: string | null;
  stage: string | null;
  steps: string[];
  streamingText: string;
  userText: string;
  updatedAt: number;
}

export interface DeliverySnapshot {
  id: string | null;
  state: DeliveryState | null;
  error: string | null;
  seq: number;
  channel: string | null;
  model: string | null;
  stage: string | null;
  steps: string[];
  streamingText: string | null;
  userText: string | null;
}

type ResponsesStreamEvent = {
  kind: "thinking" | "tool_call" | "delta";
  text?: string;
  toolName?: string;
};

interface ResponsesFunctionCallItem {
  type: "function_call";
  call_id: string;
  name: string;
  arguments: string;
}

interface ResponsesMessageItem {
  type: "message";
  content?: Array<{ type?: string; text?: string }>;
}

interface OpenAiResponsesJson {
  id?: string;
  output_text?: string;
  output?: Array<ResponsesFunctionCallItem | ResponsesMessageItem | { type?: string }>;
  error?: { message?: string };
}

const MAX_STORED_MESSAGES = 80;
const MAX_MESSAGES_WITH_IMAGE_BYTES = 6;
const MODEL_LIST_CACHE_TTL_MS = 5 * 60 * 1000;

export const SUPERVISOR_MODEL_OPTIONS = [
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", description: "Flagship reasoning & coordination" },
  { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", description: "Fast deep coordination" },
  { id: "gpt-6-luna", label: "GPT-6 Luna", description: "Ultra-fast, low-cost triage" },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", description: "Balanced general coordinator" },
  { id: "gpt-5.4", label: "GPT-5.4", description: "Standard Responses coordinator" },
  { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", description: "Lightweight & fast" },
  { id: "gpt-4.1", label: "GPT-4.1", description: "Fast non-reasoning fallback" },
] as const;

export function normalizeChannelKey(raw?: string | null): string {
  const clean = typeof raw === "string" ? raw.trim().replace(/^#+/, "").toLowerCase() : "";
  if (!clean || clean === "general") return "general";
  return clean;
}

const COORDINATOR_TOOLS = [
  {
    type: "function",
    name: "find_sessions",
    description:
      "Search projects, themes, workspaces, and active/idle/sleeping Paseo coding sessions across all connected hosts.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords, session title, PR number, bug topic, or feature name.",
        },
        project: {
          type: "string",
          description: "Optional project or repo name filter (e.g. bb-recorder, buildbetter, openAGI, AI-SEO).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "read_chat_history",
    description: "Read the recent messages and status of a specific Paseo coding session.",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "Paseo session key (paseo:<serverId>.<agentId>).",
        },
        limit: {
          type: "number",
          description: "Number of recent messages to inspect (default 12, max 30).",
        },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "send_to_session",
    description:
      "Deliver an instruction, follow-up, answer, or bug report directly into a Paseo coding session (automatically forwards any user-attached screenshots and recovers disconnected runtimes).",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "Target Paseo session key (paseo:<serverId>.<agentId>).",
        },
        message: {
          type: "string",
          description: "Clear, actionable instruction to send into the coding session.",
        },
        forwardImages: {
          type: "boolean",
          description: "Forward user-attached images with this message (default true).",
        },
      },
      required: ["key", "message"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "dispatch_project_goal",
    description:
      "Route a high-level directive to the best matching session in a project (using Paseo history + Luna /v1/decisions) or start a fresh Paseo session if none matches.",
    parameters: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Target project name (e.g. bb-recorder, buildbetter, AI-SEO, openAGI).",
        },
        goal: {
          type: "string",
          description: "Full directive or task description for the coding agent.",
        },
        forceNew: {
          type: "boolean",
          description: "Set true only when the user explicitly asks to start a brand-new chat.",
        },
      },
      required: ["project", "goal"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "start_new_session",
    description: "Start a brand-new Paseo coding session in a project or directory.",
    parameters: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Project or workspace name." },
        cwd: { type: "string", description: "Optional explicit directory path." },
        serverId: { type: "string", description: "Optional Paseo host serverId." },
        title: { type: "string", description: "Short descriptive session title." },
        prompt: { type: "string", description: "Initial task prompt for the coding agent." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "act_on_card",
    description: "Act on an open Needs You decision card (reply, answer, fix_ci, defer, dismiss, merge).",
    parameters: {
      type: "object",
      properties: {
        cardId: { type: "string", description: "Card id from the open Needs You list." },
        op: {
          type: "string",
          description: "Operation: reply, answer, fix_ci, defer, dismiss, merge, or merge_and_deploy.",
        },
        value: { type: "string", description: "Reply text or selected option value." },
      },
      required: ["cardId", "op"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "list_tasks",
    description: "List the owner's OpenAGI tasks/todos from the local task store.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", description: "Optional status filter: pending, done, all." },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "create_task",
    description: "Create a new task/reminder in the owner's OpenAGI task list.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short actionable task title." },
        notes: { type: "string", description: "Optional task details or context." },
        dueAt: { type: "string", description: "Optional ISO due date/time." },
        priority: { type: "number", description: "Optional priority 1 (highest) to 4." },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "complete_task",
    description: "Mark an existing OpenAGI task as complete by task id.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id from list_tasks." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "update_task",
    description: "Update title, notes, due date, or priority of an OpenAGI task.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id from list_tasks." },
        title: { type: "string", description: "Updated title." },
        notes: { type: "string", description: "Updated notes." },
        dueAt: { type: "string", description: "Updated ISO due date." },
        priority: { type: "number", description: "Updated priority 1-4." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "get_today_brief",
    description: "Read OpenAGI's curated Today brief and focus items.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

function extractResponseText(json: OpenAiResponsesJson): string {
  if (typeof json.output_text === "string" && json.output_text.trim()) {
    return json.output_text.trim();
  }
  const parts: string[] = [];
  for (const item of json.output ?? []) {
    if (item.type === "message" && "content" in item && Array.isArray(item.content)) {
      for (const c of item.content) {
        if (typeof c.text === "string" && c.text.trim()) {
          parts.push(c.text.trim());
        }
      }
    }
  }
  return parts.join("\n\n").trim();
}

function describeToolStart(name: string, args: Record<string, unknown>): string {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const project = typeof args.project === "string" ? args.project.trim() : "";
  switch (name) {
    case "find_sessions":
      if (query) return `Searching coding sessions for "${query.slice(0, 48)}"…`;
      if (project) return `Listing coding sessions in #${project}…`;
      return "Searching coding sessions…";
    case "read_chat_history":
      return "Reading session transcript…";
    case "send_to_session":
      return "Sending instruction to coding session…";
    case "dispatch_project_goal":
      return project ? `Routing directive to #${project}…` : "Routing directive…";
    case "start_new_session":
      return "Starting new Paseo coding session…";
    case "act_on_card":
      return "Processing decision card…";
    case "list_tasks":
      return "Checking OpenAGI tasks…";
    case "create_task":
    case "complete_task":
    case "update_task":
      return "Updating OpenAGI tasks…";
    case "get_today_brief":
      return "Reading Today brief…";
    default:
      return `Running ${name}…`;
  }
}

function describeToolDone(
  name: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): string {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const project = typeof args.project === "string" ? args.project.trim() : "";
  const key = typeof args.key === "string" ? args.key.trim() : "";
  switch (name) {
    case "find_sessions": {
      const count = typeof result.count === "number" ? result.count : 0;
      const scope = query
        ? ` (“${query.slice(0, 40)}”)`
        : project
          ? ` in #${project}`
          : "";
      return `Searched sessions${scope} · ${count} match${count === 1 ? "" : "es"}`;
    }
    case "read_chat_history": {
      const title =
        typeof result.title === "string" && result.title.trim()
          ? result.title.trim()
          : key || "session";
      return `Read transcript · ${title.slice(0, 48)}`;
    }
    case "send_to_session": {
      const target =
        typeof result.deliveredKey === "string" && result.deliveredKey.trim()
          ? result.deliveredKey.trim()
          : key || "session";
      return result.ok === false
        ? `Failed sending to ${target}`
        : `Sent message to ${target}`;
    }
    case "dispatch_project_goal":
      return result.ok === false
        ? `Could not route directive${project ? ` to #${project}` : ""}`
        : `Routed directive${project ? ` to #${project}` : ""}`;
    case "start_new_session":
      return result.ok === false
        ? "Could not start new session"
        : "Started new Paseo session";
    case "act_on_card":
      return result.ok === false
        ? "Card action halted"
        : `Processed decision card (${typeof args.op === "string" ? args.op : "action"})`;
    case "list_tasks":
      return "Checked OpenAGI tasks";
    case "create_task":
    case "complete_task":
    case "update_task":
      return "Updated OpenAGI tasks";
    case "get_today_brief":
      return "Read Today brief";
    default:
      return `Completed ${name}`;
  }
}

export class FastSupervisorChat {
  private filePath: string;
  private state: PersistedFastChat = { seeded: false, messages: [], pendingActions: {} };
  private deliveries = new Map<string, DeliveryJob>();
  private deliverySeq = 1;
  private deliveryWaiters = new Set<() => void>();
  private loaded: Promise<void>;
  private writeChain: Promise<void> = Promise.resolve();
  private modelsCache: {
    expiresAt: number;
    models: Array<{ id: string; label: string; description: string }>;
  } | null = null;

  constructor(
    private dataDir: string,
    private api: OpenAGI,
    private onUpdate: () => void,
  ) {
    this.filePath = join(dataDir, "fast-chat.json");
    this.loaded = this.init();
  }

  private async init() {
    await mkdir(this.dataDir, { recursive: true });
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as PersistedFastChat;
      if (raw && Array.isArray(raw.messages)) {
        this.state = {
          seeded: Boolean(raw.seeded),
          messages: raw.messages.slice(-MAX_STORED_MESSAGES),
          pendingActions: raw.pendingActions ?? {},
        };
      }
    } catch {
      // Seed once from existing supervisor conversation if reachable quickly.
      try {
        const remote = (await Promise.race([
          this.api.request("/conversations/supervisor/messages?limit=30"),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
        ])) as {
          messages?: Array<{ id?: string; role?: string; text?: string; at?: string }>;
        } | null;
        if (remote && Array.isArray(remote.messages)) {
          this.state.messages = remote.messages
            .filter(
              (m) =>
                (m.role === "user" || m.role === "assistant") &&
                typeof m.text === "string" &&
                m.text.trim().length > 0,
            )
            .map((m) => ({
              id: m.id || randomUUID(),
              role: m.role as "user" | "assistant",
              text: m.text!,
              at: m.at || new Date().toISOString(),
            }))
            .slice(-30);
        }
      } catch {
        // Ignore offline remote history seed.
      }
      this.state.seeded = true;
      await this.persist();
    }
  }

  private async persist() {
    this.state.messages = this.state.messages.slice(-MAX_STORED_MESSAGES);
    let imgMsgSeen = 0;
    for (let i = this.state.messages.length - 1; i >= 0; i -= 1) {
      const m = this.state.messages[i]!;
      if (m.images && m.images.length > 0) {
        imgMsgSeen += 1;
        if (imgMsgSeen > MAX_MESSAGES_WITH_IMAGE_BYTES) {
          m.images = m.images.map(({ id, name, mimeType }) => ({ id, name, mimeType }));
        }
      }
    }
    const actionIds = Object.keys(this.state.pendingActions);
    if (actionIds.length > 30) {
      for (const oldId of actionIds.slice(0, actionIds.length - 30)) {
        delete this.state.pendingActions[oldId];
      }
    }
    const nextWrite = this.writeChain.then(async () => {
      const tmp = `${this.filePath}.tmp`;
      await writeFile(tmp, JSON.stringify(this.state), { mode: 0o600 });
      await rename(tmp, this.filePath);
    });
    this.writeChain = nextWrite.catch(() => {});
    await nextWrite;
  }

  async hasLocalKey(): Promise<boolean> {
    return Boolean(await resolveLocalOpenAiKey());
  }

  async getAvailableModels(): Promise<Array<{ id: string; label: string; description: string }>> {
    const now = Date.now();
    if (this.modelsCache && now < this.modelsCache.expiresAt) {
      return this.modelsCache.models;
    }
    const fallback = SUPERVISOR_MODEL_OPTIONS.map((m) => ({ ...m }));
    try {
      const apiKey = await resolveLocalOpenAiKey();
      if (!apiKey) return fallback;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      timer.unref?.();
      try {
        const res = await fetch("https://api.openai.com/v1/models", {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: controller.signal,
        });
        if (!res.ok) return fallback;
        const json = (await res.json()) as { data?: Array<{ id?: string }> };
        const ids = new Set((json.data ?? []).map((m) => m.id).filter(Boolean));
        const filtered = fallback.filter((m) => ids.has(m.id));
        const models = filtered.length > 0 ? filtered : fallback;
        this.modelsCache = { expiresAt: now + MODEL_LIST_CACHE_TTL_MS, models };
        return models;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return fallback;
    }
  }

  async getHistory(
    before?: string,
    channel?: string,
  ): Promise<{
    messages: FastChatMessage[];
    nextBefore: string | null;
  }> {
    await this.loaded;
    if (!before) {
      await this.syncFromSharedThread();
    }
    const norm = normalizeChannelKey(channel);
    const all =
      norm === "general"
        ? this.state.messages
        : this.state.messages.filter((m) => normalizeChannelKey(m.channel) === norm);
    if (!before) {
      const slice = all.slice(-50);
      return {
        messages: slice,
        nextBefore: all.length > 50 ? slice[0]?.id ?? null : null,
      };
    }
    const idx = all.findIndex((m) => m.id === before);
    if (idx <= 0) return { messages: [], nextBefore: null };
    const start = Math.max(0, idx - 50);
    const slice = all.slice(start, idx);
    return {
      messages: slice,
      nextBefore: start > 0 ? slice[0]?.id ?? null : null,
    };
  }

  private async syncFromSharedThread(): Promise<void> {
    try {
      const res = (await this.api.request("/conversations/supervisor/messages?limit=50")) as {
        messages?: Array<{ id?: string; role?: string; text?: string; at?: string }>;
      };
      const remote = Array.isArray(res?.messages) ? res.messages : [];
      if (remote.length === 0) return;
      const seenIds = new Set(this.state.messages.map((m) => m.id));
      let changed = false;
      for (const rm of remote) {
        const rmText = rm?.text;
        if (!rm?.id || (rm.role !== "user" && rm.role !== "assistant") || typeof rmText !== "string") continue;
        if (seenIds.has(rm.id)) continue;
        const rmMs = Date.parse(rm.at ?? "");
        const duplicateRecent = this.state.messages.some(
          (m) =>
            m.role === rm.role &&
            m.text.trim() === rmText.trim() &&
            Math.abs((Date.parse(m.at) || 0) - (Number.isFinite(rmMs) ? rmMs : 0)) < 120_000,
        );
        if (duplicateRecent) continue;
        seenIds.add(rm.id);
        this.state.messages.push({
          id: rm.id,
          role: rm.role,
          text: rmText,
          at: typeof rm.at === "string" && rm.at ? rm.at : new Date().toISOString(),
        });
        changed = true;
      }
      if (changed) {
        this.state.messages.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
        await this.persist();
      }
    } catch {
      // OpenAGI daemon may be restarting or unconfigured; keep local history intact.
    }
  }

  private mirrorToSharedThread(messages: FastChatMessage[]): void {
    if (messages.length === 0) return;
    void this.api
      .request("/conversations/supervisor/append", {
        sourceName: "Paseo",
        messages: messages.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          at: m.at,
        })),
      })
      .catch(() => {});
  }

  private snapshotDelivery(job?: DeliveryJob | null, fallbackChannel?: string | null): DeliverySnapshot {
    if (!job) {
      return {
        id: null,
        state: null,
        error: null,
        seq: this.deliverySeq,
        channel: fallbackChannel ?? null,
        model: null,
        stage: null,
        steps: [],
        streamingText: null,
        userText: null,
      };
    }
    return {
      id: job.id,
      state: job.state,
      error: job.error,
      seq: job.seq,
      channel: job.channel,
      model: job.model,
      stage: job.stage,
      steps: [...job.steps],
      streamingText: job.streamingText || null,
      userText: job.userText,
    };
  }

  private bumpDelivery(id?: string) {
    this.deliverySeq += 1;
    if (id) {
      const job = this.deliveries.get(id);
      if (job) {
        job.seq = this.deliverySeq;
        job.updatedAt = Date.now();
      }
    }
    for (const wake of this.deliveryWaiters) wake();
    this.deliveryWaiters.clear();
  }

  private pruneDeliveries() {
    if (this.deliveries.size <= 40) return;
    const keys = [...this.deliveries.keys()];
    for (const oldKey of keys.slice(0, keys.length - 40)) {
      this.deliveries.delete(oldKey);
    }
  }

  getDelivery(id?: string, channel?: string): DeliverySnapshot {
    const normChannel = channel !== undefined ? normalizeChannelKey(channel) : undefined;
    let job = id ? this.deliveries.get(id) : undefined;
    if (!job && !id && normChannel && normChannel !== "general") {
      job = [...this.deliveries.values()].filter((d) => d.channel === normChannel).at(-1);
    }
    if (!job && !id && (!normChannel || normChannel === "general")) {
      job = [...this.deliveries.values()].at(-1);
    }
    return this.snapshotDelivery(job, normChannel ?? null);
  }

  async waitForDelivery(opts?: {
    id?: string;
    channel?: string;
    sinceSeq?: number;
    timeoutMs?: number;
  }): Promise<DeliverySnapshot> {
    const current = this.getDelivery(opts?.id, opts?.channel);
    if (opts?.sinceSeq === undefined) return current;
    const isActive = current.state === "queued" || current.state === "sending";
    if (!current.id || !isActive || current.seq > opts.sinceSeq) {
      return current;
    }
    const timeoutMs = opts?.timeoutMs ?? 12_000;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.deliveryWaiters.delete(wake);
        resolve();
      }, timeoutMs);
      timer.unref?.();
      const wake = () => {
        clearTimeout(timer);
        this.deliveryWaiters.delete(wake);
        resolve();
      };
      this.deliveryWaiters.add(wake);
    });
    return this.getDelivery(opts?.id, opts?.channel);
  }

  close() {
    for (const wake of this.deliveryWaiters) wake();
    this.deliveryWaiters.clear();
  }

  async approveAction(
    actionId: string,
    paseo: PaseoApi,
    actCardFn: (
      id: string,
      op: string,
      value?: string,
      images?: ImageAttachment[],
    ) => Promise<{ ok: boolean; status: string | null; message: string | null }>,
  ): Promise<{ ok: boolean; message: string }> {
    await this.loaded;
    const action = this.state.pendingActions[actionId];
    if (!action) {
      return { ok: false, message: "Pending action expired or was not found." };
    }
    if (action.executed) {
      return { ok: true, message: "Already executed." };
    }

    let ok = false;
    let msg = "Completed.";
    let link: TargetLink | null = null;

    if (action.kind === "send" && action.params.key && action.params.message) {
      const res = await deliverViaPaseo(
        paseo,
        action.params.key,
        action.params.message,
        action.params.images,
      );
      ok = res.ok;
      msg = res.message;
      if (res.serverId && res.agentId) {
        link = {
          app: "paseo",
          url: null,
          label: `Open ${res.sessionTitle || "session"} ↗`,
          serverId: res.serverId,
          agentId: res.agentId,
          note: null,
        };
      }
    } else if (action.kind === "dispatch" && action.params.goal) {
      const res = await handleDirectDispatchGoal(paseo, {
        project: action.params.project,
        goal: action.params.goal,
        mode: "auto",
        images: action.params.images,
      });
      ok = res.ok;
      msg = res.message || "Dispatched directive.";
      if (res.createdSession?.serverId && res.createdSession.agentId) {
        link = {
          app: "paseo",
          url: null,
          label: `Open ${res.createdSession.title || "new session"} ↗`,
          serverId: res.createdSession.serverId,
          agentId: res.createdSession.agentId,
          note: null,
        };
      } else if (res.matchedSession?.openChat?.serverId && res.matchedSession.openChat.agentId) {
        link = {
          app: "paseo",
          url: null,
          label: `Open ${res.matchedSession.title || "session"} ↗`,
          serverId: res.matchedSession.openChat.serverId,
          agentId: res.matchedSession.openChat.agentId,
          note: null,
        };
      }
    } else if (action.kind === "start" && action.params.goal) {
      const res = await handleFallbackStartSession(paseo, {
        workspace: action.params.workspace,
        cwd: action.params.cwd,
        serverId: action.params.serverId,
        title: action.params.title,
        prompt: action.params.goal,
        images: action.params.images,
      });
      ok = res.ok;
      msg = res.message || "Started Paseo session.";
      if (res.serverId && res.agentId) {
        invalidateDirectHierarchyCache();
        link = {
          app: "paseo",
          url: null,
          label: `Open ${res.title || "new session"} ↗`,
          serverId: res.serverId,
          agentId: res.agentId,
          note: null,
        };
      }
    } else if (action.kind === "card" && action.params.cardId && action.params.op) {
      const res = await actCardFn(
        action.params.cardId,
        action.params.op,
        action.params.value,
        action.params.images,
      );
      ok = res.ok;
      msg = res.message || "Processed card action.";
    }

    if (ok) {
      action.executed = true;
      for (const m of this.state.messages) {
        if (m.pendingAction?.id === actionId) {
          m.pendingAction = { ...m.pendingAction, executed: true };
          if (link) {
            m.sessionLinks = [...(m.sessionLinks ?? []), link];
          }
        }
      }
      await this.persist();
      this.onUpdate();
    }
    return { ok, message: msg };
  }

  async enqueue(params: {
    id: string;
    text: string;
    focusedCardId?: string;
    channel?: string;
    project?: string;
    model?: string;
    images?: ImageAttachment[];
    paseo: PaseoApi;
    autoApprove: boolean;
    getOpenCards: () => Promise<CardItem[]>;
    actCardFn: (
      id: string,
      op: string,
      value?: string,
      images?: ImageAttachment[],
    ) => Promise<{ ok: boolean; status: string | null; message: string | null }>;
  }): Promise<{ id: string }> {
    await this.loaded;
    const existing = this.deliveries.get(params.id);
    if (
      existing &&
      (existing.state === "queued" || existing.state === "sending" || existing.state === "sent")
    ) {
      return { id: params.id };
    }

    const existingUserMsg = this.state.messages.find(
      (m) => m.id === params.id && m.role === "user",
    );
    const paramImages = normalizePaseoImages(params.images);
    const recoveredImages: ImageAttachment[] =
      paramImages.length > 0
        ? paramImages.map((img, i) => ({
            id: params.images?.[i]?.id,
            name: params.images?.[i]?.name,
            mimeType: img.mimeType as ImageAttachment["mimeType"],
            data: img.data,
          }))
        : (existingUserMsg?.images ?? [])
            .filter(
              (img): img is StoredImagePreview & { data: string } =>
                typeof img.data === "string" && img.data.length > 0,
            )
            .map((img, i) => ({
              id: img.id ?? `img-${i}`,
              name: img.name ?? `Image ${i + 1}`,
              mimeType: img.mimeType as ImageAttachment["mimeType"],
              data: img.data,
            }));

    const displayText =
      params.text.trim() ||
      existingUserMsg?.text?.trim() ||
      (recoveredImages.length > 0 ? "(Attached screenshot)" : "");
    if (!displayText) {
      throw new Error("Enter a message or attach an image.");
    }

    const normChannel = normalizeChannelKey(
      params.channel ?? params.project ?? existingUserMsg?.channel,
    );
    const requestedModel = params.model?.trim() || null;

    if (!existingUserMsg) {
      const userMsg: FastChatMessage = {
        id: params.id,
        role: "user",
        text: displayText,
        at: new Date().toISOString(),
        channel: normChannel,
        ...(recoveredImages.length > 0
          ? {
              images: recoveredImages.map((img, i) => ({
                id: img.id ?? `img-${i}`,
                name: img.name ?? `Image ${i + 1}`,
                mimeType: img.mimeType,
                data: img.data,
              })),
            }
          : {}),
      };
      this.state.messages.push(userMsg);
      await this.persist();
      this.mirrorToSharedThread([userMsg]);
    }

    this.deliveries.set(params.id, {
      id: params.id,
      seq: this.deliverySeq,
      state: "sending",
      error: null,
      channel: normChannel,
      model: requestedModel,
      stage: "Thinking…",
      steps: [],
      streamingText: "",
      userText: displayText,
      updatedAt: Date.now(),
    });
    this.pruneDeliveries();
    this.bumpDelivery(params.id);
    this.onUpdate();

    void this.runCoordinatorTurn({
      ...params,
      normChannel,
      displayText,
      cleanImages: recoveredImages,
    });

    return { id: params.id };
  }

  private async callResponsesApi(
    apiKey: string,
    body: Record<string, unknown>,
    requestedModel?: string,
    onEvent?: (ev: ResponsesStreamEvent) => void,
  ): Promise<{ json: OpenAiResponsesJson; usedModel: string }> {
    const preferredModel =
      requestedModel?.trim() || process.env.OPENAGI_SUPERVISOR_MODEL?.trim() || "gpt-6.2-sol";
    const IDLE_TIMEOUT_MS = 45_000;

    const tryModel = async (model: string): Promise<{ status: number; json: OpenAiResponsesJson }> => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const bumpIdle = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
        timer.unref?.();
      };
      bumpIdle();
      try {
        const res = await fetch("https://api.openai.com/v1/responses", {
          method: "POST",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({ ...body, model, stream: true }),
          signal: controller.signal,
        });
        if (!res.ok) {
          const json = ((await res.json().catch(() => ({}))) ?? {}) as OpenAiResponsesJson;
          return { status: res.status, json };
        }
        const contentType = res.headers.get("content-type") ?? "";
        if (!contentType.toLowerCase().includes("text/event-stream") || !res.body) {
          const json = ((await res.json().catch(() => ({}))) ?? {}) as OpenAiResponsesJson;
          const fallbackText = extractResponseText(json);
          if (fallbackText) onEvent?.({ kind: "delta", text: fallbackText });
          return { status: res.status, json };
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let eventName = "";
        let dataLines: string[] = [];
        let accumulatedText = "";
        let completed: OpenAiResponsesJson | null = null;
        let streamError: string | null = null;

        const dispatchBlock = (): boolean => {
          if (dataLines.length === 0) {
            eventName = "";
            return false;
          }
          const rawData = dataLines.join("\n").trim();
          const blockEvent = eventName;
          eventName = "";
          dataLines = [];
          if (!rawData || rawData === "[DONE]") return false;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(rawData) as Record<string, unknown>;
          } catch {
            return false;
          }
          const type = typeof payload.type === "string" ? payload.type : blockEvent;
          if (type === "response.output_text.delta" || type === "response.refusal.delta") {
            const delta = typeof payload.delta === "string" ? payload.delta : "";
            if (delta) {
              accumulatedText += delta;
              onEvent?.({ kind: "delta", text: delta });
            }
          } else if (
            type === "response.reasoning_summary_text.delta" ||
            type === "response.reasoning_text.delta"
          ) {
            onEvent?.({ kind: "thinking" });
          } else if (
            type === "response.output_item.added" &&
            payload.item &&
            typeof payload.item === "object"
          ) {
            const item = payload.item as { type?: unknown; name?: unknown };
            if (item.type === "reasoning") {
              onEvent?.({ kind: "thinking" });
            } else if (item.type === "function_call" && typeof item.name === "string") {
              onEvent?.({ kind: "tool_call", toolName: item.name });
            }
          } else if (type === "response.completed" || type === "response.incomplete") {
            completed =
              (payload.response as OpenAiResponsesJson | undefined) ?? {
                output_text: accumulatedText,
              };
            return true;
          } else if (type === "response.failed" || type === "error") {
            const errObj =
              (payload.response as { error?: { message?: unknown } } | undefined)?.error ??
              (payload.error as { message?: unknown } | undefined);
            const msg =
              (typeof errObj?.message === "string" && errObj.message) ||
              (typeof payload.message === "string" && payload.message) ||
              "OpenAI streaming response failed.";
            streamError = msg;
            return true;
          }
          return false;
        };

        let shouldStop = false;
        while (!shouldStop) {
          const { value, done } = await reader.read();
          if (done) break;
          bumpIdle();
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            const line = buffer.slice(0, nl).replace(/\r$/, "");
            buffer = buffer.slice(nl + 1);
            if (line === "") {
              if (dispatchBlock()) {
                shouldStop = true;
                break;
              }
            } else if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
            nl = buffer.indexOf("\n");
          }
        }
        if (shouldStop) {
          await reader.cancel().catch(() => {});
        } else {
          if (buffer.trim()) {
            const rem = buffer.replace(/\r$/, "");
            if (rem.startsWith("data:")) dataLines.push(rem.slice(5).trimStart());
          }
          dispatchBlock();
        }

        if (streamError) {
          return { status: 400, json: { error: { message: streamError } } };
        }
        if (!completed) {
          if (accumulatedText.trim()) {
            return { status: res.status, json: { output_text: accumulatedText } };
          }
          return {
            status: 502,
            json: { error: { message: "OpenAI response stream ended before completing." } },
          };
        }
        return { status: res.status, json: completed };
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const candidates = [preferredModel, "gpt-5.4", "gpt-4.1"].filter(
      (m, i, arr) => arr.indexOf(m) === i,
    );
    let usedModel = candidates[0]!;
    let attempt = await tryModel(usedModel);
    for (let i = 1; i < candidates.length; i += 1) {
      if (
        (attempt.status === 400 || attempt.status === 404) &&
        /model/i.test(String(attempt.json.error?.message ?? ""))
      ) {
        usedModel = candidates[i]!;
        attempt = await tryModel(usedModel);
      } else {
        break;
      }
    }
    if (attempt.status < 200 || attempt.status >= 300) {
      throw new Error(
        attempt.json.error?.message || `Supervisor model HTTP ${attempt.status}`,
      );
    }
    return { json: attempt.json, usedModel };
  }

  private async runCoordinatorTurn(params: {
    id: string;
    normChannel: string;
    project?: string;
    model?: string;
    displayText: string;
    focusedCardId?: string;
    cleanImages: ImageAttachment[];
    paseo: PaseoApi;
    autoApprove: boolean;
    getOpenCards: () => Promise<CardItem[]>;
    actCardFn: (
      id: string,
      op: string,
      value?: string,
      images?: ImageAttachment[],
    ) => Promise<{ ok: boolean; status: string | null; message: string | null }>;
  }) {
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const apiKey = await resolveLocalOpenAiKey();
      if (!apiKey) {
        throw new Error("OPENAI_API_KEY is not configured.");
      }

      const [hier, openCards] = await Promise.all([
        getCachedDirectHierarchy(params.paseo, {}).catch(() => null),
        params.getOpenCards().catch(() => [] as CardItem[]),
      ]);

      const focusedCard = params.focusedCardId
        ? openCards.find((c) => c.id === params.focusedCardId)
        : null;

      const projectFocusName =
        params.project?.trim() || (params.normChannel !== "general" ? params.normChannel : "");
      const matchedProject =
        projectFocusName && hier
          ? hier.projects.find(
              (p) =>
                p.name.toLowerCase() === projectFocusName.toLowerCase() ||
                p.id.toLowerCase() === projectFocusName.toLowerCase(),
            ) ?? null
          : null;

      const activeProjectSessions = matchedProject
        ? matchedProject.themes
            .flatMap((t) =>
              t.sessions.map(
                (s) =>
                  `- "${s.title}" [${s.key}, ${s.state}, theme: ${t.name}${s.prRefs?.length ? `, PRs: ${s.prRefs.join(",")}` : ""}${s.cwd ? `, cwd: ${s.cwd}` : ""}]`,
              ),
            )
            .slice(0, 15)
            .join("\n")
        : "";
      const activeProjectCards = projectFocusName
        ? openCards
            .filter(
              (c) =>
                (c.project && c.project.toLowerCase() === projectFocusName.toLowerCase()) ||
                (c.workspace && c.workspace.toLowerCase().includes(projectFocusName.toLowerCase())),
            )
            .slice(0, 8)
            .map(
              (c) =>
                `- [${c.id}] ${c.headline} (session: ${c.threadKey ?? "none"}${c.prRef ? `, PR: ${c.prRef}` : ""})`,
            )
            .join("\n")
        : "";

      const projectDigest = hier
        ? hier.projects
            .slice(0, 14)
            .map((p) => {
              const topChats = p.themes
                .flatMap((t) => t.sessions)
                .slice(0, 4)
                .map((s) => `"${s.title}" [${s.key}, ${s.state}]`)
                .join("; ");
              return `- ${p.name} (${p.counts.running} running, ${p.counts.idle} idle, ${p.counts.total} total): ${topChats || "0 active chats"}`;
            })
            .join("\n")
        : "Hierarchy unavailable";

      const cardsDigest =
        openCards.length > 0
          ? openCards
              .slice(0, 10)
              .map(
                (c) =>
                  `- [${c.id}] ${c.headline} (session: ${c.threadKey ?? "none"}${c.prRef ? `, PR: ${c.prRef}` : ""})`,
              )
              .join("\n")
          : "None";

      const systemInstructions = [
        "You are the OpenAGI Fleet Supervisor inside Paseo — the owner's fast, decisive engineering coordinator across all projects, workspaces, and coding sessions.",
        `Auto-Approve Mode: ${params.autoApprove ? "ON (execute directives immediately in THIS turn using tools — NEVER ask confirmation codes like 'yes 44' or ask 'Want me to send this?')" : "CONFIRM MODE (prepare actions cleanly so the owner can approve in 1 click)"}.`,
        params.cleanImages.length > 0
          ? `The owner attached ${params.cleanImages.length} image(s)/screenshot(s) to this message. Inspect them directly, and when you route or send to a Paseo session, keep forwardImages=true so the coding session receives the image(s) too.`
          : "",
        focusedCard
          ? `Focused Needs-You Card: [${focusedCard.id}] "${focusedCard.headline}" (threadKey: ${focusedCard.threadKey ?? "none"}, decision: ${focusedCard.brief?.decision ?? focusedCard.summary ?? ""}). If the owner is answering or giving direction for this card, execute act_on_card or send_to_session right away.`
          : "",
        projectFocusName
          ? `Active Project Channel: #${matchedProject?.name ?? projectFocusName}\nSessions in #${matchedProject?.name ?? projectFocusName}:\n${activeProjectSessions || "None listed directly; call find_sessions if needed."}${activeProjectCards ? `\nOpen Needs-You cards in this project:\n${activeProjectCards}` : ""}`
          : "",
        "Guidelines:",
        "1. When the owner asks to tell/ping/send/fix/build/coordinate something in a chat or project, find the right session (via snapshot below or `find_sessions`), optionally check `read_chat_history` if ambiguous, and call `send_to_session` or `dispatch_project_goal` in the SAME turn.",
        "2. Keep responses concise, crisp, and scannable (2-6 short lines). Always state exactly which session received the message and whether delivery succeeded (or if a disconnected runtime was automatically recovered into a fresh Paseo session).",
        "3. Never invent delivery success if a tool returned ok=false — report the exact error clearly.",
        "4. STATUS & COORDINATION QUESTIONS: When the owner asks 'what's the status', 'have we resolved', 'check PRs/agents', or asks a question, inspect existing sessions first via `find_sessions` and `read_chat_history` and answer directly here in chat. Only call `send_to_session`, `dispatch_project_goal`, or `start_new_session` when the owner wants an agent nudged or new coding work started — NEVER spawn a brand-new coding session just to answer a status question.",
        "",
        `Live Projects & Top Paseo Sessions:\n${projectDigest}`,
        "",
        `Open 'Needs You' Cards:\n${cardsDigest}`,
      ]
        .filter(Boolean)
        .join("\n");

      const msgIdx = this.state.messages.findIndex((m) => m.id === params.id);
      const priorAll =
        msgIdx >= 0
          ? this.state.messages.slice(0, msgIdx)
          : this.state.messages.filter((m) => m.id !== params.id);
      const channelScoped =
        params.normChannel !== "general"
          ? priorAll.filter((m) => normalizeChannelKey(m.channel) === params.normChannel)
          : priorAll;
      const priorSlice =
        params.normChannel !== "general" && channelScoped.length === 0
          ? priorAll.slice(-6)
          : channelScoped.slice(-12);
      const priorHistory = priorSlice.map((m) => ({
        role: m.role,
        content: redactSecrets(m.text).slice(0, 3_000),
      }));

      const currentUserInput =
        params.cleanImages.length > 0
          ? {
              role: "user",
              content: [
                { type: "input_text", text: params.displayText },
                ...params.cleanImages.map((img) => ({
                  type: "input_image",
                  image_url: `data:${img.mimeType};base64,${img.data}`,
                })),
              ],
            }
          : {
              role: "user",
              content: params.displayText,
            };

      const sessionLinks: TargetLink[] = [];
      const addLink = (link: TargetLink | null | undefined) => {
        if (!link?.serverId || !link.agentId) return;
        if (
          !sessionLinks.some(
            (x) => x.serverId === link.serverId && x.agentId === link.agentId,
          )
        ) {
          sessionLinks.push(link);
        }
      };
      const approvalHolder: { value: PendingActionPayload | null } = { value: null };

      const job = this.deliveries.get(params.id);
      let lastFlushAt = 0;
      const flushNow = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        lastFlushAt = Date.now();
        this.bumpDelivery(params.id);
      };
      const scheduleFlush = () => {
        if (Date.now() - lastFlushAt >= 50) {
          flushNow();
          return;
        }
        if (flushTimer) return;
        flushTimer = setTimeout(() => {
          flushTimer = null;
          lastFlushAt = Date.now();
          this.bumpDelivery(params.id);
        }, 50);
        flushTimer.unref?.();
      };

      const conversationInput: Array<Record<string, unknown>> = [
        ...priorHistory,
        currentUserInput,
      ];

      let response: OpenAiResponsesJson | null = null;
      let usedModel = params.model?.trim() || "gpt-6.2-sol";

      for (let round = 0; round < 5; round += 1) {
        let hopText = "";
        if (job) {
          job.stage = round === 0 ? "Thinking…" : "Synthesizing findings…";
          job.streamingText = "";
          flushNow();
        }

        const hopCall = await this.callResponsesApi(
          apiKey,
          {
            instructions: systemInstructions,
            input: conversationInput,
            tools: COORDINATOR_TOOLS,
          },
          round === 0 ? params.model : usedModel,
          (ev) => {
            if (!job) return;
            if (ev.kind === "thinking" && !hopText) {
              if (job.stage !== "Thinking…" && round === 0) {
                job.stage = "Thinking…";
                scheduleFlush();
              }
            } else if (ev.kind === "tool_call" && ev.toolName) {
              job.stage = describeToolStart(ev.toolName, {});
              scheduleFlush();
            } else if (ev.kind === "delta" && ev.text) {
              hopText += ev.text;
              job.streamingText = hopText;
              job.stage = "Responding…";
              scheduleFlush();
            }
          },
        );
        flushNow();
        response = hopCall.json;
        usedModel = hopCall.usedModel;
        if (job) job.model = usedModel;

        const calls = (response.output ?? []).filter(
          (item): item is ResponsesFunctionCallItem =>
            item.type === "function_call" &&
            "call_id" in item &&
            typeof item.call_id === "string" &&
            "name" in item &&
            typeof item.name === "string",
        );
        if (calls.length === 0) break;

        if (job) {
          job.streamingText = "";
          flushNow();
        }

        // Stateless tool loop: append the model's function_call items and tool
        // results directly in `input` (never `previous_response_id` or `reasoning`
        // item IDs) so multi-hop turns succeed under OpenAI Zero Data Retention.
        for (const call of calls) {
          conversationInput.push({
            type: "function_call",
            call_id: call.call_id,
            name: call.name,
            arguments: typeof call.arguments === "string" ? call.arguments : "{}",
          });
        }

        for (const call of calls) {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
          } catch {
            args = {};
          }
          if (job) {
            job.stage = describeToolStart(call.name, args);
            flushNow();
          }
          const result = await this.executeToolCall(call.name, args, {
            paseo: params.paseo,
            autoApprove: params.autoApprove,
            userText: params.displayText,
            cleanImages: params.cleanImages,
            actCardFn: params.actCardFn,
            addLink,
            onQueueApproval: (item) => {
              approvalHolder.value = item;
              this.state.pendingActions[item.id] = item;
            },
          });
          if (job) {
            job.steps = [...job.steps, describeToolDone(call.name, args, result)].slice(-6);
            flushNow();
          }
          conversationInput.push({
            type: "function_call_output",
            call_id: call.call_id,
            output: JSON.stringify(result).slice(0, 24_000),
          });
        }
      }

      if (response && !extractResponseText(response) && !approvalHolder.value) {
        let summaryText = "";
        if (job) {
          job.stage = "Summarizing findings…";
          job.streamingText = "";
          flushNow();
        }
        const finalCall = await this.callResponsesApi(
          apiKey,
          {
            instructions: `${systemInstructions}\n\nNow summarize your findings and answer the owner directly based on the tool outputs above.`,
            input: conversationInput,
          },
          usedModel,
          (ev) => {
            if (!job) return;
            if (ev.kind === "delta" && ev.text) {
              summaryText += ev.text;
              job.streamingText = summaryText;
              job.stage = "Responding…";
              scheduleFlush();
            }
          },
        );
        flushNow();
        response = finalCall.json;
        usedModel = finalCall.usedModel;
      }

      const pendingItem = approvalHolder.value;
      const finalText =
        (response ? extractResponseText(response) : "") ||
        (pendingItem
          ? `Prepared action: **${pendingItem.label}**. Click **Approve & Send** below to execute.`
          : "Done.");

      const assistantMsg: FastChatMessage = {
        id: randomUUID(),
        role: "assistant",
        text: finalText,
        at: new Date().toISOString(),
        channel: params.normChannel,
        model: usedModel,
        ...(sessionLinks.length > 0 ? { sessionLinks } : {}),
        ...(pendingItem
          ? {
              pendingAction: {
                id: pendingItem.id,
                label: pendingItem.label,
                executed: false,
              },
            }
          : {}),
      };
      this.state.messages.push(assistantMsg);
      if (job) {
        job.state = "sent";
        job.error = null;
        job.stage = null;
        job.model = usedModel;
        job.streamingText = "";
      } else {
        this.deliveries.set(params.id, {
          id: params.id,
          seq: this.deliverySeq,
          state: "sent",
          error: null,
          channel: params.normChannel,
          model: usedModel,
          stage: null,
          steps: [],
          streamingText: "",
          userText: params.displayText,
          updatedAt: Date.now(),
        });
      }
      this.bumpDelivery(params.id);
      await this.persist();
      this.mirrorToSharedThread([assistantMsg]);
      this.onUpdate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Supervisor request failed.";
      const job = this.deliveries.get(params.id);
      if (job) {
        job.state = "failed";
        job.error = msg;
        job.stage = null;
      } else {
        this.deliveries.set(params.id, {
          id: params.id,
          seq: this.deliverySeq,
          state: "failed",
          error: msg,
          channel: params.normChannel,
          model: params.model?.trim() || null,
          stage: null,
          steps: [],
          streamingText: "",
          userText: params.displayText,
          updatedAt: Date.now(),
        });
      }
      this.bumpDelivery(params.id);
      this.onUpdate();
    } finally {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    }
  }

  private async executeToolCall(
    name: string,
    args: Record<string, unknown>,
    ctx: {
      paseo: PaseoApi;
      autoApprove: boolean;
      userText: string;
      cleanImages: ImageAttachment[];
      actCardFn: (
        id: string,
        op: string,
        value?: string,
        images?: ImageAttachment[],
      ) => Promise<{ ok: boolean; status: string | null; message: string | null }>;
      addLink: (link: TargetLink | null | undefined) => void;
      onQueueApproval: (item: PendingActionPayload) => void;
    },
  ): Promise<Record<string, unknown>> {
    try {
      if (name === "find_sessions") {
        const project = typeof args.project === "string" ? args.project.trim() : "";
        const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        const hier = await getCachedDirectHierarchy(
          ctx.paseo,
          project ? { project } : {},
        );
        const terms = query
          .split(/[^a-z0-9_#-]+/)
          .filter((t) => t.length >= 2);
        const all = hier.projects.flatMap((p) =>
          p.themes.flatMap((t) =>
            t.sessions.map((s) => ({
              key: s.key,
              title: s.title,
              project: p.name,
              theme: t.name,
              state: s.state,
              host: s.host,
              cwd: s.cwd,
              lastActivityAt: s.lastActivityAt,
              openChat: s.openChat,
            })),
          ),
        );
        const matches =
          terms.length === 0
            ? all.slice(0, 20)
            : all
                .map((s) => {
                  const hay = `${s.title} ${s.project} ${s.theme} ${s.cwd ?? ""} ${s.key}`.toLowerCase();
                  const hits = terms.filter((term) => hay.includes(term)).length;
                  const exactPhrase = query.length >= 4 && hay.includes(query) ? 5 : 0;
                  return { s, score: hits * 2 + exactPhrase + (s.state === "running" ? 1 : 0) };
                })
                .filter((x) => x.score > 0)
                .sort((a, b) => b.score - a.score)
                .slice(0, 15)
                .map((x) => x.s);
        return { ok: true, count: matches.length, sessions: matches };
      }

      if (name === "read_chat_history") {
        const key = String(args.key ?? "").trim();
        const limit =
          typeof args.limit === "number" ? Math.min(30, Math.max(4, args.limit)) : 12;
        const hist = await handleDirectChatHistory(ctx.paseo, key, limit);
        if (hist.openChat) ctx.addLink(hist.openChat);
        return {
          ok: true,
          key: hist.key,
          title: hist.title,
          status: hist.status,
          cwd: hist.cwd,
          messages: hist.messages,
        };
      }

      if (name === "send_to_session") {
        const key = String(args.key ?? "").trim();
        const message = String(args.message ?? "").trim();
        const forwardImages = args.forwardImages !== false;
        const imgs = forwardImages ? ctx.cleanImages : undefined;
        if (!ctx.autoApprove) {
          const actionId = `act_${randomUUID()}`;
          ctx.onQueueApproval({
            id: actionId,
            label: `Send message to ${key}`,
            kind: "send",
            params: { key, message, images: imgs },
          });
          return {
            ok: true,
            queuedForOneClickApproval: true,
            detail: "Queued for 1-click approval in the chat UI because Auto-Approve is off.",
          };
        }
        const sent = await deliverViaPaseo(ctx.paseo, key, message, imgs);
        if (sent.recoveredKey) invalidateDirectHierarchyCache();
        if (sent.serverId && sent.agentId) {
          ctx.addLink({
            app: "paseo",
            url: null,
            label: `Open ${sent.sessionTitle || "session"} ↗`,
            serverId: sent.serverId,
            agentId: sent.agentId,
            note: null,
          });
        }
        return {
          ok: sent.ok,
          status: sent.status,
          message: sent.message,
          deliveredKey: sent.recoveredKey || key,
          recoveredNewSession: Boolean(sent.recoveredKey),
        };
      }

      if (name === "dispatch_project_goal") {
        const project = String(args.project ?? "").trim();
        const goal = String(args.goal ?? "").trim();
        const forceNew = Boolean(args.forceNew);
        if (!ctx.autoApprove) {
          const actionId = `act_${randomUUID()}`;
          ctx.onQueueApproval({
            id: actionId,
            label: `Dispatch directive to ${project}`,
            kind: "dispatch",
            params: { project, goal, images: ctx.cleanImages },
          });
          return {
            ok: true,
            queuedForOneClickApproval: true,
            detail: "Queued for 1-click approval in the chat UI because Auto-Approve is off.",
          };
        }
        const res = await handleDirectDispatchGoal(ctx.paseo, {
          project,
          goal,
          mode: forceNew ? "force_new" : "auto",
          images: ctx.cleanImages,
        });
        if (res.createdSession?.serverId && res.createdSession.agentId) {
          ctx.addLink({
            app: "paseo",
            url: null,
            label: `Open ${res.createdSession.title || "new session"} ↗`,
            serverId: res.createdSession.serverId,
            agentId: res.createdSession.agentId,
            note: null,
          });
        } else if (
          res.matchedSession?.openChat?.serverId &&
          res.matchedSession.openChat.agentId
        ) {
          ctx.addLink({
            app: "paseo",
            url: null,
            label: `Open ${res.matchedSession.title || "session"} ↗`,
            serverId: res.matchedSession.openChat.serverId,
            agentId: res.matchedSession.openChat.agentId,
            note: null,
          });
        }
        return res as Record<string, unknown>;
      }

      if (name === "start_new_session") {
        const workspace = typeof args.workspace === "string" ? args.workspace.trim() : undefined;
        const cwd = typeof args.cwd === "string" ? args.cwd.trim() : undefined;
        const serverId = typeof args.serverId === "string" ? args.serverId.trim() : undefined;
        const title = typeof args.title === "string" ? args.title.trim() : undefined;
        const prompt = String(args.prompt ?? "").trim();
        if (!ctx.autoApprove) {
          const actionId = `act_${randomUUID()}`;
          ctx.onQueueApproval({
            id: actionId,
            label: `Start new session${workspace ? ` in ${workspace}` : ""}`,
            kind: "start",
            params: { workspace, cwd, serverId, title, goal: prompt, images: ctx.cleanImages },
          });
          return {
            ok: true,
            queuedForOneClickApproval: true,
            detail: "Queued for 1-click approval in the chat UI because Auto-Approve is off.",
          };
        }
        const started = await handleFallbackStartSession(ctx.paseo, {
          workspace,
          cwd,
          serverId,
          title,
          prompt,
          images: ctx.cleanImages,
        });
        if (started.ok && started.serverId && started.agentId) {
          invalidateDirectHierarchyCache();
          ctx.addLink({
            app: "paseo",
            url: null,
            label: `Open ${started.title || "new session"} ↗`,
            serverId: started.serverId,
            agentId: started.agentId,
            note: null,
          });
        }
        return started as Record<string, unknown>;
      }

      if (name === "act_on_card") {
        const cardId = String(args.cardId ?? "").trim();
        const op = String(args.op ?? "").trim();
        const value = typeof args.value === "string" ? args.value : undefined;
        const isMergeOp = op === "merge" || op === "ship" || op === "merge_and_deploy";
        const explicitMergeIntent = /\b(?:merge|ship)\b/i.test(ctx.userText);
        if (!ctx.autoApprove || (isMergeOp && !explicitMergeIntent)) {
          const actionId = `act_${randomUUID()}`;
          ctx.onQueueApproval({
            id: actionId,
            label: `${isMergeOp ? "Merge PR" : `Run ${op}`} on ${cardId}`,
            kind: "card",
            params: { cardId, op, value, images: ctx.cleanImages },
          });
          return {
            ok: true,
            queuedForOneClickApproval: true,
            detail: "Queued for 1-click approval in the chat UI.",
          };
        }
        const res = await ctx.actCardFn(cardId, op, value, ctx.cleanImages);
        return res as Record<string, unknown>;
      }

      if (name === "list_tasks") {
        const q = typeof args.status === "string" && args.status ? `&status=${encodeURIComponent(args.status)}` : "";
        return (await this.api.request(`/tasks?queue=user${q}`)) as Record<string, unknown>;
      }

      if (name === "create_task") {
        const title = String(args.title ?? "").trim();
        if (!title) return { ok: false, error: "title is required" };
        return (await this.api.request("/tasks", {
          title,
          ...(typeof args.notes === "string" ? { notes: args.notes } : {}),
          ...(typeof args.dueAt === "string" ? { dueAt: args.dueAt } : {}),
          ...(typeof args.priority === "number" ? { priority: args.priority } : {}),
          queue: "user",
          source: "supervisor",
        })) as Record<string, unknown>;
      }

      if (name === "complete_task") {
        const id = String(args.id ?? "").trim();
        if (!id) return { ok: false, error: "id is required" };
        return (await this.api.request(`/tasks/${encodeURIComponent(id)}/complete`, {})) as Record<string, unknown>;
      }

      if (name === "update_task") {
        const id = String(args.id ?? "").trim();
        if (!id) return { ok: false, error: "id is required" };
        const patch: Record<string, unknown> = {};
        if (typeof args.title === "string") patch.title = args.title;
        if (typeof args.notes === "string") patch.notes = args.notes;
        if (typeof args.dueAt === "string") patch.dueAt = args.dueAt;
        if (typeof args.priority === "number") patch.priority = args.priority;
        return (await this.api.requestWithMethod("PATCH", `/tasks/${encodeURIComponent(id)}`, patch)) as Record<string, unknown>;
      }

      if (name === "get_today_brief") {
        return (await this.api.request("/brief/today?limit=8")) as Record<string, unknown>;
      }

      return { ok: false, error: `Unknown tool: ${name}` };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
