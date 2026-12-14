import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const target = z
  .object({
    app: z.string(),
    url: z.string().nullable().optional(),
    label: z.string().nullable().optional(),
    serverId: z.string().optional(),
    agentId: z.string().optional(),
    note: z.string().nullable().optional(),
  })
  .nullable();

export const question = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string().optional(),
  kind: z.string().nullable().optional(),
  threadKey: z.string().nullable().optional(),
  prRef: z.string().nullable().optional(),
  options: z.array(z.string()).optional(),
});

export const cardAction = z.object({
  op: z.string(),
  label: z.string(),
  value: z.string().nullable().optional(),
  destructive: z.boolean().optional(),
});

export const timelineItem = z.object({
  at: z.string().nullable().optional(),
  label: z.string(),
  detail: z.string().nullable().optional(),
});

export const resourceItem = z.object({
  kind: z.string(),
  label: z.string(),
  url: z.string().nullable().optional(),
  threadKey: z.string().nullable().optional(),
  serverId: z.string().optional(),
  agentId: z.string().optional(),
});

export const prGateItem = z.object({
  label: z.string(),
  state: z.string().nullable().optional(),
});

export const prContextSchema = z
  .object({
    ref: z.string().nullable().optional(),
    url: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    bodySummary: z.string().nullable().optional(),
    additions: z.number().nullable().optional(),
    deletions: z.number().nullable().optional(),
    changedFiles: z.number().nullable().optional(),
    files: z.array(z.string()).optional(),
    gates: z.array(prGateItem).optional(),
    qa: z
      .object({
        required: z.boolean().nullable().optional(),
        freshOnHead: z.boolean().nullable().optional(),
      })
      .nullable()
      .optional(),
    ciState: z.string().nullable().optional(),
    mergeState: z.string().nullable().optional(),
    head: z.string().nullable().optional(),
  })
  .nullable()
  .optional();

export const recentMessageSchema = z.object({
  role: z.string(),
  text: z.string(),
  at: z.string().nullable().optional(),
});

export const cardBriefSchema = z
  .object({
    context: z.string().nullable().optional(),
    currentState: z.string().nullable().optional(),
    whatChanged: z.string().nullable().optional(),
    decision: z.string().nullable().optional(),
  })
  .nullable()
  .optional();

export const card = z.object({
  id: z.string(),
  questionId: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
  kindLabel: z.string().nullable().optional(),
  slice: z.string().nullable().optional(),
  headline: z.string(),
  sessionTitle: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  agentSummary: z.string().nullable().optional(),
  recommendation: z.string().nullable().optional(),
  brief: cardBriefSchema,
  suggestedReplies: z.array(z.string()).optional(),
  canReply: z.boolean().optional(),
  needsYou: z.boolean().optional(),
  threadKey: z.string().nullable().optional(),
  threadKeys: z.array(z.string()).optional(),
  repo: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  workspace: z.string().nullable().optional(),
  project: z.string().nullable().optional(),
  prRef: z.string().nullable().optional(),
  prUrl: z.string().nullable().optional(),
  ciState: z.string().nullable().optional(),
  mergeState: z.string().nullable().optional(),
  noticedAt: z.string().nullable().optional(),
  answerIn: z.string().nullable().optional(),
  risky: z.boolean().optional(),
  options: z.array(z.string()).optional(),
  primaryAction: cardAction.nullable().optional(),
  secondaryAction: cardAction.nullable().optional(),
  extraActions: z.array(cardAction).optional(),
  prContext: prContextSchema,
  recentMessages: z.array(recentMessageSchema).optional(),
  timeline: z.array(timelineItem).optional(),
  resources: z.array(resourceItem).optional(),
  openChat: target.optional(),
});

export const imageAttachmentSchema = z.object({
  id: z.string().max(80).optional(),
  name: z.string().max(120).optional(),
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  data: z.string().min(1).max(7_500_000),
});

export type ImageAttachment = z.infer<typeof imageAttachmentSchema>;

export const providerPriorityEntrySchema = z.object({
  provider: z.enum(["claude", "codex", "antigravity"]),
  model: z.string().max(120),
});

export const preferencesSchema = z.object({
  autoApprove: z.boolean().optional(),
  mergePolicy: z.string(),
  cadence: z.string(),
  autoSlices: z.array(z.string()),
  supervisorModel: z.string().optional(),
  providerPriority: z.array(providerPriorityEntrySchema).optional(),
  paseoFailoverOwner: z.enum(["auto-resume", "openagi"]).optional(),
});

export const autonomySchema = z.object({
  handledCount: z.number(),
  totalDecisions: z.number(),
  autonomousPercent: z.number(),
  recentActions: z.array(
    z.object({
      id: z.string(),
      slice: z.string().nullable().optional(),
      summary: z.string().nullable().optional(),
      vetoed: z.boolean().optional(),
    }),
  ),
});

export const activeSummarySchema = z.object({
  running: z.number(),
  waitingCi: z.number(),
  needsYou: z.number(),
  total: z.number(),
});

export const threadSummary = z.object({
  key: z.string(),
  title: z.string(),
  workspace: z.string().nullable().optional(),
  repo: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  agentStatus: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  health: z.string().nullable().optional(),
  watchGroup: z.string().nullable().optional(),
  requiresAttention: z.boolean().optional(),
  attentionReason: z.string().nullable().optional(),
  pushAvailable: z.boolean().optional(),
  pushReason: z.string().nullable().optional(),
  muted: z.boolean().optional(),
  reason: z.string().nullable().optional(),
  lastAgentText: z.string().nullable().optional(),
  lastActivityAt: z.string().nullable().optional(),
  prRef: z.string().nullable().optional(),
  prUrl: z.string().nullable().optional(),
  ciState: z.string().nullable().optional(),
  live: z.boolean().optional(),
  openChat: target.optional(),
});

export const status = defineRpc({
  name: "supervisor.status",
  input: z.object({}),
  output: z.object({
    revision: z.number(),
    mode: z.string(),
    enabled: z.boolean(),
    running: z.boolean(),
    lastTickAt: z.string().nullable(),
    cards: z.array(card),
    questions: z.array(question),
    threads: z.array(threadSummary),
    preferences: preferencesSchema,
    autonomy: autonomySchema,
    activeSummary: activeSummarySchema,
    catchUpSummary: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

export const pulse = defineRpc({
  name: "supervisor.pulse",
  input: z.object({ since: z.number() }),
  output: z.object({ revision: z.number(), changed: z.boolean() }),
});

export const actCard = defineRpc({
  name: "supervisor.act_card",
  input: z.object({
    id: z.string().min(1).max(200),
    op: z.string().min(1).max(60),
    value: z.string().max(2000).optional(),
    images: z.array(imageAttachmentSchema).max(4).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    status: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
  }),
});

export const superviseThread = defineRpc({
  name: "supervisor.supervise_thread",
  input: z.object({
    key: z.string().min(1).max(200),
    action: z.enum([
      "push",
      "continue",
      "fix_ci",
      "merge_deploy",
      "wrap_up",
      "mute",
      "unmute",
      "custom",
    ]),
    text: z.string().max(4000).optional(),
    prRef: z.string().max(160).optional(),
    images: z.array(imageAttachmentSchema).max(4).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    status: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
  }),
});

export const setMode = defineRpc({
  name: "supervisor.set_mode",
  input: z.object({
    mode: z.enum(["observe", "propose", "auto"]),
  }),
  output: z.object({
    ok: z.boolean(),
    mode: z.string(),
  }),
});

export const updatePreferences = defineRpc({
  name: "supervisor.preferences",
  input: z.object({
    autoApprove: z.boolean().optional(),
    cadence: z.string().optional(),
    mergePolicy: z.string().optional(),
    choice: z.string().optional(),
    vetoSlice: z.string().optional(),
    vetoActionId: z.string().optional(),
    supervisorModel: z.string().max(120).optional(),
    providerPriority: z.array(providerPriorityEntrySchema).min(1).max(3).optional(),
    paseoFailoverOwner: z.enum(["auto-resume", "openagi"]).optional(),
  }),
  output: z.object({ ok: z.boolean() }),
});

export const scan = defineRpc({
  name: "supervisor.scan",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

export const pendingChatActionSchema = z.object({
  id: z.string(),
  label: z.string(),
  executed: z.boolean().optional(),
});

export const historyImagePreviewSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  mimeType: z.string(),
  data: z.string().optional(),
});

export const history = defineRpc({
  name: "supervisor.history",
  input: z.object({
    before: z.string().optional(),
    channel: z.string().max(160).optional(),
  }),
  output: z.object({
    messages: z.array(
      z.object({
        id: z.string(),
        role: z.enum(["user", "assistant"]),
        text: z.string(),
        at: z.string().optional(),
        channel: z.string().nullable().optional(),
        model: z.string().nullable().optional(),
        images: z.array(historyImagePreviewSchema).optional(),
        sessionLinks: z.array(target).optional(),
        pendingAction: pendingChatActionSchema.nullable().optional(),
      }),
    ),
    nextBefore: z.string().nullable(),
  }),
});

export const search = defineRpc({
  name: "supervisor.search",
  input: z.object({ query: z.string().trim().min(1).max(300) }),
  output: z.object({
    results: z.array(
      z.object({
        key: z.string(),
        title: z.string(),
        repo: z.string().nullable().optional(),
        branch: z.string().nullable().optional(),
        prRef: z.string().nullable().optional(),
        state: z.string().nullable().optional(),
        live: z.boolean().optional(),
        snippet: z.string(),
        openChat: target.optional(),
      }),
    ),
    total: z.number(),
    scannedAt: z.string().nullable(),
    coverage: z.object({ threads: z.number(), withContext: z.number() }),
    scope: z.string(),
  }),
});

export const send = defineRpc({
  name: "supervisor.send",
  input: z.object({
    id: z.string().uuid(),
    text: z.string().max(16000),
    focusedCardId: z.string().max(200).optional(),
    channel: z.string().max(160).optional(),
    project: z.string().max(160).optional(),
    model: z.string().max(120).optional(),
    images: z.array(imageAttachmentSchema).max(4).optional(),
  }),
  output: z.object({ id: z.string() }),
});

export const supervisorModelOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
});

export const modelsList = defineRpc({
  name: "supervisor.models",
  input: z.object({}),
  output: z.object({
    currentModel: z.string(),
    models: z.array(supervisorModelOptionSchema),
  }),
});

export const approveChatAction = defineRpc({
  name: "supervisor.approve_chat_action",
  input: z.object({
    actionId: z.string().min(1).max(120),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string().nullable().optional(),
  }),
});

export const delivery = defineRpc({
  name: "supervisor.delivery",
  input: z.object({
    id: z.string().uuid().optional(),
    channel: z.string().max(160).optional(),
    sinceSeq: z.number().int().min(0).optional(),
  }),
  output: z.object({
    id: z.string().nullable(),
    state: z.enum(["queued", "sending", "sent", "uncertain", "failed"]).nullable(),
    error: z.string().nullable(),
    seq: z.number().optional(),
    channel: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    stage: z.string().nullable().optional(),
    steps: z.array(z.string()).optional(),
    streamingText: z.string().nullable().optional(),
    userText: z.string().nullable().optional(),
  }),
});

export const batchCards = defineRpc({
  name: "supervisor.batch_cards",
  input: z.object({
    op: z.string().min(1).max(60),
    filter: z.string().max(60).optional(),
    cardIds: z.array(z.string().max(200)).max(25).optional(),
    value: z.string().max(2000).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    total: z.number(),
    succeeded: z.number(),
    halted: z.number(),
    message: z.string().nullable().optional(),
  }),
});

export const workspaceChatItem = z.object({
  key: z.string(),
  title: z.string(),
  host: z.string(),
  serverId: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
  state: z.string(),
  prRefs: z.array(z.string()).optional(),
  lastActivityAt: z.string().nullable().optional(),
  openChat: target.optional(),
});

export const workspaceGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  repo: z.string().nullable().optional(),
  counts: z.object({
    running: z.number(),
    idle: z.number(),
    sleeping: z.number(),
    archived: z.number().optional(),
    total: z.number(),
  }),
  defaultTarget: z
    .object({
      serverId: z.string(),
      hostLabel: z.string(),
      cwd: z.string(),
    })
    .nullable()
    .optional(),
  hosts: z
    .array(
      z.object({
        serverId: z.string(),
        label: z.string(),
        count: z.number(),
        preferredCwd: z.string().nullable().optional(),
      }),
    )
    .optional(),
  referencedPrs: z.array(z.string()).optional(),
  overlaps: z
    .array(
      z.object({
        kind: z.string(),
        target: z.string(),
        detail: z.string(),
      }),
    )
    .optional(),
  recentChats: z.array(workspaceChatItem).optional(),
});

export const workspaces = defineRpc({
  name: "supervisor.workspaces",
  input: z.object({
    query: z.string().max(160).optional(),
  }),
  output: z.object({
    totalWorkspaces: z.number(),
    totalSessions: z.number(),
    workspaces: z.array(workspaceGroupSchema),
  }),
});

export const startSession = defineRpc({
  name: "supervisor.start_session",
  input: z.object({
    workspace: z.string().max(160).optional(),
    cwd: z.string().max(400).optional(),
    serverId: z.string().max(120).optional(),
    title: z.string().max(120).optional(),
    prompt: z.string().trim().min(1).max(4000),
    images: z.array(imageAttachmentSchema).max(4).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    key: z.string().optional(),
    serverId: z.string().optional(),
    agentId: z.string().optional(),
    title: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
  }),
});

export const hierarchyCountsSchema = z.object({
  running: z.number(),
  idle: z.number(),
  sleeping: z.number(),
  archived: z.number().optional(),
  total: z.number(),
});

export const hierarchySessionSchema = z.object({
  key: z.string(),
  title: z.string(),
  workspace: z.string().nullable().optional(),
  workspaceId: z.string().nullable().optional(),
  paseoLabels: z.array(z.string()).optional(),
  cwd: z.string().nullable().optional(),
  serverId: z.string().nullable().optional(),
  host: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  state: z.string(),
  theme: z.string().nullable().optional(),
  themeSource: z.string().nullable().optional(),
  prRefs: z.array(z.string()).optional(),
  lastActivityAt: z.string().nullable().optional(),
  snippet: z.string().nullable().optional(),
  needsYouCount: z.number().optional(),
  openChat: target.optional(),
});

export const themeGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().optional(),
  labelPath: z.string().optional(),
  source: z.string().optional(),
  counts: hierarchyCountsSchema,
  needsYouCount: z.number(),
  prRefs: z.array(z.string()).optional(),
  sessions: z.array(hierarchySessionSchema),
});

export const projectGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  supervisorTitle: z.string(),
  repo: z.string().nullable().optional(),
  counts: hierarchyCountsSchema,
  needsYouCount: z.number(),
  defaultTarget: z
    .object({
      serverId: z.string(),
      hostLabel: z.string(),
      cwd: z.string(),
    })
    .nullable()
    .optional(),
  hosts: z
    .array(
      z.object({
        serverId: z.string(),
        label: z.string(),
        count: z.number(),
        preferredCwd: z.string().nullable().optional(),
      }),
    )
    .optional(),
  overlaps: z
    .array(
      z.object({
        kind: z.string(),
        target: z.string(),
        detail: z.string(),
      }),
    )
    .optional(),
  referencedPrs: z.array(z.string()).optional(),
  themes: z.array(themeGroupSchema),
});

export const hierarchy = defineRpc({
  name: "supervisor.hierarchy",
  input: z.object({
    project: z.string().max(160).optional(),
  }),
  output: z.object({
    totalProjects: z.number(),
    totalThemes: z.number(),
    totalSessions: z.number(),
    generalSupervisor: z.object({
      title: z.string(),
      runningCount: z.number(),
      needsYouCount: z.number(),
      overlapCount: z.number(),
      headline: z.string(),
    }),
    projects: z.array(projectGroupSchema),
  }),
});

export const chatHistory = defineRpc({
  name: "supervisor.chat_history",
  input: z.object({
    key: z.string().min(1).max(240),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  output: z.object({
    key: z.string(),
    title: z.string(),
    workspace: z.string().nullable().optional(),
    repo: z.string().nullable().optional(),
    cwd: z.string().nullable().optional(),
    status: z.string().default("idle"),
    prRefs: z.array(z.string()).default([]),
    messages: z.array(
      z.object({
        role: z.string(),
        text: z.string(),
        at: z.string().nullable().optional(),
      }),
    ),
    openChat: target.optional(),
  }),
});

export const matchedGoalSessionSchema = z.object({
  key: z.string(),
  title: z.string().default("Coding session"),
  theme: z.string().nullable().optional(),
  state: z.string().default("running"),
  host: z.string().nullable().optional(),
  serverId: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
  prRefs: z.array(z.string()).optional(),
  confidence: z.number().optional(),
  decisionProbability: z.number().nullable().optional(),
  transcriptPreview: z
    .array(
      z.object({
        role: z.string(),
        text: z.string(),
        at: z.string().nullable().optional(),
      }),
    )
    .optional(),
  openChat: target.optional(),
});

export const dispatchGoal = defineRpc({
  name: "supervisor.dispatch_goal",
  input: z.object({
    project: z.string().max(160).optional(),
    theme: z.string().max(120).optional(),
    goal: z.string().trim().min(1).max(4000),
    mode: z.enum(["preview", "auto", "force_new"]).optional(),
    targetKey: z.string().max(240).optional(),
    serverId: z.string().max(120).optional(),
    cwd: z.string().max(400).optional(),
    images: z.array(imageAttachmentSchema).max(4).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    status: z.string(),
    message: z.string().nullable().optional(),
    project: z
      .object({
        id: z.string(),
        name: z.string(),
        supervisorTitle: z.string().optional(),
        repo: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    inferredTheme: z.string().nullable().optional(),
    candidatesChecked: z.number().optional(),
    matchedSession: matchedGoalSessionSchema.nullable().optional(),
    alternatives: z.array(matchedGoalSessionSchema).optional(),
    newSessionTarget: z
      .object({
        serverId: z.string().nullable().optional(),
        hostLabel: z.string().nullable().optional(),
        cwd: z.string().nullable().optional(),
        suggestedTitle: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    createdSession: z
      .object({
        key: z.string(),
        serverId: z.string().optional(),
        agentId: z.string().optional(),
        title: z.string().nullable().optional(),
        cwd: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
});

export const syncThemes = defineRpc({
  name: "supervisor.sync_themes",
  input: z.object({
    project: z.string().max(160).optional(),
    dryRun: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    dryRun: z.boolean(),
    plannedCount: z.number(),
    appliedCount: z.number(),
    failedCount: z.number(),
    message: z.string().nullable().optional(),
    assignments: z.array(
      z.object({
        workspaceId: z.string(),
        project: z.string().nullable().optional(),
        theme: z.string().nullable().optional(),
        labelName: z.string(),
        color: z.string(),
        ok: z.boolean().optional(),
      }),
    ),
  }),
});

export const taskItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string().default("pending"),
  priority: z.union([z.number(), z.string(), z.null()]).optional(),
  dueAt: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

export const tasksList = defineRpc({
  name: "supervisor.tasks_list",
  input: z.object({ queue: z.string().max(40).optional() }).optional(),
  output: z.object({
    tasks: z.array(taskItemSchema),
    todayCount: z.number().optional(),
  }),
});

export const taskCreate = defineRpc({
  name: "supervisor.task_create",
  input: z.object({
    title: z.string().trim().min(1).max(300),
    notes: z.string().max(2000).optional(),
    dueAt: z.string().max(64).optional(),
    priority: z.number().int().min(1).max(4).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    task: taskItemSchema,
  }),
});

export const taskComplete = defineRpc({
  name: "supervisor.task_complete",
  input: z.object({ id: z.string().min(1).max(200) }),
  output: z.object({
    ok: z.boolean(),
    id: z.string(),
  }),
});
