import { mkdir, readFile, readdir, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { OpenAGIHttpError, type OpenAGI } from "./openagi";

type State = "queued" | "sending" | "sent" | "uncertain" | "failed";
interface Job {
  id: string;
  createdAt: number;
  text: string;
  focusedCardId?: string;
  state: State;
  error: string | null;
}

// A timed-out POST may have reached main. Persist that uncertainty and never
// replay it automatically, including after a plugin reload or daemon restart.
export class Outbox {
  private jobs = new Map<string, Job>();
  private pumping = false;
  private writes: Promise<void> = Promise.resolve();
  private stopped = false;
  private controller = new AbortController();
  private ready: Promise<void>;

  constructor(
    private dir: string,
    private api: OpenAGI,
    private onUpdate?: () => void,
  ) {
    this.ready = this.restore();
  }
  private async restore() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (const file of (await readdir(this.dir))
      .filter((f) => /^[a-f0-9-]{36}\.json$/.test(f))
      .sort()) {
      const job = JSON.parse(await readFile(join(this.dir, file), "utf8")) as Job;
      if (job.state === "sending") {
        job.state = "uncertain";
        job.error =
          "Connection ended while sending. Check the supervisor chat before sending again.";
        await this.save(job);
      }
      this.jobs.set(job.id, job);
    }
    this.jobs = new Map([...this.jobs.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt));
    void this.pump();
  }
  private async save(job: Job) {
    const path = join(this.dir, job.id + ".json");
    await writeFile(path + ".tmp", JSON.stringify(job), { mode: 0o600 });
    await rename(path + ".tmp", path);
  }
  enqueue(id: string, text: string, focusedCardId?: string) {
    const task = this.writes.then(async () => {
      await this.ready;
      const prior = this.jobs.get(id);
      if (prior) {
        if (prior.text !== text) throw new Error("That message ID is already used.");
        return { id };
      }
      const job: Job = {
        id,
        createdAt: Date.now(),
        text,
        ...(focusedCardId ? { focusedCardId } : {}),
        state: "queued",
        error: null,
      };
      await this.save(job);
      this.jobs.set(id, job);
      this.onUpdate?.();
      void this.pump();
      return { id };
    });
    this.writes = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
  async status(id?: string) {
    await this.ready;
    const job = id ? this.jobs.get(id) : [...this.jobs.values()].at(-1);
    if (!job) return { id: null, state: null, error: null };
    return { id: job.id, state: job.state, error: job.error };
  }
  private async pump() {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      for (const job of this.jobs.values()) {
        if (this.stopped) break;
        if (job.state !== "queued") continue;
        job.state = "sending";
        await this.save(job);
        this.onUpdate?.();
        try {
          const payload: Record<string, unknown> = {
            text: job.text,
            thread: "supervisor",
          };
          if (job.focusedCardId) payload.focusedCardId = job.focusedCardId;
          try {
            await this.api.request("/message", payload, this.controller.signal);
          } catch (err) {
            if (
              job.focusedCardId &&
              err instanceof OpenAGIHttpError &&
              err.status === 400 &&
              err.message.includes("unsupported fields")
            ) {
              await this.api.request(
                "/message",
                { text: job.text, thread: "supervisor" },
                this.controller.signal,
              );
            } else {
              throw err;
            }
          }
          job.state = "sent";
        } catch {
          job.state = "uncertain";
          job.error =
            "Could not confirm the reply. Refresh the supervisor chat before sending again.";
        }
        await this.save(job);
        this.onUpdate?.();
      }
    } catch {
      console.error("Supervisor outbox could not persist its delivery status.");
    } finally {
      this.pumping = false;
    }
  }
  close() {
    this.stopped = true;
    this.controller.abort();
  }
}
