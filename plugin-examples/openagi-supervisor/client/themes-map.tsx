import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  Markdown,
  Modal,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  chatHistory,
  hierarchy,
  superviseThread,
  syncThemes,
} from "../shared/contracts";
import { Button, Failure, type Styles } from "./ui";

type HierarchyOutput = RpcOutput<typeof hierarchy>;
type ProjectItem = HierarchyOutput["projects"][number];
type ThemeItem = ProjectItem["themes"][number];
type SessionItem = ThemeItem["sessions"][number];

const COLOR_HEX: Record<string, string> = {
  sky: "#38bdf8",
  emerald: "#10b981",
  violet: "#8b5cf6",
  amber: "#f59e0b",
  orange: "#f97316",
  pink: "#ec4899",
  indigo: "#6366f1",
  teal: "#14b8a6",
  blue: "#3b82f6",
  red: "#ef4444",
};

function ChatHistoryModal({
  sessionKey,
  sessionTitle,
  openChat,
  onClose,
  onSentMessage,
  navigation,
  hostId,
  theme,
  styles,
}: {
  sessionKey: string | null;
  sessionTitle: string;
  openChat?: SessionItem["openChat"];
  onClose: () => void;
  onSentMessage: () => void;
  navigation: PluginScreenProps["navigation"];
  hostId: string;
  theme: PluginScreenProps["theme"];
  styles: Styles;
}) {
  const fetchChat = useRpc(chatHistory);
  const runSupervise = useRpc(superviseThread);
  const toast = useToast();
  const [replyText, setReplyText] = useState("");

  const query = useQuery({
    queryKey: ["openagi", hostId, "chat-history", sessionKey],
    queryFn: () => fetchChat({ key: sessionKey!, limit: 24 }),
    enabled: Boolean(sessionKey),
    retry: false,
  });

  const sendMut = useMutation({
    mutationFn: (text: string) =>
      runSupervise({ key: sessionKey!, action: "custom", text }),
    onSuccess: (res) => {
      toast.show(res.message || "Delivered to session.", {
        variant: res.ok ? "success" : "warning",
      });
      if (res.ok) {
        setReplyText("");
        void query.refetch();
        onSentMessage();
      }
    },
    onError: (err) => toast.error(err.message || "Could not send message."),
  });

  if (!sessionKey) return null;

  const canOpenPaseo = Boolean(
    navigation && openChat?.serverId && openChat?.agentId,
  );

  return (
    <Modal
      open={Boolean(sessionKey)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={sessionTitle || "Session History"}
    >
      <Modal.Content>
        <View style={{ gap: 10, maxHeight: 540 }}>
        <View style={styles.between}>
          <Text style={styles.caption}>
            {query.data?.cwd || sessionKey}
            {query.data?.status ? ` · ${query.data.status}` : ""}
          </Text>
          {canOpenPaseo && (
            <Button
              label="Open in Paseo ↗"
              variant="ghost"
              onPress={() => {
                onClose();
                navigation?.openAgent({
                  serverId: openChat!.serverId!,
                  agentId: openChat!.agentId!,
                });
              }}
              styles={styles}
            />
          )}
        </View>

        {query.isPending && (
          <Text style={styles.muted}>Loading Paseo conversation history…</Text>
        )}
        {query.isError && (
          <Failure
            message={query.error?.message || "Could not load chat history."}
            retry={() => void query.refetch()}
            styles={styles}
          />
        )}

        {query.data && (
          <ScrollView
            style={{ maxHeight: 360 }}
            contentContainerStyle={{ gap: 8, paddingVertical: 4 }}
          >
            {query.data.messages.length === 0 ? (
              <Text style={styles.muted}>
                No messages recorded in this session tail yet.
              </Text>
            ) : (
              query.data.messages.map((m, idx) => {
                const roleLabel =
                  m.role === "user"
                    ? "You"
                    : m.role === "supervisor"
                      ? "Supervisor"
                      : m.role === "error"
                        ? "Error"
                        : "Agent";
                return (
                  <View key={`${idx}-${m.at ?? idx}`} style={styles.decisionBox}>
                    <View style={styles.between}>
                      <Text style={styles.badge}>{roleLabel.toUpperCase()}</Text>
                      {Boolean(m.at) && (
                        <Text style={styles.caption}>
                          {new Date(m.at!).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </Text>
                      )}
                    </View>
                    <Markdown>{m.text}</Markdown>
                  </View>
                );
              })
            )}
          </ScrollView>
        )}

        <View style={styles.inlineReplyBox}>
          <TextInput
            accessibilityLabel="Send message to coding session"
            placeholder="Send instruction or wake this Paseo session…"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            maxLength={3000}
            value={replyText}
            onChangeText={setReplyText}
            style={styles.compactInput}
          />
          <View style={styles.row}>
            <Button
              label={sendMut.isPending ? "Sending…" : "Send / Wake Session"}
              variant="primary"
              disabled={sendMut.isPending || !replyText.trim()}
              onPress={() => sendMut.mutate(replyText.trim())}
              styles={styles}
            />
            <Button
              label="Refresh"
              variant="ghost"
              disabled={query.isFetching}
              onPress={() => void query.refetch()}
              styles={styles}
            />
          </View>
        </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

function ThemeSessionRow({
  session,
  onOpenHistory,
  onDiscussInChat,
  onRefresh,
  navigation,
  theme,
  styles,
}: {
  session: SessionItem;
  onOpenHistory: (s: SessionItem) => void;
  onDiscussInChat: (title: string, key: string) => void;
  onRefresh: () => void;
  navigation: PluginScreenProps["navigation"];
  theme: PluginScreenProps["theme"];
  styles: Styles;
}) {
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickText, setQuickText] = useState("");
  const runSupervise = useRpc(superviseThread);
  const toast = useToast();

  const sendMut = useMutation({
    mutationFn: (text: string) =>
      runSupervise({ key: session.key, action: "custom", text }),
    onSuccess: (res) => {
      toast.show(res.message || "Sent to session.", {
        variant: res.ok ? "success" : "warning",
      });
      if (res.ok) {
        setQuickText("");
        setQuickOpen(false);
        onRefresh();
      }
    },
    onError: (err) => toast.error(err.message || "Failed to message session."),
  });

  const canOpenPaseo = Boolean(
    navigation && session.openChat?.serverId && session.openChat?.agentId,
  );

  const stateBadge =
    session.state === "running"
      ? "🟢 running"
      : session.state === "error"
        ? "🔴 error"
        : session.state === "sleeping"
          ? "💤 sleeping"
          : "⚪ idle";

  const subMeta = [
    stateBadge,
    session.host,
    session.workspace,
    ...(session.prRefs ?? []).slice(0, 2),
    session.needsYouCount ? `${session.needsYouCount} needs you` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View style={styles.decisionBox}>
      <View style={styles.between}>
        <Text numberOfLines={1} style={[styles.decisionText, styles.flexShrinkText]}>
          {session.title}
        </Text>
        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenHistory(session)}
            style={styles.quickChip}
          >
            <Text style={styles.quickChipText}>Chat history</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => setQuickOpen((v) => !v)}
            style={styles.quickChip}
          >
            <Text style={styles.quickChipText}>
              {quickOpen ? "Close" : session.state === "sleeping" ? "Wake / Send" : "Send"}
            </Text>
          </Pressable>
          {canOpenPaseo && (
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                navigation?.openAgent({
                  serverId: session.openChat!.serverId!,
                  agentId: session.openChat!.agentId!,
                })
              }
              style={styles.quickChip}
            >
              <Text style={styles.quickChipText}>Open ↗</Text>
            </Pressable>
          )}
        </View>
      </View>

      <Text style={styles.caption}>{subMeta}</Text>

      {Boolean(session.snippet) && (
        <Text numberOfLines={2} style={styles.muted}>
          {session.snippet}
        </Text>
      )}

      {quickOpen && (
        <View style={styles.inlineReplyBox}>
          <TextInput
            accessibilityLabel={`Message ${session.title}`}
            placeholder="Send directive to this session…"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            maxLength={3000}
            value={quickText}
            onChangeText={setQuickText}
            style={styles.compactInput}
          />
          <View style={styles.row}>
            <Button
              label={sendMut.isPending ? "Sending…" : "Send"}
              variant="primary"
              disabled={sendMut.isPending || !quickText.trim()}
              onPress={() => sendMut.mutate(quickText.trim())}
              styles={styles}
            />
            <Button
              label="Discuss with Supervisor"
              variant="ghost"
              onPress={() => {
                setQuickOpen(false);
                onDiscussInChat(session.title, session.key);
              }}
              styles={styles}
            />
          </View>
        </View>
      )}
    </View>
  );
}

export function ThemesMapBoard({
  hostId,
  selectedProjectId,
  onSelectProject,
  onCoordinateWorkspace,
  onDiscussInChat,
  navigation,
  theme,
  styles,
}: {
  hostId: string;
  selectedProjectId: string | null;
  onSelectProject: (projectId: string | null) => void;
  onCoordinateWorkspace: (workspaceName: string) => void;
  onDiscussInChat: (title: string, key: string) => void;
  navigation: PluginScreenProps["navigation"];
  theme: PluginScreenProps["theme"];
  styles: Styles;
}) {
  const toast = useToast();
  const fetchHierarchy = useRpc(hierarchy);
  const runSyncLabels = useRpc(syncThemes);

  const [selectedThemeId, setSelectedThemeId] = useState<string | null>(null);
  const [historyModalSession, setHistoryModalSession] = useState<SessionItem | null>(null);

  useEffect(() => {
    setSelectedThemeId(null);
  }, [selectedProjectId]);

  const hierQuery = useQuery({
    queryKey: ["openagi", hostId, "hierarchy"],
    queryFn: () => fetchHierarchy({}),
    refetchInterval: 30_000,
    retry: false,
  });

  const projects = hierQuery.data?.projects ?? [];
  const activeProject = useMemo(
    () =>
      selectedProjectId
        ? projects.find((p) => p.id === selectedProjectId) ?? null
        : null,
    [projects, selectedProjectId],
  );

  const syncMut = useMutation({
    mutationFn: (project?: string) => runSyncLabels({ project }),
    onSuccess: (res) => {
      toast.show(
        res.message ||
          `Synced ${res.appliedCount} Paseo workspace label${res.appliedCount === 1 ? "" : "s"}.`,
        { variant: res.ok ? "success" : "warning" },
      );
      void hierQuery.refetch();
    },
    onError: (err) => toast.error(err.message || "Could not sync Paseo labels."),
  });

  const visibleThemes = useMemo(() => {
    if (!activeProject) return [];
    if (!selectedThemeId) return activeProject.themes;
    return activeProject.themes.filter((t) => t.id === selectedThemeId);
  }, [activeProject, selectedThemeId]);

  return (
    <View style={{ gap: 12 }}>
      {/* Top Supervisor Hierarchy Pill Bar: General Supervisor <-> Project Supervisors */}
      <View style={styles.quickChipRow}>
        <Pressable
          accessibilityRole="button"
          onPress={() => onSelectProject(null)}
          style={selectedProjectId === null ? styles.tabItemActive : styles.tabItem}
        >
          <Text
            style={
              selectedProjectId === null ? styles.tabTextActive : styles.tabText
            }
          >
            🌐 General Supervisor
          </Text>
        </Pressable>
        {projects.slice(0, 12).map((prj) => {
          const isSelected = prj.id === selectedProjectId;
          const badge =
            prj.counts.running > 0
              ? ` · ${prj.counts.running}●`
              : prj.counts.total > 0
                ? ` (${prj.counts.total})`
                : "";
          return (
            <Pressable
              key={prj.id}
              accessibilityRole="button"
              onPress={() => onSelectProject(isSelected ? null : prj.id)}
              style={isSelected ? styles.tabItemActive : styles.tabItem}
            >
              <Text style={isSelected ? styles.tabTextActive : styles.tabText}>
                {prj.name}
                {badge}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {hierQuery.isPending && (
        <Text style={styles.muted}>
          Scanning Paseo hosts, projects, workspace labels, and themes…
        </Text>
      )}
      {hierQuery.isError && (
        <Failure
          message={hierQuery.error?.message || "Could not load hierarchy."}
          retry={() => void hierQuery.refetch()}
          styles={styles}
        />
      )}

      {/* SCOPED PROJECT SUPERVISOR VIEW */}
      {activeProject ? (
        <View style={{ gap: 10 }}>
          <View style={styles.banner}>
            <View style={styles.between}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={styles.headline}>
                  {activeProject.supervisorTitle}
                </Text>
                <Text style={styles.caption}>
                  {[
                    activeProject.repo,
                    `${activeProject.counts.running} running · ${activeProject.counts.idle} idle · ${activeProject.counts.sleeping} sleeping`,
                    `${activeProject.themes.length} theme${activeProject.themes.length === 1 ? "" : "s"}`,
                    activeProject.defaultTarget?.cwd,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
              <View style={styles.row}>
                <Button
                  label="Coordinate in Chat"
                  onPress={() => onCoordinateWorkspace(activeProject.name)}
                  styles={styles}
                />
                <Button
                  label={
                    syncMut.isPending ? "Syncing…" : "🏷️ Sync Paseo Labels"
                  }
                  variant="ghost"
                  disabled={syncMut.isPending}
                  onPress={() => syncMut.mutate(activeProject.name)}
                  styles={styles}
                />
                <Button
                  label="← All Projects"
                  variant="ghost"
                  onPress={() => onSelectProject(null)}
                  styles={styles}
                />
              </View>
            </View>

            {Boolean(activeProject.overlaps?.length) && (
              <View style={styles.amberBanner}>
                {activeProject.overlaps!.map((ov, i) => (
                  <Text key={i} style={styles.amberBannerText}>
                    ⓘ {ov.detail}
                  </Text>
                ))}
              </View>
            )}
          </View>

          {activeProject.themes.length > 1 && (
            <View style={styles.quickChipRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setSelectedThemeId(null)}
                style={!selectedThemeId ? styles.primaryPill : styles.quickChip}
              >
                <Text
                  style={
                    !selectedThemeId
                      ? styles.primaryPillText
                      : styles.quickChipText
                  }
                >
                  All Themes ({activeProject.counts.total})
                </Text>
              </Pressable>
              {activeProject.themes.map((th) => {
                const selected = th.id === selectedThemeId;
                return (
                  <Pressable
                    key={th.id}
                    accessibilityRole="button"
                    onPress={() =>
                      setSelectedThemeId(selected ? null : th.id)
                    }
                    style={selected ? styles.primaryPill : styles.quickChip}
                  >
                    <Text
                      style={
                        selected ? styles.primaryPillText : styles.quickChipText
                      }
                    >
                      {th.name} ({th.counts.total})
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}

          {visibleThemes.length === 0 ? (
            <View style={styles.banner}>
              <Text style={styles.muted}>
                No sessions in {activeProject.name} yet — type below in the floating composer to start the first Paseo session in{" "}
                {activeProject.defaultTarget?.cwd ?? activeProject.name}.
              </Text>
            </View>
          ) : (
            visibleThemes.map((th) => (
              <View key={th.id} style={[styles.deckCard, { gap: 8 }]}>
                <View style={styles.between}>
                  <View style={styles.row}>
                    <View
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 5,
                        backgroundColor:
                          COLOR_HEX[th.color ?? "sky"] ?? "#38bdf8",
                      }}
                    />
                    <Text style={styles.headline}>{th.name}</Text>
                    <Text style={styles.caption}>
                      {th.source === "paseo-label"
                        ? "Paseo Label"
                        : "Auto Theme"}
                    </Text>
                  </View>
                  <Text style={styles.caption}>
                    {[
                      th.counts.running > 0
                        ? `${th.counts.running} running`
                        : null,
                      th.counts.idle > 0 ? `${th.counts.idle} idle` : null,
                      th.counts.sleeping > 0
                        ? `${th.counts.sleeping} sleeping`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </View>

                {th.sessions.map((s) => (
                  <ThemeSessionRow
                    key={s.key}
                    session={s}
                    onOpenHistory={setHistoryModalSession}
                    onDiscussInChat={onDiscussInChat}
                    onRefresh={() => void hierQuery.refetch()}
                    navigation={navigation}
                    theme={theme}
                    styles={styles}
                  />
                ))}
              </View>
            ))
          )}
        </View>
      ) : (
        /* GENERAL SUPERVISOR OVERVIEW: ALL PROJECTS + VISUAL THEMES */
        <View style={{ gap: 10 }}>
          {hierQuery.data && (
            <View style={styles.between}>
              <Text style={styles.sectionTitle}>
                ACTIVE PROJECTS & WORKSTREAM THEMES ({projects.length})
              </Text>
              <Button
                label={
                  syncMut.isPending
                    ? "Syncing Labels…"
                    : "🏷️ Sync All Paseo Theme Labels"
                }
                variant="ghost"
                disabled={syncMut.isPending}
                onPress={() => syncMut.mutate(undefined)}
                styles={styles}
              />
            </View>
          )}

          {projects.map((prj) => (
            <View key={prj.id} style={styles.deckCard}>
              <View style={styles.between}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={styles.headline}>{prj.supervisorTitle}</Text>
                  <Text style={styles.caption}>
                    {[
                      prj.repo,
                      prj.counts.running > 0
                        ? `${prj.counts.running} running`
                        : null,
                      prj.counts.idle > 0 ? `${prj.counts.idle} idle` : null,
                      prj.counts.sleeping > 0
                        ? `${prj.counts.sleeping} sleeping`
                        : null,
                      prj.counts.total === 0 ? "0 sessions (ready)" : null,
                      prj.hosts?.length
                        ? `on ${prj.hosts.map((h) => h.label).join(" + ")}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </View>
                <View style={styles.row}>
                  {prj.needsYouCount > 0 && (
                    <Text style={styles.amberBannerText}>
                      {prj.needsYouCount} waiting
                    </Text>
                  )}
                  <Button
                    label="Open Channel →"
                    variant="primary"
                    onPress={() => onSelectProject(prj.id)}
                    styles={styles}
                  />
                  <Button
                    label="Coordinate"
                    variant="ghost"
                    onPress={() => onCoordinateWorkspace(prj.name)}
                    styles={styles}
                  />
                </View>
              </View>

              {Boolean(prj.overlaps?.length) && (
                <View style={styles.amberBanner}>
                  <Text style={styles.amberBannerText}>
                    ⓘ {prj.overlaps![0]?.detail}
                  </Text>
                </View>
              )}

              {prj.themes.length > 0 && (
                <View style={styles.quickChipRow}>
                  {prj.themes.map((th) => (
                    <Pressable
                      key={th.id}
                      accessibilityRole="button"
                      onPress={() => {
                        onSelectProject(prj.id);
                        setSelectedThemeId(th.id);
                      }}
                      style={[
                        styles.quickChip,
                        { flexDirection: "row", alignItems: "center", gap: 6 },
                      ]}
                    >
                      <View
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 3.5,
                          backgroundColor:
                            COLOR_HEX[th.color ?? "sky"] ?? "#38bdf8",
                        }}
                      />
                      <Text style={styles.quickChipText}>
                        {th.name} · {th.counts.total}
                        {th.counts.running > 0 ? ` (${th.counts.running}●)` : ""}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              )}
            </View>
          ))}
        </View>
      )}

      <ChatHistoryModal
        sessionKey={historyModalSession?.key ?? null}
        sessionTitle={historyModalSession?.title ?? ""}
        openChat={historyModalSession?.openChat}
        onClose={() => setHistoryModalSession(null)}
        onSentMessage={() => void hierQuery.refetch()}
        navigation={navigation}
        hostId={hostId}
        theme={theme}
        styles={styles}
      />
    </View>
  );
}
