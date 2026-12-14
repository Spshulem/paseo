import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ImageAttachment } from "../shared/contracts";
import { deliverViaPaseo, handleFallbackStartSession } from "./legacy-compat";

type PaseoApi = PluginHandlerContext["paseo"];

const OPAQUE_ID_RE =
  /^(?:paseo chat|wks_[0-9a-f]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{6,})$/i;
const PASEO_KEY_RE = /^paseo:([^.]+)\.(.+)$/;

const PASEO_LABEL_COLORS = [
  "sky",
  "emerald",
  "violet",
  "amber",
  "orange",
  "pink",
  "indigo",
  "teal",
  "blue",
  "red",
] as const;

type PaseoLabelColor = (typeof PASEO_LABEL_COLORS)[number];

const THEME_RULES: Array<{ name: string; color: PaseoLabelColor; pattern: RegExp }> = [
  {
    name: "Audio, Video & Capture",
    color: "sky",
    pattern:
      /\b(audio|video|record(?:er|ing)?|mic(?:rophone)?|capture|call[- ]?detect|screen[- ]?capture|transcri(?:be|pt|ption)|whisper|speaker|diariz|stream[- ]?upload|bot[- ]?join)\b/i,
  },
  {
    name: "Mobile (iOS & Android)",
    color: "violet",
    pattern:
      /\b(ios|android|mobile|swift(?:ui)?|xcode|apk|react[- ]?native|capacitor|iphone|ipad|kotlin|testflight)\b/i,
  },
  {
    name: "Sales, CRM & Signals",
    color: "emerald",
    pattern:
      /\b(crm|hubspot|salesforce|attio|deal|pipeline|sales|signal|meddic|prospect|account[- ]?exec|coaching|battlecard|win[- ]?loss)\b/i,
  },
  {
    name: "Search, SEO & Citations",
    color: "amber",
    pattern:
      /\b(seo|citation|strictly|serp|ranking|keyword|backlink|crawl|index(?:ing|er)|aeo|geo|perplexity|search[- ]?visibility|schema[- ]?markup|sitemap)\b/i,
  },
  {
    name: "AI Agents & Supervisor",
    color: "indigo",
    pattern:
      /\b(agent|supervisor|bob|llm|prompt|rag|embedding|decisions|autonomous|orchestrat|subagent|fleet|model[- ]?router)\b/i,
  },
  {
    name: "Reports, Docs & Summaries",
    color: "teal",
    pattern:
      /\b(report|summary|summaries|digest|brief|prd|notetaker|template|export|slide|deck|transcript[- ]?view|recap)\b/i,
  },
  {
    name: "Integrations & Webhooks",
    color: "orange",
    pattern:
      /\b(mcp|slack|linear|jira|notion|zapier|webhook|oauth|calendar|zoom|teams|google[- ]?meet|sync|connector)\b/i,
  },
  {
    name: "Billing, Auth & Permissions",
    color: "pink",
    pattern:
      /\b(billing|stripe|subscription|seat|pricing|invoice|auth|sso|saml|rbac|permission|workspace[- ]?access|login|onboarding[- ]?gate)\b/i,
  },
  {
    name: "Release, Packaging & QA",
    color: "amber",
    pattern:
      /\b(release|notariz|dmg|installer|auto[- ]?update|sparkle|electron[- ]?builder|changelog|version[- ]?bump|e2e|playwright|qa|smoke[- ]?test)\b/i,
  },
  {
    name: "Infrastructure & CI",
    color: "blue",
    pattern:
      /\b(infra|ci|cd|github[- ]?actions|workflow|docker|k8s|terraform|redis|postgres|prisma|migration|queue|worker|latency|cache|buildbot|deploy)\b/i,
  },
  {
    name: "UI, UX & Frontend",
    color: "violet",
    pattern:
      /\b(ui|ux|sidebar|modal|drawer|layout|theme|dark[- ]?mode|table|filter|navigation|component|css|tailwind|chart|dashboard)\b/i,
  },
];

const IGNORED_PASEO_LABELS = new Set([
  "history",
  "imported",
  "imported history",
  "default",
  "misc",
]);

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "work",
  "working",
  "make",
  "please",
  "can",
  "you",
  "hey",
  "let",
  "lets",
  "go",
  "get",
  "check",
  "see",
  "what",
  "whats",
  "left",
  "need",
  "needs",
  "want",
  "wanna",
  "thing",
  "stuff",
  "chat",
  "session",
  "agent",
  "project",
  "workspace",
  "update",
  "fix",
  "add",
  "build",
  "create",
  "start",
  "new",
  "existing",
  "current",
  "currently",
]);

function cleanName(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || OPAQUE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function clamp(raw: string, max: number): string {
  const text = raw.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function slugify(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "general"
  );
}

function deterministicColor(name: string): PaseoLabelColor {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  }
  return PASEO_LABEL_COLORS[Math.abs(hash) % PASEO_LABEL_COLORS.length]!;
}

function displayProjectLabel(projectName: string): string {
  const clean = projectName.trim();
  if (!clean) return "Workspace";
  if (clean.toLowerCase() === "buildbetter" || clean.toLowerCase() === "bbapp") {
    return "BuildBetter";
  }
  return clean;
}

function sameProjectGroup(prefix: string, projectName: string): boolean {
  const g = prefix.toLowerCase().replace(/[^a-z0-9]/g, "");
  const p = projectName.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!g || !p) return false;
  if (g === p) return true;
  return (g === "buildbetter" || g === "bbapp") && (p === "buildbetter" || p === "bbapp");
}

function inferTheme(
  session: {
    title: string;
    workspace?: string | null;
    cwd?: string | null;
    paseoLabels?: string[];
    prRefs?: string[];
  },
  projectName: string,
): { name: string; color: PaseoLabelColor; source: string } {
  for (const raw of session.paseoLabels ?? []) {
    const trimmed = raw.trim();
    if (!trimmed || IGNORED_PASEO_LABELS.has(trimmed.toLowerCase())) continue;
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx > 0) {
      const prefix = trimmed.slice(0, slashIdx).trim();
      const suffix = trimmed.slice(slashIdx + 1).trim();
      if (suffix && !IGNORED_PASEO_LABELS.has(suffix.toLowerCase())) {
        const themeName = sameProjectGroup(prefix, projectName) ? suffix : `${prefix} · ${suffix}`;
        return {
          name: themeName,
          color: deterministicColor(themeName),
          source: "paseo-label",
        };
      }
    }
    return {
      name: trimmed,
      color: deterministicColor(trimmed),
      source: "paseo-label",
    };
  }

  const primary = [session.title, session.workspace].filter(Boolean).join(" ");
  const secondary = [session.cwd, ...(session.prRefs ?? [])].filter(Boolean).join(" ");
  let bestRule: (typeof THEME_RULES)[number] | null = null;
  let bestScore = 0;

  for (const rule of THEME_RULES) {
    const pHits = primary.match(new RegExp(rule.pattern.source, "gi"));
    const sHits = secondary.match(new RegExp(rule.pattern.source, "gi"));
    const score = (pHits ? pHits.length * 3 : 0) + (sHits ? sHits.length : 0);
    if (score > bestScore) {
      bestScore = score;
      bestRule = rule;
    }
  }

  if (bestRule && bestScore > 0) {
    return { name: bestRule.name, color: bestRule.color, source: "auto" };
  }
  return { name: "General & Standalone", color: "sky", source: "auto" };
}

function parseProjectRepo(projectKey: string | null | undefined): string | null {
  const m = /^remote:github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(
    String(projectKey ?? "").trim(),
  );
  return m ? m[1]! : null;
}

function normalizeKnownProjectAlias(name: string): string {
  const lower = name.trim().toLowerCase().replace(/\s+/g, "-");
  if (lower === "bbapp" || lower === "buildbetter") return "buildbetter";
  if (lower === "bb-recorder" || lower === "bbrecorder") return "bb-recorder";
  if (lower === "openagi") return "openAGI";
  if (lower === "ai-seo" || lower === "aiseo") return "AI-SEO";
  return name.trim();
}

function projectFromPaseoLabels(labels?: string[]): string | null {
  for (const raw of labels ?? []) {
    const slash = raw.indexOf("/");
    if (slash <= 0) continue;
    const prefix = raw.slice(0, slash).trim();
    const low = prefix.toLowerCase();
    if (low === "buildbetter" || low === "bbapp") return "buildbetter";
    if (low === "bb recorder" || low === "bb-recorder") return "bb-recorder";
    if (low === "openagi") return "openAGI";
    if (low === "ai-seo" || low === "ai seo") return "AI-SEO";
  }
  return null;
}

function deriveProjectInfo(opts: {
  cwd?: string | null;
  workspace?: string | null;
  projectName?: string | null;
  repo?: string | null;
  labels?: string[];
}) {
  const rawCwd = opts.cwd?.trim().replace(/\/+$/, "") || null;
  const ws = cleanName(opts.workspace);
  const explicitProj =
    opts.projectName && !/imported history/i.test(opts.projectName)
      ? cleanName(opts.projectName)
      : null;
  const migrated = Boolean(rawCwd && rawCwd.includes("/paseo/migrated/"));

  let project: string | null = null;
  let worktree: string | null = null;

  if (rawCwd) {
    const wtMatch = /\/(?:\.paseo|paseo)\/worktrees\/([^/]+)\/([^/]+)/.exec(rawCwd);
    const condDotMatch = /\/([^/]+)\/\.conductor\/([^/]+)/.exec(rawCwd);
    const condWsMatch = /\/conductor\/workspaces\/([^/]+)\/([^/]+)/.exec(rawCwd);
    const condRepoMatch = /\/conductor\/repos\/([^/]+)/.exec(rawCwd);
    const codexWtMatch = /\/codex-worktrees\/[0-9a-f]+\/([^/]+)/i.exec(rawCwd);
    const devMatch =
      /(?:\/Users\/[^/]+|\/home\/[^/]+)\/(?:Dev|Developer|Code|Projects|Repos)\/([^/]+)/i.exec(
        rawCwd,
      );
    if (wtMatch) {
      project = wtMatch[1]!;
      worktree = wtMatch[2]!;
    } else if (condWsMatch) {
      project = condWsMatch[1]!;
      worktree = condWsMatch[2]!;
    } else if (condDotMatch) {
      project = condDotMatch[1]!;
      worktree = condDotMatch[2]!;
    } else if (condRepoMatch) {
      project = condRepoMatch[1]!;
    } else if (codexWtMatch) {
      project = codexWtMatch[1]!;
    } else if (devMatch) {
      project = devMatch[1]!;
    } else if (!/\/imported history(?:\/|$)/i.test(rawCwd)) {
      const base = basename(rawCwd);
      if (
        base &&
        base !== "." &&
        base !== "/" &&
        !OPAQUE_ID_RE.test(base) &&
        !/^\d{3,6}$/.test(base)
      ) {
        project = base;
      }
    }
  }

  if (!project && explicitProj && !/^\d{3,6}$/.test(explicitProj)) {
    project = explicitProj;
  }

  const labelProj = projectFromPaseoLabels(opts.labels);
  if (!project && labelProj) {
    project = labelProj;
  }

  const repoShort = opts.repo ? (opts.repo.split("/")[1] ?? null) : null;
  if (repoShort && (!project || project.toLowerCase() !== repoShort.toLowerCase())) {
    project = repoShort;
  }
  if (!project && ws) project = ws;

  const normalized = normalizeKnownProjectAlias(project || ws || "unknown");
  return {
    key: normalized.toLowerCase(),
    name: normalized,
    worktree: worktree || (ws && ws.toLowerCase() !== normalized.toLowerCase() ? ws : null),
    repo: opts.repo ?? null,
    cwd: rawCwd,
    migrated,
  };
}

function scoreTarget(
  cwd: string | null,
  migrated: boolean,
  worktree: string | null,
  state: string,
) {
  if (!cwd) return -1000;
  let score = 0;
  if (!migrated) score += 40;
  if (!worktree && !cwd.includes("/.conductor/") && !cwd.includes("/worktrees/")) score += 20;
  if (state === "running") score += 10;
  else if (state === "idle") score += 6;
  return score;
}

async function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface CachedProjectsEntry {
  at: number;
  map: Map<
    string,
    {
      projectId: string;
      repo: string | null;
      displayName: string | null;
      rootPath: string | null;
    }
  >;
}

const projectsCache = new Map<string, CachedProjectsEntry>();
const PROJECTS_CACHE_TTL_MS = 10 * 60_000;

async function loadHostProjects(api: PaseoApi, serverId: string) {
  const cached = projectsCache.get(serverId);
  if (cached && Date.now() - cached.at < PROJECTS_CACHE_TTL_MS) {
    return cached.map;
  }
  const fetchPromise = (async () => {
    const res = await api.projects.list();
    const map: CachedProjectsEntry["map"] = new Map();
    for (const prj of res.projects ?? []) {
      if (!prj.projectId) continue;
      if (prj.projectKind === "non_git" && /imported history/i.test(prj.projectDisplayName ?? "")) {
        continue;
      }
      map.set(prj.projectId, {
        projectId: prj.projectId,
        repo: parseProjectRepo(prj.projectKey),
        displayName: cleanName(prj.projectCustomName || prj.projectDisplayName),
        rootPath: prj.projectRootPath?.trim() || null,
      });
    }
    projectsCache.set(serverId, { at: Date.now(), map });
    return map;
  })();

  try {
    return await raceTimeout(fetchPromise, 5_000);
  } catch {
    fetchPromise.catch(() => {});
    return cached?.map ?? new Map();
  }
}

export function redactSecrets(raw: string): string {
  return raw
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_OPENAI_KEY]")
    .replace(
      /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      "[REDACTED_GITHUB_TOKEN]",
    )
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g, "[REDACTED_SLACK_TOKEN]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, "Bearer [REDACTED_TOKEN]")
    .replace(
      /([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*\s*=\s*["']?)([^"'\s#]{8,})/gi,
      "$1[REDACTED]",
    );
}

export async function resolveLocalOpenAiKey(): Promise<string | null> {
  const fromEnv = process.env.OPENAI_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const dataDir = process.env.OPENAGI_DATA_DIR?.trim();
  const candidates = [
    join(homedir(), ".openagi", ".env"),
    ...(dataDir ? [join(dataDir, ".env")] : []),
  ];
  for (const file of candidates) {
    try {
      const content = await readFile(file, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const m = /^\s*OPENAI_API_KEY\s*=\s*["']?([^"'\s#]+)["']?/.exec(line);
        if (m?.[1]) return m[1].trim();
      }
    } catch {
      // Ignore missing .env file.
    }
  }
  return null;
}

async function scoreSessionsWithDecisions(opts: {
  goal: string;
  project: string;
  candidates: Array<{
    key: string;
    title: string;
    theme: string;
    state: string;
    recentContext: string;
  }>;
}): Promise<Map<string, number> | null> {
  const apiKey = await resolveLocalOpenAiKey();
  if (!apiKey || opts.candidates.length === 0) return null;

  const capped = opts.candidates.slice(0, 8);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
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
          project: opts.project,
          owner_directive: clamp(redactSecrets(opts.goal), 800),
          sessions: capped.map((c, idx) => ({
            idx,
            title: clamp(redactSecrets(c.title), 120),
            theme: c.theme,
            state: c.state,
            recent_context: clamp(redactSecrets(c.recentContext), 900),
          })),
        }),
        questions: capped.map((_, idx) => ({
          type: "predicate",
          name: `s${idx}_match`,
          instructions:
            `Does existing coding session \`sessions[${idx}]\` already own or actively work on the exact feature, bug, or workstream ` +
            `described in \`owner_directive\` for project \`project\`, so the supervisor should route \`owner_directive\` into \`sessions[${idx}]\` ` +
            `instead of starting a brand-new coding session?`,
        })),
      }),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => null)) as {
      answers?: Array<{ name?: string; probability?: number }>;
    } | null;
    if (!res.ok || !Array.isArray(json?.answers)) return null;
    const out = new Map<string, number>();
    capped.forEach((c, idx) => {
      const hit = json.answers?.find((a) => a.name === `s${idx}_match`);
      if (typeof hit?.probability === "number" && Number.isFinite(hit.probability)) {
        out.set(c.key, Math.max(0, Math.min(1, hit.probability)));
      }
    });
    return out;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const HIERARCHY_CACHE_TTL_MS = 15_000;
let cachedFullHierarchy: {
  at: number;
  value: Awaited<ReturnType<typeof handleDirectHierarchy>>;
} | null = null;
let inflightFullHierarchy: Promise<Awaited<ReturnType<typeof handleDirectHierarchy>>> | null = null;

export function invalidateDirectHierarchyCache() {
  cachedFullHierarchy = null;
}

export async function getCachedDirectHierarchy(
  paseo: PaseoApi,
  opts: {
    project?: string;
    openCards?: Array<{ id: string; threadKey?: string | null; prRef?: string | null }>;
  } = {},
) {
  if (!opts.project && (!opts.openCards || opts.openCards.length === 0)) {
    if (cachedFullHierarchy && Date.now() - cachedFullHierarchy.at < HIERARCHY_CACHE_TTL_MS) {
      return cachedFullHierarchy.value;
    }
    if (inflightFullHierarchy) return await inflightFullHierarchy;
    inflightFullHierarchy = handleDirectHierarchy(paseo, {})
      .then((res) => {
        cachedFullHierarchy = { at: Date.now(), value: res };
        return res;
      })
      .finally(() => {
        inflightFullHierarchy = null;
      });
    return await inflightFullHierarchy;
  }
  return await handleDirectHierarchy(paseo, opts);
}

export async function handleDirectHierarchy(
  paseo: PaseoApi,
  opts: {
    project?: string;
    openCards?: Array<{ id: string; threadKey?: string | null; prRef?: string | null }>;
  } = {},
) {
  const directory = await paseo.hosts.list();
  const hostEntries: Array<{ serverId: string; label: string }> = [
    {
      serverId: directory.self.serverId,
      label: directory.self.label || "local",
    },
    ...directory.hosts
      .filter(
        (h): h is typeof h & { serverId: string } =>
          Boolean(h.serverId) &&
          h.enabled &&
          h.status === "online" &&
          h.serverId !== directory.self.serverId,
      )
      .map((h) => ({ serverId: h.serverId, label: h.label || h.serverId })),
  ];

  interface RawSessionItem {
    key: string;
    title: string;
    workspace: string | null;
    projectName: string | null;
    workspaceId: string | null;
    paseoLabels: string[];
    cwd: string | null;
    repo: string | null;
    serverId: string;
    host: string;
    provider: string | null;
    state: string;
    blockedOnPermission: boolean;
    prRefs: string[];
    lastActivityAt: string | null;
    snippet: string | null;
    openChat: {
      app: string;
      url: null;
      label: string;
      serverId: string;
      agentId: string;
      note: null;
    };
  }

  interface EmptyWsItem {
    serverId: string;
    hostLabel: string;
    cwd: string;
    workspace: string | null;
    projectName: string | null;
    repo: string | null;
    labels: string[];
  }

  const perHost = await Promise.all(
    hostEntries.map(async (host) => {
      const sessions: RawSessionItem[] = [];
      const emptyWorkspaces: EmptyWsItem[] = [];
      let api: PaseoApi;
      try {
        api =
          host.serverId === directory.self.serverId
            ? paseo
            : await paseo.hosts.client(host.serverId);
      } catch {
        return { sessions, emptyWorkspaces };
      }

      const [projectsById, workspacesById] = await Promise.all([
        loadHostProjects(api, host.serverId),
        (async () => {
          const map = new Map<
            string,
            {
              id: string;
              projectId: string | null;
              projectName: string | null;
              projectRootPath: string | null;
              name: string | null;
              directory: string | null;
              archivingAt: string | null;
              labels: string[];
            }
          >();
          try {
            const wsRes = await raceTimeout(api.workspaces.list({ page: { limit: 200 } }), 8_000);
            for (const ws of wsRes.entries ?? []) {
              if (!ws.id) continue;
              if (
                ws.projectKind === "non_git" &&
                /imported history/i.test(ws.projectDisplayName ?? "")
              ) {
                continue;
              }
              map.set(ws.id, {
                id: ws.id,
                projectId: ws.projectId ?? null,
                projectName: cleanName(ws.projectCustomName || ws.projectDisplayName),
                projectRootPath: ws.projectRootPath?.trim() || null,
                name: cleanName(ws.title || ws.name),
                directory: ws.workspaceDirectory?.trim() || ws.projectRootPath?.trim() || null,
                archivingAt: ws.archivingAt ?? null,
                labels: Array.isArray(ws.labels)
                  ? ws.labels.filter((l) => typeof l === "string" && l.trim()).map((l) => l.trim())
                  : [],
              });
            }
          } catch {
            // Optional across daemon versions.
          }
          return map;
        })(),
      ]);

      for (const ws of workspacesById.values()) {
        if (ws.archivingAt) continue;
        if (/imported history/i.test(ws.projectName ?? "") && !projectFromPaseoLabels(ws.labels)) {
          continue;
        }
        const prj = ws.projectId ? projectsById.get(ws.projectId) : undefined;
        const cwd = ws.projectRootPath ?? prj?.rootPath ?? ws.directory;
        if (!cwd) continue;
        emptyWorkspaces.push({
          serverId: host.serverId,
          hostLabel: host.label,
          cwd,
          workspace: ws.name,
          projectName: prj?.displayName ?? ws.projectName ?? null,
          repo: prj?.repo ?? null,
          labels: ws.labels,
        });
      }

      for (const prj of projectsById.values()) {
        if (!prj.rootPath) continue;
        emptyWorkspaces.push({
          serverId: host.serverId,
          hostLabel: host.label,
          cwd: prj.rootPath,
          workspace: prj.displayName,
          projectName: prj.displayName,
          repo: prj.repo,
          labels: [],
        });
      }

      try {
        const list = await raceTimeout(
          api.agents.list({
            filter: { includeArchived: false, includeBackground: true },
            sort: [{ key: "updated_at", direction: "desc" }],
            page: { limit: 200 },
          }),
          10_000,
        );
        for (const { agent } of list.entries ?? []) {
          if (!agent?.id || agent.archivedAt) continue;
          const wsMeta = agent.workspaceId ? workspacesById.get(agent.workspaceId) : undefined;
          const prjMeta = wsMeta?.projectId ? projectsById.get(wsMeta.projectId) : undefined;
          const state =
            agent.status === "closed"
              ? "sleeping"
              : agent.status === "running" || agent.status === "initializing"
                ? "running"
                : agent.status === "error"
                  ? "error"
                  : "idle";
          const fallbackName =
            prjMeta?.displayName ?? wsMeta?.projectName ?? wsMeta?.name ?? "Paseo chat";
          const cleanTitle = cleanName(agent.title) || fallbackName;
          sessions.push({
            key: `paseo:${host.serverId}.${agent.id}`,
            title: clamp(cleanTitle, 120),
            workspace: wsMeta?.name ?? null,
            projectName: prjMeta?.displayName ?? wsMeta?.projectName ?? null,
            workspaceId: agent.workspaceId ?? null,
            paseoLabels: wsMeta?.labels ?? [],
            cwd: agent.cwd ?? wsMeta?.directory ?? null,
            repo: prjMeta?.repo ?? null,
            serverId: host.serverId,
            host: host.label,
            provider: agent.provider ?? null,
            state,
            blockedOnPermission: Boolean(
              Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0,
            ),
            prRefs: [],
            lastActivityAt: agent.updatedAt ?? null,
            snippet: null,
            openChat: {
              app: "paseo",
              url: null,
              label: `${clamp(cleanTitle, 80)} (Paseo)`,
              serverId: host.serverId,
              agentId: agent.id,
              note: null,
            },
          });
        }
      } catch {
        // Ignore single host timeout.
      }
      return { sessions, emptyWorkspaces };
    }),
  );

  const allSessions = perHost.flatMap((h) => h.sessions);
  const allEmpty = perHost.flatMap((h) => h.emptyWorkspaces);

  const cardsByThread = new Map<string, number>();
  for (const c of opts.openCards ?? []) {
    if (c.threadKey) {
      cardsByThread.set(c.threadKey, (cardsByThread.get(c.threadKey) ?? 0) + 1);
    }
  }

  interface ProjectAcc {
    id: string;
    name: string;
    repo: string | null;
    counts: { running: number; idle: number; sleeping: number; archived: number; total: number };
    hostsMap: Map<
      string,
      {
        serverId: string;
        label: string;
        count: number;
        activeCount: number;
        preferredCwd: string | null;
        bestScore: number;
      }
    >;
    candidates: Array<{ serverId: string; hostLabel: string; cwd: string; score: number }>;
    activeByCwd: Map<string, number>;
    sessions: RawSessionItem[];
  }

  const groups = new Map<string, ProjectAcc>();
  const ensureGroup = (info: ReturnType<typeof deriveProjectInfo>): ProjectAcc => {
    let g = groups.get(info.key);
    if (!g) {
      g = {
        id: info.key,
        name: info.name,
        repo: info.repo,
        counts: { running: 0, idle: 0, sleeping: 0, archived: 0, total: 0 },
        hostsMap: new Map(),
        candidates: [],
        activeByCwd: new Map(),
        sessions: [],
      };
      groups.set(info.key, g);
    } else if (!g.repo && info.repo) {
      g.repo = info.repo;
    }
    return g;
  };

  for (const ew of allEmpty) {
    const info = deriveProjectInfo({
      cwd: ew.cwd,
      workspace: ew.workspace,
      projectName: ew.projectName,
      repo: ew.repo,
      labels: ew.labels,
    });
    if (info.key === "unknown") continue;
    const g = ensureGroup(info);
    const sc = scoreTarget(ew.cwd, info.migrated, info.worktree, "idle");
    g.candidates.push({ serverId: ew.serverId, hostLabel: ew.hostLabel, cwd: ew.cwd, score: sc });
    const hb = g.hostsMap.get(ew.serverId) ?? {
      serverId: ew.serverId,
      label: ew.hostLabel,
      count: 0,
      activeCount: 0,
      preferredCwd: ew.cwd,
      bestScore: sc,
    };
    if (sc > hb.bestScore) {
      hb.bestScore = sc;
      hb.preferredCwd = ew.cwd;
    }
    g.hostsMap.set(ew.serverId, hb);
  }

  for (const s of allSessions) {
    const info = deriveProjectInfo({
      cwd: s.cwd,
      workspace: s.workspace,
      projectName: s.projectName,
      repo: s.repo,
      labels: s.paseoLabels,
    });
    const g = ensureGroup(info);
    g.counts.total += 1;
    if (s.state === "running") g.counts.running += 1;
    else if (s.state === "sleeping") g.counts.sleeping += 1;
    else g.counts.idle += 1;

    if (s.cwd) {
      const sc = scoreTarget(s.cwd, info.migrated, info.worktree, s.state);
      g.candidates.push({ serverId: s.serverId, hostLabel: s.host, cwd: s.cwd, score: sc });
      const hb = g.hostsMap.get(s.serverId) ?? {
        serverId: s.serverId,
        label: s.host,
        count: 0,
        activeCount: 0,
        preferredCwd: s.cwd,
        bestScore: sc,
      };
      hb.count += 1;
      if (s.state === "running" || s.state === "idle") hb.activeCount += 1;
      if (sc > hb.bestScore) {
        hb.bestScore = sc;
        hb.preferredCwd = s.cwd;
      }
      g.hostsMap.set(s.serverId, hb);

      if (s.state === "running") {
        const ck = `${s.serverId}:${s.cwd}`;
        g.activeByCwd.set(ck, (g.activeByCwd.get(ck) ?? 0) + 1);
      }
    }
    g.sessions.push({
      ...s,
      workspace: info.worktree ?? s.workspace,
    });
  }

  const filterNeedle = opts.project?.trim().toLowerCase() || "";
  let totalThemes = 0;
  let totalRunning = 0;
  let totalOverlaps = 0;

  const projects = [];
  for (const g of groups.values()) {
    if (
      filterNeedle &&
      !g.name.toLowerCase().includes(filterNeedle) &&
      !String(g.repo ?? "")
        .toLowerCase()
        .includes(filterNeedle)
    ) {
      continue;
    }

    g.sessions.sort((a, b) => {
      const rank = (st: string) =>
        st === "running" ? 0 : st === "error" ? 1 : st === "idle" ? 2 : 3;
      return (
        rank(a.state) - rank(b.state) ||
        String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? ""))
      );
    });

    g.candidates.sort((a, b) => b.score - a.score);
    const best = g.candidates[0] ?? null;

    const overlaps: Array<{ kind: string; target: string; detail: string }> = [];
    for (const [ck, count] of g.activeByCwd) {
      if (count >= 2) {
        const dirPart = ck.slice(ck.indexOf(":") + 1);
        overlaps.push({
          kind: "concurrent_cwd",
          target: dirPart,
          detail: `${count} running chats are editing ${basename(dirPart)} simultaneously`,
        });
      }
    }

    totalRunning += g.counts.running;
    totalOverlaps += overlaps.length;

    const themeMap = new Map<
      string,
      {
        id: string;
        name: string;
        color: string;
        labelPath: string;
        source: string;
        counts: { running: number; idle: number; sleeping: number; total: number };
        needsYouCount: number;
        prRefs: string[];
        sessions: Array<
          RawSessionItem & {
            theme: string;
            themeSource: string;
            needsYouCount: number;
          }
        >;
      }
    >();

    let projectNeedsYou = 0;
    for (const s of g.sessions.slice(0, 120)) {
      const inf = inferTheme(s, g.name);
      const tid = slugify(inf.name);
      let tb = themeMap.get(tid);
      if (!tb) {
        tb = {
          id: tid,
          name: inf.name,
          color: inf.color,
          labelPath: `${displayProjectLabel(g.name)}/${inf.name}`,
          source: inf.source,
          counts: { running: 0, idle: 0, sleeping: 0, total: 0 },
          needsYouCount: 0,
          prRefs: [],
          sessions: [],
        };
        themeMap.set(tid, tb);
      } else if (inf.source === "paseo-label") {
        tb.source = "paseo-label";
      }

      tb.counts.total += 1;
      if (s.state === "running") tb.counts.running += 1;
      else if (s.state === "sleeping") tb.counts.sleeping += 1;
      else tb.counts.idle += 1;

      const cardCount = cardsByThread.get(s.key) ?? 0;
      tb.needsYouCount += cardCount;
      projectNeedsYou += cardCount;
      tb.sessions.push({
        ...s,
        theme: inf.name,
        themeSource: inf.source,
        needsYouCount: cardCount,
      });
    }

    const themes = [...themeMap.values()].sort(
      (a, b) =>
        b.counts.running - a.counts.running ||
        b.needsYouCount - a.needsYouCount ||
        (a.name === "General & Standalone" ? 1 : 0) - (b.name === "General & Standalone" ? 1 : 0) ||
        b.counts.total - a.counts.total,
    );
    totalThemes += themes.length;

    projects.push({
      id: g.id,
      name: g.name,
      supervisorTitle: `${g.name} Supervisor`,
      repo: g.repo,
      counts: g.counts,
      needsYouCount: projectNeedsYou,
      defaultTarget: best
        ? { serverId: best.serverId, hostLabel: best.hostLabel, cwd: best.cwd }
        : null,
      hosts: [...g.hostsMap.values()].map((h) => ({
        serverId: h.serverId,
        label: h.label,
        count: h.count,
        preferredCwd: h.preferredCwd,
      })),
      overlaps,
      referencedPrs: [],
      themes,
    });
  }

  projects.sort(
    (a, b) =>
      b.counts.running - a.counts.running ||
      b.needsYouCount - a.needsYouCount ||
      b.counts.idle - a.counts.idle ||
      b.counts.total - a.counts.total ||
      a.name.localeCompare(b.name),
  );

  const openCount = opts.openCards?.length ?? 0;
  return {
    totalProjects: projects.length,
    totalThemes,
    totalSessions: allSessions.length,
    generalSupervisor: {
      title: "General Supervisor",
      runningCount: totalRunning,
      needsYouCount: openCount,
      overlapCount: totalOverlaps,
      headline:
        openCount > 0
          ? `${openCount} decision${openCount === 1 ? "" : "s"} waiting · ${totalRunning} active across ${projects.length} project${projects.length === 1 ? "" : "s"}`
          : `${totalRunning} active coding session${totalRunning === 1 ? "" : "s"} across ${projects.length} project${projects.length === 1 ? "" : "s"}`,
    },
    projects: projects.slice(0, 45),
  };
}

export async function handleDirectChatHistory(
  paseo: PaseoApi,
  key: string,
  limit = 20,
  opts?: { api?: PaseoApi },
) {
  const match = PASEO_KEY_RE.exec(key.trim());
  if (!match) {
    throw new Error("Inline chat history requires a Paseo session key.");
  }
  const [, serverId, agentId] = match;
  let api = opts?.api;
  if (!api) {
    const directory = await paseo.hosts.list();
    api = directory.self.serverId === serverId ? paseo : await paseo.hosts.client(serverId!);
  }
  const ref = api.agents.ref(agentId!);
  const maxMessages = Math.min(50, Math.max(1, limit));
  const history = await raceTimeout(
    ref.timeline.refetch({
      direction: "tail",
      limit: Math.min(140, Math.max(40, maxMessages * 4)),
    }),
    12_000,
  );
  const agent = history.agent ?? ref.current();
  const messages = (history.entries ?? [])
    .filter((e) => ["user_message", "assistant_message", "error"].includes(e.item?.type ?? ""))
    .slice(-maxMessages)
    .map((e) => {
      if (e.item.type === "error") {
        return {
          role: "error",
          text: redactSecrets(String(e.item.message ?? "")).slice(0, 1500),
          at: e.timestamp ?? null,
        };
      }
      const rawText =
        e.item.type === "user_message" || e.item.type === "assistant_message"
          ? String(e.item.text ?? "")
          : "";
      const isSup = e.item.type === "user_message" && rawText.startsWith("[OpenAGI supervisor]");
      return {
        role: isSup ? "supervisor" : e.item.type === "user_message" ? "user" : "assistant",
        text: redactSecrets(rawText).slice(-3000),
        at: e.timestamp ?? null,
      };
    });

  const cleanTitle = cleanName(agent?.title) || `Paseo session · ${agentId!.slice(0, 8)}`;
  return {
    key: key.trim(),
    title: cleanTitle,
    workspace: cleanName(agent?.workspaceId) ?? null,
    repo: null,
    cwd: agent?.cwd ?? null,
    status: agent?.archivedAt ? "archived" : (agent?.status ?? "idle"),
    prRefs: [],
    messages,
    openChat: {
      app: "paseo",
      url: null,
      label: `${cleanTitle} (Paseo)`,
      serverId: serverId!,
      agentId: agentId!,
      note: null,
    },
  };
}

function extractKeywords(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9_#-]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 3 && !STOPWORDS.has(t)),
    ),
  ];
}

function lexicalScore(goalTerms: string[], hayRaw: string, state: string): number {
  if (!goalTerms.length || !hayRaw) return 0;
  const hay = hayRaw.toLowerCase();
  let matched = 0;
  let rareBonus = 0;
  for (const term of goalTerms) {
    if (hay.includes(term)) {
      matched += 1;
      if (term.length >= 6) rareBonus += 0.08;
    }
  }
  if (matched === 0) return 0;
  let bigramBonus = 0;
  for (let i = 0; i < goalTerms.length - 1; i += 1) {
    if (hay.includes(`${goalTerms[i]} ${goalTerms[i + 1]}`)) bigramBonus += 0.18;
  }
  const coverage = matched / Math.min(goalTerms.length, 5);
  const stateBonus = state === "running" ? 0.06 : state === "idle" ? 0.03 : 0;
  return Math.min(1, coverage * 0.65 + rareBonus + bigramBonus + stateBonus);
}

function clampGoalTitle(goal: string, projectName: string): string {
  const stripped = goal
    .replace(
      /^(?:hey\s*,?\s*)?(?:please\s+)?(?:go\s+)?(?:work\s+on|build|fix|implement|add|update|investigate|check\s+on)\s+(?:this\s+|the\s+)?/i,
      "",
    )
    .trim();
  return clamp(stripped || goal || `${projectName} task`, 72);
}

function normalizeDir(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  return trimmed || null;
}

export async function handleDirectDispatchGoal(
  paseo: PaseoApi,
  input: {
    project?: string;
    theme?: string;
    goal: string;
    mode?: "preview" | "auto" | "force_new";
    targetKey?: string;
    serverId?: string;
    cwd?: string;
    images?: ImageAttachment[];
  },
) {
  const cleanGoal = input.goal.trim();
  const mode = input.mode ?? "auto";

  if (input.targetKey && mode !== "preview" && mode !== "force_new") {
    const directive = `${cleanGoal}\n\n(Routed by ${input.project || "Project"} Supervisor — continue in this session, verify changes, and report concise status when ready.)`;
    const sent = await deliverViaPaseo(paseo, input.targetKey, directive, input.images);
    if (sent.recoveredKey) invalidateDirectHierarchyCache();
    return {
      ok: sent.ok,
      status: sent.ok ? "routed_existing" : "blocked",
      message: sent.message,
      matchedSession: {
        key: sent.recoveredKey || input.targetKey,
        title: sent.sessionTitle || input.targetKey,
        state: "running",
        ...(sent.serverId && sent.agentId
          ? {
              serverId: sent.serverId,
              openChat: {
                app: "paseo",
                url: null,
                label: `Open ${sent.sessionTitle || "session"}`,
                serverId: sent.serverId,
                agentId: sent.agentId,
                note: null,
              },
            }
          : {}),
      },
    };
  }

  const explicitProject = input.project?.trim() || "";
  let hier = await getCachedDirectHierarchy(
    paseo,
    explicitProject ? { project: explicitProject } : {},
  );
  let targetProject: (typeof hier.projects)[number] | null = null;

  if (explicitProject) {
    const q = explicitProject.toLowerCase();
    targetProject =
      hier.projects.find((p) => p.id === q || p.name.toLowerCase() === q) ??
      hier.projects[0] ??
      null;
    if (!targetProject) {
      hier = await handleDirectHierarchy(paseo, {});
      targetProject =
        hier.projects.find(
          (p) => p.id === q || p.name.toLowerCase().includes(q) || q.includes(p.name.toLowerCase()),
        ) ?? null;
    }
  } else if (hier.projects.length === 1) {
    targetProject = hier.projects[0]!;
  } else {
    const goalLow = cleanGoal.toLowerCase();
    const mentioned = hier.projects.filter((p) => {
      const id = p.id.toLowerCase();
      const name = p.name.toLowerCase();
      const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return (
        (id.length >= 3 && new RegExp(`\\b${esc(id)}\\b`, "i").test(goalLow)) ||
        (name.length >= 3 && new RegExp(`\\b${esc(name)}\\b`, "i").test(goalLow))
      );
    });
    if (mentioned.length === 1) {
      targetProject = mentioned[0]!;
    }
  }

  if (!targetProject) {
    return {
      ok: false,
      status: "blocked",
      message: explicitProject
        ? `Could not find project "${explicitProject}".`
        : "Select a project first.",
    };
  }

  // Build validated (serverId, cwd) ownership set for targetProject.
  const ownedTargets: Array<{ serverId: string; hostLabel: string; cwd: string }> = [];
  const addOwned = (
    serverId: string | null | undefined,
    hostLabel: string | null | undefined,
    cwd: string | null | undefined,
  ) => {
    const normCwd = normalizeDir(cwd);
    const sid = serverId?.trim();
    if (!sid || !normCwd) return;
    if (!ownedTargets.some((t) => t.serverId === sid && t.cwd === normCwd)) {
      ownedTargets.push({ serverId: sid, hostLabel: hostLabel || sid, cwd: normCwd });
    }
  };
  if (targetProject.defaultTarget) {
    addOwned(
      targetProject.defaultTarget.serverId,
      targetProject.defaultTarget.hostLabel,
      targetProject.defaultTarget.cwd,
    );
  }
  for (const h of targetProject.hosts) {
    addOwned(h.serverId, h.label, h.preferredCwd);
  }
  for (const th of targetProject.themes) {
    for (const s of th.sessions) {
      addOwned(s.serverId, s.host, s.cwd);
    }
  }

  const requestedServerId = input.serverId?.trim() || undefined;
  const requestedCwd = normalizeDir(input.cwd) || undefined;
  let resolvedServerId = requestedServerId || targetProject.defaultTarget?.serverId || undefined;
  let resolvedHostLabel = targetProject.defaultTarget?.hostLabel ?? resolvedServerId ?? null;
  let resolvedCwd = requestedCwd || undefined;

  if (requestedCwd) {
    const matchingOwned = ownedTargets.filter(
      (t) => t.cwd === requestedCwd && (!requestedServerId || t.serverId === requestedServerId),
    );
    if (matchingOwned.length === 0) {
      return {
        ok: false,
        status: "blocked",
        message: "Requested directory does not belong to the selected project.",
      };
    }
    resolvedServerId = matchingOwned[0]!.serverId;
    resolvedHostLabel = matchingOwned[0]!.hostLabel;
    resolvedCwd = matchingOwned[0]!.cwd;
  } else if (requestedServerId) {
    const hostMatch = targetProject.hosts.find((h) => h.serverId === requestedServerId);
    const ownedForHost = ownedTargets.find((t) => t.serverId === requestedServerId);
    if (!hostMatch?.preferredCwd && !ownedForHost) {
      return {
        ok: false,
        status: "blocked",
        message: "Selected host does not have a workspace for this project.",
      };
    }
    resolvedCwd = normalizeDir(hostMatch?.preferredCwd) ?? ownedForHost?.cwd;
    resolvedHostLabel = hostMatch?.label ?? ownedForHost?.hostLabel ?? requestedServerId;
  } else {
    resolvedCwd = normalizeDir(targetProject.defaultTarget?.cwd) ?? ownedTargets[0]?.cwd;
    if (!resolvedServerId && ownedTargets[0]) {
      resolvedServerId = ownedTargets[0].serverId;
      resolvedHostLabel = ownedTargets[0].hostLabel;
    }
  }

  const inferredTheme = inferTheme({ title: cleanGoal }, targetProject.name).name;
  const themeNeedle = input.theme?.trim().toLowerCase() || "";
  const allSessions = targetProject.themes
    .filter(
      (t) => !themeNeedle || t.id === themeNeedle || t.name.toLowerCase().includes(themeNeedle),
    )
    .flatMap((t) => t.sessions)
    .filter((s) => !s.blockedOnPermission);

  const goalTerms = extractKeywords(cleanGoal).filter(
    (t) => t !== targetProject!.id && t !== targetProject!.name.toLowerCase(),
  );

  const candidates = allSessions
    .map((s) => ({
      session: s,
      surfaceScore: lexicalScore(
        goalTerms,
        [s.title, s.workspace, s.theme].filter(Boolean).join(" "),
        s.state,
      ),
      recentContext: "",
      transcriptPreview: [] as Array<{ role: string; text: string; at: string | null }>,
      lexicalScore: 0,
      decisionProbability: null as number | null,
      finalScore: 0,
    }))
    .sort((a, b) => b.surfaceScore - a.surfaceScore);

  if (mode !== "force_new" && candidates.length > 0) {
    let selfServerId: string | null = null;
    try {
      const directory = await paseo.hosts.list();
      selfServerId = directory.self.serverId;
    } catch {
      // Fall back to handleDirectChatHistory per-call resolution if directory fails.
    }
    const apiCache = new Map<string, Promise<PaseoApi>>();
    const getHostApi = (sid: string): Promise<PaseoApi> | undefined => {
      if (!selfServerId) return undefined;
      if (sid === selfServerId) return Promise.resolve(paseo);
      let pending = apiCache.get(sid);
      if (!pending) {
        pending = paseo.hosts.client(sid);
        apiCache.set(sid, pending);
      }
      return pending;
    };

    await Promise.all(
      candidates.slice(0, 4).map(async (entry) => {
        try {
          const hostApiPromise = getHostApi(entry.session.serverId);
          const hostApi = hostApiPromise ? await raceTimeout(hostApiPromise, 4_000) : undefined;
          const hist = await raceTimeout(
            handleDirectChatHistory(paseo, entry.session.key, 8, { api: hostApi }),
            5_000,
          );
          entry.transcriptPreview = hist.messages.slice(-4).map((m) => ({
            role: m.role,
            text: clamp(m.text, 260),
            at: m.at ?? null,
          }));
          entry.recentContext = hist.messages
            .slice(-6)
            .map((m) => `[${m.role}]: ${clamp(m.text, 300)}`)
            .join("\n");
        } catch {
          // Ignore slow transcript fetch.
        }
      }),
    );
  }

  for (const c of candidates) {
    c.lexicalScore = Math.max(
      c.surfaceScore,
      lexicalScore(
        goalTerms,
        [c.session.title, c.session.workspace, c.session.theme, c.recentContext]
          .filter(Boolean)
          .join("\n"),
        c.session.state,
      ),
    );
  }
  candidates.sort((a, b) => b.lexicalScore - a.lexicalScore);

  let usedDecisions = false;
  if (mode !== "force_new" && candidates.length > 0) {
    const scores = await scoreSessionsWithDecisions({
      goal: cleanGoal,
      project: targetProject.name,
      candidates: candidates.slice(0, 6).map((c) => ({
        key: c.session.key,
        title: c.session.title,
        theme: c.session.theme,
        state: c.session.state,
        recentContext: c.recentContext,
      })),
    });
    if (scores && scores.size > 0) {
      usedDecisions = true;
      for (const c of candidates) {
        if (scores.has(c.session.key)) {
          c.decisionProbability = scores.get(c.session.key)!;
        }
      }
    }
  }

  for (const c of candidates) {
    c.finalScore =
      typeof c.decisionProbability === "number"
        ? c.decisionProbability * 0.75 + c.lexicalScore * 0.25
        : c.lexicalScore;
  }
  candidates.sort((a, b) => b.finalScore - a.finalScore);

  const best = candidates[0] ?? null;
  const strongMatch =
    mode !== "force_new" &&
    Boolean(best) &&
    (usedDecisions
      ? (best!.decisionProbability ?? 0) >= 0.55 ||
        ((best!.decisionProbability ?? 0) >= 0.42 && best!.lexicalScore >= 0.45)
      : best!.lexicalScore >= 0.34);

  const suggestedTitle = clampGoalTitle(cleanGoal, targetProject.name);
  const newSessionTarget = {
    serverId: resolvedServerId ?? null,
    hostLabel: resolvedHostLabel,
    cwd: resolvedCwd ?? null,
    suggestedTitle,
  };
  const projectSummary = {
    id: targetProject.id,
    name: targetProject.name,
    supervisorTitle: targetProject.supervisorTitle,
    repo: targetProject.repo,
  };

  const formatCand = (entry: (typeof candidates)[number]) => ({
    key: entry.session.key,
    title: entry.session.title,
    theme: entry.session.theme,
    state: entry.session.state,
    host: entry.session.host,
    serverId: entry.session.serverId,
    cwd: entry.session.cwd,
    prRefs: entry.session.prRefs,
    confidence: Number(entry.finalScore.toFixed(2)),
    decisionProbability:
      typeof entry.decisionProbability === "number"
        ? Number(entry.decisionProbability.toFixed(2))
        : null,
    transcriptPreview: entry.transcriptPreview,
    openChat: entry.session.openChat,
  });

  if (strongMatch && best) {
    const matched = formatCand(best);
    const alternatives = candidates
      .slice(1, 4)
      .filter((c) => c.finalScore >= 0.22)
      .map(formatCand);

    if (mode === "preview") {
      return {
        ok: true,
        status: "suggest_existing",
        message: `Existing session "${matched.title}" matches this directive.`,
        project: projectSummary,
        inferredTheme,
        candidatesChecked: allSessions.length,
        matchedSession: matched,
        alternatives,
        newSessionTarget,
      };
    }

    const directive = `${cleanGoal}\n\n(Routed by ${targetProject.name} Supervisor — continue in this session, verify changes, and report concise status when ready.)`;
    const sent = await deliverViaPaseo(paseo, best.session.key, directive, input.images);
    if (sent.recoveredKey) invalidateDirectHierarchyCache();
    const effectiveMatched = sent.recoveredKey
      ? {
          ...matched,
          key: sent.recoveredKey,
          serverId: sent.serverId ?? matched.serverId,
          openChat:
            sent.serverId && sent.agentId
              ? {
                  app: "paseo",
                  url: null,
                  label: `${matched.title} (Paseo)`,
                  serverId: sent.serverId,
                  agentId: sent.agentId,
                  note: null,
                }
              : matched.openChat,
        }
      : matched;
    return {
      ok: sent.ok,
      status: sent.ok ? "routed_existing" : "blocked",
      message: sent.ok
        ? sent.recoveredKey
          ? sent.message
          : `Routed directive to existing ${targetProject.name} chat "${matched.title}".`
        : sent.message,
      project: projectSummary,
      inferredTheme: best.session.theme || inferredTheme,
      candidatesChecked: allSessions.length,
      matchedSession: effectiveMatched,
      alternatives,
      newSessionTarget,
    };
  }

  if (mode === "preview") {
    return {
      ok: true,
      status: "suggest_new",
      message: `No existing ${targetProject.name} chat owns this workstream — ready to start a new Paseo session.`,
      project: projectSummary,
      inferredTheme,
      candidatesChecked: allSessions.length,
      matchedSession: best ? formatCand(best) : null,
      newSessionTarget,
    };
  }

  const started = await handleFallbackStartSession(paseo, {
    workspace: targetProject.name,
    cwd: resolvedCwd,
    serverId: resolvedServerId,
    title: suggestedTitle,
    prompt: cleanGoal,
    images: input.images,
  });
  if (started.ok) invalidateDirectHierarchyCache();

  return {
    ok: started.ok,
    status: started.ok ? "started_new" : "blocked",
    message: started.message ?? null,
    project: projectSummary,
    inferredTheme,
    candidatesChecked: allSessions.length,
    createdSession: started.key
      ? {
          key: started.key,
          serverId: started.serverId,
          agentId: started.agentId,
          title: started.title ?? suggestedTitle,
          cwd: resolvedCwd ?? null,
        }
      : null,
  };
}

function isSafeWsEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "wss:") return true;
    if (parsed.protocol !== "ws:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

async function resolveLocalDaemonEndpoint(): Promise<{ url: string; password?: string } | null> {
  const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  let scheme: "ws" | "wss" = "ws";
  try {
    const cfg = JSON.parse(await readFile(join(paseoHome, "config.json"), "utf8")) as {
      tls?: { enabled?: boolean };
    };
    if (cfg?.tls?.enabled) scheme = "wss";
  } catch {
    // Optional config.json.
  }

  let url = `${scheme}://127.0.0.1:6767/ws`;
  let password: string | undefined;
  try {
    const pid = JSON.parse(await readFile(join(paseoHome, "paseo.pid"), "utf8")) as {
      listen?: string | number;
    };
    const raw = String(pid.listen ?? "").trim();
    if (/^\d{2,5}$/.test(raw)) {
      url = `${scheme}://127.0.0.1:${raw}/ws`;
    } else if (/^wss?:\/\//i.test(raw)) {
      url = raw.endsWith("/ws") ? raw : `${raw.replace(/\/+$/, "")}/ws`;
    } else if (/^[^/\s:]+:\d{2,5}$/.test(raw)) {
      url = `${scheme}://${raw.replace(/^0\.0\.0\.0:/, "127.0.0.1:")}/ws`;
    }
  } catch {
    // Use default loopback URL.
  }
  try {
    const pw = (await readFile(join(paseoHome, "pilot-password"), "utf8")).trim();
    if (pw) password = pw;
  } catch {
    // Optional password.
  }
  if (!isSafeWsEndpoint(url)) {
    return null;
  }
  return { url, password };
}

export async function handleDirectSyncThemes(
  paseo: PaseoApi,
  input: { project?: string; dryRun?: boolean },
) {
  const hier = await handleDirectHierarchy(paseo, { project: input.project });
  const votes = new Map<
    string,
    {
      serverId: string;
      workspaceId: string;
      project: string;
      theme: string;
      labelName: string;
      color: PaseoLabelColor;
      weight: number;
    }
  >();

  for (const prj of hier.projects) {
    for (const th of prj.themes) {
      if (th.name === "General & Standalone") continue;
      for (const s of th.sessions) {
        if (!s.workspaceId || !/^wks_/i.test(s.workspaceId)) continue;
        if (s.paseoLabels?.some((l) => !IGNORED_PASEO_LABELS.has(l.toLowerCase()))) {
          continue;
        }
        const ck = `${s.serverId}:${s.workspaceId}`;
        const weight = s.state === "running" ? 3 : s.state === "idle" ? 2 : 1;
        const prev = votes.get(ck);
        if (!prev || weight > prev.weight) {
          const validColor = (PASEO_LABEL_COLORS as readonly string[]).includes(th.color)
            ? (th.color as PaseoLabelColor)
            : "sky";
          votes.set(ck, {
            serverId: s.serverId,
            workspaceId: s.workspaceId,
            project: prj.name,
            theme: th.name,
            labelName: th.labelPath,
            color: validColor,
            weight,
          });
        }
      }
    }
  }

  const planned = [...votes.values()].map(({ weight: _w, ...rest }) => rest);
  if (input.dryRun || planned.length === 0) {
    return {
      ok: true,
      dryRun: Boolean(input.dryRun),
      plannedCount: planned.length,
      appliedCount: 0,
      failedCount: 0,
      message:
        planned.length === 0
          ? "All Paseo workspaces in scope already have theme labels."
          : `Ready to sync ${planned.length} Paseo workspace label${planned.length === 1 ? "" : "s"}.`,
      assignments: planned,
    };
  }

  const endpoint = await resolveLocalDaemonEndpoint();
  if (!endpoint) {
    return {
      ok: false,
      dryRun: false,
      plannedCount: planned.length,
      appliedCount: 0,
      failedCount: planned.length,
      message: "Refusing plaintext non-loopback Paseo daemon connection for workspace label sync.",
      assignments: planned.map((p) => ({ ...p, ok: false })),
    };
  }

  let daemonMod: {
    DaemonClient: new (opts: Record<string, unknown>) => {
      connect(): Promise<void>;
      close(): Promise<void>;
      setWorkspaceLabel(opts: unknown): Promise<unknown>;
    };
  };
  let nodeMod: {
    createHostClient: (
      url: string,
      cfg: Record<string, unknown>,
      budget: unknown,
    ) => {
      connect(): Promise<void>;
      close(): Promise<void>;
      listHosts(): Promise<{
        self: { serverId: string };
        hosts?: Array<{ serverId?: string; enabled?: boolean; status?: string }>;
      }>;
      openHostRoute(serverId: string, scopeId: string): Promise<string>;
      setWorkspaceLabel(opts: unknown): Promise<unknown>;
    };
    createHostChannelTransport: (
      origin: unknown,
      serverId: string,
      scopeId: string,
      routeId: string,
    ) => unknown;
    HostTransportBudget: new () => unknown;
  };
  try {
    const daemonSpec = ["@getpaseo", "client", "internal", "daemon-client"].join("/");
    const nodeSpec = ["@getpaseo", "client", "node"].join("/");
    [daemonMod, nodeMod] = (await Promise.all([import(daemonSpec), import(nodeSpec)])) as [
      typeof daemonMod,
      typeof nodeMod,
    ];
  } catch {
    return {
      ok: false,
      dryRun: false,
      plannedCount: planned.length,
      appliedCount: 0,
      failedCount: planned.length,
      message: `Computed ${planned.length} theme label${planned.length === 1 ? "" : "s"}, but direct Paseo label client is unavailable on this host.`,
      assignments: planned.map((p) => ({ ...p, ok: false })),
    };
  }
  const { DaemonClient } = daemonMod;
  const { createHostClient, createHostChannelTransport, HostTransportBudget } = nodeMod;

  const budget = new HostTransportBudget();
  const origin = createHostClient(
    endpoint.url,
    {
      clientId: `paseo-plugin-label-sync-${Date.now()}`,
      ...(endpoint.password ? { password: endpoint.password } : {}),
      reconnect: { enabled: false },
    },
    budget,
  );

  const byHost = new Map<string, typeof planned>();
  for (const item of planned) {
    const arr = byHost.get(item.serverId) ?? [];
    arr.push(item);
    byHost.set(item.serverId, arr);
  }

  const assignments: Array<(typeof planned)[number] & { ok: boolean }> = [];
  const pushedIds = new Set<string>();
  const pushAssignment = (item: (typeof planned)[number], ok: boolean) => {
    const id = `${item.serverId}:${item.workspaceId}`;
    if (pushedIds.has(id)) return;
    pushedIds.add(id);
    assignments.push({ ...item, ok });
  };

  try {
    await raceTimeout(
      (async () => {
        await origin.connect();
        const dir = await origin.listHosts();
        const selfId = dir.self.serverId;
        const onlineHostIds = new Set(
          (dir.hosts ?? [])
            .filter((h) => h.serverId && h.enabled !== false && h.status === "online")
            .map((h) => h.serverId!),
        );

        for (const [serverId, items] of byHost) {
          if (serverId !== selfId && !onlineHostIds.has(serverId)) {
            for (const item of items) pushAssignment(item, false);
            continue;
          }
          let hostClient: {
            connect(): Promise<void>;
            close(): Promise<void>;
            setWorkspaceLabel(opts: unknown): Promise<unknown>;
          } = origin;
          let closeRemote: (() => Promise<void>) | null = null;
          try {
            if (serverId !== selfId) {
              const scopeId = `theme-sync-${Math.random().toString(36).slice(2, 10)}`;
              const routeId = await origin.openHostRoute(serverId, scopeId);
              hostClient = new DaemonClient({
                url: "ws://routed-host/ws",
                clientId: scopeId,
                transportFactory: createHostChannelTransport(origin, serverId, scopeId, routeId),
                reconnect: { enabled: false },
              });
              closeRemote = async () => {
                try {
                  await hostClient.close();
                } catch {
                  // Ignore close error.
                }
              };
              await hostClient.connect();
            }
            for (const item of items) {
              try {
                await hostClient.setWorkspaceLabel({
                  workspaceId: item.workspaceId,
                  label: { name: item.labelName, color: item.color },
                  assigned: true,
                });
                pushAssignment(item, true);
              } catch {
                pushAssignment(item, false);
              }
            }
          } catch {
            for (const item of items) pushAssignment(item, false);
          } finally {
            if (closeRemote) await closeRemote();
          }
        }
      })(),
      20_000,
    );
  } catch {
    for (const item of planned) pushAssignment(item, false);
  } finally {
    try {
      await origin.close();
    } catch {
      // Ignore close error.
    }
  }

  const appliedCount = assignments.filter((a) => a.ok).length;
  const failedCount = assignments.length - appliedCount;
  return {
    ok: failedCount === 0 || appliedCount > 0,
    dryRun: false,
    plannedCount: planned.length,
    appliedCount,
    failedCount,
    message: `Synced ${appliedCount} of ${planned.length} Paseo workspace theme label${planned.length === 1 ? "" : "s"}.`,
    assignments,
  };
}
