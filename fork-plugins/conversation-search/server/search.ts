import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { recentMessages, matchConversation, exportedMessages } from "./messages";

interface Conversation {
  agentId: string;
  title: string;
  provider: string;
  archived: boolean;
  sessionId: string;
  sourceId: string;
  exportFile: string | null;
  messages: string[];
  activity: number;
}
interface CachedFile {
  mtime: number;
  size: number;
  messages: string[];
}
const WINDOW_BYTES = 4 * 1024 * 1024;
const cache = new Map<string, CachedFile>();
let conversations: Conversation[] = [];
let updated = 0;
let task: Promise<void> | null = null;
let error: string | null = null;
let disposed = false;

async function collectFiles(root: string, files: Map<string, string>): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (disposed) return;
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) await collectFiles(file, files);
    else if (entry.name.endsWith(".jsonl")) {
      const id = entry.name.match(
        /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i,
      )?.[1];
      if (id && !files.has(id)) files.set(id, file);
    }
  }
}

async function readMessages(file: string): Promise<string[]> {
  const stat = await fs.stat(file);
  const previous = cache.get(file);
  if (previous && previous.mtime === stat.mtimeMs && previous.size === stat.size)
    return previous.messages;
  const handle = await fs.open(file, "r");
  try {
    const start = Math.max(0, stat.size - WINDOW_BYTES);
    const buffer = Buffer.alloc(Math.min(stat.size, WINDOW_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start) lines.shift();
    const messages = file.endsWith(".md")
      ? exportedMessages(buffer.subarray(0, bytesRead).toString("utf8"))
      : recentMessages(lines);
    cache.set(file, { mtime: stat.mtimeMs, size: stat.size, messages });
    return messages;
  } finally {
    await handle.close();
  }
}

async function refresh(context: PluginHandlerContext): Promise<void> {
  const previous = new Map(conversations.map((item) => [item.agentId, item]));
  const next: Conversation[] = [];
  let cursor: string | undefined;
  do {
    const page = await context.paseo.agents.list({
      filter: { includeArchived: true },
      includeBackground: true,
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of page.entries) {
      next.push({
        agentId: agent.id,
        title: agent.title ?? "Untitled conversation",
        provider: agent.provider,
        archived: Boolean(agent.archivedAt),
        sessionId: agent.persistence?.sessionId ?? "",
        sourceId: agent.labels?.["migration.sourceId"] ?? agent.labels?.handoff_source ?? "",
        exportFile:
          agent.provider === "antigravity" &&
          /^[a-f0-9-]{36}$/i.test(agent.labels?.handoff_source ?? "")
            ? path.join(agent.cwd, `${agent.labels!.handoff_source}.md`)
            : null,
        messages: previous.get(agent.id)?.messages ?? [],
        activity: Date.parse(agent.updatedAt ?? agent.createdAt),
      });
    }
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor && !disposed);
  if (disposed) return;
  conversations = next;
  const files = new Map<string, string>();
  const home = os.homedir();
  await collectFiles(path.join(home, ".codex", "sessions"), files);
  await collectFiles(path.join(home, ".codex", "archived_sessions"), files);
  await collectFiles(path.join(home, ".claude", "projects"), files);
  const used = new Set<string>();
  for (const conversation of next) {
    if (disposed) return;
    const file =
      files.get(conversation.sessionId) ??
      files.get(conversation.sourceId) ??
      conversation.exportFile;
    if (!file) continue;
    used.add(file);
    try {
      conversation.messages = await readMessages(file);
      const original = files.get(conversation.sourceId);
      if (!conversation.messages.length && original && original !== file) {
        used.add(original);
        conversation.messages = await readMessages(original);
      }
    } catch {
      // Keep previously indexed messages searchable when a transcript is temporarily unreadable.
    }
  }
  for (const file of cache.keys()) if (!used.has(file)) cache.delete(file);
  updated = Date.now();
}

export function disposeSearch() {
  disposed = true;
  cache.clear();
  conversations = [];
}
export function search(query: string, includeArchived: boolean, context: PluginHandlerContext) {
  if (!task && Date.now() - updated > 60_000 && !disposed) {
    error = null;
    task = refresh(context)
      .catch((reason: unknown) => {
        error = reason instanceof Error ? reason.message : String(reason);
        updated = Date.now();
      })
      .finally(() => {
        task = null;
      });
  }
  const visible = conversations.filter((conversation) => includeArchived || !conversation.archived);
  const indexed = visible.filter((conversation) => conversation.messages.length > 0).length;
  const results = visible.flatMap((conversation) => {
    const match = matchConversation(query, conversation.title, conversation.messages);
    return match
      ? [
          {
            agentId: conversation.agentId,
            title: conversation.title,
            provider: conversation.provider,
            archived: conversation.archived,
            activity: conversation.activity,
            ...match,
          },
        ]
      : [];
  });
  results.sort((a, b) => b.score - a.score || b.activity - a.activity);
  return {
    results: results.slice(0, 80),
    total: visible.length,
    indexed,
    unavailable: visible.length - indexed,
    indexing: task !== null,
    error,
  };
}
