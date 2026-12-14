import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ExternalLink, Markdown, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { type ImageAttachment, status } from "../shared/contracts";
import {
  canPickWebImages,
  ImageStrip,
  mergeImageAttachments,
  openImageFilePicker,
} from "./image-attachments";
import { Button, type Styles } from "./ui";

export type SupervisorCardItem = RpcOutput<typeof status>["cards"][number];

export interface ActionFeedback {
  ok: boolean;
  message: string;
}

interface CardItemProps {
  card: SupervisorCardItem;
  busyCardId: string | null;
  feedback?: ActionFeedback;
  onDismissFeedback: (cardId: string) => void;
  onAct: (
    card: SupervisorCardItem,
    op: string,
    value?: string,
    images?: ImageAttachment[],
  ) => void;
  onAskSupervisor: (card: SupervisorCardItem) => void;
  navigation: PluginScreenProps["navigation"];
  theme: PluginScreenProps["theme"];
  styles: Styles;
}

type StackFilter = "all" | "pr" | "question" | "ci";

function isPrCard(card: SupervisorCardItem): boolean {
  return (
    card.kind === "merge_ready" ||
    card.kind === "pr_ready" ||
    card.primaryAction?.op === "merge"
  );
}

function isCiCard(card: SupervisorCardItem): boolean {
  return (
    card.kind === "ci_failed" ||
    card.primaryAction?.op === "fix_ci" ||
    card.ciState === "FAILURE" ||
    card.ciState === "ERROR"
  );
}

function isGreenMergeableCard(card: SupervisorCardItem): boolean {
  if (!isPrCard(card) || !card.prRef) return false;
  if (card.primaryAction?.op !== "merge" || card.primaryAction?.label !== "Merge PR") return false;
  const ci = (card.ciState ?? "").toUpperCase();
  if (["FAILURE", "ERROR", "PENDING", "IN_PROGRESS"].includes(ci)) return false;
  if ((card.mergeState ?? "").toUpperCase() === "DIRTY") return false;
  return true;
}

function parsePaseoKey(
  raw?: string | null,
): { serverId: string; agentId: string } | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed.startsWith("paseo:")) return null;
  const rest = trimmed.slice("paseo:".length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot >= rest.length - 1) return null;
  return { serverId: rest.slice(0, dot), agentId: rest.slice(dot + 1) };
}

function formatDiffStat(prContext: SupervisorCardItem["prContext"]): string | null {
  if (!prContext) return null;
  const parts: string[] = [];
  if (
    typeof prContext.additions === "number" &&
    typeof prContext.deletions === "number"
  ) {
    parts.push(`+${prContext.additions} / -${prContext.deletions}`);
  }
  if (typeof prContext.changedFiles === "number" && prContext.changedFiles > 0) {
    parts.push(
      `${prContext.changedFiles} file${prContext.changedFiles === 1 ? "" : "s"}`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function cleanDisplaySummary(
  rawSummary?: string | null,
  diffStat?: string | null,
  prTitle?: string | null,
): string | null {
  let text = typeof rawSummary === "string" ? rawSummary.trim() : "";
  if (!text) return null;
  if (prTitle && text.startsWith(`${prTitle} — `)) {
    text = text.slice(`${prTitle} — `.length).trim();
  }
  if (diffStat && text.startsWith(`${diffStat} — `)) {
    text = text.slice(`${diffStat} — `.length).trim();
  }
  text = text.replace(/^\+\d+\s*\/\s*-\d+(?:\s*·\s*\d+\s*files?)?\s*—\s*/i, "").trim();
  return text || null;
}

const REDUNDANT_MERGE_OPTIONS = new Set([
  "approved",
  "approve",
  "merge",
  "merged",
  "merge pr",
  "yes",
  "fix ci",
  "later",
  "dismiss",
  "hold",
  "open thread",
  "opened",
]);

function DecisionCard({
  card,
  busyCardId,
  feedback,
  onDismissFeedback,
  onAct,
  onAskSupervisor,
  navigation,
  theme,
  styles,
}: CardItemProps) {
  const [detailOpen, setDetailOpen] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [replyImages, setReplyImages] = useState<ImageAttachment[]>([]);
  const [selectedChoiceIdx, setSelectedChoiceIdx] = useState(0);
  const [modalReplyOpen, setModalReplyOpen] = useState(false);
  const [modalReplyText, setModalReplyText] = useState("");
  const supportsImages = useMemo(() => canPickWebImages(), []);

  const busy = busyCardId === card.id;
  const parsedKey = useMemo(
    () => parsePaseoKey(card.threadKey ?? card.threadKeys?.[0]),
    [card.threadKey, card.threadKeys],
  );
  const resolvedServerId = card.openChat?.serverId ?? parsedKey?.serverId ?? null;
  const resolvedAgentId = card.openChat?.agentId ?? parsedKey?.agentId ?? null;
  const canOpenPaseo = Boolean(navigation && resolvedAgentId && resolvedServerId);

  const openPaseoChat = useCallback(() => {
    if (resolvedAgentId && resolvedServerId) {
      setDetailOpen(false);
      navigation?.openAgent({ agentId: resolvedAgentId, serverId: resolvedServerId });
    }
  }, [navigation, resolvedAgentId, resolvedServerId]);

  const diffStat = formatDiffStat(card.prContext);
  const distinctSession =
    card.sessionTitle &&
    card.sessionTitle.trim() &&
    !card.headline.toLowerCase().includes(card.sessionTitle.trim().toLowerCase())
      ? card.sessionTitle.trim()
      : null;

  const meta = [
    card.workspace || card.repo,
    distinctSession,
    card.prRef ? (card.prRef.includes("#") ? `#${card.prRef.split("#").pop()}` : card.prRef) : null,
    diffStat,
    card.ciState ? `CI ${card.ciState.toLowerCase()}` : null,
    card.mergeState && card.mergeState !== "CLEAN" ? card.mergeState.toLowerCase() : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const primary = card.primaryAction ?? null;
  const secondary = card.secondaryAction ?? { op: "defer", label: "Later" };
  const extras = (card.extraActions ?? []).filter(
    (act) => act.op !== "defer" && act.op !== "dismiss",
  );
  const hasSecondaryChoice = secondary.op !== "defer" && secondary.op !== "dismiss";
  const canReply =
    card.canReply !== false &&
    card.kind !== "preference" &&
    Boolean(card.threadKey || card.questionId);
  const prCard = isPrCard(card);
  const alwaysShowQuickReply = canReply && !prCard;
  const isActionDriven =
    primary?.op === "merge" ||
    primary?.op === "fix_ci" ||
    prCard ||
    isCiCard(card);

  const briefContext = card.brief?.context?.trim() || null;
  const currentState = card.brief?.currentState?.trim() || null;
  const cleanedSummary = useMemo(
    () => cleanDisplaySummary(card.summary, diffStat, card.prContext?.title),
    [card.summary, diffStat, card.prContext?.title],
  );
  const whatToKnow = card.brief?.whatChanged?.trim() || cleanedSummary;
  const decisionNeeded = useMemo(() => {
    const raw = card.brief?.decision?.trim() || "";
    if (!raw) return null;
    if (raw.toLowerCase() === card.headline.trim().toLowerCase() && !card.recommendation) {
      return null;
    }
    return raw;
  }, [card.brief?.decision, card.headline, card.recommendation]);
  const supervisorRecommendation = useMemo(() => {
    const rec = card.recommendation?.trim() || "";
    if (!rec) return null;
    if (decisionNeeded && rec.toLowerCase() === decisionNeeded.toLowerCase()) return null;
    return rec;
  }, [card.recommendation, decisionNeeded]);

  const quickReplies = useMemo(() => {
    const existingLabels = new Set(
      [
        primary?.label,
        primary?.value,
        secondary?.label,
        secondary?.value,
        ...extras.flatMap((e) => [e.label, e.value]),
      ]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim().toLowerCase()),
    );
    return (card.suggestedReplies ?? [])
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !existingLabels.has(s.toLowerCase()))
      .slice(0, 4);
  }, [card.suggestedReplies, extras, primary, secondary]);

  const modalOptions = useMemo(() => {
    const taken = new Set(
      [
        primary?.label,
        primary?.value,
        secondary?.label,
        secondary?.value,
        ...extras.flatMap((e) => [e.label, e.value]),
      ]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim().toLowerCase()),
    );
    return (card.options ?? []).filter((opt) => {
      const norm = opt.trim().toLowerCase();
      if (!norm || taken.has(norm)) return false;
      if (["later", "dismiss", "open thread", "opened"].includes(norm)) return false;
      if (isActionDriven && REDUNDANT_MERGE_OPTIONS.has(norm)) return false;
      return true;
    });
  }, [card.options, extras, isActionDriven, primary, secondary]);

  const choiceItems = useMemo(() => {
    if (isActionDriven || card.kind === "preference") return [];
    const seen = new Set<string>();
    const items: Array<{ label: string; op: string; value?: string }> = [];
    const pushItem = (label?: string | null, op = "answer", value?: string | null) => {
      const clean = (label ?? value ?? "").trim();
      if (!clean) return;
      const norm = clean.toLowerCase();
      if (["later", "dismiss", "open thread", "opened", "open in paseo", "open in app"].includes(norm)) return;
      if (seen.has(norm)) return;
      seen.add(norm);
      items.push({ label: clean, op, value: (value ?? clean).trim() });
    };
    const rawOpts = (card.options ?? []).filter((o) => {
      const n = o.trim().toLowerCase();
      return Boolean(n) && !["later", "dismiss", "open thread", "opened"].includes(n);
    });
    if (rawOpts.length > 0) {
      for (const opt of rawOpts) pushItem(opt, "answer", opt);
    } else {
      if (primary && !["open_chat", "defer", "dismiss"].includes(primary.op)) {
        pushItem(primary.label, primary.op, primary.value ?? primary.label);
      }
      if (hasSecondaryChoice) {
        pushItem(secondary.label, secondary.op, secondary.value ?? secondary.label);
      }
      for (const ex of extras) {
        pushItem(ex.label, ex.op, ex.value ?? ex.label);
      }
    }
    return items.slice(0, 6);
  }, [card.kind, card.options, extras, hasSecondaryChoice, isActionDriven, primary, secondary]);

  const useRadioQuestionUi = !isActionDriven && card.kind !== "preference" && choiceItems.length > 0;
  const effectiveChoiceIdx = choiceItems[selectedChoiceIdx] ? selectedChoiceIdx : 0;

  const submitQuestionCard = useCallback(() => {
    const custom = replyText.trim();
    if ((custom || replyImages.length > 0) && canReply) {
      onAct(
        card,
        "reply",
        custom || "Inspect attached image(s)",
        replyImages.length > 0 ? replyImages : undefined,
      );
      setReplyText("");
      setReplyImages([]);
      return;
    }
    const chosen = choiceItems[effectiveChoiceIdx];
    if (chosen) {
      onAct(card, chosen.op, chosen.value);
    }
  }, [canReply, card, choiceItems, effectiveChoiceIdx, onAct, replyImages, replyText]);

  const sendInlineReply = useCallback(() => {
    const trimmed = replyText.trim();
    if (!trimmed && replyImages.length === 0) return;
    onAct(
      card,
      "reply",
      trimmed || "Inspect attached image(s)",
      replyImages.length > 0 ? replyImages : undefined,
    );
    setReplyText("");
    setReplyImages([]);
    setReplyOpen(false);
  }, [card, onAct, replyImages, replyText]);

  const sendModalReply = useCallback(() => {
    const trimmed = modalReplyText.trim();
    if (!trimmed) return;
    onAct(card, "reply", trimmed);
    setModalReplyText("");
    setModalReplyOpen(false);
    setDetailOpen(false);
  }, [card, modalReplyText, onAct]);

  const hasDistinctAgentSummary = Boolean(
    card.agentSummary &&
      card.agentSummary.trim() &&
      card.agentSummary.trim() !== (whatToKnow ?? "").trim(),
  );

  return (
    <View style={styles.deckCard}>
      <View style={styles.between}>
        <Text style={isCiCard(card) ? styles.dangerBadge : styles.badge}>
          {(card.kindLabel || "Needs you").toUpperCase()}
        </Text>
        <View style={styles.row}>
          {Boolean(card.prUrl) && (
            <ExternalLink href={card.prUrl!}>
              <Text style={styles.caption}>View PR ↗</Text>
            </ExternalLink>
          )}
          <Pressable accessibilityRole="button" onPress={() => setDetailOpen(true)}>
            <Text style={styles.caption}>Details</Text>
          </Pressable>
        </View>
      </View>

      <Pressable
        accessibilityRole="button"
        style={{ gap: 6 }}
        onPress={() => setDetailOpen(true)}
      >
        <Text style={styles.headline}>{card.headline}</Text>
        {Boolean(meta) && <Text style={styles.caption}>{meta}</Text>}
        {Boolean(briefContext) && (
          <Text numberOfLines={3} style={styles.muted}>
            Goal: {briefContext}
          </Text>
        )}
        {Boolean(currentState) && (
          <Text numberOfLines={2} style={styles.decisionText}>
            Where it is: {currentState}
          </Text>
        )}
        {Boolean(whatToKnow) && (
          <Text numberOfLines={8} style={styles.text}>
            What to know: {whatToKnow}
          </Text>
        )}
        {(Boolean(decisionNeeded) || Boolean(supervisorRecommendation)) && (
          <View style={styles.decisionBox}>
            <Text style={styles.badge}>DECISION & RECOMMENDATION</Text>
            {Boolean(decisionNeeded) && (
              <Text numberOfLines={4} style={styles.decisionText}>
                {decisionNeeded}
              </Text>
            )}
            {Boolean(supervisorRecommendation) && (
              <Text numberOfLines={4} style={styles.decisionText}>
                {supervisorRecommendation}
              </Text>
            )}
          </View>
        )}
      </Pressable>

      {feedback && (
        <View style={styles.feedbackBanner}>
          <View style={styles.between}>
            <Text style={[styles.caption, styles.flexShrinkText]}>
              {feedback.ok ? "✓ " : "⚠ "}
              {feedback.message}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => onDismissFeedback(card.id)}
            >
              <Text style={styles.caption}>Dismiss</Text>
            </Pressable>
          </View>
        </View>
      )}

      {useRadioQuestionUi ? (
        <View style={styles.radioGroup}>
          {choiceItems.map((item, idx) => {
            const hasCustomDraft = Boolean(replyText.trim());
            const isSelected = !hasCustomDraft && idx === effectiveChoiceIdx;
            return (
              <Pressable
                key={`${item.label}-${idx}`}
                accessibilityRole="radio"
                accessibilityState={{ checked: isSelected }}
                disabled={busy}
                style={isSelected ? styles.radioRowSelected : styles.radioRow}
                onPress={() => {
                  setSelectedChoiceIdx(idx);
                  if (replyText.trim()) setReplyText("");
                }}
              >
                <View style={isSelected ? styles.radioCircleSelected : styles.radioCircle}>
                  {isSelected && <View style={styles.radioDot} />}
                </View>
                <Text style={styles.radioLabel}>{item.label}</Text>
              </Pressable>
            );
          })}

          {canReply && (
            <TextInput
              accessibilityLabel={`Custom answer for ${card.headline}`}
              placeholder="Or type a custom answer…"
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              maxLength={2000}
              value={replyText}
              onChangeText={setReplyText}
              style={styles.compactInput}
            />
          )}

          <View style={styles.between}>
            <View style={styles.row}>
              <Button
                label="Later"
                variant="ghost"
                disabled={busy}
                onPress={() => onAct(card, "defer")}
                styles={styles}
              />
              {canOpenPaseo && (
                <Button
                  label="Open chat"
                  variant="ghost"
                  disabled={busy}
                  onPress={openPaseoChat}
                  styles={styles}
                />
              )}
              <Button
                label="Ask Supervisor"
                variant="ghost"
                disabled={busy}
                onPress={() => onAskSupervisor(card)}
                styles={styles}
              />
            </View>
            <Button
              label={busy ? "Submitting…" : "✓ Submit"}
              variant="primary"
              disabled={busy}
              onPress={submitQuestionCard}
              styles={styles}
            />
          </View>
        </View>
      ) : (
        <>
          {alwaysShowQuickReply && quickReplies.length > 0 && (
            <View style={styles.quickChipRow}>
              {quickReplies.map((suggestion) => (
                <Pressable
                  key={suggestion}
                  accessibilityRole="button"
                  disabled={busy}
                  style={busy ? [styles.quickChip, styles.disabled] : styles.quickChip}
                  onPress={() => onAct(card, "reply", suggestion)}
                >
                  <Text numberOfLines={1} style={styles.quickChipText}>
                    ↵ {suggestion}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}

          <View style={styles.row}>
            {primary && primary.op !== "open_chat" ? (
              <Button
                label={busy ? "Working…" : primary.label}
                variant="primary"
                disabled={busy}
                onPress={() => onAct(card, primary.op, primary.value ?? undefined)}
                styles={styles}
              />
            ) : !alwaysShowQuickReply && canOpenPaseo ? (
              <Button
                label="Open Paseo chat"
                variant="primary"
                disabled={busy}
                onPress={openPaseoChat}
                styles={styles}
              />
            ) : !alwaysShowQuickReply ? (
              <Button
                label="Review details"
                variant="primary"
                disabled={busy}
                onPress={() => setDetailOpen(true)}
                styles={styles}
              />
            ) : null}

            {hasSecondaryChoice && (
              <Button
                label={secondary.label}
                disabled={busy}
                onPress={() => onAct(card, secondary.op, secondary.value ?? undefined)}
                styles={styles}
              />
            )}

            {extras.map((act, idx) => (
              <Button
                key={`${act.op}-${act.label}-${idx}`}
                label={act.label}
                disabled={busy}
                onPress={() => onAct(card, act.op, act.value ?? undefined)}
                styles={styles}
              />
            ))}

            {canReply && !alwaysShowQuickReply && (
              <Button
                label={replyOpen ? "Cancel reply" : "Quick reply"}
                variant="secondary"
                disabled={busy}
                onPress={() => setReplyOpen((prev) => !prev)}
                styles={styles}
              />
            )}

            {canOpenPaseo && (alwaysShowQuickReply || primary?.op !== "open_chat") && (
              <Button
                label="Open chat"
                variant="ghost"
                disabled={busy}
                onPress={openPaseoChat}
                styles={styles}
              />
            )}

            {alwaysShowQuickReply && (
              <Button
                label="Ask Supervisor"
                variant="ghost"
                disabled={busy}
                onPress={() => onAskSupervisor(card)}
                styles={styles}
              />
            )}

            <Button
              label={hasSecondaryChoice ? "Later" : secondary.label}
              variant="ghost"
              disabled={busy}
              onPress={() =>
                onAct(
                  card,
                  hasSecondaryChoice ? "defer" : secondary.op,
                  hasSecondaryChoice ? undefined : (secondary.value ?? undefined),
                )
              }
              styles={styles}
            />
          </View>

          {alwaysShowQuickReply && (
            <>
              {replyImages.length > 0 && (
                <ImageStrip
                  images={replyImages}
                  onRemove={(idx) =>
                    setReplyImages((prev) => prev.filter((_, i) => i !== idx))
                  }
                  styles={styles}
                  compact
                />
              )}
              <View style={styles.quickReplyBar}>
                {supportsImages && (
                  <Button
                    label={replyImages.length > 0 ? `+ Img (${replyImages.length})` : "+ Img"}
                    variant="secondary"
                    disabled={busy || replyImages.length >= 4}
                    onPress={() =>
                      openImageFilePicker((added) =>
                        setReplyImages((prev) => mergeImageAttachments(prev, added)),
                      )
                    }
                    styles={styles}
                  />
                )}
                <TextInput
                  accessibilityLabel={`Quick reply to ${card.headline}`}
                  placeholder="Quick reply directly to this session…"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  maxLength={2000}
                  value={replyText}
                  onChangeText={setReplyText}
                  style={styles.compactInput}
                />
                <Button
                  label={busy ? "Sending…" : "Send"}
                  variant="primary"
                  disabled={busy || (!replyText.trim() && replyImages.length === 0)}
                  onPress={sendInlineReply}
                  styles={styles}
                />
              </View>
            </>
          )}
        </>
      )}

      {!alwaysShowQuickReply && replyOpen && (
        <View style={styles.inlineReplyBox}>
          {quickReplies.length > 0 && (
            <View style={styles.quickChipRow}>
              {quickReplies.map((suggestion) => (
                <Pressable
                  key={suggestion}
                  accessibilityRole="button"
                  disabled={busy}
                  style={busy ? [styles.quickChip, styles.disabled] : styles.quickChip}
                  onPress={() => {
                    onAct(card, "reply", suggestion);
                    setReplyOpen(false);
                  }}
                >
                  <Text numberOfLines={1} style={styles.quickChipText}>
                    ↵ {suggestion}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
          <TextInput
            accessibilityLabel={`Reply to ${card.headline}`}
            placeholder="Send instructions directly to this coding session…"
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
              onPress={sendInlineReply}
              styles={styles}
            />
            <Button
              label="Discuss in Supervisor chat"
              variant="ghost"
              disabled={busy}
              onPress={() => {
                setReplyOpen(false);
                onAskSupervisor(card);
              }}
              styles={styles}
            />
          </View>
        </View>
      )}

      <Modal title={card.headline} open={detailOpen} onOpenChange={setDetailOpen}>
        <Modal.Content>
          <View style={styles.modalSection}>
            {Boolean(meta) && <Text style={styles.muted}>{meta}</Text>}
            {Boolean(briefContext) && (
              <Text style={styles.muted}>{briefContext}</Text>
            )}
            {Boolean(
              card.brief?.whatChanged?.trim() ||
                (!card.prContext?.bodySummary && whatToKnow),
            ) && (
              <Markdown>
                {(card.brief?.whatChanged?.trim() || whatToKnow)!}
              </Markdown>
            )}
            {(Boolean(decisionNeeded) || Boolean(supervisorRecommendation)) && (
              <View style={styles.decisionBox}>
                <Text style={styles.badge}>DECISION NEEDED</Text>
                {Boolean(decisionNeeded) && (
                  <Text style={styles.decisionText}>{decisionNeeded}</Text>
                )}
                {Boolean(supervisorRecommendation) && (
                  <Text style={styles.muted}>
                    {decisionNeeded
                      ? `Supervisor: ${supervisorRecommendation}`
                      : supervisorRecommendation}
                  </Text>
                )}
              </View>
            )}
          </View>

          {canReply && quickReplies.length > 0 && (
            <View style={styles.quickChipRow}>
              {quickReplies.map((suggestion) => (
                <Pressable
                  key={`modal-quick-${suggestion}`}
                  accessibilityRole="button"
                  disabled={busy}
                  style={busy ? [styles.quickChip, styles.disabled] : styles.quickChip}
                  onPress={() => {
                    onAct(card, "reply", suggestion);
                    setDetailOpen(false);
                  }}
                >
                  <Text numberOfLines={1} style={styles.quickChipText}>
                    ↵ {suggestion}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}

          <View style={styles.row}>
            {primary && primary.op !== "open_chat" && (
              <Button
                label={busy ? "Working…" : primary.label}
                variant="primary"
                disabled={busy}
                onPress={() => {
                  onAct(card, primary.op, primary.value ?? undefined);
                  setDetailOpen(false);
                }}
                styles={styles}
              />
            )}
            {hasSecondaryChoice && (
              <Button
                label={secondary.label}
                disabled={busy}
                onPress={() => {
                  onAct(card, secondary.op, secondary.value ?? undefined);
                  setDetailOpen(false);
                }}
                styles={styles}
              />
            )}
            {extras.map((act, idx) => (
              <Button
                key={`modal-extra-${act.op}-${idx}`}
                label={act.label}
                disabled={busy}
                onPress={() => {
                  onAct(card, act.op, act.value ?? undefined);
                  setDetailOpen(false);
                }}
                styles={styles}
              />
            ))}
            {modalOptions.map((opt) => (
              <Button
                key={opt}
                label={opt}
                disabled={busy}
                onPress={() => {
                  onAct(card, "answer", opt);
                  setDetailOpen(false);
                }}
                styles={styles}
              />
            ))}
            {canReply && !alwaysShowQuickReply && (
              <Button
                label={modalReplyOpen ? "Cancel reply" : "Quick reply"}
                variant="secondary"
                disabled={busy}
                onPress={() => setModalReplyOpen((prev) => !prev)}
                styles={styles}
              />
            )}
            {canOpenPaseo && (
              <Button label="Open Paseo chat" onPress={openPaseoChat} styles={styles} />
            )}
            <Button
              label="Later"
              variant="ghost"
              disabled={busy}
              onPress={() => {
                onAct(card, "defer");
                setDetailOpen(false);
              }}
              styles={styles}
            />
          </View>

          {(alwaysShowQuickReply || modalReplyOpen) && (
            <View style={styles.inlineReplyBox}>
              <TextInput
                accessibilityLabel={`Reply to ${card.headline}`}
                placeholder="Send instructions directly to this coding session…"
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                maxLength={2000}
                value={modalReplyText}
                onChangeText={setModalReplyText}
                style={styles.input}
              />
              <View style={styles.row}>
                <Button
                  label={busy ? "Sending…" : "Send to session"}
                  variant="primary"
                  disabled={busy || !modalReplyText.trim()}
                  onPress={sendModalReply}
                  styles={styles}
                />
                <Button
                  label="Discuss in Supervisor chat"
                  variant="ghost"
                  disabled={busy}
                  onPress={() => {
                    setModalReplyOpen(false);
                    setDetailOpen(false);
                    onAskSupervisor(card);
                  }}
                  styles={styles}
                />
              </View>
            </View>
          )}

          {Boolean(
            card.prContext?.title ||
              card.prContext?.bodySummary ||
              diffStat ||
              card.prContext?.files?.length ||
              card.prContext?.gates?.length,
          ) && (
            <View style={styles.modalSection}>
              <View style={styles.between}>
                <Text style={styles.headline}>What changed</Text>
                {Boolean(card.prContext?.url || card.prUrl) && (
                  <ExternalLink href={(card.prContext?.url || card.prUrl)!}>
                    <Text style={styles.caption}>Open PR on GitHub ↗</Text>
                  </ExternalLink>
                )}
              </View>
              <View style={styles.card}>
                {Boolean(card.prContext?.title) && (
                  <Text style={styles.headline}>{card.prContext!.title}</Text>
                )}
                {Boolean(diffStat) && <Text style={styles.caption}>{diffStat}</Text>}
                {Boolean(card.prContext?.bodySummary) && (
                  <Markdown>{card.prContext!.bodySummary!}</Markdown>
                )}
                {Boolean(card.prContext?.gates?.length) && (
                  <View style={styles.row}>
                    {card.prContext!.gates!.map((gate, idx) => (
                      <View key={`${gate.label}-${idx}`} style={styles.codeChip}>
                        <Text style={styles.caption}>
                          {gate.label}
                          {gate.state ? `: ${gate.state}` : ""}
                        </Text>
                      </View>
                    ))}
                  </View>
                )}
                {Boolean(card.prContext?.files?.length) && (
                  <View style={styles.row}>
                    {card.prContext!.files!.slice(0, 10).map((file) => (
                      <View key={file} style={styles.codeChip}>
                        <Text style={styles.caption}>{file}</Text>
                      </View>
                    ))}
                  </View>
                )}
              </View>
            </View>
          )}

          {hasDistinctAgentSummary && (
            <View style={styles.modalSection}>
              <Text style={styles.headline}>Latest from coding session</Text>
              <View style={styles.card}>
                <Markdown>{card.agentSummary!}</Markdown>
              </View>
            </View>
          )}

          {Boolean(card.recentMessages?.length) && (
            <View style={styles.modalSection}>
              <View style={styles.between}>
                <Text style={styles.headline}>Recent conversation</Text>
                {canOpenPaseo && (
                  <Pressable accessibilityRole="button" onPress={openPaseoChat}>
                    <Text style={styles.caption}>Open full chat ↗</Text>
                  </Pressable>
                )}
              </View>
              {card.recentMessages!.map((msg, idx) => (
                <View key={`${msg.role}-${idx}`} style={styles.card}>
                  <Text style={styles.badge}>
                    {msg.role === "user" ? "YOU" : "AGENT"}
                  </Text>
                  <Markdown>{msg.text}</Markdown>
                </View>
              ))}
            </View>
          )}

          {Boolean(card.timeline?.length) && (
            <View style={styles.modalSection}>
              <Text style={styles.headline}>Decisions and updates</Text>
              {card.timeline!.map((item, idx) => (
                <View key={`${item.label}-${idx}`} style={styles.card}>
                  <Text style={styles.text}>{item.label}</Text>
                  {Boolean(item.detail) && <Text style={styles.muted}>{item.detail}</Text>}
                </View>
              ))}
            </View>
          )}

          {Boolean(card.resources?.length) && (
            <View style={styles.modalSection}>
              <Text style={styles.headline}>Resources</Text>
              {card.resources!.map((res, idx) => {
                if (res.url) {
                  return (
                    <ExternalLink key={`${res.label}-${idx}`} href={res.url}>
                      <Text style={styles.linkText}>{res.label} ↗</Text>
                    </ExternalLink>
                  );
                }
                const resParsed = parsePaseoKey(res.threadKey);
                const srvId = res.serverId ?? resParsed?.serverId ?? resolvedServerId;
                const agId = res.agentId ?? resParsed?.agentId ?? resolvedAgentId;
                if (navigation && srvId && agId) {
                  return (
                    <Pressable
                      key={`${res.label}-${idx}`}
                      accessibilityRole="button"
                      onPress={() => {
                        setDetailOpen(false);
                        navigation.openAgent({ serverId: srvId, agentId: agId });
                      }}
                    >
                      <Text style={styles.linkText}>{res.label} (Open in Paseo ↗)</Text>
                    </Pressable>
                  );
                }
                return (
                  <Text key={`${res.label}-${idx}`} style={styles.muted}>
                    {res.label}
                  </Text>
                );
              })}
            </View>
          )}
        </Modal.Content>
      </Modal>
    </View>
  );
}

export function DecisionStack({
  cards,
  busyCardId,
  batchBusy,
  feedbackByCard,
  onDismissFeedback,
  onAct,
  onBatch,
  onAskSupervisor,
  onOpenActiveBoard,
  onOpenProject,
  activeTotal,
  navigation,
  theme,
  styles,
}: {
  cards: SupervisorCardItem[];
  busyCardId: string | null;
  batchBusy?: boolean;
  feedbackByCard: Record<string, ActionFeedback>;
  onDismissFeedback: (cardId: string) => void;
  onAct: (
    card: SupervisorCardItem,
    op: string,
    value?: string,
    images?: ImageAttachment[],
  ) => void;
  onBatch?: (op: string, filter?: string) => void;
  onAskSupervisor: (card: SupervisorCardItem) => void;
  onOpenActiveBoard: () => void;
  onOpenProject?: (projectName: string) => void;
  activeTotal: number;
  navigation: PluginScreenProps["navigation"];
  theme: PluginScreenProps["theme"];
  styles: Styles;
}) {
  const [filter, setFilter] = useState<StackFilter>("all");
  const [rapidMode, setRapidMode] = useState(false);
  const [rapidIndex, setRapidIndex] = useState(0);

  const counts = useMemo(() => {
    let pr = 0;
    let greenPr = 0;
    let ci = 0;
    let question = 0;
    for (const c of cards) {
      if (isPrCard(c)) {
        pr += 1;
        if (isGreenMergeableCard(c)) greenPr += 1;
      } else if (isCiCard(c)) {
        ci += 1;
      } else {
        question += 1;
      }
    }
    return { pr, greenPr, ci, question };
  }, [cards]);

  const filtered = useMemo(() => {
    if (filter === "pr") return cards.filter(isPrCard);
    if (filter === "ci") return cards.filter(isCiCard);
    if (filter === "question") return cards.filter((c) => !isPrCard(c) && !isCiCard(c));
    return cards;
  }, [cards, filter]);

  const safeRapidIdx = filtered.length > 0 ? Math.min(rapidIndex, filtered.length - 1) : 0;
  const shownCards = rapidMode && filtered.length > 0 ? [filtered[safeRapidIdx]] : filtered;

  if (cards.length === 0) {
    return (
      <View style={styles.card}>
        <Text style={styles.headline}>Queue clear — nothing blocked on you</Text>
        <Text style={styles.muted}>
          {activeTotal > 0
            ? `Supervisor is actively monitoring ${activeTotal} coding sessions.`
            : "No open pull requests or agent questions need your confirmation right now."}
        </Text>
        {activeTotal > 0 && (
          <View style={styles.row}>
            <Button
              label={`View ${activeTotal} active & monitored sessions`}
              variant="primary"
              onPress={onOpenActiveBoard}
              styles={styles}
            />
          </View>
        )}
      </View>
    );
  }

  return (
    <View style={{ gap: 10 }}>
      {(cards.length > 1 || counts.greenPr > 0) && (
        <View style={styles.triageBar}>
          <View style={styles.row}>
            {filtered.length > 1 && (
              <Button
                label={
                  rapidMode
                    ? `Rapid Triage (${safeRapidIdx + 1}/${filtered.length})`
                    : `Rapid Triage (${filtered.length})`
                }
                variant={rapidMode ? "primary" : "secondary"}
                onPress={() => {
                  setRapidMode((prev) => !prev);
                  setRapidIndex(0);
                }}
                styles={styles}
              />
            )}
            {Boolean(onBatch && counts.greenPr > 0) && (
              <Button
                label={batchBusy ? "Merging…" : `Merge green PRs (${counts.greenPr})`}
                variant="secondary"
                disabled={Boolean(batchBusy)}
                onPress={() => onBatch!("merge_green", "green_prs")}
                styles={styles}
              />
            )}
            {Boolean(onBatch && counts.question >= 2) && (
              <Button
                label={batchBusy ? "Working…" : `Later questions (${counts.question})`}
                variant="ghost"
                disabled={Boolean(batchBusy)}
                onPress={() => onBatch!("defer", "questions")}
                styles={styles}
              />
            )}
          </View>
          {rapidMode && filtered.length > 1 && (
            <View style={styles.row}>
              <Button
                label="← Prev"
                variant="ghost"
                disabled={safeRapidIdx === 0}
                onPress={() => setRapidIndex(Math.max(0, safeRapidIdx - 1))}
                styles={styles}
              />
              <Button
                label="Skip →"
                variant="ghost"
                disabled={safeRapidIdx >= filtered.length - 1}
                onPress={() => setRapidIndex(Math.min(filtered.length - 1, safeRapidIdx + 1))}
                styles={styles}
              />
            </View>
          )}
        </View>
      )}

      {cards.length > 2 && (
        <View style={styles.row}>
          <Button
            label={`All (${cards.length})`}
            variant={filter === "all" ? "primary" : "secondary"}
            onPress={() => {
              setFilter("all");
              setRapidIndex(0);
            }}
            styles={styles}
          />
          {counts.pr > 0 && (
            <Button
              label={`PRs (${counts.pr})`}
              variant={filter === "pr" ? "primary" : "secondary"}
              onPress={() => {
                setFilter("pr");
                setRapidIndex(0);
              }}
              styles={styles}
            />
          )}
          {counts.question > 0 && (
            <Button
              label={`Questions (${counts.question})`}
              variant={filter === "question" ? "primary" : "secondary"}
              onPress={() => {
                setFilter("question");
                setRapidIndex(0);
              }}
              styles={styles}
            />
          )}
          {counts.ci > 0 && (
            <Button
              label={`CI / Fixes (${counts.ci})`}
              variant={filter === "ci" ? "primary" : "secondary"}
              onPress={() => {
                setFilter("ci");
                setRapidIndex(0);
              }}
              styles={styles}
            />
          )}
        </View>
      )}

      {rapidMode
        ? shownCards.map((item) => (
            <DecisionCard
              key={item.id}
              card={item}
              busyCardId={busyCardId}
              feedback={feedbackByCard[item.id]}
              onDismissFeedback={onDismissFeedback}
              onAct={onAct}
              onAskSupervisor={onAskSupervisor}
              navigation={navigation}
              theme={theme}
              styles={styles}
            />
          ))
        : Array.from(
            shownCards.reduce((acc, item) => {
              const proj = item.project?.trim() || "general";
              const list = acc.get(proj) ?? [];
              list.push(item);
              acc.set(proj, list);
              return acc;
            }, new Map<string, SupervisorCardItem[]>()),
          ).map(([proj, groupCards]) => (
            <View key={proj} style={{ gap: 8 }}>
              <View style={styles.between}>
                <Text style={styles.sectionTitle}>
                  # {proj} ({groupCards.length} waiting)
                </Text>
                {Boolean(onOpenProject && proj !== "general") && (
                  <Button
                    label={`Open #${proj} ↗`}
                    variant="ghost"
                    onPress={() => onOpenProject?.(proj)}
                    styles={styles}
                  />
                )}
              </View>
              {groupCards.map((item) => (
                <DecisionCard
                  key={item.id}
                  card={item}
                  busyCardId={busyCardId}
                  feedback={feedbackByCard[item.id]}
                  onDismissFeedback={onDismissFeedback}
                  onAct={onAct}
                  onAskSupervisor={onAskSupervisor}
                  navigation={navigation}
                  theme={theme}
                  styles={styles}
                />
              ))}
            </View>
          ))}
    </View>
  );
}
