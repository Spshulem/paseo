import { z } from "zod";

const Content = z.union([
  z.string(),
  z.array(z.object({ type: z.string().optional(), text: z.string().optional() }).passthrough()),
]);
const Envelope = z
  .object({
    type: z.string(),
    message: z
      .object({ role: z.string().optional(), content: Content.optional() })
      .passthrough()
      .optional(),
    payload: z
      .object({
        type: z.string().optional(),
        role: z.string().optional(),
        content: Content.optional(),
        message: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export function extractMessage(line: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = Envelope.safeParse(value);
  if (!parsed.success) return null;
  const row = parsed.data;
  let content: z.infer<typeof Content> | undefined;
  if ((row.type === "user" || row.type === "assistant") && row.message)
    content = row.message.content;
  if (
    row.type === "response_item" &&
    row.payload?.type === "message" &&
    ["user", "assistant"].includes(row.payload.role ?? "")
  )
    content = row.payload.content;
  if (
    row.type === "event_msg" &&
    ["user_message", "agent_message"].includes(row.payload?.type ?? "")
  )
    content = row.payload?.message;
  const text =
    typeof content === "string"
      ? content
      : content
          ?.filter((part) => ["text", "input_text", "output_text"].includes(part.type ?? ""))
          .map((part) => part.text ?? "")
          .join("\n");
  return text?.trim() ? text.trim() : null;
}

export function recentMessages(lines: string[]): string[] {
  const messages: string[] = [];
  for (const line of lines) {
    const text = extractMessage(line);
    if (text && messages.at(-1) !== text) messages.push(text);
  }
  return messages.slice(-60).map((text) => text.slice(0, 8000));
}

export function matchConversation(query: string, title: string, messages: string[]) {
  const tokens = query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  if (!tokens.length) return null;
  const fields = [title, ...messages].map((text) => text.toLocaleLowerCase());
  const patterns = tokens.map((token) => {
    // Tokens hold only letters, digits, "_" and "-": none need escaping, and the
    // u flag rejects "\\-" outside a character class.
    const escaped = token;
    return {
      exact: new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "u"),
      prefix: new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}`, "u"),
    };
  });
  const tokenWeight = (text: string, index: number) =>
    patterns[index]!.exact.test(text) ? 2 : patterns[index]!.prefix.test(text) ? 1 : 0;
  if (!tokens.every((_, index) => fields.some((text) => tokenWeight(text, index) > 0))) return null;
  const weight = (text: string) =>
    tokens.reduce((sum, _, index) => sum + tokenWeight(text, index), 0);
  const complete = (text: string) => tokens.every((_, index) => tokenWeight(text, index) > 0);
  const messageScore = (text: string) => weight(text) * 2 + (complete(text) ? 3 : 0);
  const score = weight(fields[0]!) * 2 + Math.max(0, ...fields.slice(1).map(messageScore));
  const weightOf = (index: number) => messageScore(fields[index + 1] ?? "");
  let best = messages.length - 1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (weightOf(i) > weightOf(best)) best = i;
  }
  const source = (messages[best] ?? title)
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`{1,3}/g, "")
    .replace(/\*{1,3}/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\|?[ :|-]{3,}\|/g, " ")
    .replace(/\|/g, " · ");
  const lower = source.toLocaleLowerCase();
  const positions = patterns
    .map(({ prefix }) => lower.search(prefix))
    .filter((position) => position >= 0);
  const start = Math.max(0, Math.min(...positions, source.length) - 90);
  const snippet =
    (start ? "…" : "") +
    source.slice(start, start + 360).replace(/\s+/g, " ") +
    (source.length > start + 360 ? "…" : "");
  return { score, snippet };
}

export function exportedMessages(text: string): string[] {
  return text
    .split(/^## (?:User|Assistant)\s*$/m)
    .slice(1)
    .map((message) => message.trim())
    .filter(Boolean)
    .slice(-60)
    .map((message) => message.slice(0, 8000));
}
