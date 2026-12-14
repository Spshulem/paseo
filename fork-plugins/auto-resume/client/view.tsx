import { useCallback, useMemo } from "react";
import { Text, View, Pressable, type TextStyle, type ViewStyle } from "react-native";
import {
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import {
  useRpc,
  type PluginSurfaceProps,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  status,
  cancel,
  enable,
  setFallback,
  type FallbackChat,
  type RetryView,
} from "../shared/contracts";

function useStyles(theme: PluginSurfaceProps["theme"]) {
  return useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: 16,
        gap: 12,
        backgroundColor: theme.colors.surface0,
      } satisfies ViewStyle,
      row: { paddingVertical: 12, gap: 8 } satisfies ViewStyle,
      text: { color: theme.colors.foreground, fontSize: 15, lineHeight: 21 } satisfies TextStyle,
      muted: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
      } satisfies TextStyle,
      button: {
        minHeight: 44,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderRadius: 24,
        backgroundColor: theme.colors.surface2,
        alignSelf: "flex-start",
      } satisfies ViewStyle,
    }),
    [theme],
  );
}
type Styles = ReturnType<typeof useStyles>;
interface ButtonProps {
  label: string;
  onPress: () => void;
  styles: Styles;
  disabled?: boolean;
}
function Button({ label, onPress, styles, disabled }: ButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={styles.button}
    >
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
}
function description(record: RetryView) {
  if (record.state === "waiting" && record.fallback) return record.note;
  if (record.state === "waiting") {
    const at = new Date(record.nextAt).toLocaleString();
    return record.timing === "provider" ? `Resumes after ${at}` : `Next retry: ${at}`;
  }
  return record.note;
}
interface RetryProps {
  record: RetryView;
  styles: Styles;
  navigation?: PluginSurfaceProps["navigation"];
  serverId?: string;
}
function Retry({ record, styles, navigation, serverId }: RetryProps) {
  const cancelRpc = useRpc(cancel);
  const query = useQueryClient();
  const action = useMutation({
    mutationFn: () => cancelRpc({ id: record.id }),
    onSuccess: () => query.invalidateQueries({ queryKey: ["auto-resume"] }),
  });
  const { mutate } = action;
  const onCancel = useCallback(() => mutate(), [mutate]);
  const open = useCallback(() => {
    if (navigation && serverId) navigation.openAgent({ agentId: record.agentId, serverId });
  }, [navigation, serverId, record.agentId]);
  return (
    <View style={styles.row}>
      <Text style={styles.text}>{record.title}</Text>
      <Text style={styles.muted}>
        {record.provider} · {record.reason.replace("_", " ")} · {record.attempts} resumes sent
      </Text>
      <Text style={styles.text}>{description(record)}</Text>
      {record.state === "waiting" && (
        <>
          <Text style={styles.muted}>{record.note}</Text>
          <Button
            styles={styles}
            label={action.isPending ? "Canceling…" : "Cancel resume"}
            disabled={action.isPending || action.isSuccess}
            onPress={onCancel}
          />
        </>
      )}
      {record.fallback && (
        <Text style={styles.muted}>
          Fallback: {record.fallback.home} → {record.fallback.current} (
          {record.fallback.reason.replace("_", " ")}) since{" "}
          {new Date(record.fallback.switchedAt).toLocaleString()}
        </Text>
      )}
      {action.isSuccess && <Text style={styles.muted}>Automatic resume canceled.</Text>}
      {action.error && (
        <Text accessibilityRole="alert" style={styles.text}>
          {action.error.message}
        </Text>
      )}
      {navigation && <Button styles={styles} label="Open chat" onPress={open} />}
    </View>
  );
}
const EMPTY: RetryView[] = [];
const NO_CHATS: FallbackChat[] = [];
interface FallbackChatRowProps {
  chat: FallbackChat;
  styles: Styles;
  navigation?: PluginSurfaceProps["navigation"];
  serverId: string;
}
function FallbackChatRow({ chat, styles, navigation, serverId }: FallbackChatRowProps) {
  const open = useCallback(() => {
    if (navigation) navigation.openAgent({ agentId: chat.agentId, serverId });
  }, [navigation, serverId, chat.agentId]);
  return (
    <View style={styles.row}>
      <Text style={styles.text}>{chat.title}</Text>
      <Text style={styles.muted}>
        On {chat.current}
        {chat.currentModel ? ` ${chat.currentModel}` : ""} (home {chat.home}) ·{" "}
        {chat.reason.replace("_", " ")} · since {new Date(chat.switchedAt).toLocaleString()}
      </Text>
      {navigation && <Button styles={styles} label="Open chat" onPress={open} />}
    </View>
  );
}
export function ResumeSettings({ host, theme, navigation }: PluginSurfaceProps) {
  const styles = useStyles(theme);
  const getStatus = useRpc(status);
  const setEnabled = useRpc(enable);
  const query = useQueryClient();
  const current = useQuery({
    queryKey: ["auto-resume", host.id],
    queryFn: () => getStatus({}),
    refetchInterval: 15_000,
    retry: false,
  });
  const setFallbackRpc = useRpc(setFallback);
  const fallbackToggle = useMutation({
    mutationFn: (value: boolean) => setFallbackRpc({ enabled: value }),
    onSuccess: () => query.invalidateQueries({ queryKey: ["auto-resume"] }),
  });
  const { mutate: fallbackMutate } = fallbackToggle;
  const onFallbackToggle = useCallback((value: boolean) => fallbackMutate(value), [fallbackMutate]);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => setEnabled({ enabled }),
    onSuccess: () => query.invalidateQueries({ queryKey: ["auto-resume"] }),
  });
  const { mutate: toggleMutate } = toggle;
  const enabled = current.data?.enabled ?? false;
  const onToggle = useCallback((value: boolean) => toggleMutate(value), [toggleMutate]);
  const { refetch } = current;
  const refresh = useCallback(() => {
    void refetch();
  }, [refetch]);
  const rows = useMemo(() => {
    const entries = current.data?.retries ?? EMPTY;
    return [...entries].sort(
      (a, b) =>
        Number(b.state === "waiting") - Number(a.state === "waiting") || b.nextAt - a.nextAt,
    );
  }, [current.data]);
  const fallback = current.data?.fallback;
  const order = useMemo(
    () => fallback?.config.priority.map((p) => `${p.provider} ${p.model}`).join(" → ") ?? "",
    [fallback],
  );
  const fallbackChats = fallback?.chats ?? NO_CHATS;
  return (
    <SettingsSection title="Auto-resume">
      <Text style={styles.text}>
        Temporary Claude, Codex and Antigravity limits resume in the same chat, even when this app
        is closed.
      </Text>
      <Text style={styles.muted}>
        Known reset times are respected. Without one, retries slow down automatically. Use Cancel
        resume to keep a chat paused. Starting a new turn or archiving cancels its pending retry.
      </Text>
      <SettingsCard>
        {current.data && (
          <SettingsSwitch
            label="Resume after temporary limits"
            hint={
              toggle.isPending
                ? "Saving…"
                : "Turning this off cancels pending resumes on this host."
            }
            value={enabled}
            disabled={toggle.isPending}
            onValueChange={onToggle}
          />
        )}
        <SettingsAction
          label="Scheduled resumes"
          actionLabel={current.isFetching ? "Refreshing…" : "Refresh"}
          disabled={current.isFetching}
          onPress={refresh}
        />
      </SettingsCard>
      {fallback && (
        <SettingsCard>
          <SettingsSwitch
            label="Fall back to another provider"
            hint={
              fallbackToggle.isPending
                ? "Saving…"
                : (fallback.reason ??
                  `Order: ${order}. Chats return to a higher provider after it resets.`)
            }
            value={fallback.config.enabled}
            disabled={fallbackToggle.isPending || !fallback.supported}
            onValueChange={onFallbackToggle}
          />
        </SettingsCard>
      )}
      {fallback?.error && (
        <Text accessibilityRole="alert" style={styles.text}>
          {fallback.error}
        </Text>
      )}
      {fallbackChats.map((chat) => (
        <FallbackChatRow
          key={chat.agentId}
          chat={chat}
          styles={styles}
          navigation={navigation}
          serverId={host.id}
        />
      ))}
      {(current.error || toggle.error || fallbackToggle.error || current.data?.error) && (
        <Text accessibilityRole="alert" style={styles.text}>
          {current.error?.message ??
            toggle.error?.message ??
            fallbackToggle.error?.message ??
            current.data?.error}
        </Text>
      )}
      {current.data && rows.length === 0 && (
        <Text style={styles.muted}>
          No limit retries scheduled. New temporary limit errors will appear here.
        </Text>
      )}
      {rows.map((record) => (
        <Retry
          key={record.id}
          record={record}
          styles={styles}
          navigation={navigation}
          serverId={host.id}
        />
      ))}
    </SettingsSection>
  );
}
export function ResumeNotice({ item, theme }: PluginTimelineItemProps<RetryView>) {
  const styles = useStyles(theme);
  return <Retry record={item.data} styles={styles} />;
}
