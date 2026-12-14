import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Pressable,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView as NativeScrollView,
  type TextInput as NativeTextInput,
} from "react-native";
import { Markdown, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import {
  approveChatAction,
  delivery,
  history,
  type ImageAttachment,
  modelsList,
  send,
} from "../shared/contracts";
import {
  canPickWebImages,
  ImageStrip,
  mergeImageAttachments,
  openImageFilePicker,
  useClipboardImagePaste,
} from "./image-attachments";
import { Button, Failure, newMessageId, type Styles } from "./ui";

export type WorkbenchTab = "needs" | "themes" | "tasks" | "active" | "chat";

type Message = RpcOutput<typeof history>["messages"][number];
type DeliverySnapshot = RpcOutput<typeof delivery>;
type ModelOption = RpcOutput<typeof modelsList>["models"][number];
const EMPTY: Message[] = [];
const EMPTY_STEPS: string[] = [];
const FALLBACK_MODELS: ModelOption[] = [
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", description: "Flagship reasoning & coordination" },
  { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", description: "Fast deep coordination" },
  { id: "gpt-6-luna", label: "GPT-6 Luna", description: "Ultra-fast, low-cost triage" },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", description: "Balanced general coordinator" },
  { id: "gpt-5.4", label: "GPT-5.4", description: "Standard Responses coordinator" },
  { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", description: "Lightweight & fast" },
  { id: "gpt-4.1", label: "GPT-4.1", description: "Fast non-reasoning fallback" },
];
const STARTERS = [
  "Catch me up on my coding agents",
  "A customer hit a bug: ",
  "Which PRs are ready to merge?",
];
const SPINNER_GLYPHS = ["●", "◐", "◓", "◑"] as const;

function LiveTurnStatusRow({
  pending,
  elapsedSec,
  stage,
  steps,
  streamingText,
  model,
  failedError,
  onRetryFailed,
  onDismissFailed,
  trailingUnanswered,
  onRetryTrailing,
  styles,
}: {
  pending: boolean;
  elapsedSec: number;
  stage: string | null | undefined;
  steps: string[];
  streamingText: string | null | undefined;
  model: string | null | undefined;
  failedError: string | null;
  onRetryFailed: () => void;
  onDismissFailed: () => void;
  trailingUnanswered: Message | null;
  onRetryTrailing: () => void;
  styles: Styles;
}) {
  if (pending) {
    const glyph = SPINNER_GLYPHS[elapsedSec % SPINNER_GLYPHS.length] ?? "●";
    const statusLabel = stage?.trim() || "Thinking…";
    const metaLabel = [model || null, `${elapsedSec}s`].filter(Boolean).join(" · ");
    return (
      <View style={styles.thinkingCard} accessibilityLiveRegion="polite">
        <View style={styles.thinkingHeaderRow}>
          <View style={styles.thinkingStatusRow}>
            <Text style={styles.thinkingDot}>{glyph}</Text>
            <Text numberOfLines={2} style={styles.thinkingStageText}>
              {statusLabel}
            </Text>
          </View>
          <Text style={styles.caption}>{metaLabel}</Text>
        </View>
        {steps.map((step, idx) => (
          <View key={`${idx}-${step}`} style={styles.stepRow}>
            <Text style={styles.stepText}>✓ {step}</Text>
          </View>
        ))}
        {Boolean(streamingText?.trim()) && (
          <View style={{ paddingTop: 2 }}>
            <Markdown>{streamingText!}</Markdown>
          </View>
        )}
      </View>
    );
  }
  if (failedError) {
    return (
      <View style={styles.errorBubble} accessibilityRole="alert">
        <Text style={styles.dangerBadge}>Supervisor · Request failed</Text>
        <Text selectable style={styles.errorBubbleText}>
          {failedError}
        </Text>
        <View style={styles.row}>
          <Button label="↻ Retry" variant="primary" onPress={onRetryFailed} styles={styles} />
          <Button label="Dismiss" variant="ghost" onPress={onDismissFailed} styles={styles} />
        </View>
      </View>
    );
  }
  if (trailingUnanswered) {
    return (
      <View style={styles.banner}>
        <View style={styles.between}>
          <Text style={[styles.caption, styles.flexShrinkText]}>
            No supervisor reply yet for this message.
          </Text>
          <Button
            label="↻ Retry with Supervisor"
            variant="secondary"
            onPress={onRetryTrailing}
            styles={styles}
          />
        </View>
      </View>
    );
  }
  return null;
}

function MessageRow({
  item,
  styles,
  showChannelTag,
  approvePending,
  onApproveAction,
  navigation,
}: {
  item: Message;
  styles: Styles;
  showChannelTag: boolean;
  approvePending: boolean;
  onApproveAction: (actionId: string) => void;
  navigation: PluginScreenProps["navigation"];
}) {
  if (item.role === "user") {
    return (
      <View style={styles.userBubble}>
        {Boolean(item.images?.length) && (
          <ImageStrip images={item.images!} styles={styles} compact />
        )}
        <Text selectable style={styles.text}>
          {item.text}
        </Text>
      </View>
    );
  }
  const metaParts = [
    "Supervisor",
    item.model ? item.model : null,
    showChannelTag && item.channel && item.channel !== "general" ? `#${item.channel}` : null,
  ].filter(Boolean);
  return (
    <View style={styles.assistantRow}>
      <Text style={styles.caption}>{metaParts.join(" · ")}</Text>
      <Markdown>{item.text}</Markdown>
      {Boolean(item.pendingAction && !item.pendingAction.executed) && (
        <View style={styles.row}>
          <Button
            label={approvePending ? "Sending…" : `✓ Approve & Send (${item.pendingAction!.label})`}
            variant="primary"
            disabled={approvePending}
            onPress={() => onApproveAction(item.pendingAction!.id)}
            styles={styles}
          />
        </View>
      )}
      {Boolean(item.sessionLinks?.length) && (
        <View style={styles.row}>
          {item
            .sessionLinks!.filter((lnk): lnk is NonNullable<typeof lnk> =>
              Boolean(lnk?.serverId && lnk.agentId && navigation),
            )
            .map((lnk, idx) => (
              <Button
                key={`${lnk.serverId}-${lnk.agentId}-${idx}`}
                label={lnk.label || "Open in Paseo ↗"}
                variant="secondary"
                onPress={() =>
                  navigation?.openAgent({
                    serverId: lnk.serverId!,
                    agentId: lnk.agentId!,
                  })
                }
                styles={styles}
              />
            ))}
        </View>
      )}
    </View>
  );
}

interface Props extends PluginScreenProps {
  styles: Styles;
  activeTab: WorkbenchTab;
  onOpenChatTab: () => void;
  draft: string;
  setDraft: (text: string) => void;
  focusedCardId: string | null;
  focusedHeadline: string | null;
  onClearFocus: () => void;
  focusRequest: number;
  topSlot?: ReactNode;
  tabContentSlot?: ReactNode;
  sidebarSlot?: ReactNode;
  activeProjectTarget?: { id: string; name: string } | null;
  selectedModel: string;
  modelOptions: ModelOption[];
  onSelectModel: (model: string) => void;
  autoApproveEnabled?: boolean;
  revision: number;
}

export function Chat({
  host,
  theme,
  layout,
  navigation,
  styles,
  activeTab,
  onOpenChatTab,
  draft,
  setDraft,
  focusedCardId,
  focusedHeadline,
  onClearFocus,
  focusRequest,
  topSlot,
  tabContentSlot,
  sidebarSlot,
  activeProjectTarget,
  selectedModel,
  modelOptions,
  onSelectModel,
  autoApproveEnabled = true,
  revision,
}: Props) {
  const inputRef = useRef<NativeTextInput>(null);
  const scrollRef = useRef<NativeScrollView>(null);
  const drawerScrollRef = useRef<NativeScrollView>(null);
  const nearBottomRef = useRef(true);
  const initialScrolledRef = useRef(false);
  const lastTailIdRef = useRef<string | null>(null);
  const lastScrollSigRef = useRef<string>("");
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const rollbackRef = useRef<{ id: string; text: string; images: ImageAttachment[] } | null>(null);
  const [attachedImages, setAttachedImages] = useState<ImageAttachment[]>([]);
  const [drawerExpanded, setDrawerExpanded] = useState(true);
  const [drawerManualOpen, setDrawerManualOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [optimisticMsg, setOptimisticMsg] = useState<Message | null>(null);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [liveDelivery, setLiveDelivery] = useState<DeliverySnapshot | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [dismissedFailureId, setDismissedFailureId] = useState<string | null>(null);
  const toast = useToast();

  const getHistory = useRpc(history);
  const submit = useRpc(send);
  const getDelivery = useRpc(delivery);
  const runApproveAction = useRpc(approveChatAction);
  const supportsImagePicker = useMemo(() => canPickWebImages(), []);
  const currentChannel =
    activeTab === "themes" && activeProjectTarget ? activeProjectTarget.name : "general";
  const currentProjectName =
    activeTab === "themes" && activeProjectTarget ? activeProjectTarget.name : undefined;
  const availableModels = modelOptions.length > 0 ? modelOptions : FALLBACK_MODELS;
  const currentModelLabel =
    availableModels.find((m) => m.id === selectedModel)?.label || selectedModel;

  const handlePickedImages = useCallback((added: ImageAttachment[]) => {
    setAttachedImages((prev) => mergeImageAttachments(prev, added));
  }, []);

  useClipboardImagePaste({
    enabled: true,
    onPasteImages: handlePickedImages,
    onError: (msg) => toast.error(msg),
  });

  const chat = useInfiniteQuery({
    queryKey: ["openagi", host.id, "history", currentChannel],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => getHistory({ before: pageParam, channel: currentChannel }),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
    refetchInterval: 15000,
    retry: false,
  });

  const { refetch } = chat;

  useEffect(() => {
    if (revision > 1) void refetch();
  }, [revision, refetch]);

  useEffect(() => {
    initialScrolledRef.current = false;
    lastTailIdRef.current = null;
    lastScrollSigRef.current = "";
    setLiveDelivery(null);
    setActiveTurnId(null);
    setStartedAt(null);
    setDismissedFailureId(null);
  }, [currentChannel]);

  useEffect(() => {
    if (focusRequest > 0) {
      setDrawerExpanded(true);
      setDrawerManualOpen(true);
      inputRef.current?.focus();
    }
  }, [focusRequest]);

  const sent = useMutation({
    mutationFn: (input: {
      id: string;
      text: string;
      focusedCardId?: string;
      channel?: string;
      project?: string;
      model?: string;
      images?: ImageAttachment[];
    }) => submit(input),
    onSuccess: () => {
      rollbackRef.current = null;
      nearBottomRef.current = true;
      setDrawerExpanded(true);
      setDrawerManualOpen(true);
      void refetch();
    },
    onError: (err) => {
      const rb = rollbackRef.current;
      rollbackRef.current = null;
      if (rb) {
        if (!draftRef.current.trim()) setDraft(rb.text);
        setAttachedImages((prev) => (prev.length > 0 ? prev : rb.images));
        setOptimisticMsg((prev) => (prev?.id === rb.id ? null : prev));
        setActiveTurnId((prev) => (prev === rb.id ? null : prev));
        setLiveDelivery((prev) => (prev?.id === rb.id ? null : prev));
        setStartedAt(null);
      }
      toast.error(err.message || "Could not send message.");
    },
    retry: false,
  });

  const approveMutation = useMutation({
    mutationFn: (actionId: string) => runApproveAction({ actionId }),
    onSuccess: (res) => {
      toast.show(res.message || "Approved and sent.", {
        variant: res.ok ? "success" : "warning",
      });
      void refetch();
    },
    onError: (err) => toast.error(err.message || "Could not approve action."),
  });

  const receipt = useQuery({
    queryKey: ["openagi", host.id, "delivery", currentChannel],
    queryFn: () => getDelivery({ channel: currentChannel }),
    refetchInterval: (query) =>
      ["queued", "sending"].includes(query.state.data?.state ?? "") ? 2000 : 10000,
  });
  const { refetch: refetchDelivery } = receipt;

  useEffect(() => {
    const data = receipt.data;
    if (!data?.id) return;
    if (
      data.channel &&
      currentChannel !== "general" &&
      data.channel.toLowerCase() !== currentChannel.toLowerCase()
    ) {
      return;
    }
    setLiveDelivery((prev) => {
      if (prev && prev.id === data.id && (prev.seq ?? 0) > (data.seq ?? 0)) {
        return prev;
      }
      return data;
    });
    if (data.state === "queued" || data.state === "sending") {
      setActiveTurnId(data.id);
      setStartedAt((prev) => prev ?? Date.now());
    }
  }, [receipt.data, currentChannel]);

  useEffect(() => {
    if (receipt.data?.state === "sent") void refetch();
  }, [receipt.data?.state, refetch]);

  const effectiveDelivery = useMemo(() => {
    if (liveDelivery && receipt.data && liveDelivery.id === receipt.data.id) {
      return (liveDelivery.seq ?? 0) >= (receipt.data.seq ?? 0) ? liveDelivery : receipt.data;
    }
    return liveDelivery ?? receipt.data ?? null;
  }, [liveDelivery, receipt.data]);

  const liveSeqRef = useRef(0);
  liveSeqRef.current = effectiveDelivery?.seq ?? 0;
  const isMutatingRef = useRef(false);
  isMutatingRef.current = sent.isPending;
  const sentAtRef = useRef(0);

  const isStreamingTurn =
    Boolean(activeTurnId) ||
    effectiveDelivery?.state === "queued" ||
    effectiveDelivery?.state === "sending";

  useEffect(() => {
    if (!isStreamingTurn) return;
    let active = true;
    let seq = liveSeqRef.current;
    const targetId = activeTurnId ?? effectiveDelivery?.id ?? undefined;
    const poll = async () => {
      while (active) {
        try {
          const next = await getDelivery({
            ...(targetId ? { id: targetId } : {}),
            channel: currentChannel,
            sinceSeq: seq,
          });
          if (!active) break;
          if (
            !next.id &&
            targetId &&
            (isMutatingRef.current || Date.now() - sentAtRef.current < 2500)
          ) {
            await new Promise((resolve) => setTimeout(resolve, 120));
            continue;
          }
          setLiveDelivery(next);
          if (typeof next.seq === "number") {
            seq = next.seq;
          } else {
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          if (next.state === "sent") {
            await refetch();
            if (!active) break;
            setActiveTurnId(null);
            setStartedAt(null);
            void refetchDelivery();
            break;
          }
          if (next.state === "failed" || next.state === "uncertain") {
            setActiveTurnId(null);
            setStartedAt(null);
            await refetch();
            break;
          }
          if (!next.id) {
            setActiveTurnId(null);
            setStartedAt(null);
            break;
          }
        } catch {
          if (!active) break;
          await new Promise((resolve) => setTimeout(resolve, 1200));
        }
      }
    };
    void poll();
    return () => {
      active = false;
    };
  }, [
    isStreamingTurn,
    activeTurnId,
    currentChannel,
    effectiveDelivery?.id,
    getDelivery,
    refetch,
    refetchDelivery,
  ]);

  const messages = useMemo(() => {
    if (!chat.data) return EMPTY;
    return [
      ...new Map(
        chat.data.pages
          .slice()
          .reverse()
          .flatMap((page) => page.messages)
          .map((m) => [m.id, m]),
      ).values(),
    ];
  }, [chat.data]);

  useEffect(() => {
    if (optimisticMsg && messages.some((m) => m.id === optimisticMsg.id)) {
      setOptimisticMsg(null);
    }
  }, [messages, optimisticMsg]);

  const displayMessages = useMemo(() => {
    if (!optimisticMsg) return messages;
    if (
      optimisticMsg.channel &&
      optimisticMsg.channel !== "general" &&
      currentChannel !== "general" &&
      optimisticMsg.channel.toLowerCase() !== currentChannel.toLowerCase()
    ) {
      return messages;
    }
    if (messages.some((m) => m.id === optimisticMsg.id)) return messages;
    return [...messages, optimisticMsg];
  }, [messages, optimisticMsg, currentChannel]);

  const pending =
    sent.isPending ||
    Boolean(activeTurnId) ||
    ["queued", "sending"].includes(effectiveDelivery?.state ?? "");

  useEffect(() => {
    if (!pending) {
      setElapsedSec(0);
      return;
    }
    const origin = startedAt ?? Date.now();
    setElapsedSec(Math.max(0, Math.floor((Date.now() - origin) / 1000)));
    const id = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - origin) / 1000)));
    }, 1000);
    return () => clearInterval(id);
  }, [pending, startedAt]);

  const failedIdx = effectiveDelivery?.id
    ? displayMessages.findIndex((m) => m.id === effectiveDelivery.id)
    : -1;
  const answeredAfterFailure =
    failedIdx >= 0 && displayMessages.slice(failedIdx + 1).some((m) => m.role === "assistant");
  const failedError =
    !pending &&
    (effectiveDelivery?.state === "failed" || effectiveDelivery?.state === "uncertain") &&
    effectiveDelivery.id &&
    effectiveDelivery.id !== dismissedFailureId &&
    !answeredAfterFailure
      ? effectiveDelivery.error || "Supervisor request failed."
      : null;

  const lastMessage =
    displayMessages.length > 0 ? displayMessages[displayMessages.length - 1]! : null;
  const trailingUnanswered =
    !pending && !failedError && !receipt.isPending && lastMessage?.role === "user"
      ? lastMessage
      : null;

  const tailId = lastMessage?.id ?? null;
  const liveScrollSig = `${displayMessages.length}:${tailId ?? ""}:${effectiveDelivery?.seq ?? 0}:${effectiveDelivery?.streamingText?.length ?? 0}:${effectiveDelivery?.steps?.length ?? 0}:${pending ? "1" : "0"}:${failedError ? "err" : ""}`;

  useEffect(() => {
    if (!tailId && !pending) return;
    if (!initialScrolledRef.current && tailId) {
      initialScrolledRef.current = true;
      lastTailIdRef.current = tailId;
      lastScrollSigRef.current = liveScrollSig;
      setTimeout(() => {
        if (activeTab === "chat") scrollRef.current?.scrollToEnd({ animated: false });
        else drawerScrollRef.current?.scrollToEnd({ animated: false });
      }, 40);
      return;
    }
    if (lastTailIdRef.current !== tailId || lastScrollSigRef.current !== liveScrollSig) {
      lastTailIdRef.current = tailId;
      lastScrollSigRef.current = liveScrollSig;
      if (nearBottomRef.current || activeTab !== "chat") {
        setTimeout(() => {
          if (activeTab === "chat") scrollRef.current?.scrollToEnd({ animated: true });
          else drawerScrollRef.current?.scrollToEnd({ animated: true });
        }, 40);
      }
    }
  }, [activeTab, tailId, pending, liveScrollSig]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (activeTab !== "chat") return;
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
      nearBottomRef.current = distanceFromBottom < 120;
    },
    [activeTab],
  );

  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);

  const { fetchNextPage } = chat;
  const older = useCallback(() => {
    void fetchNextPage();
  }, [fetchNextPage]);

  const { mutate } = sent;
  const onSend = useCallback(() => {
    const trimmed = draft.trim();
    if (!trimmed && attachedImages.length === 0) return;
    const msgId = newMessageId();
    const savedDraft = draft;
    const savedImages = attachedImages;
    const displayText = trimmed || "(Attached screenshot)";
    const cardFocus = focusedCardId ?? undefined;

    rollbackRef.current = { id: msgId, text: savedDraft, images: savedImages };
    setDismissedFailureId(null);
    setOptimisticMsg({
      id: msgId,
      role: "user",
      text: displayText,
      at: new Date().toISOString(),
      channel: currentChannel,
      ...(savedImages.length > 0
        ? {
            images: savedImages.map((img, i) => ({
              id: img.id ?? `img-${i}`,
              name: img.name ?? `Image ${i + 1}`,
              mimeType: img.mimeType,
            })),
          }
        : {}),
    });
    setLiveDelivery({
      id: msgId,
      state: "sending",
      error: null,
      seq: 0,
      channel: currentChannel,
      model: selectedModel,
      stage: "Thinking…",
      steps: [],
      streamingText: null,
      userText: displayText,
    });
    setActiveTurnId(msgId);
    setStartedAt(Date.now());
    sentAtRef.current = Date.now();
    setDraft("");
    setAttachedImages([]);
    nearBottomRef.current = true;
    setDrawerExpanded(true);
    setDrawerManualOpen(true);

    mutate({
      id: msgId,
      text: savedDraft,
      ...(cardFocus ? { focusedCardId: cardFocus } : {}),
      channel: currentChannel,
      ...(currentProjectName ? { project: currentProjectName } : {}),
      model: selectedModel,
      ...(savedImages.length > 0 ? { images: savedImages } : {}),
    });
  }, [
    mutate,
    draft,
    focusedCardId,
    currentChannel,
    currentProjectName,
    selectedModel,
    attachedImages,
    setDraft,
  ]);

  const retryMessage = useCallback(
    (msgId: string, msgText: string) => {
      rollbackRef.current = null;
      setDismissedFailureId(null);
      setLiveDelivery({
        id: msgId,
        state: "sending",
        error: null,
        seq: 0,
        channel: currentChannel,
        model: selectedModel,
        stage: "Thinking…",
        steps: [],
        streamingText: null,
        userText: msgText,
      });
      setActiveTurnId(msgId);
      setStartedAt(Date.now());
      sentAtRef.current = Date.now();
      nearBottomRef.current = true;
      setDrawerExpanded(true);
      setDrawerManualOpen(true);
      mutate({
        id: msgId,
        text: msgText,
        ...(focusedCardId ? { focusedCardId } : {}),
        channel: currentChannel,
        ...(currentProjectName ? { project: currentProjectName } : {}),
        model: selectedModel,
      });
    },
    [mutate, focusedCardId, currentChannel, currentProjectName, selectedModel],
  );

  const onRetryFailed = useCallback(() => {
    if (!effectiveDelivery?.id) return;
    const retryText =
      effectiveDelivery.userText || (failedIdx >= 0 ? displayMessages[failedIdx]?.text : "") || "";
    if (!retryText.trim()) return;
    retryMessage(effectiveDelivery.id, retryText);
  }, [effectiveDelivery, failedIdx, displayMessages, retryMessage]);

  const onDismissFailed = useCallback(() => {
    if (effectiveDelivery?.id) setDismissedFailureId(effectiveDelivery.id);
  }, [effectiveDelivery?.id]);

  const onRetryTrailing = useCallback(() => {
    if (!trailingUnanswered) return;
    retryMessage(trailingUnanswered.id, trailingUnanswered.text);
  }, [trailingUnanswered, retryMessage]);

  const disabled = (!draft.trim() && attachedImages.length === 0) || pending || chat.isError;
  const failure = chat.error?.message || receipt.error?.message;
  const showInlineDrawer =
    activeTab !== "chat" &&
    drawerExpanded &&
    (displayMessages.length > 0 || pending || Boolean(failedError) || drawerManualOpen);
  const minimizedStatusText =
    activeTab !== "chat" && !showInlineDrawer && pending
      ? `${SPINNER_GLYPHS[elapsedSec % SPINNER_GLYPHS.length] ?? "●"} ${effectiveDelivery?.stage || "Thinking…"}`
      : "";

  return (
    <View style={!layout.compact && sidebarSlot ? styles.wideBody : styles.fill}>
      {!layout.compact ? sidebarSlot : null}
      <View style={styles.fill}>
        <ScrollView
          ref={scrollRef}
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={layout.platform === "ios" ? "interactive" : "on-drag"}
          onScroll={handleScroll}
          scrollEventThrottle={64}
        >
          {topSlot}

          {activeTab === "chat" ? (
            <>
              <Failure message={failure} retry={retry} styles={styles} />

              {!displayMessages.length && !chat.isError && (
                <View style={styles.card}>
                  <Text style={styles.headline}>
                    {chat.isPending
                      ? "Loading supervisor conversation…"
                      : "Your coding agents, one thread"}
                  </Text>
                  <Text style={styles.muted}>
                    Ask about any workspace or PR, inspect status without launching extra sessions,
                    or tell Supervisor what to coordinate next.
                  </Text>
                  {!chat.isPending && (
                    <View style={styles.row}>
                      {STARTERS.map((prompt) => (
                        <Button
                          key={prompt}
                          label={prompt.replace(/: $/, "")}
                          onPress={() => {
                            setDraft(prompt);
                            inputRef.current?.focus();
                          }}
                          styles={styles}
                        />
                      ))}
                    </View>
                  )}
                </View>
              )}

              {chat.hasNextPage && (
                <View style={styles.row}>
                  <Button
                    label="Load earlier messages"
                    onPress={older}
                    styles={styles}
                    disabled={chat.isFetchingNextPage}
                  />
                </View>
              )}

              {displayMessages.map((item) => (
                <MessageRow
                  key={item.id}
                  item={item}
                  styles={styles}
                  showChannelTag
                  approvePending={approveMutation.isPending}
                  onApproveAction={(id) => approveMutation.mutate(id)}
                  navigation={navigation}
                />
              ))}

              <LiveTurnStatusRow
                pending={pending}
                elapsedSec={elapsedSec}
                stage={effectiveDelivery?.stage}
                steps={effectiveDelivery?.steps ?? EMPTY_STEPS}
                streamingText={effectiveDelivery?.streamingText}
                model={effectiveDelivery?.model || currentModelLabel}
                failedError={failedError}
                onRetryFailed={onRetryFailed}
                onDismissFailed={onDismissFailed}
                trailingUnanswered={trailingUnanswered}
                onRetryTrailing={onRetryTrailing}
                styles={styles}
              />
            </>
          ) : (
            tabContentSlot
          )}
        </ScrollView>

        {showInlineDrawer && (
          <View style={styles.inlineChatDrawer}>
            <View style={styles.inlineChatHeader}>
              <Text style={styles.caption}>
                💬 {activeProjectTarget ? `#${activeProjectTarget.name}` : "#general"} supervisor
                chat ({displayMessages.length})
              </Text>
              <View style={styles.row}>
                <Pressable accessibilityRole="button" onPress={onOpenChatTab}>
                  <Text style={styles.caption}>Full chat ↗</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setDrawerExpanded(false);
                    setDrawerManualOpen(false);
                  }}
                >
                  <Text style={styles.caption}>Minimize</Text>
                </Pressable>
              </View>
            </View>
            <ScrollView
              ref={drawerScrollRef}
              style={styles.inlineChatScroll}
              contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 8, gap: 6 }}
              keyboardShouldPersistTaps="handled"
            >
              {displayMessages.length === 0 && !pending ? (
                <Text style={styles.caption}>
                  No messages in {activeProjectTarget ? `#${activeProjectTarget.name}` : "#general"}{" "}
                  yet — ask Supervisor anything about this project right here.
                </Text>
              ) : (
                displayMessages.map((item) => (
                  <MessageRow
                    key={item.id}
                    item={item}
                    styles={styles}
                    showChannelTag={false}
                    approvePending={approveMutation.isPending}
                    onApproveAction={(id) => approveMutation.mutate(id)}
                    navigation={navigation}
                  />
                ))
              )}
              <LiveTurnStatusRow
                pending={pending}
                elapsedSec={elapsedSec}
                stage={effectiveDelivery?.stage}
                steps={effectiveDelivery?.steps ?? EMPTY_STEPS}
                streamingText={effectiveDelivery?.streamingText}
                model={effectiveDelivery?.model || currentModelLabel}
                failedError={failedError}
                onRetryFailed={onRetryFailed}
                onDismissFailed={onDismissFailed}
                trailingUnanswered={trailingUnanswered}
                onRetryTrailing={onRetryTrailing}
                styles={styles}
              />
            </ScrollView>
          </View>
        )}

        <View style={styles.composerDock}>
          <View style={styles.composerTargetRow}>
            <Text numberOfLines={1} style={[styles.caption, styles.flexShrinkText]}>
              Target:{" "}
              <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>
                {activeProjectTarget && activeTab === "themes"
                  ? `#${activeProjectTarget.name}`
                  : "#general"}
              </Text>
              {activeProjectTarget && activeTab === "themes"
                ? " · Answers & coordinates here"
                : " · Synced (Mac · Paseo · Phone · G2)"}
            </Text>
            <View style={styles.row}>
              <Pressable
                accessibilityRole="button"
                style={styles.modelChipBtn}
                onPress={() => setModelPickerOpen((v) => !v)}
              >
                <Text style={styles.modelChipText}>✦ {currentModelLabel} ▾</Text>
              </Pressable>
              {activeTab !== "chat" && (
                <Pressable
                  accessibilityRole="button"
                  style={styles.modelChipBtn}
                  onPress={() => {
                    setDrawerExpanded((prev) => {
                      const next = !prev;
                      setDrawerManualOpen(next);
                      return next;
                    });
                  }}
                >
                  <Text style={styles.modelChipText}>
                    {showInlineDrawer ? "▾ Chat" : `▸ Chat (${displayMessages.length})`}
                  </Text>
                </Pressable>
              )}
              <Text style={styles.caption}>
                {autoApproveEnabled ? "⚡ Auto-Approve: ON" : "Confirm mode"}
              </Text>
            </View>
          </View>

          {modelPickerOpen && (
            <View style={styles.modelPickerBox}>
              <Text style={styles.caption}>Supervisor model</Text>
              <View style={styles.quickChipRow}>
                {availableModels.map((m) => {
                  const active = m.id === selectedModel;
                  return (
                    <Pressable
                      key={m.id}
                      accessibilityRole="button"
                      style={active ? styles.modelChipBtnActive : styles.modelChipBtn}
                      onPress={() => {
                        onSelectModel(m.id);
                        setModelPickerOpen(false);
                      }}
                    >
                      <Text style={active ? styles.modelChipTextActive : styles.modelChipText}>
                        {m.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )}

          {Boolean(minimizedStatusText) && (
            <Text accessibilityLiveRegion="polite" style={styles.caption}>
              {minimizedStatusText}
            </Text>
          )}

          {Boolean(focusedHeadline) && (
            <View style={styles.between}>
              <Text numberOfLines={1} style={[styles.caption, styles.flexShrinkText]}>
                Discussing: {focusedHeadline}
              </Text>
              <Button label="Clear" variant="ghost" onPress={onClearFocus} styles={styles} />
            </View>
          )}

          {attachedImages.length > 0 && (
            <ImageStrip
              images={attachedImages}
              onRemove={(idx) => setAttachedImages((prev) => prev.filter((_, i) => i !== idx))}
              styles={styles}
              compact
            />
          )}

          <View style={styles.composerRow}>
            {supportsImagePicker && (
              <Button
                label={attachedImages.length > 0 ? `+ Img (${attachedImages.length})` : "+ Image"}
                variant="secondary"
                disabled={pending || attachedImages.length >= 4}
                onPress={() =>
                  openImageFilePicker(handlePickedImages, (errMsg) => toast.error(errMsg))
                }
                styles={styles}
              />
            )}
            <TextInput
              ref={inputRef}
              accessibilityLabel="Message OpenAGI supervisor"
              placeholder={
                focusedHeadline
                  ? "Ask Supervisor or reply naturally (paste or attach screenshots)…"
                  : activeProjectTarget && activeTab === "themes"
                    ? `Chat with Supervisor about #${activeProjectTarget.name} (status, PRs, or instructions)…`
                    : "Ask Supervisor anything — sessions, tasks, PRs, or projects (paste or + Image)…"
              }
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              maxLength={16000}
              value={draft}
              onChangeText={setDraft}
              style={styles.input}
            />
            <Button
              label={pending ? "Sending…" : "Send"}
              variant="primary"
              disabled={disabled}
              onPress={onSend}
              styles={styles}
            />
          </View>
        </View>
      </View>
    </View>
  );
}
