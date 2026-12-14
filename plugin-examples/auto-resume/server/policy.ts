import type { RetryView } from "../shared/contracts";

export interface RetryPlan {
  reason: RetryView["reason"];
  nextAt: number;
  timing: RetryView["timing"];
}

// Inspect provider failure events only. Chat and tool output can discuss these phrases.
export function planRetry(message: string, now: number, attempts: number): RetryPlan | null {
  // CLIProxyAPI reports "every credential is cooling down for this model" as
  // `auth_unavailable: no auth available (...; last upstream error: <cause>)`. That is the
  // cause's class, not a login problem. Bare `auth_not_found` (no eligible credential at all,
  // e.g. the ultrafast-only login is exhausted until its weekly reset) stays human-only.
  const pooled = /\bauth_unavailable\b[^\n]*?\blast upstream error:\s*([^\n]+)/i.exec(message);
  const subject = pooled ? pooled[1] : message;
  if (
    /authentication|unauthorized|invalid.api.key|auth_not_found|no auth available|not logged in|login required|re-?authenticate|token.expired|insufficient_quota|billing|credit.balance|payment.required|context.window|context.length|maximum.context|permission.denied|unknown provider for model|model_not_found|unsupported model|invalid model|does not have access to model/i.test(
      subject,
    )
  )
    return null;
  let reason: RetryPlan["reason"];
  if (
    /usage.limit|quota.exceeded|weekly.limit|5.hour.limit|five.hour.limit|hit your limit|reached your limit/i.test(
      subject,
    )
  )
    reason = "quota";
  else if (
    /at capacity|overloaded|server_is_overloaded|overloaded_error|turn_rate_limit_exceeded|temporarily.unavailable|\b(?:503|529)\b/i.test(
      subject,
    )
  )
    reason = "capacity";
  else if (
    /rate.limit|too many requests|\b429\b|\bmodel_cooldown\b|\bcredentials?\b[^\n]*\bcooling down\b/i.test(
      subject,
    )
  )
    reason = "rate_limit";
  else return null;

  const reset = resetTime(message, now);
  if (reset !== null)
    return { reason, nextAt: Math.max(now + 5_000, reset + 5_000), timing: "provider" };
  const base = reason === "capacity" ? 60_000 : 15 * 60_000;
  const cap = reason === "capacity" ? 30 * 60_000 : 6 * 60 * 60_000;
  const delay = Math.min(cap, base * 2 ** Math.min(attempts, 20));
  return { reason, nextAt: now + delay, timing: "backoff" };
}

function future(value: number, now: number): number | null {
  // Reject malformed epochs and unbounded provider delays; never turn them into immediate retries.
  return Number.isFinite(value) && value > now && value <= now + 32 * 86400_000 ? value : null;
}

export function resetTime(message: string, now: number): number | null {
  const times: number[] = [];
  const add = (value: number) => {
    const valid = future(value, now);
    if (valid !== null) times.push(valid);
  };
  for (const m of message.matchAll(
    /["']?(?:resets?_at|reset_at|retry_at)["']?\s*[:=]\s*["']?(\d{10,13}|\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))/gi,
  )) {
    const raw = m[1];
    if (raw.includes("T")) add(Date.parse(raw));
    else add(Number(raw) * (raw.length <= 10 ? 1000 : 1));
  }
  for (const m of message.matchAll(
    /["']?(?:reset_seconds|resets_in_seconds|retry_after_seconds|retry[-_]after)["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/gi,
  ))
    add(now + Number(m[1]) * 1000);
  for (const m of message.matchAll(/["']?retry_after_ms["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/gi))
    add(now + Number(m[1]));
  const duration =
    /(?:try again|retry|resets?)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])\s*[, ]*\s*)+)/i.exec(
      message,
    );
  if (duration) {
    let seconds = 0;
    for (const m of duration[1].matchAll(/(\d+(?:\.\d+)?)\s*(d\w*|h\w*|m\w*|s\w*)/gi)) {
      const unit = m[2][0].toLowerCase();
      const multiplier = { d: 86400, h: 3600, m: 60, s: 1 }[unit] ?? 0;
      seconds += Number(m[1]) * multiplier;
    }
    add(now + seconds * 1000);
  }
  const httpDate = /retry-after:\s*([A-Za-z]{3},[^\n]+GMT)/i.exec(message);
  if (httpDate) add(Date.parse(httpDate[1]));
  const clock =
    /resets?\s+(?:(\w{3})\s+(0?[1-9]|[12]\d|3[01]),?\s+)?(1[0-2]|[1-9])(?::([0-5]\d))?\s*(am|pm)\s*\(([^)]+)\)/i.exec(
      message,
    );
  if (clock) {
    const at = zonedReset(clock, now);
    if (at !== null) add(at);
  }
  // When more than one bound is present, honor all of them.
  return times.length ? Math.max(...times) : null;
}

function zonedReset(match: RegExpExecArray, now: number): number | null {
  try {
    const zone = match[6];
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const parts = (time: number) => {
      const p = Object.fromEntries(formatter.formatToParts(time).map((v) => [v.type, v.value]));
      return {
        year: Number(p.year),
        month: Number(p.month),
        day: Number(p.day),
        hour: Number(p.hour),
        minute: Number(p.minute),
        second: Number(p.second),
      };
    };
    const local = parts(now);
    const monthIndex = "jan feb mar apr may jun jul aug sep oct nov dec"
      .split(" ")
      .indexOf((match[1] ?? "").toLowerCase());
    if (match[1] && monthIndex < 0) return null;
    const month = match[1] ? monthIndex + 1 : local.month;
    const day = match[2] ? Number(match[2]) : local.day;
    const hour = (Number(match[3]) % 12) + (match[5].toLowerCase() === "pm" ? 12 : 0);
    const minute = Number(match[4] ?? 0);
    let wall = Date.UTC(local.year, month - 1, day, hour, minute);
    for (let next = 0; next < 2; next++) {
      let guess = wall;
      for (let i = 0; i < 4; i++) {
        const p = parts(guess);
        guess += wall - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
      }
      const actual = parts(guess);
      if (actual.hour === hour && actual.minute === minute && guess > now) return guess;
      wall = match[1] ? Date.UTC(local.year + 1, month - 1, day, hour, minute) : wall + 86400_000;
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  return null;
}
