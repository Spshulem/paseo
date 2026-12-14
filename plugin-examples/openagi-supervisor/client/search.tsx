import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  ExternalLink,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  search,
  startSession,
  status,
  superviseThread,
  workspaces,
} from "../shared/contracts";
import type { ActionFeedback } from "./attention";
import { Button, Failure, type Styles } from "./ui";

type SearchHit = RpcOutput<typeof search>["results"][number];
type WorkspaceGroup = RpcOutput<typeof workspaces>["workspaces"][number];
export type ThreadRow = RpcOutput<typeof status>["threads"][number];
export type SuperviseAction = RpcInput<typeof superviseThread>["action"];
type Preferences = RpcOutput<typeof status>["preferences"];

type GroupKey = "attention" | "running" | "ci" | "monitored";

function classifyGroup(t: ThreadRow): GroupKey {
  if (
    t.requiresAttention ||
    t.health === "red" ||
    t.watchGroup === "you" ||
    t.watchGroup === "blocked" ||
    t.state === "needs-human" ||
    t.state === "infra-error"
  ) {
    return "attention";
  }
  if (
    t.live ||
    t.agentStatus === "running" ||
    t.state === "running" ||
    t.watchGroup === "working"
  ) {
    return "running";
  }
  if (
    t.state === "waiting-ci" ||
    t.watchGroup === "waiting" ||
    t.ciState === "PENDING"
  ) {
    return "ci";
  }
  return "monitored";
}

function ThreadCard({
  thread,
  snippet,
  busyKey,
  feedback,
  onDismissFeedback,
  onSupervise,
  onDiscussInChat,
  navigation,
  theme,
  styles,
}: {
  thread: ThreadRow;
  snippet?: string;
  busyKey: string | null;
  feedback?: ActionFeedback;
  onDismissFeedback: (key: string) => void;
  onSupervise: (
    key: string,
    action: SuperviseAction,
    opts?: { text?: string; prRef?: string },
  ) => void;
  onDiscussInChat: (title: string, key: string) => void;
  navigation: PluginScreenProps["navigation"];
  theme: PluginScreenProps["theme"];
  styles: Styles;
}) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");

  const busy = busyKey === thread.key;
  const openChat = thread.openChat;
  const canOpen = Boolean(
    navigation && openChat?.app === "paseo" && openChat.agentId && openChat.serverId,
  );

  const openAgent = useCallback(() => {
    if (openChat?.agentId && openChat.serverId) {
      navigation?.openAgent({ agentId: openChat.agentId, serverId: openChat.serverId });
    }
  }, [navigation, openChat]);

  const sendReply = useCallback(() => {
    const trimmed = replyText.trim();
    if (!trimmed) return;
    onSupervise(thread.key, "custom", { text: trimmed });
    setReplyText("");
    setReplyOpen(false);
  }, [onSupervise, replyText, thread.key]);

  const prShort = thread.prRef
    ? thread.prRef.includes("#")
      ? `#${thread.prRef.split("#").pop()}`
      : thread.prRef
    : null;

  const meta = [
    thread.repo,
    thread.branch,
    prShort,
    thread.ciState ? `CI ${thread.ciState.toLowerCase()}` : null,
    thread.state ? thread.state.replace(/-/g, " ") : null,
    thread.muted ? "muted" : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const preview = snippet || thread.reason || thread.lastAgentText || null;
  const ciFailing =
    thread.ciState === "FAILURE" ||
    thread.ciState === "ERROR" ||
    thread.state === "pr-not-ready";

  return (
    <View style={styles.card}>
      <View style={styles.between}>
        <Text numberOfLines={1} style={[styles.headline, styles.flexShrinkText]}>
          {thread.title}
        </Text>
        {Boolean(thread.prUrl && prShort) && (
          <ExternalLink href={thread.prUrl!}>
            <Text style={styles.caption}>{prShort} ↗</Text>
          </ExternalLink>
        )}
      </View>

      {Boolean(meta) && <Text style={styles.caption}>{meta}</Text>}

      {Boolean(preview) && (
        <Text numberOfLines={2} style={styles.muted}>
          {preview}
        </Text>
      )}

      {feedback && (
        <View style={styles.feedbackBanner}>
          <View style={styles.between}>
            <Text style={[styles.caption, styles.flexShrinkText]}>
              {feedback.ok ? "✓ " : "⚠ "}
              {feedback.message}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => onDismissFeedback(thread.key)}
            >
              <Text style={styles.caption}>Dismiss</Text>
            </Pressable>
          </View>
        </View>
      )}

      <View style={styles.row}>
        {thread.pushAvailable ? (
          <Button
            label={busy ? "Working…" : "Push"}
            variant="primary"
            disabled={busy}
            onPress={() => onSupervise(thread.key, "push")}
            styles={styles}
          />
        ) : (
          <Button
            label={busy ? "Working…" : "Continue"}
            variant="primary"
            disabled={busy}
            onPress={() => onSupervise(thread.key, "continue")}
            styles={styles}
          />
        )}

        {ciFailing && (
          <Button
            label="Fix CI"
            disabled={busy}
            onPress={() =>
              onSupervise(thread.key, "fix_ci", { prRef: thread.prRef ?? undefined })
            }
            styles={styles}
          />
        )}

        {Boolean(thread.prRef) && (
          <Button
            label="Merge & Deploy"
            disabled={busy}
            onPress={() =>
              onSupervise(thread.key, "merge_deploy", {
                prRef: thread.prRef ?? undefined,
              })
            }
            styles={styles}
          />
        )}

        <Button
          label="Wrap-up check"
          disabled={busy}
          onPress={() => onSupervise(thread.key, "wrap_up")}
          styles={styles}
        />

        <Button
          label={replyOpen ? "Cancel" : "Reply"}
          disabled={busy}
          onPress={() => setReplyOpen((prev) => !prev)}
          styles={styles}
        />

        {canOpen && (
          <Button label="Open chat" variant="ghost" onPress={openAgent} styles={styles} />
        )}

        <Button
          label={thread.muted ? "Unmute" : "Mute"}
          variant="ghost"
          disabled={busy}
          onPress={() => onSupervise(thread.key, thread.muted ? "unmute" : "mute")}
          styles={styles}
        />
      </View>

      {replyOpen && (
        <View style={styles.inlineReplyBox}>
          <TextInput
            accessibilityLabel={`Message ${thread.title}`}
            placeholder="Send direct instruction to this coding session…"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            maxLength={2000}
            value={replyText}
            onChangeText={setReplyText}
            style={styles.input}
          />
          <View style={styles.row}>
            <Button
              label={busy ? "Sending…" : "Send to session"}
              variant="primary"
              disabled={busy || !replyText.trim()}
              onPress={sendReply}
              styles={styles}
            />
            <Button
              label="Ask Supervisor about thread"
              variant="ghost"
              onPress={() => {
                setReplyOpen(false);
                onDiscussInChat(thread.title, thread.key);
              }}
              styles={styles}
            />
          </View>
        </View>
      )}
    </View>
  );
}

function WorkspaceCard({
  ws,
  onCoordinateWorkspace,
  onStartedSession,
  navigation,
  theme,
  styles,
}: {
  ws: WorkspaceGroup;
  onCoordinateWorkspace: (workspaceName: string) => void;
  onStartedSession: () => void;
  navigation: PluginScreenProps["navigation"];
  theme: PluginScreenProps["theme"];
  styles: Styles;
}) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [promptText, setPromptText] = useState("");
  const [titleText, setTitleText] = useState("");
  const toast = useToast();
  const createSession = useRpc(startSession);

  const startMut = useMutation({
    mutationFn: () =>
      createSession({
        workspace: ws.name,
        cwd: ws.defaultTarget?.cwd,
        serverId: ws.defaultTarget?.serverId,
        title: titleText.trim() || undefined,
        prompt: promptText.trim(),
      }),
    onSuccess: (res) => {
      if (!res.ok) {
        toast.show(res.message || "Could not start session.", { variant: "warning" });
        return;
      }
      toast.show(res.message || `Started session in ${ws.name}.`, { variant: "success" });
      setPromptText("");
      setTitleText("");
      setComposerOpen(false);
      onStartedSession();
      if (navigation && res.serverId && res.agentId) {
        navigation.openAgent({ serverId: res.serverId, agentId: res.agentId });
      }
    },
    onError: (err) => toast.error(err.message || "Failed to start Paseo session."),
  });

  const countParts = [
    ws.counts.running > 0 ? `${ws.counts.running} running` : null,
    ws.counts.idle > 0 ? `${ws.counts.idle} idle` : null,
    ws.counts.sleeping > 0 ? `${ws.counts.sleeping} sleeping` : null,
  ].filter(Boolean);

  const hostNames = (ws.hosts ?? []).map((h) => h.label).join(", ");
  const meta = [
    ws.repo,
    countParts.join(" · ") || `${ws.counts.total} sessions`,
    hostNames ? `on ${hostNames}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View style={styles.card}>
      <View style={styles.between}>
        <Text style={styles.headline}>{ws.name}</Text>
        {Boolean(ws.overlaps?.length) && (
          <Text style={styles.amberBannerText}>
            {ws.overlaps!.length} simultaneous
          </Text>
        )}
      </View>

      <Text style={styles.caption}>{meta}</Text>

      {Boolean(ws.overlaps?.length) && (
        <View style={styles.amberBanner}>
          {ws.overlaps!.map((ov, idx) => (
            <Text key={`${ov.kind}-${idx}`} style={styles.amberBannerText}>
              ⓘ {ov.detail}
            </Text>
          ))}
        </View>
      )}

      {Boolean(ws.recentChats?.length) && (
        <View style={{ gap: 4, paddingTop: 2 }}>
          {ws.recentChats!.slice(0, 4).map((chat) => {
            const canOpen = Boolean(
              navigation && chat.openChat?.serverId && chat.openChat?.agentId,
            );
            return (
              <View key={chat.key} style={styles.between}>
                <Text numberOfLines={1} style={[styles.muted, styles.flexShrinkText]}>
                  • {chat.title} ({chat.state})
                </Text>
                {canOpen && (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      navigation?.openAgent({
                        serverId: chat.openChat!.serverId!,
                        agentId: chat.openChat!.agentId!,
                      })
                    }
                  >
                    <Text style={styles.caption}>Open ↗</Text>
                  </Pressable>
                )}
              </View>
            );
          })}
        </View>
      )}

      <View style={styles.row}>
        <Button
          label="Coordinate workspace"
          variant="primary"
          onPress={() => onCoordinateWorkspace(ws.name)}
          styles={styles}
        />
        {Boolean(ws.defaultTarget) && (
          <Button
            label={composerOpen ? "Cancel" : "+ New session"}
            variant="secondary"
            onPress={() => setComposerOpen((p) => !p)}
            styles={styles}
          />
        )}
      </View>

      {composerOpen && (
        <View style={styles.inlineReplyBox}>
          <Text style={styles.caption}>
            Target: {ws.defaultTarget?.hostLabel} · {ws.defaultTarget?.cwd}
          </Text>
          <TextInput
            accessibilityLabel={`Session title for ${ws.name}`}
            placeholder="Optional session title (e.g. Release v1.9 prep)…"
            placeholderTextColor={theme.colors.foregroundMuted}
            maxLength={120}
            value={titleText}
            onChangeText={setTitleText}
            style={styles.compactInput}
          />
          <TextInput
            accessibilityLabel={`Prompt for new session in ${ws.name}`}
            placeholder={`What should the new Paseo session do in ${ws.name}?`}
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            maxLength={4000}
            value={promptText}
            onChangeText={setPromptText}
            style={styles.input}
          />
          <View style={styles.row}>
            <Button
              label={startMut.isPending ? "Starting…" : "Start Paseo session"}
              variant="primary"
              disabled={startMut.isPending || !promptText.trim()}
              onPress={() => startMut.mutate()}
              styles={styles}
            />
          </View>
        </View>
      )}
    </View>
  );
}

export function ActiveBoard({
  host,
  theme,
  navigation,
  threads,
  lastTickAt,
  scanning,
  busyThreadKey,
  feedbackByThread,
  onDismissFeedback,
  onScan,
  onSupervise,
  onDiscussThread,
  onCoordinateWorkspace,
  styles,
}: {
  host: PluginScreenProps["host"];
  theme: PluginScreenProps["theme"];
  navigation: PluginScreenProps["navigation"];
  threads: ThreadRow[];
  lastTickAt: string | null;
  scanning: boolean;
  busyThreadKey: string | null;
  feedbackByThread: Record<string, ActionFeedback>;
  onDismissFeedback: (key: string) => void;
  onScan: () => void;
  onSupervise: (
    key: string,
    action: SuperviseAction,
    opts?: { text?: string; prRef?: string },
  ) => void;
  onDiscussThread: (title: string, key: string) => void;
  onCoordinateWorkspace: (workspaceName: string) => void;
  styles: Styles;
}) {
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [groupFilter, setGroupFilter] = useState<"all" | "workspaces" | GroupKey>("all");

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const find = useRpc(search);
  const fetchWorkspaces = useRpc(workspaces);
  const trimmed = debounced.trim();
  const isWorkspacesView = groupFilter === "workspaces";

  const results = useQuery({
    queryKey: ["openagi", host.id, "search", trimmed],
    queryFn: () => find({ query: trimmed }),
    enabled: Boolean(trimmed) && !isWorkspacesView,
    retry: false,
  });

  const wsQuery = useQuery({
    queryKey: ["openagi", host.id, "workspaces", trimmed],
    queryFn: () => fetchWorkspaces({ query: trimmed || undefined }),
    enabled: isWorkspacesView,
    retry: false,
  });

  const { refetch } = results;
  const retry = useCallback(() => {
    if (trimmed) void refetch();
  }, [trimmed, refetch]);

  const visibleThreads = useMemo(
    () => threads.filter((t) => t.state !== "excluded"),
    [threads],
  );

  const threadByKey = useMemo(
    () => new Map(visibleThreads.map((t) => [t.key, t])),
    [visibleThreads],
  );

  const grouped = useMemo(() => {
    const buckets: Record<GroupKey, ThreadRow[]> = {
      attention: [],
      running: [],
      ci: [],
      monitored: [],
    };
    const needle = query.trim().toLowerCase();
    for (const t of visibleThreads) {
      if (needle) {
        const hay = [t.title, t.repo, t.branch, t.prRef, t.reason, t.lastAgentText]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      buckets[classifyGroup(t)].push(t);
    }
    return buckets;
  }, [visibleThreads, query]);

  const hits: SearchHit[] = results.data?.results ?? [];

  const sections: Array<{ key: GroupKey; label: string; items: ThreadRow[] }> = [
    {
      key: "attention",
      label: `NEEDS ATTENTION / WRAP-UP (${grouped.attention.length})`,
      items: grouped.attention,
    },
    {
      key: "running",
      label: `RUNNING NOW (${grouped.running.length})`,
      items: grouped.running,
    },
    {
      key: "ci",
      label: `WAITING ON CI (${grouped.ci.length})`,
      items: grouped.ci,
    },
    {
      key: "monitored",
      label: `MONITORED / READY TO PUSH (${grouped.monitored.length})`,
      items: grouped.monitored,
    },
  ];

  return (
    <View style={{ gap: 10 }}>
      <View style={styles.between}>
        <Text style={styles.caption}>
          {visibleThreads.length} monitored sessions
          {lastTickAt ? ` · scanned ${new Date(lastTickAt).toLocaleTimeString()}` : ""}
        </Text>
        <Button
          label={scanning ? "Scanning…" : "Scan now"}
          variant="ghost"
          disabled={scanning}
          onPress={onScan}
          styles={styles}
        />
      </View>

      <TextInput
        accessibilityLabel="Filter or search across all coding sessions and transcripts"
        value={query}
        onChangeText={setQuery}
        placeholder="Filter sessions or search PRs, repos, transcripts…"
        placeholderTextColor={theme.colors.foregroundMuted}
        maxLength={300}
        style={styles.input}
      />

      {(!trimmed || isWorkspacesView) && (
        <View style={styles.row}>
          <Button
            label={`All (${visibleThreads.length})`}
            variant={groupFilter === "all" ? "primary" : "secondary"}
            onPress={() => setGroupFilter("all")}
            styles={styles}
          />
          <Button
            label="Workspaces"
            variant={isWorkspacesView ? "primary" : "secondary"}
            onPress={() => setGroupFilter("workspaces")}
            styles={styles}
          />
          {grouped.attention.length > 0 && (
            <Button
              label={`Attention (${grouped.attention.length})`}
              variant={groupFilter === "attention" ? "primary" : "secondary"}
              onPress={() => setGroupFilter("attention")}
              styles={styles}
            />
          )}
          {grouped.running.length > 0 && (
            <Button
              label={`Running (${grouped.running.length})`}
              variant={groupFilter === "running" ? "primary" : "secondary"}
              onPress={() => setGroupFilter("running")}
              styles={styles}
            />
          )}
          {grouped.ci.length > 0 && (
            <Button
              label={`CI (${grouped.ci.length})`}
              variant={groupFilter === "ci" ? "primary" : "secondary"}
              onPress={() => setGroupFilter("ci")}
              styles={styles}
            />
          )}
          {grouped.monitored.length > 0 && (
            <Button
              label={`Monitored (${grouped.monitored.length})`}
              variant={groupFilter === "monitored" ? "primary" : "secondary"}
              onPress={() => setGroupFilter("monitored")}
              styles={styles}
            />
          )}
        </View>
      )}

      {isWorkspacesView ? (
        <View style={{ gap: 8 }}>
          <Text style={styles.caption}>
            {wsQuery.isFetching
              ? "Scanning workspaces across hosts…"
              : wsQuery.data
                ? `${wsQuery.data.totalWorkspaces} workspaces across ${wsQuery.data.totalSessions} sessions`
                : ""}
          </Text>
          <Failure
            message={wsQuery.error?.message}
            retry={() => void wsQuery.refetch()}
            styles={styles}
          />
          {(wsQuery.data?.workspaces ?? []).map((ws) => (
            <WorkspaceCard
              key={ws.id}
              ws={ws}
              onCoordinateWorkspace={onCoordinateWorkspace}
              onStartedSession={() => {
                void wsQuery.refetch();
                onScan();
              }}
              navigation={navigation}
              theme={theme}
              styles={styles}
            />
          ))}
        </View>
      ) : trimmed ? (
        <View style={{ gap: 8 }}>
          <Text style={styles.caption}>
            {results.isFetching
              ? "Searching transcripts…"
              : results.data
                ? `${results.data.total} transcript matches across ${results.data.coverage.threads} sessions`
                : ""}
          </Text>
          <Failure message={results.error?.message} retry={retry} styles={styles} />
          {hits.map((hit) => {
            const fullRow: ThreadRow = threadByKey.get(hit.key) ?? {
              key: hit.key,
              title: hit.title,
              repo: hit.repo ?? null,
              branch: hit.branch ?? null,
              prRef: hit.prRef ?? null,
              state: hit.state ?? null,
              live: hit.live,
              openChat: hit.openChat,
            };
            return (
              <ThreadCard
                key={hit.key}
                thread={fullRow}
                snippet={hit.snippet}
                busyKey={busyThreadKey}
                feedback={feedbackByThread[hit.key]}
                onDismissFeedback={onDismissFeedback}
                onSupervise={onSupervise}
                onDiscussInChat={onDiscussThread}
                navigation={navigation}
                theme={theme}
                styles={styles}
              />
            );
          })}
        </View>
      ) : (
        sections
          .filter((s) => s.items.length > 0 && (groupFilter === "all" || groupFilter === s.key))
          .map((section) => (
            <View key={section.key} style={{ gap: 8 }}>
              <Text style={styles.sectionTitle}>{section.label}</Text>
              {section.items.map((t) => (
                <ThreadCard
                  key={t.key}
                  thread={t}
                  busyKey={busyThreadKey}
                  feedback={feedbackByThread[t.key]}
                  onDismissFeedback={onDismissFeedback}
                  onSupervise={onSupervise}
                  onDiscussInChat={onDiscussThread}
                  navigation={navigation}
                  theme={theme}
                  styles={styles}
                />
              ))}
            </View>
          ))
      )}

      {!trimmed && visibleThreads.length === 0 && (
        <View style={styles.card}>
          <Text style={styles.headline}>No monitored sessions yet</Text>
          <Text style={styles.muted}>
            Tap Scan now to discover your active Paseo, Codex, Claude, and Conductor sessions.
          </Text>
        </View>
      )}
    </View>
  );
}

const CADENCE_OPTIONS = [
  { label: "Quiet until ready", value: "quiet_until_ready" },
  { label: "Balanced (Default)", value: "balanced" },
  { label: "Detailed updates", value: "detailed" },
] as const;

const MERGE_OPTIONS = [
  { label: "Confirm only when CI is green (Default)", value: "manual_confirm" },
  { label: "Queue merge when CI passes", value: "queue_when_green" },
] as const;

const PROVIDER_LABELS = { codex: "Codex", claude: "Claude", antigravity: "Antigravity" } as const;
const PROVIDER_OPTIONS = (Object.keys(PROVIDER_LABELS) as Array<keyof typeof PROVIDER_LABELS>).map(
  (value) => ({ label: PROVIDER_LABELS[value], value }),
);
const SLOT_LABELS = ["First choice", "Second choice", "Third choice"] as const;
const FAILOVER_OWNER_OPTIONS = [
  { label: "Paseo auto-resume, same chat (Default)", value: "auto-resume" },
  { label: "OpenAGI, new continuation chat", value: "openagi" },
] as const;
const FALLBACK_PRIORITY = [
  { provider: "codex", model: "gpt-6.3-astra" },
  { provider: "claude", model: "claude-opus-5-5" },
  { provider: "antigravity", model: "gemini-4-neon" },
] as const;

export function PreferencesModal({
  open,
  onOpenChange,
  preferences,
  saving,
  onUpdate,
  styles,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preferences: Preferences;
  saving: boolean;
  onUpdate: (patch: {
    autoApprove?: boolean;
    cadence?: string;
    mergePolicy?: string;
    vetoSlice?: string;
    providerPriority?: Array<{ provider: "claude" | "codex" | "antigravity"; model: string }>;
    paseoFailoverOwner?: "auto-resume" | "openagi";
  }) => void;
  styles: Styles;
}) {
  const priority = preferences.providerPriority?.length
    ? preferences.providerPriority
    : [...FALLBACK_PRIORITY];
  // Choosing a provider for a slot swaps it with the slot that held it, so the
  // list stays a permutation and each provider keeps its configured model.
  const setSlot = (slot: number, provider: string) => {
    const from = priority.findIndex((e) => e.provider === provider);
    const next = priority.map((e) => ({ ...e }));
    if (from === slot) return;
    if (from >= 0) {
      [next[slot], next[from]] = [next[from]!, next[slot]!];
    } else {
      const fallback = FALLBACK_PRIORITY.find((e) => e.provider === provider);
      if (!fallback) return;
      next[slot] = { ...fallback };
    }
    onUpdate({ providerPriority: next });
  };
  return (
    <Modal title="Supervisor Preferences" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <SettingsSection title="Execution Speed & Approvals">
          <SettingsCard>
            <SettingsSwitch
              label="Auto-Approve Supervisor Directives"
              hint="When ON (default), Supervisor routes messages and starts sessions immediately in one step without confirmation codes."
              value={preferences.autoApprove !== false}
              disabled={saving}
              onValueChange={(autoApprove) => onUpdate({ autoApprove })}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Provider priority">
          <SettingsCard>
            {priority.map((entry, slot) => (
              <SettingsSelect
                key={slot}
                label={SLOT_LABELS[slot] ?? `Choice ${slot + 1}`}
                hint={
                  slot === 0
                    ? `New chats start here (${entry.model}). When it runs out, work falls back down the list and returns once it resets.`
                    : entry.model
                }
                value={entry.provider}
                options={PROVIDER_OPTIONS}
                disabled={saving}
                onValueChange={(provider) => setSlot(slot, provider)}
              />
            ))}
            <SettingsSelect
              label="Who switches a Paseo chat that runs out"
              hint="Paseo auto-resume keeps the same chat. OpenAGI creates a continuation chat instead."
              value={preferences.paseoFailoverOwner ?? "auto-resume"}
              options={FAILOVER_OWNER_OPTIONS}
              disabled={saving}
              onValueChange={(paseoFailoverOwner) => onUpdate({ paseoFailoverOwner })}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Notifications & Cadence">
          <SettingsCard>
            <SettingsSelect
              label="Update cadence"
              hint="Supervisor starts balanced out of the box and suggests changes progressively."
              value={preferences.cadence}
              options={CADENCE_OPTIONS}
              disabled={saving}
              onValueChange={(cadence) => onUpdate({ cadence })}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Pull Request Safety">
          <SettingsCard>
            <SettingsSelect
              label="When you tap Merge PR"
              hint="Supervisor never merges unprompted. By default, tapping Merge PR while CI runs watches checks and pings you when green."
              value={preferences.mergePolicy}
              options={MERGE_OPTIONS}
              disabled={saving}
              onValueChange={(mergePolicy) => onUpdate({ mergePolicy })}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Learned Routine Slices">
          {preferences.autoSlices.length === 0 ? (
            <Text style={styles.muted}>
              No routine slices automated yet. Supervisor asks before making repeated routine approvals automatic.
            </Text>
          ) : (
            <SettingsCard>
              {preferences.autoSlices.map((slice) => (
                <SettingsAction
                  key={slice}
                  label={slice.replace(/_/g, " ")}
                  actionLabel="Turn off"
                  disabled={saving}
                  onPress={() => onUpdate({ vetoSlice: slice })}
                />
              ))}
            </SettingsCard>
          )}
        </SettingsSection>
      </Modal.Content>
    </Modal>
  );
}
