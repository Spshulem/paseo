import { useMemo } from "react";
import { Pressable, Text, View, type TextStyle, type ViewStyle } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";

export function useStyles(theme: PluginScreenProps["theme"]) {
  return useMemo(() => {
    const c = theme.colors;
    return {
      screen: { flex: 1, minHeight: 0, backgroundColor: c.surface0 } as ViewStyle,
      fill: { flex: 1, minHeight: 0 } as ViewStyle,
      scroll: { flex: 1, minHeight: 0 } as ViewStyle,
      scrollContent: {
        flexGrow: 1,
        paddingHorizontal: 12,
        paddingTop: 10,
        paddingBottom: 20,
        gap: 10,
      } as ViewStyle,
      headerBar: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: 8,
        paddingHorizontal: 12,
        paddingTop: 10,
        paddingBottom: 8,
        borderBottomWidth: 1,
        borderColor: c.border,
        flexShrink: 0,
      } as ViewStyle,
      tabBar: {
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface0,
        flexShrink: 0,
      } as ViewStyle,
      tabItem: {
        paddingHorizontal: 12,
        paddingVertical: 7,
        minHeight: 34,
        borderRadius: 999,
        justifyContent: "center",
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      tabItemActive: {
        paddingHorizontal: 12,
        paddingVertical: 7,
        minHeight: 34,
        borderRadius: 999,
        justifyContent: "center",
        backgroundColor: c.foreground,
      } as ViewStyle,
      tabText: {
        color: c.foregroundMuted,
        fontSize: 13,
        fontWeight: "600",
      } as TextStyle,
      tabTextActive: {
        color: c.surface0,
        fontSize: 13,
        fontWeight: "600",
      } as TextStyle,
      composerDock: {
        flexShrink: 0,
        paddingHorizontal: 12,
        paddingTop: 8,
        paddingBottom: 12,
        gap: 6,
        borderTopWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface0,
      } as ViewStyle,
      flexShrinkText: {
        flex: 1,
        minWidth: 0,
      } as TextStyle,
      row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 } as ViewStyle,
      between: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      } as ViewStyle,
      pill: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        minHeight: 32,
        borderRadius: 999,
        justifyContent: "center",
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      primaryPill: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        minHeight: 36,
        borderRadius: 999,
        justifyContent: "center",
        backgroundColor: c.foreground,
      } as ViewStyle,
      primaryPillText: {
        color: c.surface0,
        fontSize: 13,
        fontWeight: "600",
      } as TextStyle,
      secondaryPill: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        minHeight: 36,
        borderRadius: 999,
        justifyContent: "center",
        backgroundColor: c.surface2,
      } as ViewStyle,
      secondaryPillText: {
        color: c.foreground,
        fontSize: 13,
        fontWeight: "500",
      } as TextStyle,
      ghostPill: {
        paddingHorizontal: 10,
        paddingVertical: 7,
        minHeight: 34,
        borderRadius: 999,
        justifyContent: "center",
      } as ViewStyle,
      disabled: {
        opacity: 0.45,
      } as ViewStyle,
      text: { color: c.foreground, fontSize: 15, lineHeight: 21 } as TextStyle,
      headline: {
        color: c.foreground,
        fontSize: 15,
        fontWeight: "600",
        lineHeight: 20,
      } as TextStyle,
      sectionTitle: {
        color: c.foregroundMuted,
        fontSize: 12,
        fontWeight: "700",
        letterSpacing: 0.5,
        paddingTop: 4,
      } as TextStyle,
      badge: {
        color: c.foregroundMuted,
        fontSize: 11,
        fontWeight: "700",
        letterSpacing: 0.5,
      } as TextStyle,
      dangerBadge: {
        color: "#ef4444",
        fontSize: 11,
        fontWeight: "700",
        letterSpacing: 0.5,
      } as TextStyle,
      codeChip: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      linkText: {
        color: c.foreground,
        fontSize: 14,
        fontWeight: "600",
        textDecorationLine: "underline",
      } as TextStyle,
      muted: { color: c.foregroundMuted, fontSize: 13, lineHeight: 18 } as TextStyle,
      caption: { color: c.foregroundMuted, fontSize: 12, lineHeight: 16 } as TextStyle,
      banner: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 10,
        gap: 6,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      feedbackBanner: {
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      deckCard: {
        padding: 13,
        borderRadius: 14,
        gap: 9,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      decisionBox: {
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 10,
        gap: 3,
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      decisionText: {
        color: c.foreground,
        fontSize: 14,
        fontWeight: "500",
        lineHeight: 19,
      } as TextStyle,
      quickChipRow: {
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: 6,
      } as ViewStyle,
      quickChip: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 999,
        backgroundColor: c.surface0,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      quickChipText: {
        color: c.foreground,
        fontSize: 12,
        fontWeight: "500",
        lineHeight: 16,
      } as TextStyle,
      quickReplyBar: {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingTop: 4,
      } as ViewStyle,
      compactInput: {
        flex: 1,
        color: c.foreground,
        fontSize: 14,
        paddingHorizontal: 12,
        paddingVertical: 8,
        minHeight: 36,
        maxHeight: 96,
        borderRadius: 12,
        backgroundColor: c.surface0,
        borderWidth: 1,
        borderColor: c.border,
      } as TextStyle,
      inlineReplyBox: {
        gap: 8,
        paddingTop: 6,
        borderTopWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      radioGroup: {
        gap: 6,
        paddingTop: 2,
      } as ViewStyle,
      radioRow: {
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 11,
        paddingVertical: 9,
        borderRadius: 10,
        backgroundColor: c.surface0,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      radioRowSelected: {
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 11,
        paddingVertical: 9,
        borderRadius: 10,
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.foreground,
      } as ViewStyle,
      radioCircle: {
        width: 16,
        height: 16,
        borderRadius: 8,
        borderWidth: 1.5,
        borderColor: c.foregroundMuted,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      } as ViewStyle,
      radioCircleSelected: {
        width: 16,
        height: 16,
        borderRadius: 8,
        borderWidth: 1.5,
        borderColor: c.foreground,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      } as ViewStyle,
      radioDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: c.foreground,
      } as ViewStyle,
      radioLabel: {
        flex: 1,
        color: c.foreground,
        fontSize: 13.5,
        lineHeight: 18,
        fontWeight: "500",
      } as TextStyle,
      triageBar: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: 8,
        paddingHorizontal: 11,
        paddingVertical: 8,
        borderRadius: 12,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      userBubble: {
        alignSelf: "flex-end",
        maxWidth: "84%",
        paddingHorizontal: 14,
        paddingVertical: 10,
        marginVertical: 4,
        borderRadius: 16,
        backgroundColor: c.surface2,
      } as ViewStyle,
      assistantRow: {
        alignSelf: "stretch",
        paddingVertical: 6,
        marginVertical: 4,
        gap: 4,
      } as ViewStyle,
      card: {
        padding: 12,
        marginVertical: 2,
        borderRadius: 12,
        gap: 6,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      composerRow: {
        flexDirection: "row",
        alignItems: "flex-end",
        gap: 8,
      } as ViewStyle,
      input: {
        flex: 1,
        color: c.foreground,
        fontSize: 15,
        paddingHorizontal: 12,
        paddingVertical: 10,
        minHeight: 42,
        maxHeight: 132,
        borderRadius: 14,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
      } as TextStyle,
      modalSection: {
        gap: 8,
        paddingVertical: 6,
      } as ViewStyle,
      amberBanner: {
        paddingHorizontal: 11,
        paddingVertical: 8,
        borderRadius: 10,
        gap: 3,
        backgroundColor: "rgba(245, 158, 11, 0.10)",
        borderWidth: 1,
        borderColor: "rgba(245, 158, 11, 0.35)",
      } as ViewStyle,
      amberBannerText: {
        color: "#f59e0b",
        fontSize: 12,
        fontWeight: "600",
        lineHeight: 17,
      } as TextStyle,
      wideBody: {
        flex: 1,
        flexDirection: "row",
        minHeight: 0,
      } as ViewStyle,
      channelRailWrap: {
        width: 168,
        minWidth: 168,
        maxWidth: 168,
        flexGrow: 0,
        flexShrink: 0,
        borderRightWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface0,
      } as ViewStyle,
      channelRail: {
        flex: 1,
        minHeight: 0,
      } as ViewStyle,
      channelSectionLabel: {
        color: c.foregroundMuted,
        fontSize: 9.5,
        fontWeight: "700",
        letterSpacing: 0.7,
        paddingHorizontal: 8,
        paddingTop: 8,
        paddingBottom: 2,
      } as TextStyle,
      channelItem: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 7,
        gap: 4,
      } as ViewStyle,
      channelItemActive: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 7,
        gap: 4,
        backgroundColor: c.surface2,
      } as ViewStyle,
      channelText: {
        color: c.foregroundMuted,
        fontSize: 12.5,
        fontWeight: "500",
        flexShrink: 1,
      } as TextStyle,
      channelTextActive: {
        color: c.foreground,
        fontSize: 12.5,
        fontWeight: "700",
        flexShrink: 1,
      } as TextStyle,
      composerTargetRow: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        paddingHorizontal: 2,
        gap: 6,
      } as ViewStyle,
      inlineChatDrawer: {
        maxHeight: 270,
        flexShrink: 0,
        borderTopWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
      } as ViewStyle,
      inlineChatHeader: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderBottomWidth: 1,
        borderColor: c.border,
        gap: 8,
      } as ViewStyle,
      inlineChatScroll: {
        flex: 1,
        minHeight: 0,
      } as ViewStyle,
      modelPickerBox: {
        padding: 8,
        borderRadius: 10,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
        gap: 6,
      } as ViewStyle,
      modelChipBtn: {
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 999,
        backgroundColor: c.surface2,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      modelChipBtnActive: {
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 999,
        backgroundColor: c.foreground,
        borderWidth: 1,
        borderColor: c.foreground,
      } as ViewStyle,
      modelChipText: {
        color: c.foreground,
        fontSize: 11.5,
        fontWeight: "600",
      } as TextStyle,
      modelChipTextActive: {
        color: c.surface0,
        fontSize: 11.5,
        fontWeight: "700",
      } as TextStyle,
      thinkingCard: {
        padding: 12,
        marginVertical: 4,
        borderRadius: 12,
        gap: 6,
        backgroundColor: c.surface1,
        borderWidth: 1,
        borderColor: c.border,
      } as ViewStyle,
      thinkingHeaderRow: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: 8,
      } as ViewStyle,
      thinkingStatusRow: {
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        flex: 1,
        minWidth: 0,
      } as ViewStyle,
      thinkingDot: {
        color: c.foreground,
        fontSize: 12,
        fontWeight: "700",
      } as TextStyle,
      thinkingStageText: {
        color: c.foreground,
        fontSize: 12.5,
        fontWeight: "600",
        flexShrink: 1,
      } as TextStyle,
      stepRow: {
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 2,
      } as ViewStyle,
      stepText: {
        color: c.foregroundMuted,
        fontSize: 12,
        lineHeight: 16,
        flexShrink: 1,
      } as TextStyle,
      errorBubble: {
        padding: 12,
        marginVertical: 4,
        borderRadius: 12,
        gap: 8,
        backgroundColor: "rgba(239, 68, 68, 0.08)",
        borderWidth: 1,
        borderColor: "rgba(239, 68, 68, 0.35)",
      } as ViewStyle,
      errorBubbleText: {
        color: "#ef4444",
        fontSize: 13.5,
        lineHeight: 19,
        fontWeight: "500",
      } as TextStyle,
    };
  }, [theme]);
}

export type Styles = ReturnType<typeof useStyles>;

export function Button({
  label,
  onPress,
  styles,
  variant = "secondary",
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  styles: Styles;
  variant?: "primary" | "secondary" | "ghost";
  disabled?: boolean;
}) {
  const box =
    variant === "primary"
      ? styles.primaryPill
      : variant === "ghost"
        ? styles.ghostPill
        : styles.secondaryPill;
  const labelStyle =
    variant === "primary"
      ? styles.primaryPillText
      : variant === "ghost"
        ? styles.muted
        : styles.secondaryPillText;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      style={disabled ? [box, styles.disabled] : box}
      onPress={onPress}
    >
      <Text style={labelStyle}>{label}</Text>
    </Pressable>
  );
}

export function Failure({
  message,
  retry,
  styles,
}: {
  message?: string;
  retry: () => void;
  styles: Styles;
}) {
  if (!message) return null;
  return (
    <View style={styles.card}>
      <Text accessibilityRole="alert" style={styles.text}>
        {message}
      </Text>
      <View style={styles.row}>
        <Button styles={styles} label="Retry connection" onPress={retry} />
      </View>
    </View>
  );
}

export function newMessageId() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const value = Math.floor(Math.random() * 16);
    return (c === "x" ? value : (value & 3) | 8).toString(16);
  });
}

export function formatActivePill(summary?: {
  running: number;
  waitingCi: number;
  total: number;
}): string {
  if (!summary) return "Loading…";
  const parts: string[] = [];
  if (summary.running > 0) parts.push(`${summary.running} running`);
  if (summary.waitingCi > 0) parts.push(`${summary.waitingCi} CI`);
  if (parts.length > 0) return parts.join(" · ");
  return summary.total > 0 ? `${summary.total} watched` : "0 active";
}
