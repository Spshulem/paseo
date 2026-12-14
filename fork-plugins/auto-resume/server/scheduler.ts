import { mkdir, readFile, open, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DEFAULT_FALLBACK,
  fallbackChat,
  fallbackConfig,
  failureReason,
  retryView,
  type FallbackConfig,
  type RetryView,
} from "../shared/contracts";
import { planRetry } from "./policy";

const recordSchema = retryView.extend({
  eventKey: z.string(),
  lastUserMessageAt: z.string().nullable(),
  lastError: z.string(),
  workspaceId: z.string().nullable(),
  // The plugin moved this chat to `provider`; its saved error belongs to the old provider.
  switched: z.boolean().default(false),
});
type RetryRecord = z.infer<typeof recordSchema>;
const cooldownSchema = z.object({
  provider: z.string(),
  nextAt: z.number(),
  attempts: z.number().int().nonnegative(),
  probeAgentId: z.string().nullable(),
  // After a successful probe the cooldown only spaces out queued chats; it is not a pause.
  throttle: z.boolean().default(false),
});
const place = z.object({ provider: z.string(), model: z.string().nullable() });
const chatFallbackSchema = z.object({
  agentId: z.string(),
  title: z.string(),
  // Highest-priority provider the chat ran on before falling back.
  home: place,
  // What the plugin last set. A different provider or model in the snapshot means the user
  // changed the chat by hand.
  current: place,
  switchedAt: z.number(),
  reason: failureReason,
  retryAfter: z.number().default(0),
});
type ChatFallback = z.infer<typeof chatFallbackSchema>;
const streakSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  count: z.number().int().nonnegative(),
});
const stateSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean(),
  records: z.array(recordSchema),
  cooldowns: z.array(cooldownSchema).default([]),
  // Added after version 1 shipped; older files have none of these keys.
  fallback: fallbackConfig.catch(DEFAULT_FALLBACK),
  fallbackChats: z.array(chatFallbackSchema).catch([]),
  streaks: z.array(streakSchema).catch([]),
});
type State = z.infer<typeof stateSchema>;

export interface Snapshot {
  title: string;
  provider: string;
  workspaceId: string | null;
  lastUserMessageAt: string | null;
  lastError: string;
  // Stopped in error or closed state and safe to resume.
  eligible: boolean;
  model?: string | null;
  // Not running, no pending permissions, not archived (idle counts). Defaults to `eligible`.
  settled?: boolean;
  archived?: boolean;
}
export interface SchedulerPort {
  snapshot(agentId: string): Promise<Snapshot | null>;
  send(agentId: string, messageId: string): Promise<void>;
  publish(record: RetryView): Promise<void>;
  // Provider switching is optional: without both methods fallback stays off.
  // Resolves to null when the host can switch providers, else the reason it cannot.
  fallbackSupport?(): Promise<string | null>;
  // `continuation` asks a host whose switch always starts a turn to carry the resume prompt in
  // that turn; it resolves `continued: true` when it did. `messageId` makes a retry idempotent.
  switchProvider?(
    agentId: string,
    provider: string,
    model: string,
    options: { continuation: boolean; messageId: string },
  ): Promise<{ continued: boolean } | void>;
  // True when a switch cannot be silent (the host starts a turn with it). Valid after
  // `fallbackSupport` resolved. Such a host cannot move a finished chat back to its home provider
  // without sending it a message, so switching back stays off.
  switchStartsTurn?(): boolean;
}
export interface Failure {
  agentId: string;
  turnId: string | null;
  message: string;
}

const MAX_BACKOFF_ATTEMPTS = 5;
const SWITCH_RETRY_MS = 5 * 60_000;
// An idle cooldown keeps its backoff count this long after it ends, so a provider that fails
// again right after a switch-back is paused for longer instead of flapping.
const COOLDOWN_MEMORY_MS = 6 * 60 * 60_000;

export class Scheduler {
  private state: State = {
    version: 1,
    enabled: true,
    records: [],
    cooldowns: [],
    fallback: DEFAULT_FALLBACK,
    fallbackChats: [],
    streaks: [],
  };
  private fallbackError: string | null = null;
  private lane: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private canceled = new Set<string>();
  private error: string | null = null;
  private fatal = false;
  readonly ready: Promise<void>;

  constructor(
    private readonly path: string,
    private readonly port: SchedulerPort,
    private readonly now: () => number = Date.now,
  ) {
    this.ready = this.load().catch(() => {
      this.fatal = true;
      this.error = "Auto-resume could not read its saved schedule. No messages will be sent.";
    });
  }

  private async load() {
    try {
      this.state = stateSchema.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    for (const cooldown of this.state.cooldowns) {
      if (cooldown.probeAgentId) {
        cooldown.probeAgentId = null;
        cooldown.nextAt = Math.max(cooldown.nextAt, this.now() + 15 * 60_000);
      }
    }
    const savedProviders = new Set(this.state.cooldowns.map((c) => c.provider));
    for (const record of this.state.records) {
      if (record.state === "sending" || record.state === "resuming") {
        record.state = "uncertain";
        record.note =
          "The host or plugin restarted during a resume. Check the chat before continuing manually.";
      }
      if (record.state === "waiting") {
        const plan = planRetry(record.lastError, this.now(), record.attempts);
        if (!plan) {
          record.state = "canceled";
          record.note = "This error requires attention; automatic retry stopped.";
        } else if (!record.switched && !savedProviders.has(record.provider)) {
          this.deferProvider(
            record.provider,
            Math.max(record.nextAt, plan.nextAt),
            record.attempts,
          );
        }
      }
    }
    const activeProviders = new Set(
      this.state.records
        .filter((r) => r.state === "waiting" || r.state === "sending" || r.state === "resuming")
        .map((r) => r.provider),
    );
    this.state.cooldowns = this.state.cooldowns.filter(
      (c) => activeProviders.has(c.provider) || this.neededByFallback(c.provider),
    );
    await this.save();
  }

  private async save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(this.state));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, this.path);
  }

  private run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.lane.then(async () => {
      await this.ready;
      if (this.fatal) throw new Error(this.error ?? "Auto-resume is unavailable");
      return work();
    });
    this.lane = result.catch(() => {});
    return result;
  }

  async status() {
    await this.ready;
    await this.lane;
    let reason: string | null;
    try {
      reason = await this.supportReason();
    } catch {
      reason = "Could not check whether this host can switch providers.";
    }
    return {
      enabled: this.state.enabled && !this.fatal,
      error: this.error,
      retries: this.state.records.map((r) => retryView.parse(r)),
      fallback: {
        config: this.state.fallback,
        supported: reason === null,
        restores: reason === null && !this.port.switchStartsTurn?.(),
        reason,
        error: this.fallbackError,
        chats: this.state.fallbackChats.map((c) =>
          fallbackChat.parse({
            agentId: c.agentId,
            title: c.title,
            home: c.home.provider,
            current: c.current.provider,
            currentModel: c.current.model,
            switchedAt: c.switchedAt,
            reason: c.reason,
          }),
        ),
      },
    };
  }

  // Why provider switching cannot run, or null when the host supports it.
  private async supportReason(): Promise<string | null> {
    if (!this.port.fallbackSupport || !this.port.switchProvider)
      return "This host connection cannot switch providers.";
    return this.port.fallbackSupport();
  }

  private paused(provider: string) {
    const cooldown = this.state.cooldowns.find((c) => c.provider === provider);
    return !!cooldown && !cooldown.throttle && cooldown.nextAt > this.now();
  }

  private rank(provider: string) {
    return this.state.fallback.priority.findIndex((p) => p.provider === provider);
  }

  // A chat that fell back still needs the cooldowns of the providers above its current one.
  private neededByFallback(provider: string) {
    const index = this.rank(provider);
    return (
      index >= 0 && this.state.fallbackChats.some((c) => index < this.rank(c.current.provider))
    );
  }

  private sameAsPlugin(expected: { provider: string; model: string | null }, snapshot: Snapshot) {
    return (
      snapshot.provider === expected.provider &&
      (expected.model === null ||
        snapshot.model === undefined ||
        snapshot.model === null ||
        snapshot.model === expected.model)
    );
  }

  private dropChat(agentId: string) {
    this.state.fallbackChats = this.state.fallbackChats.filter((c) => c.agentId !== agentId);
    this.state.streaks = this.state.streaks.filter((s) => s.agentId !== agentId);
  }

  // Switch and confirm. A timed-out request may still have applied, so look at the chat before
  // calling it a failure. Returns what the chat actually runs now, or null.
  private async performSwitch(
    agentId: string,
    provider: string,
    model: string,
    continuation: boolean,
  ) {
    let failure: string | null = null;
    let continued = false;
    try {
      const switched = await this.port.switchProvider!(agentId, provider, model, {
        continuation,
        messageId: `auto-resume:switch:${randomUUID()}`,
      });
      continued = !!switched && switched.continued;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    let after: Snapshot | null = null;
    try {
      after = await this.port.snapshot(agentId);
    } catch {
      // Without a snapshot only a clean switch can be trusted.
    }
    if (failure !== null && after?.provider !== provider) {
      this.fallbackError = `Could not switch a chat to ${provider}: ${failure}`;
      return null;
    }
    if (after && after.provider !== provider) {
      this.fallbackError = `The host did not move a chat to ${provider}.`;
      return null;
    }
    this.fallbackError = null;
    return { provider, model: after?.model ?? model, continued: continued && failure === null };
  }

  setFallback(input: {
    enabled?: boolean;
    priority?: FallbackConfig["priority"];
    capacityRetriesBeforeFallback?: number;
    minDwellMinutes?: number;
  }) {
    return this.run(async () => {
      const next = fallbackConfig.parse({
        ...this.state.fallback,
        ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
      });
      if (new Set(next.priority.map((p) => p.provider)).size !== next.priority.length)
        throw new Error("Each provider can appear in the priority list only once.");
      this.state.fallback = next;
      await this.save();
    });
  }

  failure(failure: Failure) {
    return this.run(async () => {
      if (this.stopped || !this.state.enabled) return;
      const previous = this.state.records.find((r) => r.agentId === failure.agentId);
      const attempts = previous?.state === "resuming" ? previous.attempts : 0;
      const eventPlan = planRetry(failure.message, this.now(), attempts);
      if (!eventPlan) {
        if (previous?.state === "resuming")
          await this.finish(
            previous,
            "canceled",
            "This error requires attention; automatic retry stopped.",
          );
        return;
      }
      const snapshot = await this.port.snapshot(failure.agentId);
      if (!snapshot?.eligible || this.stopped) return;
      // A newer error may have arrived while the original hook was queued.
      const sameError =
        snapshot.lastError.trim().length > 0 &&
        failure.message.trim().endsWith(snapshot.lastError.trim());
      const eventKey = failure.turnId ?? `${snapshot.lastUserMessageAt}:${snapshot.lastError}`;
      if (previous?.eventKey === eventKey) return;
      const cooldown = this.state.cooldowns.find((c) => c.provider === snapshot.provider);
      const sharedAttempts = cooldown
        ? cooldown.attempts + Number(cooldown.probeAgentId === failure.agentId)
        : attempts;
      const plan = planRetry(
        sameError ? failure.message : snapshot.lastError,
        this.now(),
        sharedAttempts,
      );
      if (!plan) {
        if (previous?.state === "resuming")
          await this.finish(
            previous,
            "canceled",
            "This error requires attention; automatic retry stopped.",
          );
        return;
      }
      if (cooldown?.probeAgentId === failure.agentId) cooldown.probeAgentId = null;
      const moved = await this.tryFallback(snapshot, failure.agentId, plan);
      if (!moved && plan.timing === "backoff" && attempts >= MAX_BACKOFF_ATTEMPTS) {
        if (previous) {
          previous.lastError = snapshot.lastError;
          await this.finish(
            previous,
            "canceled",
            `Automatic retry stopped after ${attempts} unsuccessful attempts without a provider reset time. Check session settings (model or speed tier) or provider health before continuing manually.`,
          );
        }
        return;
      }
      const {
        eligible: _eligible,
        model: _model,
        settled: _settled,
        archived: _archived,
        ...saved
      } = snapshot;
      const record: RetryRecord = {
        id: randomUUID(),
        agentId: failure.agentId,
        eventKey,
        ...saved,
        ...plan,
        attempts,
        state: "waiting",
        switched: false,
        // Small per-chat jitter spreads resets; the dispatcher also admits one resume per tick.
        nextAt: plan.nextAt + Math.floor(Math.random() * 10_000),
        note:
          plan.timing === "provider"
            ? "Waiting until the provider's reset time."
            : "No reset time supplied. Retrying with increasing delays.",
      };
      if (moved) {
        // The chat already sits on the new provider; send the continuation on the next tick,
        // unless the host's switch already started a turn with it. The saved error belongs to
        // the old provider, so it is not shown as this chat's own.
        const note = `Switched from ${snapshot.provider} to ${moved.provider} (${moved.reason.replace("_", " ")}).`;
        Object.assign(record, {
          provider: moved.provider,
          attempts: moved.continued ? 1 : 0,
          timing: "backoff",
          switched: true,
          state: moved.continued ? "resuming" : "waiting",
          nextAt: this.now(),
          note: moved.continued
            ? `${note} Continuation sent. Waiting for this turn to finish.`
            : `${note} Sending the continuation next.`,
          fallback: moved.state,
        });
      }
      this.state.records = this.state.records.filter((r) => r.agentId !== record.agentId);
      this.state.records.push(record);
      this.deferProvider(snapshot.provider, plan.nextAt, sharedAttempts, true);
      this.prune();
      await this.save();
      await this.publish(record);
    });
  }

  // Moves a failed chat to the next available provider below its own. Returns null when the
  // normal wait-and-retry path should handle the failure.
  private async tryFallback(
    snapshot: Snapshot,
    agentId: string,
    plan: { reason: RetryRecord["reason"] },
  ) {
    const config = this.state.fallback;
    if (!config.enabled) return null;
    const index = this.rank(snapshot.provider);
    if (index < 0) return null;
    const existing = this.state.fallbackChats.find((c) => c.agentId === agentId);
    if (existing && !this.sameAsPlugin(existing.current, snapshot)) {
      // The user changed provider or model since the plugin's last action; leave the chat alone.
      this.dropChat(agentId);
      return null;
    }
    let streak = this.state.streaks.find((s) => s.agentId === agentId);
    if (!streak || streak.provider !== snapshot.provider) {
      this.state.streaks = this.state.streaks.filter((s) => s.agentId !== agentId);
      streak = { agentId, provider: snapshot.provider, count: 0 };
      this.state.streaks.push(streak);
      if (this.state.streaks.length > 200) this.state.streaks.shift();
    }
    streak.count++;
    if (plan.reason !== "quota" && streak.count <= config.capacityRetriesBeforeFallback)
      return null;
    const target = config.priority.slice(index + 1).find((p) => !this.paused(p.provider));
    if (!target) return null;
    let unsupported: string | null;
    try {
      unsupported = await this.supportReason();
    } catch {
      unsupported = "Could not check whether this host can switch providers.";
    }
    if (unsupported !== null || this.stopped) return null;
    const result = await this.performSwitch(agentId, target.provider, target.model, true);
    if (!result) return null;
    const own = {
      provider: snapshot.provider,
      model: snapshot.model ?? config.priority[index].model,
    };
    const home = existing && this.rank(existing.home.provider) <= index ? existing.home : own;
    const entry: ChatFallback = {
      agentId,
      title: snapshot.title,
      home,
      current: { provider: result.provider, model: result.model },
      switchedAt: this.now(),
      reason: plan.reason,
      retryAfter: 0,
    };
    this.state.fallbackChats = this.state.fallbackChats.filter((c) => c.agentId !== agentId);
    this.state.fallbackChats.push(entry);
    this.state.streaks = this.state.streaks.filter((s) => s.agentId !== agentId);
    return {
      provider: result.provider,
      continued: result.continued,
      reason: plan.reason,
      state: {
        home: home.provider,
        current: result.provider,
        switchedAt: entry.switchedAt,
        reason: plan.reason,
      },
    };
  }

  // Returns chats that fell back to the highest provider that has recovered. At most one per
  // tick. No continuation is sent: the chat's last turn finished.
  private async switchBack() {
    const config = this.state.fallback;
    if (!config.enabled || this.state.fallbackChats.length === 0) return;
    const due = this.state.fallbackChats
      .filter((c) => c.retryAfter <= this.now())
      .sort((a, b) => a.switchedAt - b.switchedAt);
    let supported: boolean | null = null;
    for (const chat of due) {
      if (this.stopped) return;
      const current = this.rank(chat.current.provider);
      if (current < 0) {
        this.dropChat(chat.agentId);
        await this.save();
        continue;
      }
      if (this.now() - chat.switchedAt < config.minDwellMinutes * 60_000) continue;
      const target = config.priority.slice(0, current).find((p) => !this.paused(p.provider));
      if (!target) continue;
      const pending = this.state.records.some(
        (r) => r.agentId === chat.agentId && r.state !== "canceled" && r.state !== "completed",
      );
      if (pending) continue;
      const snapshot = await this.port.snapshot(chat.agentId);
      if (!snapshot || snapshot.archived || !this.sameAsPlugin(chat.current, snapshot)) {
        this.dropChat(chat.agentId);
        await this.save();
        continue;
      }
      if (!(snapshot.settled ?? snapshot.eligible)) continue;
      if (supported === null) {
        try {
          supported = (await this.supportReason()) === null;
        } catch {
          supported = false;
        }
      }
      if (!supported || this.port.switchStartsTurn?.()) return;
      // Re-read after the slow capability check so new activity wins.
      const latest = await this.port.snapshot(chat.agentId);
      if (this.stopped || !latest || !(latest.settled ?? latest.eligible)) continue;
      if (!this.sameAsPlugin(chat.current, latest)) continue;
      const result = await this.performSwitch(chat.agentId, target.provider, target.model, false);
      if (!result) {
        chat.retryAfter = this.now() + SWITCH_RETRY_MS;
        await this.save();
        return;
      }
      const home = this.rank(chat.home.provider);
      const back = config.priority.findIndex((p) => p.provider === target.provider);
      // A later failure on this provider should pause it for longer than the last one.
      const cooldown = this.state.cooldowns.find((c) => c.provider === target.provider);
      if (cooldown) cooldown.attempts++;
      if (home < 0 || back <= home) this.dropChat(chat.agentId);
      else {
        chat.current = result;
        chat.switchedAt = this.now();
      }
      await this.save();
      const model = result.model ?? target.model;
      await this.publish({
        id: randomUUID(),
        agentId: chat.agentId,
        title: chat.title,
        provider: target.provider,
        reason: chat.reason,
        nextAt: this.now(),
        timing: "backoff",
        attempts: 0,
        state: "completed",
        note: `Moved back to ${target.provider} ${model} after its limit reset.`,
        fallback: {
          home: chat.home.provider,
          current: target.provider,
          switchedAt: this.now(),
          reason: chat.reason,
        },
      });
      return;
    }
  }

  private deferProvider(provider: string, nextAt: number, attempts: number, failed = false) {
    let cooldown = this.state.cooldowns.find((c) => c.provider === provider);
    if (!cooldown) {
      cooldown = { provider, nextAt, attempts, probeAgentId: null, throttle: false };
      this.state.cooldowns.push(cooldown);
    } else {
      cooldown.nextAt = Math.max(cooldown.nextAt, nextAt);
      cooldown.attempts = Math.max(cooldown.attempts, attempts);
    }
    if (failed) cooldown.throttle = false;
    for (const record of this.state.records) {
      if (record.provider !== provider || record.state !== "waiting") continue;
      record.nextAt = Math.max(record.nextAt, cooldown.nextAt);
      record.note = "Provider paused. One queued chat will test availability after the cooldown.";
    }
    return cooldown;
  }

  private settleProbe(record: RetryRecord, completed: boolean) {
    const cooldown = this.state.cooldowns.find((c) => c.provider === record.provider);
    if (cooldown?.probeAgentId !== record.agentId) return;
    cooldown.probeAgentId = null;
    if (completed) {
      if (cooldown.nextAt <= this.now()) {
        cooldown.attempts = 0;
        cooldown.throttle = true;
        cooldown.nextAt = this.now() + 30_000;
        for (const waiting of this.state.records) {
          if (waiting.provider !== record.provider || waiting.state !== "waiting") continue;
          waiting.nextAt = cooldown.nextAt;
          waiting.note = "Provider responded successfully. Resuming queued chats one at a time.";
        }
      }
    } else {
      const plan = planRetry(record.lastError, this.now(), cooldown.attempts);
      cooldown.nextAt = Math.max(cooldown.nextAt, plan?.nextAt ?? this.now() + 15 * 60_000);
    }
  }

  private prune() {
    const finished = this.state.records.filter(
      (r) => r.state === "canceled" || r.state === "completed",
    );
    const remove = new Set(finished.slice(0, Math.max(0, finished.length - 100)).map((r) => r.id));
    this.state.records = this.state.records.filter((r) => !remove.has(r.id));
  }

  private async publish(record: RetryRecord) {
    try {
      await this.port.publish(retryView.parse(record));
    } catch {
      this.error =
        "The schedule is saved, but its chat notice could not be updated. Use Auto-resume to view it.";
    }
  }

  private async finish(record: RetryRecord, state: "canceled" | "completed", note: string) {
    record.state = state;
    record.note = note;
    this.settleProbe(record, state === "completed");
    await this.save();
    await this.publish(record);
  }

  cancel(id: string) {
    this.canceled.add(id);
    return this.run(async () => {
      const record = this.state.records.find((r) => r.id === id);
      if (!record) throw new Error("This schedule no longer exists. Refresh the list.");
      if (record.state === "sending" || record.state === "resuming")
        throw new Error("The resume has already been sent. Use Stop in the chat.");
      await this.finish(record, "canceled", "Automatic resume canceled.");
    });
  }

  enable(enabled: boolean) {
    if (!enabled) for (const record of this.state.records) this.canceled.add(record.id);
    return this.run(async () => {
      this.state.enabled = enabled;
      for (const record of this.state.records) {
        if (!enabled && record.state === "waiting") {
          record.state = "canceled";
          record.note = "Automatic resume disabled.";
          await this.publish(record);
        }
      }
      await this.save();
    });
  }

  activity(
    agentId: string,
    event: "started" | "completed" | "canceled" | "archived" | "permission",
  ) {
    // Mark waiting work invalid immediately, even while a disk write or snapshot is in flight.
    for (const record of this.state.records) {
      if (record.agentId === agentId && record.state === "waiting") this.canceled.add(record.id);
    }
    return this.run(async () => {
      if (event === "completed" || event === "archived") {
        // A finished turn ends a failure streak; an archived chat is never moved again.
        const streaks = this.state.streaks.length;
        if (event === "archived") this.dropChat(agentId);
        else this.state.streaks = this.state.streaks.filter((s) => s.agentId !== agentId);
        if (this.state.streaks.length !== streaks || event === "archived") await this.save();
      }
      const record = this.state.records.find((r) => r.agentId === agentId);
      if (!record || record.state === "canceled" || record.state === "completed") return;
      if (event === "started" && record.state === "resuming") return;
      await this.finish(
        record,
        event === "completed" ? "completed" : "canceled",
        "Chat activity superseded this schedule.",
      );
    });
  }

  archiveWorkspace(workspaceId: string) {
    const records = this.state.records.filter((r) => r.workspaceId === workspaceId);
    return Promise.all(records.map((r) => this.activity(r.agentId, "archived")));
  }

  tick() {
    return this.run(async () => {
      if (this.stopped || !this.state.enabled) return;
      this.forgetOldCooldowns();
      try {
        await this.switchBack();
      } catch {
        this.fallbackError = "Could not check chats on fallback providers; trying again later.";
      }
      if (this.stopped) return;
      const due = this.state.records.filter((r) => {
        const cooldown = this.state.cooldowns.find((c) => c.provider === r.provider);
        return (
          r.state === "waiting" &&
          r.nextAt <= this.now() &&
          (!cooldown || (!cooldown.probeAgentId && cooldown.nextAt <= this.now()))
        );
      });
      due.sort((a, b) => a.nextAt - b.nextAt);
      const record = due[0];
      if (!record) return;
      try {
        const snapshot = await this.port.snapshot(record.agentId);
        if (!this.matches(record, snapshot)) {
          await this.finish(
            record,
            "canceled",
            "The chat changed, stopped, or was archived. Automatic resume canceled.",
          );
          return;
        }
        if (this.stopped) return;
        const cooldown = this.deferProvider(record.provider, this.now(), 0);
        cooldown.probeAgentId = record.agentId;
        record.state = "sending";
        record.attempts++;
        record.note = "Sending a continuation to this conversation.";
        await this.save();
        // Recheck after the durable write so new user input wins before dispatch.
        const latest = await this.port.snapshot(record.agentId);
        if (this.stopped || !this.matches(record, latest)) {
          await this.finish(record, "canceled", "Chat activity superseded this schedule.");
          return;
        }
      } catch {
        if (record.state === "sending") {
          record.state = "waiting";
          record.attempts--;
          this.settleProbe(record, false);
        }
        this.error =
          "Could not check or save the chat state. No resume was sent; checking again later.";
        return;
      }
      try {
        await this.port.send(record.agentId, `auto-resume:${record.id}:${record.attempts}`);
        record.state = "resuming";
        record.note = "Continuation sent. Waiting for this turn to finish.";
        this.error = null;
      } catch {
        record.state = "uncertain";
        record.note =
          "Delivery could not be confirmed. Check the chat and resume manually if needed.";
      }
      await this.save();
      await this.publish(record);
    });
  }

  private forgetOldCooldowns() {
    this.state.cooldowns = this.state.cooldowns.filter(
      (c) =>
        c.probeAgentId !== null ||
        c.nextAt + COOLDOWN_MEMORY_MS > this.now() ||
        this.state.records.some((r) => r.provider === c.provider && r.state === "waiting") ||
        this.neededByFallback(c.provider),
    );
  }

  private matches(record: RetryRecord, snapshot: Snapshot | null) {
    if (record.switched) {
      // Idle is expected after a provider switch, and the saved error is the old provider's.
      return (
        !this.canceled.has(record.id) &&
        !!snapshot &&
        (snapshot.settled ?? snapshot.eligible) &&
        snapshot.provider === record.provider &&
        snapshot.lastUserMessageAt === record.lastUserMessageAt
      );
    }
    return (
      !this.canceled.has(record.id) &&
      snapshot?.eligible &&
      snapshot.lastUserMessageAt === record.lastUserMessageAt &&
      snapshot.lastError === record.lastError
    );
  }

  close() {
    this.stopped = true;
    return this.lane;
  }
}
