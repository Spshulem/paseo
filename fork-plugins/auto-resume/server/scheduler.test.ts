import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler, type Snapshot } from "./scheduler";
import { chooseSwitch } from "./switching";

const MODELS: Record<string, string> = {
  codex: "gpt-6.3-astra",
  claude: "claude-opus-5-5",
  antigravity: "gemini-4-neon",
};

// `switching` extends the fake port with provider switching. Pass a string to make the host
// report that it cannot switch.
async function fixture(switching: boolean | string | "turn" = false) {
  const directory = await mkdtemp(join(tmpdir(), "paseo-cooldown-"));
  let now = Date.UTC(2026, 10, 16);
  const snapshots = new Map<string, Snapshot>();
  const sent: string[] = [];
  const path = join(directory, "schedule.json");
  const switches: string[] = [];
  const port = {
    // Copies, like the real port: a snapshot taken before a switch must not change after it.
    snapshot: async (id: string) => {
      const found = snapshots.get(id);
      return found ? { ...found } : null;
    },
    send: async (id: string) => {
      sent.push(id);
    },
    publish: async () => {},
    ...(switching
      ? {
          fallbackSupport: async () =>
            typeof switching === "string" && switching !== "turn" ? switching : null,
          // Like the daemon: the chat is left idle on the new provider.
          switchProvider: async (
            id: string,
            provider: string,
            model: string,
            options: { continuation: boolean; messageId: string },
          ) => {
            const snapshot = snapshots.get(id)!;
            if (switching === "turn" && !options.continuation) throw new Error("needs a message");
            switches.push(`${id}:${provider}`);
            // An upstream-style host starts a turn with the switch; the chat is running.
            Object.assign(snapshot, {
              provider,
              model,
              eligible: false,
              settled: switching !== "turn",
            });
            return { continued: switching === "turn" };
          },
          switchStartsTurn: () => switching === "turn",
        }
      : {}),
  };
  let scheduler = new Scheduler(path, port, () => now);
  await scheduler.ready;
  return {
    get scheduler() {
      return scheduler;
    },
    sent,
    switches,
    path,
    snapshots,
    advance(ms: number) {
      now += ms;
    },
    async fail(id: string, message = "429 All credentials are cooling down", provider = "claude") {
      snapshots.set(id, {
        title: id,
        provider,
        workspaceId: "workspace",
        lastUserMessageAt: String(now),
        lastError: message,
        eligible: true,
        settled: true,
        model: MODELS[provider] ?? null,
      });
      await scheduler.failure({ agentId: id, turnId: `${id}:${now}`, message });
    },
    async restart() {
      await scheduler.close();
      scheduler = new Scheduler(path, port, () => now);
      await scheduler.ready;
    },
    async close() {
      await scheduler.close();
      await rm(directory, { recursive: true });
    },
  };
}

test("unknown rate limits pause for fifteen minutes and admit only one provider probe", async () => {
  const f = await fixture();
  try {
    await f.fail("a");
    await f.fail("b");
    f.advance(10 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.sent, []);
    f.advance(6 * 60_000);
    await f.scheduler.tick();
    await f.scheduler.tick();
    assert.equal(f.sent.length, 1);
  } finally {
    await f.close();
  }
});

test("a failed probe doubles the shared delay for all waiting chats", async () => {
  const f = await fixture();
  try {
    await f.fail("a");
    await f.fail("b");
    f.advance(16 * 60_000);
    await f.scheduler.tick();
    await f.fail(f.sent[0]);
    f.advance(16 * 60_000);
    await f.scheduler.tick();
    assert.equal(f.sent.length, 1);
    f.advance(15 * 60_000);
    await f.scheduler.tick();
    assert.equal(f.sent.length, 2);
  } finally {
    await f.close();
  }
});

test("provider reset time gates every chat and success drains one at a time", async () => {
  const f = await fixture();
  try {
    await f.fail("a", "usage limit retry_after_seconds: 7200");
    await f.fail("b");
    await f.fail("c");
    f.advance(60 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.sent, []);
    f.advance(61 * 60_000);
    await f.scheduler.tick();
    const probe = f.sent[0];
    await f.scheduler.activity(probe, "started");
    await f.scheduler.tick();
    assert.equal(f.sent.length, 1);
    await f.scheduler.activity(probe, "completed");
    await f.scheduler.tick();
    assert.equal(f.sent.length, 1);
    f.advance(30_000);
    await f.scheduler.tick();
    await f.scheduler.tick();
    assert.equal(f.sent.length, 2);
  } finally {
    await f.close();
  }
});

test("shared cooldown survives reload and does not block a different provider", async () => {
  const f = await fixture();
  try {
    await f.fail("a", "usage limit retry_after_seconds: 7200");
    await f.fail("b");
    await f.fail("c", "503 overloaded", "codex");
    await f.restart();
    f.advance(2 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.sent, ["c"]);
    f.advance(20 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.sent, ["c"]);
  } finally {
    await f.close();
  }
});

test("old saved queues gain shared cooldown without losing their records", async () => {
  const f = await fixture();
  try {
    await f.scheduler.close();
    await writeFile(
      f.path,
      JSON.stringify({
        version: 1,
        enabled: true,
        records: ["a", "b"].map((id) => ({
          id,
          agentId: id,
          title: id,
          provider: "claude",
          reason: "rate_limit",
          nextAt: 0,
          timing: "backoff",
          attempts: 0,
          state: "waiting",
          note: "waiting",
          eventKey: id,
          lastUserMessageAt: "old",
          lastError: "429 cooling down",
          workspaceId: "workspace",
        })),
      }),
    );
    await f.restart();
    const status = await f.scheduler.status();
    assert.equal(status.retries.length, 2);
    assert.ok(status.retries.every((r) => r.nextAt >= Date.UTC(2026, 10, 16) + 15 * 60_000));
  } finally {
    await f.close();
  }
});

test("canceling or changing queued chat never sends it after cooldown", async () => {
  const f = await fixture();
  try {
    await f.fail("a");
    await f.fail("b");
    const status = await f.scheduler.status();
    await f.scheduler.cancel(status.retries.find((r) => r.agentId === "a")!.id);
    f.snapshots.get("b")!.eligible = false;
    f.advance(16 * 60_000);
    await f.scheduler.tick();
    await f.scheduler.tick();
    assert.deepEqual(f.sent, []);
  } finally {
    await f.close();
  }
});

test("503 auth_not_found and 400 unknown provider for model are never scheduled for auto-resume", async () => {
  const f = await fixture();
  try {
    await f.fail(
      "ultrafast-tab",
      "unexpected status 503 Service Unavailable: auth_not_found: no auth available (providers=codex, model=gpt-6.2-astra)",
      "codex",
    );
    await f.fail(
      "bad-model-tab",
      "API Error: 400 unknown provider for model claude-opus-5-5",
      "claude",
    );
    const status = await f.scheduler.status();
    assert.deepEqual(status.retries, []);
    f.advance(60 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.sent, []);
  } finally {
    await f.close();
  }
});

test("load-balancer auth_unavailable is classified by its last upstream error", async () => {
  const f = await fixture();
  try {
    await f.fail(
      "pool-overloaded",
      "unexpected status 503 Service Unavailable: auth_unavailable: no auth available (providers=codex, model=gpt-6.3-astra; last upstream error: server_is_overloaded: Our servers are currently overloaded. Please try again later.), url: http://127.0.0.1:8318/v1/responses",
      "codex",
    );
    await f.fail(
      "pool-unauthorized",
      "unexpected status 503 Service Unavailable: auth_unavailable: no auth available (providers=codex, model=gpt-6.3-astra; last upstream error: unauthorized: token expired)",
      "codex",
    );
    const status = await f.scheduler.status();
    assert.deepEqual(
      status.retries.map((r) => [r.agentId, r.reason]),
      [["pool-overloaded", "capacity"]],
    );
  } finally {
    await f.close();
  }
});

test("repeated backoff failures stop automatically after max attempts instead of looping forever", async () => {
  const f = await fixture();
  try {
    await f.fail("flaky", "503 Service Unavailable: server_is_overloaded", "codex");
    for (let i = 0; i < 6; i++) {
      f.advance(60 * 60_000);
      await f.scheduler.tick();
      if (f.sent.length > i) {
        await f.fail("flaky", "503 Service Unavailable: server_is_overloaded", "codex");
      }
    }
    assert.equal(f.sent.length, 5);
    const status = await f.scheduler.status();
    const rec = status.retries.find((r) => r.agentId === "flaky");
    assert.equal(rec?.state, "canceled");
    assert.match(rec?.note ?? "", /stopped after 5 unsuccessful attempts/i);
    // Advancing further never sends a 6th attempt.
    f.advance(6 * 60 * 60_000);
    await f.scheduler.tick();
    assert.equal(f.sent.length, 5);
  } finally {
    await f.close();
  }
});

test("load cancels stale waiting records that are now non-retryable and prunes idle cooldowns", async () => {
  const f = await fixture();
  try {
    await f.scheduler.close();
    await writeFile(
      f.path,
      JSON.stringify({
        version: 1,
        enabled: true,
        cooldowns: [
          { provider: "codex", nextAt: Date.UTC(2026, 10, 17), attempts: 25, probeAgentId: null },
        ],
        records: [
          {
            id: "r1",
            agentId: "a1",
            title: "Ultrafast",
            provider: "codex",
            reason: "capacity",
            nextAt: Date.UTC(2026, 10, 17),
            timing: "backoff",
            attempts: 6,
            state: "waiting",
            note: "waiting",
            eventKey: "e1",
            lastUserMessageAt: "old",
            lastError:
              "unexpected status 503 Service Unavailable: auth_not_found: no auth available",
            workspaceId: "workspace",
          },
        ],
      }),
    );
    await f.restart();
    const status = await f.scheduler.status();
    assert.equal(status.retries[0]?.state, "canceled");
    // A fresh genuine codex failure starts cleanly at attempt 0, not attempt 25.
    await f.fail("fresh", "503 overloaded", "codex");
    f.advance(2 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.sent, ["fresh"]);
  } finally {
    await f.close();
  }
});

const QUOTA = "usage limit retry_after_seconds: 7200";

test("quota on the top provider switches the chat now and sends the continuation", async () => {
  const f = await fixture(true);
  try {
    await f.fail("a", QUOTA, "codex");
    assert.deepEqual(f.switches, ["a:claude"]);
    const status = await f.scheduler.status();
    assert.deepEqual(
      status.fallback.chats.map((c) => [c.agentId, c.home, c.current, c.currentModel, c.reason]),
      [["a", "codex", "claude", "claude-opus-5-5", "quota"]],
    );
    assert.equal(status.retries[0].fallback?.current, "claude");
    assert.equal(status.retries[0].provider, "claude");
    await f.scheduler.tick();
    assert.deepEqual(f.sent, ["a"]);
  } finally {
    await f.close();
  }
});

test("capacity retries once on the same provider, then switches", async () => {
  const f = await fixture(true);
  try {
    await f.fail("a", "503 overloaded", "codex");
    assert.deepEqual(f.switches, []);
    f.advance(2 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.sent, ["a"]);
    await f.fail("a", "503 overloaded", "codex");
    assert.deepEqual(f.switches, ["a:claude"]);
    await f.scheduler.tick();
    assert.deepEqual(f.sent, ["a", "a"]);
  } finally {
    await f.close();
  }
});

test("no available provider keeps the wait-and-retry behaviour", async () => {
  const f = await fixture(true);
  try {
    await f.scheduler.setFallback({ enabled: false });
    await f.fail("x", QUOTA, "claude");
    await f.fail("y", QUOTA, "antigravity");
    await f.scheduler.setFallback({ enabled: true });
    await f.fail("a", QUOTA, "codex");
    assert.deepEqual(f.switches, []);
    const status = await f.scheduler.status();
    assert.deepEqual(status.fallback.chats, []);
    const record = status.retries.find((r) => r.agentId === "a")!;
    assert.equal(record.provider, "codex");
    assert.equal(record.state, "waiting");
    f.advance(30 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.sent, []);
  } finally {
    await f.close();
  }
});

test("a chat moves back after the provider resets and the dwell time passes", async () => {
  const f = await fixture(true);
  try {
    await f.fail("a", "usage limit retry_after_seconds: 300", "codex");
    await f.scheduler.tick();
    await f.scheduler.activity("a", "completed");
    f.advance(10 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.switches, ["a:claude"], "reset passed but dwell has not");
    f.advance(11 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.switches, ["a:claude", "a:codex"]);
    assert.deepEqual(f.sent, ["a"], "no continuation on switch-back");
    assert.deepEqual((await f.scheduler.status()).fallback.chats, []);
    assert.equal(f.snapshots.get("a")!.model, "gpt-6.3-astra");
  } finally {
    await f.close();
  }
});

test("no switch-back while the chat is running or waiting on a permission", async () => {
  const f = await fixture(true);
  try {
    await f.fail("a", "usage limit retry_after_seconds: 300", "codex");
    await f.scheduler.tick();
    await f.scheduler.activity("a", "completed");
    f.advance(30 * 60_000);
    f.snapshots.get("a")!.settled = false;
    await f.scheduler.tick();
    await f.scheduler.tick();
    assert.deepEqual(f.switches, ["a:claude"]);
    assert.equal((await f.scheduler.status()).fallback.chats.length, 1);
    f.snapshots.get("a")!.settled = true;
    await f.scheduler.tick();
    assert.deepEqual(f.switches, ["a:claude", "a:codex"]);
  } finally {
    await f.close();
  }
});

test("a provider or model the user changed by hand is left alone", async () => {
  const f = await fixture(true);
  try {
    await f.fail("a", "usage limit retry_after_seconds: 300", "codex");
    await f.fail("b", "usage limit retry_after_seconds: 300", "codex");
    await f.scheduler.activity("a", "completed");
    await f.scheduler.activity("b", "completed");
    f.snapshots.get("a")!.provider = "antigravity";
    f.snapshots.get("b")!.model = "claude-sonnet-5";
    f.advance(30 * 60_000);
    await f.scheduler.tick();
    await f.scheduler.tick();
    assert.deepEqual(f.switches, ["a:claude", "b:claude"]);
    assert.deepEqual((await f.scheduler.status()).fallback.chats, []);
    // A later failure after a manual change does not switch either.
    await f.fail("c", QUOTA, "codex");
    f.snapshots.get("c")!.model = "something-else";
    f.snapshots.get("c")!.eligible = true;
    await f.scheduler.activity("c", "completed");
    await f.fail("c", QUOTA, "claude");
    assert.deepEqual(f.switches, ["a:claude", "b:claude", "c:claude"]);
  } finally {
    await f.close();
  }
});

test("antigravity is the last stop: its failure waits instead of switching", async () => {
  const f = await fixture(true);
  try {
    await f.fail("a", QUOTA, "claude");
    assert.deepEqual(f.switches, ["a:antigravity"]);
    await f.scheduler.tick();
    f.advance(60_000);
    await f.fail("a", QUOTA, "antigravity");
    assert.deepEqual(f.switches, ["a:antigravity"]);
    await f.fail("n", "usage limit", "antigravity");
    const status = await f.scheduler.status();
    assert.deepEqual(
      status.retries.map((r) => [r.agentId, r.provider, r.state]),
      [
        ["a", "antigravity", "waiting"],
        ["n", "antigravity", "waiting"],
      ],
    );
  } finally {
    await f.close();
  }
});

test("without the host capability nothing is switched and status says why", async () => {
  for (const mode of [false, "Host too old"] as const) {
    const f = await fixture(mode);
    try {
      await f.fail("a", QUOTA, "codex");
      assert.deepEqual(f.switches, []);
      const status = await f.scheduler.status();
      assert.equal(status.fallback.supported, false);
      assert.ok(status.fallback.reason);
      assert.equal(status.retries[0].provider, "codex");
      assert.deepEqual(status.fallback.chats, []);
    } finally {
      await f.close();
    }
  }
});

test("saved version 1 schedules without fallback settings load with the defaults", async () => {
  const f = await fixture(true);
  try {
    await f.scheduler.close();
    await writeFile(f.path, JSON.stringify({ version: 1, enabled: true, records: [] }));
    await f.restart();
    const { config } = (await f.scheduler.status()).fallback;
    assert.equal(config.enabled, true);
    assert.deepEqual(
      config.priority.map((p) => [p.provider, p.model]),
      [
        ["codex", "gpt-6.3-astra"],
        ["claude", "claude-opus-5-5"],
        ["antigravity", "gemini-4-neon"],
      ],
    );
    assert.equal(config.capacityRetriesBeforeFallback, 1);
    assert.equal(config.minDwellMinutes, 20);
    await f.scheduler.setFallback({ minDwellMinutes: 5 });
    await f.restart();
    assert.equal((await f.scheduler.status()).fallback.config.minDwellMinutes, 5);
  } finally {
    await f.close();
  }
});

test("a host whose switch starts a turn carries the continuation and sends no second one", async () => {
  const f = await fixture("turn");
  try {
    await f.fail("a", QUOTA, "codex");
    assert.deepEqual(f.switches, ["a:claude"]);
    const status = await f.scheduler.status();
    assert.equal(status.fallback.supported, true);
    assert.equal(status.fallback.restores, false);
    assert.equal(status.retries[0].state, "resuming");
    assert.equal(status.retries[0].provider, "claude");
    await f.scheduler.tick();
    assert.deepEqual(f.sent, []);
    await f.scheduler.activity("a", "completed");
    assert.equal((await f.scheduler.status()).retries[0].state, "completed");
  } finally {
    await f.close();
  }
});

test("a host whose switch starts a turn never moves a finished chat back on its own", async () => {
  const f = await fixture("turn");
  try {
    await f.fail("a", QUOTA, "codex");
    await f.scheduler.activity("a", "completed");
    f.snapshots.get("a")!.settled = true;
    f.advance(24 * 60 * 60_000);
    await f.scheduler.tick();
    assert.deepEqual(f.switches, ["a:claude"]);
    assert.equal((await f.scheduler.status()).fallback.chats.length, 1);
  } finally {
    await f.close();
  }
});

test("a silent-switch host reports that it restores chats", async () => {
  const f = await fixture(true);
  try {
    assert.equal((await f.scheduler.status()).fallback.restores, true);
  } finally {
    await f.close();
  }
});

test("chooseSwitch picks upstream, fork, or reports why not", () => {
  const upstream = { switchAgentProvider() {}, setAgentModel() {} };
  const fork = { setAgentModel(_a: string, _m: string | null, switchToProvider?: string) {} };
  assert.deepEqual(chooseSwitch({ providerSwitching: true, agentProviderSwitch: true }, upstream), {
    kind: "upstream",
  });
  assert.deepEqual(chooseSwitch({ agentProviderSwitch: true }, fork), { kind: "fork" });
  const old = { setAgentModel(_a: string, _m: string | null) {} };
  for (const result of [
    chooseSwitch({ agentProviderSwitch: true }, old),
    chooseSwitch({ providerSwitching: true }, old),
    chooseSwitch({}, fork),
    chooseSwitch(undefined, upstream),
    chooseSwitch({ providerSwitching: false, agentProviderSwitch: false }, fork),
  ])
    assert.ok("unsupported" in result && result.unsupported.length > 0);
});
