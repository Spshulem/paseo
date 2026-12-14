import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  actCard,
  batchCards,
  hierarchy,
  type ImageAttachment,
  modelsList,
  pulse,
  scan,
  setMode,
  status,
  superviseThread,
  tasksList,
  updatePreferences,
} from "../shared/contracts";
import { DecisionStack, type ActionFeedback, type SupervisorCardItem } from "./attention";
import { Chat, type WorkbenchTab } from "./chat";
import { ActiveBoard, PreferencesModal, type SuperviseAction } from "./search";
import { TasksChannel } from "./tasks-channel";
import { ThemesMapBoard } from "./themes-map";
import { Button, Failure, formatActivePill, useStyles } from "./ui";

const DEFAULT_PREFERENCES = {
  autoApprove: true,
  mergePolicy: "manual_confirm",
  cadence: "balanced",
  autoSlices: [] as string[],
};

export function Supervisor(props: PluginScreenProps) {
  const { host, theme, layout, navigation } = props;
  const styles = useStyles(theme);
  const toast = useToast();
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<WorkbenchTab>("needs");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [focusedCard, setFocusedCard] = useState<{ id: string; headline: string } | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [showAllProjects, setShowAllProjects] = useState(false);

  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [busyThreadKey, setBusyThreadKey] = useState<string | null>(null);
  const [feedbackByCard, setFeedbackByCard] = useState<Record<string, ActionFeedback>>({});
  const [feedbackByThread, setFeedbackByThread] = useState<Record<string, ActionFeedback>>({});

  const getStatus = useRpc(status);
  const fetchHierarchy = useRpc(hierarchy);
  const fetchTasks = useRpc(tasksList);
  const fetchModels = useRpc(modelsList);
  const waitPulse = useRpc(pulse);
  const runCardAction = useRpc(actCard);
  const runBatchCards = useRpc(batchCards);
  const runSupervise = useRpc(superviseThread);
  const updateMode = useRpc(setMode);
  const savePrefs = useRpc(updatePreferences);
  const runScan = useRpc(scan);

  const fleet = useQuery({
    queryKey: ["openagi", host.id, "status"],
    queryFn: () => getStatus({}),
    refetchInterval: 20000,
    retry: false,
  });

  const hierQuery = useQuery({
    queryKey: ["openagi", host.id, "hierarchy"],
    queryFn: () => fetchHierarchy({}),
    refetchInterval: 30_000,
    retry: false,
  });

  const tasksQuery = useQuery({
    queryKey: ["openagi", host.id, "tasks"],
    queryFn: () => fetchTasks({ queue: "user" }),
    refetchInterval: 20_000,
    retry: false,
  });

  const modelsQuery = useQuery({
    queryKey: ["openagi", host.id, "models"],
    queryFn: () => fetchModels({}),
    staleTime: 60_000,
    retry: false,
  });

  const revision = fleet.data?.revision ?? 0;

  // Long-poll OpenAGI's /events SSE bridge so cards, threads, and chat update live.
  useEffect(() => {
    if (!revision) return;
    let active = true;
    let current = revision;
    const loop = async () => {
      while (active) {
        try {
          const next = await waitPulse({ since: current });
          if (!active) break;
          if (next.changed) {
            current = next.revision;
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: ["openagi", host.id, "status"] }),
              queryClient.invalidateQueries({ queryKey: ["openagi", host.id, "history"] }),
              queryClient.invalidateQueries({ queryKey: ["openagi", host.id, "hierarchy"] }),
              queryClient.invalidateQueries({ queryKey: ["openagi", host.id, "tasks"] }),
            ]);
          }
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 4000));
        }
      }
    };
    void loop();
    return () => {
      active = false;
    };
  }, [revision, waitPulse, queryClient, host.id]);

  const cards = fleet.data?.cards ?? [];
  const threads = fleet.data?.threads ?? [];
  const monitoredCount = useMemo(
    () => threads.filter((t) => t.state !== "excluded").length,
    [threads],
  );

  const actMutation = useMutation({
    mutationFn: ({
      id,
      op,
      value,
      images,
    }: {
      id: string;
      op: string;
      value?: string;
      images?: ImageAttachment[];
    }) => {
      setBusyCardId(id);
      return runCardAction({ id, op, value, images });
    },
    onSuccess: (res, vars) => {
      setBusyCardId(null);
      const msg =
        res.message || (res.ok ? "Completed." : `Action halted (${res.status || "blocked"}).`);
      setFeedbackByCard((prev) => ({
        ...prev,
        [vars.id]: { ok: res.ok, message: msg },
      }));
      toast.show(msg, { variant: res.ok ? "success" : "warning" });
      void fleet.refetch();
    },
    onError: (err, vars) => {
      setBusyCardId(null);
      const msg = err.message || "Action failed.";
      setFeedbackByCard((prev) => ({
        ...prev,
        [vars.id]: { ok: false, message: msg },
      }));
      toast.error(msg);
      void fleet.refetch();
    },
  });

  const superviseMutation = useMutation({
    mutationFn: ({
      key,
      action,
      text,
      prRef,
    }: {
      key: string;
      action: SuperviseAction;
      text?: string;
      prRef?: string;
    }) => {
      setBusyThreadKey(key);
      return runSupervise({ key, action, text, prRef });
    },
    onSuccess: (res, vars) => {
      setBusyThreadKey(null);
      const msg = res.message || (res.ok ? "Sent to coding session." : "Could not deliver action.");
      setFeedbackByThread((prev) => ({
        ...prev,
        [vars.key]: { ok: res.ok, message: msg },
      }));
      toast.show(msg, { variant: res.ok ? "success" : "warning" });
      void fleet.refetch();
    },
    onError: (err, vars) => {
      setBusyThreadKey(null);
      const msg = err.message || "Could not supervise session.";
      setFeedbackByThread((prev) => ({
        ...prev,
        [vars.key]: { ok: false, message: msg },
      }));
      toast.error(msg);
      void fleet.refetch();
    },
  });

  const modeMutation = useMutation({
    mutationFn: (mode: "observe" | "propose" | "auto") => updateMode({ mode }),
    onSuccess: (res) => {
      toast.show(`Supervisor mode: ${res.mode}`, { variant: "success" });
      void fleet.refetch();
    },
    onError: (err) => toast.error(err.message || "Could not update mode."),
  });

  const prefMutation = useMutation({
    mutationFn: (patch: {
      autoApprove?: boolean;
      cadence?: string;
      mergePolicy?: string;
      vetoSlice?: string;
      vetoActionId?: string;
      supervisorModel?: string;
      providerPriority?: Array<{ provider: "claude" | "codex" | "antigravity"; model: string }>;
      paseoFailoverOwner?: "auto-resume" | "openagi";
    }) => savePrefs(patch),
    onSuccess: (_res, vars) => {
      const label = vars.supervisorModel
        ? `Supervisor model: ${vars.supervisorModel}`
        : typeof vars.autoApprove === "boolean"
          ? vars.autoApprove
            ? "Auto-Approve ON — Supervisor executes directives immediately."
            : "Confirm mode ON — Supervisor asks 1-click approval before sending."
          : vars.vetoSlice
            ? "Turned off automatic handling for that slice."
            : "Preferences updated.";
      toast.show(label, { variant: "success" });
      void fleet.refetch();
      if (vars.supervisorModel) {
        void queryClient.invalidateQueries({ queryKey: ["openagi", host.id, "models"] });
      }
    },
    onError: (err) => toast.error(err.message || "Could not update preferences."),
  });

  const scanMutation = useMutation({
    mutationFn: () => runScan({}),
    onSuccess: () => {
      toast.show("Supervisor scan finished.", { variant: "info" });
      void fleet.refetch();
    },
    onError: (err) => toast.error(err.message || "Scan failed."),
  });

  const batchMutation = useMutation({
    mutationFn: ({ op, filter }: { op: string; filter?: string }) => runBatchCards({ op, filter }),
    onSuccess: (res) => {
      toast.show(
        res.message ||
          `Processed ${res.total} cards (${res.succeeded} succeeded${res.halted ? `, ${res.halted} halted` : ""}).`,
        { variant: res.ok ? "success" : "warning" },
      );
      void fleet.refetch();
    },
    onError: (err) => toast.error(err.message || "Batch action failed."),
  });

  const handleBatch = useCallback(
    (op: string, filter?: string) => {
      batchMutation.mutate({ op, filter });
    },
    [batchMutation],
  );

  const handleAct = useCallback(
    (card: SupervisorCardItem, op: string, value?: string, images?: ImageAttachment[]) => {
      actMutation.mutate({ id: card.id, op, value, images });
    },
    [actMutation],
  );

  const handleSupervise = useCallback(
    (key: string, action: SuperviseAction, opts?: { text?: string; prRef?: string }) => {
      superviseMutation.mutate({
        key,
        action,
        text: opts?.text,
        prRef: opts?.prRef,
      });
    },
    [superviseMutation],
  );

  const handleDismissCardFeedback = useCallback((cardId: string) => {
    setFeedbackByCard((prev) => {
      const next = { ...prev };
      delete next[cardId];
      return next;
    });
  }, []);

  const handleDismissThreadFeedback = useCallback((key: string) => {
    setFeedbackByThread((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const handleAskSupervisor = useCallback((card: SupervisorCardItem) => {
    if (card.kind !== "preference") {
      setFocusedCard({ id: card.id, headline: card.headline });
    }
    setActiveTab("chat");
    setFocusRequest((n) => n + 1);
  }, []);

  const handleClearFocus = useCallback(() => {
    setFocusedCard(null);
  }, []);

  const handleDiscussThread = useCallback((title: string, key: string) => {
    setDraft(`About ${title} (${key}): `);
    setActiveTab("chat");
    setFocusRequest((n) => n + 1);
  }, []);

  const handleCoordinateWorkspace = useCallback((workspaceName: string) => {
    setDraft(
      `Coordinate with the ${workspaceName} workspace chats — check what's done, open PRs/CI, overlaps, and what's left: `,
    );
    setActiveTab("chat");
    setFocusRequest((n) => n + 1);
  }, []);

  const retry = useCallback(() => {
    void fleet.refetch();
  }, [fleet]);

  const projects = hierQuery.data?.projects ?? [];
  const openTasksCount = (tasksQuery.data?.tasks ?? []).filter(
    (t) => t.status !== "done" && t.status !== "completed",
  ).length;
  const activeProjectTarget = useMemo(() => {
    if (activeTab !== "themes" || !selectedProjectId) return null;
    const found = projects.find((p) => p.id === selectedProjectId);
    return found ? { id: found.id, name: found.name } : null;
  }, [activeTab, selectedProjectId, projects]);

  const { primaryProjects, hiddenProjectsCount } = useMemo(() => {
    const noisySlugRe = /^[0-9a-f]{4,8}$/i;
    const datedSlugRe = /-\d{8}$/;
    const curated = projects
      .filter((p) => {
        if (selectedProjectId === p.id) return true;
        if (p.needsYouCount > 0 || p.counts.running > 0) return true;
        if (showAllProjects) return true;
        const lower = p.name.toLowerCase();
        if (lower === "unknown" || lower === "imported-history") return false;
        if (noisySlugRe.test(p.name) || datedSlugRe.test(p.name)) return false;
        return true;
      })
      .sort(
        (a, b) =>
          (b.needsYouCount > 0 ? 1 : 0) - (a.needsYouCount > 0 ? 1 : 0) ||
          b.needsYouCount - a.needsYouCount ||
          b.counts.running - a.counts.running ||
          b.counts.total - a.counts.total,
      );
    const cap = showAllProjects ? curated.length : 10;
    const visible = curated.slice(0, cap);
    if (selectedProjectId && !visible.some((p) => p.id === selectedProjectId)) {
      const sel = projects.find((p) => p.id === selectedProjectId);
      if (sel) visible.unshift(sel);
    }
    return {
      primaryProjects: visible,
      hiddenProjectsCount: Math.max(0, projects.length - visible.length),
    };
  }, [projects, selectedProjectId, showAllProjects]);

  const openProjectChannel = useCallback(
    (projectNameOrId: string) => {
      const needle = projectNameOrId.trim().toLowerCase();
      const matched = projects.find(
        (p) => p.id.toLowerCase() === needle || p.name.toLowerCase() === needle,
      );
      setSelectedProjectId(matched?.id ?? projectNameOrId);
      setActiveTab("themes");
    },
    [projects],
  );

  const autonomy = fleet.data?.autonomy;
  const latestUnvetoed = autonomy?.recentActions.find((a) => !a.vetoed);
  const pillLabel = formatActivePill(fleet.data?.activeSummary);
  const scanning = scanMutation.isPending || Boolean(fleet.data?.running);
  const currentMode = fleet.data?.mode ?? "observe";
  const autoApproveEnabled = fleet.data?.preferences?.autoApprove !== false;
  const selectedModel =
    fleet.data?.preferences?.supervisorModel || modelsQuery.data?.currentModel || "gpt-6.2-sol";
  const modelOptions = modelsQuery.data?.models ?? [];

  const sidebarChannels = (
    <View style={styles.channelRailWrap}>
      <ScrollView
        style={styles.channelRail}
        contentContainerStyle={{
          gap: 2,
          paddingHorizontal: 8,
          paddingVertical: 8,
          paddingBottom: 16,
        }}
      >
        <Text style={styles.channelSectionLabel}>SUPERVISOR</Text>
        {[
          { id: "chat" as const, label: "🌐 # general", count: null },
          { id: "needs" as const, label: "🔔 # needs-you", count: cards.length || null },
          { id: "tasks" as const, label: "✅ # tasks", count: openTasksCount || null },
          {
            id: "themes" as const,
            label: "🗂 All Projects",
            count: projects.length || null,
            clearProj: true,
          },
          { id: "active" as const, label: "⚡ All Sessions", count: monitoredCount || null },
        ].map((item) => {
          const selected =
            activeTab === item.id &&
            (item.id !== "themes" || (item.clearProj && !selectedProjectId));
          return (
            <Pressable
              key={`${item.id}-${item.label}`}
              accessibilityRole="button"
              style={selected ? styles.channelItemActive : styles.channelItem}
              onPress={() => {
                if (item.clearProj) setSelectedProjectId(null);
                setActiveTab(item.id);
              }}
            >
              <Text
                numberOfLines={1}
                style={selected ? styles.channelTextActive : styles.channelText}
              >
                {item.label}
              </Text>
              {item.count !== null && <Text style={styles.caption}>{item.count}</Text>}
            </Pressable>
          );
        })}

        <Text style={styles.channelSectionLabel}>PROJECTS</Text>
        {primaryProjects.map((prj) => {
          const selected = activeTab === "themes" && selectedProjectId === prj.id;
          const badge =
            prj.needsYouCount > 0
              ? `${prj.needsYouCount}!`
              : prj.counts.running > 0
                ? `${prj.counts.running}●`
                : `${prj.counts.total}`;
          return (
            <Pressable
              key={prj.id}
              accessibilityRole="button"
              style={selected ? styles.channelItemActive : styles.channelItem}
              onPress={() => {
                setSelectedProjectId(prj.id);
                setActiveTab("themes");
              }}
            >
              <Text
                numberOfLines={1}
                style={selected ? styles.channelTextActive : styles.channelText}
              >
                # {prj.name}
              </Text>
              <Text style={prj.needsYouCount > 0 ? styles.amberBannerText : styles.caption}>
                {badge}
              </Text>
            </Pressable>
          );
        })}
        {(hiddenProjectsCount > 0 || showAllProjects) && (
          <Pressable
            accessibilityRole="button"
            style={styles.channelItem}
            onPress={() => setShowAllProjects((v) => !v)}
          >
            <Text numberOfLines={1} style={styles.caption}>
              {showAllProjects ? "Show fewer" : `+ ${hiddenProjectsCount} more…`}
            </Text>
          </Pressable>
        )}
      </ScrollView>
    </View>
  );

  return (
    <View style={styles.screen}>
      <View style={styles.headerBar}>
        <View style={styles.row}>
          {!layout.compact && (
            <Button
              label={railCollapsed ? "☰ Channels" : "«"}
              variant="ghost"
              onPress={() => setRailCollapsed((v) => !v)}
              styles={styles}
            />
          )}
          <Button label={pillLabel} onPress={() => setActiveTab("active")} styles={styles} />
          <Button
            label={autoApproveEnabled ? "⚡ Auto-Approve: ON" : "Confirm Sends"}
            variant={autoApproveEnabled ? "primary" : "secondary"}
            disabled={prefMutation.isPending}
            onPress={() => prefMutation.mutate({ autoApprove: !autoApproveEnabled })}
            styles={styles}
          />
          <Button
            label={currentMode === "auto" ? "Fleet: Auto" : `Fleet: ${currentMode}`}
            variant="ghost"
            disabled={modeMutation.isPending}
            onPress={() => modeMutation.mutate(currentMode === "auto" ? "propose" : "auto")}
            styles={styles}
          />
        </View>
        <View style={styles.row}>
          <Button
            label={scanning ? "Scanning…" : "Scan"}
            variant="ghost"
            disabled={scanning}
            onPress={() => scanMutation.mutate()}
            styles={styles}
          />
          <Button
            label="Preferences"
            variant="ghost"
            onPress={() => setPrefsOpen(true)}
            styles={styles}
          />
        </View>
      </View>

      {(layout.compact || railCollapsed) && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
          contentContainerStyle={styles.tabBar}
        >
          {[
            {
              key: "chat",
              label: "🌐 #general",
              selected: activeTab === "chat",
              onPress: () => setActiveTab("chat"),
            },
            {
              key: "needs",
              label: `🔔 Needs You (${cards.length})`,
              selected: activeTab === "needs",
              onPress: () => setActiveTab("needs"),
            },
            {
              key: "tasks",
              label: `✅ Tasks (${openTasksCount})`,
              selected: activeTab === "tasks",
              onPress: () => setActiveTab("tasks"),
            },
            ...primaryProjects.slice(0, 8).map((prj) => ({
              key: `proj-${prj.id}`,
              label: `# ${prj.name}${prj.needsYouCount > 0 ? ` · ${prj.needsYouCount}!` : prj.counts.running > 0 ? ` · ${prj.counts.running}●` : ""}`,
              selected: activeTab === "themes" && selectedProjectId === prj.id,
              onPress: () => {
                setSelectedProjectId(prj.id);
                setActiveTab("themes");
              },
            })),
            {
              key: "themes-all",
              label: "🗂 Projects",
              selected: activeTab === "themes" && !selectedProjectId,
              onPress: () => {
                setSelectedProjectId(null);
                setActiveTab("themes");
              },
            },
            {
              key: "active",
              label: `Active (${monitoredCount})`,
              selected: activeTab === "active",
              onPress: () => setActiveTab("active"),
            },
          ].map((chip) => (
            <Pressable
              key={chip.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: chip.selected }}
              style={chip.selected ? styles.tabItemActive : styles.tabItem}
              onPress={chip.onPress}
            >
              <Text style={chip.selected ? styles.tabTextActive : styles.tabText}>
                {chip.label}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      )}

      <Chat
        {...props}
        styles={styles}
        activeTab={activeTab}
        onOpenChatTab={() => setActiveTab("chat")}
        draft={draft}
        setDraft={setDraft}
        focusedCardId={focusedCard?.id ?? null}
        focusedHeadline={focusedCard?.headline ?? null}
        onClearFocus={handleClearFocus}
        focusRequest={focusRequest}
        sidebarSlot={!railCollapsed ? sidebarChannels : undefined}
        activeProjectTarget={activeProjectTarget}
        selectedModel={selectedModel}
        modelOptions={modelOptions}
        onSelectModel={(model) => prefMutation.mutate({ supervisorModel: model })}
        autoApproveEnabled={autoApproveEnabled}
        revision={revision}
        topSlot={
          <>
            <Failure
              message={fleet.error?.message || fleet.data?.error || undefined}
              retry={retry}
              styles={styles}
            />

            {Boolean(autonomy && autonomy.handledCount > 0) && (
              <View style={styles.banner}>
                <View style={styles.between}>
                  <Text style={[styles.caption, styles.flexShrinkText]}>
                    Handled {autonomy!.handledCount} routine{" "}
                    {autonomy!.handledCount === 1 ? "decision" : "decisions"} ·{" "}
                    {autonomy!.autonomousPercent}% autonomous
                  </Text>
                  {latestUnvetoed && (
                    <Button
                      label="Don't do that"
                      variant="ghost"
                      disabled={prefMutation.isPending}
                      onPress={() =>
                        prefMutation.mutate({
                          vetoSlice: latestUnvetoed.slice ?? undefined,
                          vetoActionId: latestUnvetoed.id,
                        })
                      }
                      styles={styles}
                    />
                  )}
                </View>
              </View>
            )}

            {activeTab === "needs" && Boolean(fleet.data?.catchUpSummary && cards.length > 1) && (
              <View style={styles.banner}>
                <Text style={styles.caption}>{fleet.data!.catchUpSummary}</Text>
              </View>
            )}
          </>
        }
        tabContentSlot={
          activeTab === "needs" ? (
            <DecisionStack
              cards={cards}
              busyCardId={busyCardId}
              batchBusy={batchMutation.isPending}
              feedbackByCard={feedbackByCard}
              onDismissFeedback={handleDismissCardFeedback}
              onAct={handleAct}
              onBatch={handleBatch}
              onAskSupervisor={handleAskSupervisor}
              onOpenActiveBoard={() => setActiveTab("themes")}
              onOpenProject={openProjectChannel}
              activeTotal={monitoredCount}
              navigation={navigation}
              theme={theme}
              styles={styles}
            />
          ) : activeTab === "tasks" ? (
            <TasksChannel hostId={host.id} theme={theme} styles={styles} />
          ) : activeTab === "themes" ? (
            <ThemesMapBoard
              hostId={host.id}
              selectedProjectId={selectedProjectId}
              onSelectProject={setSelectedProjectId}
              onCoordinateWorkspace={handleCoordinateWorkspace}
              onDiscussInChat={handleDiscussThread}
              navigation={navigation}
              theme={theme}
              styles={styles}
            />
          ) : activeTab === "active" ? (
            <ActiveBoard
              host={host}
              theme={theme}
              navigation={navigation}
              threads={threads}
              lastTickAt={fleet.data?.lastTickAt ?? null}
              scanning={scanning}
              busyThreadKey={busyThreadKey}
              feedbackByThread={feedbackByThread}
              onDismissFeedback={handleDismissThreadFeedback}
              onScan={() => scanMutation.mutate()}
              onSupervise={handleSupervise}
              onDiscussThread={handleDiscussThread}
              onCoordinateWorkspace={handleCoordinateWorkspace}
              styles={styles}
            />
          ) : null
        }
      />

      <PreferencesModal
        open={prefsOpen}
        onOpenChange={setPrefsOpen}
        preferences={fleet.data?.preferences ?? DEFAULT_PREFERENCES}
        saving={prefMutation.isPending}
        onUpdate={(patch) => prefMutation.mutate(patch)}
        styles={styles}
      />
    </View>
  );
}
