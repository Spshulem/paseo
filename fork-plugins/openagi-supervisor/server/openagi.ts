import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";

export class OpenAGIHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
  }
}

export class OpenAGI {
  async resolveConfig(): Promise<{ origin: URL; token: string }> {
    const root = process.env.OPENAGI_DATA_DIR || join(homedir(), ".openagi");
    let env: Record<string, string | undefined> = {};
    try {
      env = parseEnv(await readFile(join(root, ".env"), "utf8"));
    } catch {
      // Allow OPENAGI_AUTH_TOKEN from process.env if .env is absent.
    }
    const token = process.env.OPENAGI_AUTH_TOKEN || env.OPENAGI_AUTH_TOKEN;
    if (!token) throw new Error("OpenAGI needs a local owner credential before connecting.");
    const origin = new URL(process.env.OPENAGI_URL || "http://127.0.0.1:43210");
    if (
      origin.protocol !== "https:" &&
      !(
        origin.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)
      )
    ) {
      throw new Error("Use HTTPS or a local OpenAGI address.");
    }
    return { origin, token };
  }

  async request(path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.requestWithMethod(body === undefined ? "GET" : "POST", path, body, signal);
  }

  async requestWithMethod(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { origin, token } = await this.resolveConfig();
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, body === undefined && method === "GET" ? 15000 : 300000);
    try {
      const response = await fetch(new URL(path, origin), {
        method,
        redirect: "error",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        if (payload?.error === "main-pairing-required")
          throw new OpenAGIHttpError(
            "Reconnect this computer to its OpenAGI main server. The existing supervisor chat needs main authorization.",
            response.status,
            payload.error,
          );
        if (response.status === 404)
          throw new OpenAGIHttpError(
            payload?.error || "Update OpenAGI on the fleet computer to enable this feature.",
            404,
            payload?.error,
          );
        throw new OpenAGIHttpError(
          payload?.error ||
            `OpenAGI request failed (${response.status}). Check OpenAGI and refresh.`,
          response.status,
          payload?.error,
        );
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
}

// Streams OpenAGI's /events SSE broadcast and bumps a monotonic revision on
// fleet or supervisor conversation changes so Paseo clients update live.
export class OpenAGIEventWatcher {
  private revision = 1;
  private waiters = new Set<() => void>();
  private stopped = false;
  private controller = new AbortController();

  constructor(private api: OpenAGI) {
    void this.loop();
  }

  currentRevision() {
    return this.revision;
  }

  bump() {
    this.revision += 1;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  async waitForChange(
    since: number,
    timeoutMs = 18000,
  ): Promise<{ revision: number; changed: boolean }> {
    if (this.stopped || this.revision > since) {
      return { revision: this.revision, changed: this.revision > since };
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(wake);
        resolve();
      }, timeoutMs);
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      this.waiters.add(wake);
    });
    return { revision: this.revision, changed: this.revision > since };
  }

  private async loop() {
    let backoff = 1500;
    while (!this.stopped) {
      try {
        const { origin, token } = await this.api.resolveConfig();
        const response = await fetch(new URL("/events", origin), {
          method: "GET",
          redirect: "error",
          headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
          signal: this.controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`events ${response.status}`);
        }
        backoff = 1500;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let eventName = "";
        while (!this.stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf("\n");
          while (idx !== -1) {
            const rawLine = buffer.slice(0, idx).replace(/\r$/, "");
            buffer = buffer.slice(idx + 1);
            if (rawLine.startsWith("event:")) {
              eventName = rawLine.slice(6).trim();
            } else if (rawLine === "") {
              if (eventName === "fleet" || eventName === "conversation.updated") {
                this.bump();
              }
              eventName = "";
            }
            idx = buffer.indexOf("\n");
          }
        }
      } catch {
        // Retry quietly with bounded backoff while OpenAGI restarts or isn't configured yet.
      }
      if (this.stopped) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, backoff);
        this.controller.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      backoff = Math.min(backoff * 2, 15000);
    }
  }

  close() {
    this.stopped = true;
    this.controller.abort();
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }
}
