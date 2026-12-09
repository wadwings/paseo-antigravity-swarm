import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import { useSubscription } from "@getpaseo/plugin/client";
import {
  FlatList,
  Icon,
  Loading,
  Markdown,
  Modal,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type FlatList as NativeFlatList,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import {
  swarmMemberTranscriptSub,
  type SwarmMember,
  type SwarmMemberTranscriptEvent,
  type TranscriptStep,
  type TranscriptToolCall,
} from "../../shared/contracts";
import {
  Badge,
  CompactSwitch,
  EmptyBox,
  StatusDot,
  formatClockTime,
  useSwarmTheme,
} from "../theme";

export interface WorkerTranscriptModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentId: string;
  memberName: string | null;
  member?: SwarmMember | null;
  theme: PluginTheme;
  onPrefillComposer?: (text: string) => void;
}

const DEFAULT_TRANSCRIPT_TAIL = 200;

function StepSeparator() {
  return <View style={styles.stepSeparator} />;
}

function formatShortModel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) {
    return "";
  }
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
}

interface ToolCallPillProps {
  toolCall: TranscriptToolCall;
  theme: PluginTheme;
}

function ToolCallPill({ toolCall, theme }: ToolCallPillProps) {
  const st = useSwarmTheme(theme);
  const [expanded, setExpanded] = useState(false);
  const hasArgs = Boolean(toolCall.argsPreview && toolCall.argsPreview.trim().length > 0);

  return (
    <View
      style={[
        styles.toolPillWrap,
        { backgroundColor: st.fill, borderColor: st.line },
      ]}
    >
      <Pressable
        disabled={!hasArgs}
        onPress={() => setExpanded((prev) => !prev)}
        style={styles.toolPillHeader}
      >
        <Icon name="Wrench" size={12} color={st.colors.foregroundMuted} />
        <Text
          style={[
            styles.toolName,
            { color: st.colors.foreground, fontFamily: st.monoFont },
          ]}
          numberOfLines={1}
        >
          {toolCall.name}
        </Text>
        {toolCall.summary ? (
          <Text
            style={[styles.toolSummary, { color: st.colors.foregroundMuted }]}
            numberOfLines={expanded ? undefined : 1}
          >
            {toolCall.summary}
          </Text>
        ) : null}
        {hasArgs ? (
          <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            size={12}
            color={st.colors.foregroundMuted}
          />
        ) : null}
      </Pressable>
      {expanded && hasArgs ? (
        <View style={[styles.toolArgsBox, { borderTopColor: st.line }]}>
          <Text
            selectable
            style={[
              styles.toolArgsText,
              { color: st.colors.foregroundMuted, fontFamily: st.monoFont },
            ]}
          >
            {toolCall.argsPreview}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

interface StepItemProps {
  step: TranscriptStep;
  theme: PluginTheme;
}

function TranscriptStepCard({ step, theme }: StepItemProps) {
  const st = useSwarmTheme(theme);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [systemExpanded, setSystemExpanded] = useState(false);

  const normalizedType = step.type.toUpperCase();
  const timeLabel = formatClockTime(step.timestamp);

  if (normalizedType === "ERROR_MESSAGE" || (step.error && normalizedType !== "PLANNER_RESPONSE")) {
    const errorBody = step.error || step.text || "Step failed";
    return (
      <View
        style={[
          styles.errorCard,
          {
            backgroundColor: st.dangerTint,
            borderColor: st.colors.statusDanger,
          },
        ]}
      >
        <View style={styles.stepMetaRow}>
          <View style={styles.stepMetaLeft}>
            <Icon name="AlertCircle" size={13} color={st.colors.statusDanger} />
            <Text style={[styles.stepKindLabel, { color: st.colors.statusDanger }]}>
              ERROR · #{step.index}
            </Text>
          </View>
          {timeLabel ? (
            <Text style={[styles.stepTime, { color: st.colors.foregroundMuted }]}>
              {timeLabel}
            </Text>
          ) : null}
        </View>
        <Text
          selectable
          style={[
            styles.errorBody,
            { color: st.colors.foreground, fontFamily: st.monoFont },
          ]}
        >
          {errorBody}
        </Text>
      </View>
    );
  }

  if (normalizedType === "USER_INPUT") {
    return (
      <View style={styles.userBubbleOuter}>
        <View
          style={[
            styles.userBubble,
            {
              backgroundColor: st.accentTint,
              borderColor: st.accentBorder,
            },
          ]}
        >
          <View style={styles.stepMetaRow}>
            <Text style={[styles.stepKindLabel, { color: st.colors.accent }]}>
              USER · #{step.index}
            </Text>
            {timeLabel ? (
              <Text style={[styles.stepTime, { color: st.colors.foregroundMuted }]}>
                {timeLabel}
              </Text>
            ) : null}
          </View>
          {step.text ? (
            <Text selectable style={[styles.userText, { color: st.colors.foreground }]}>
              {step.text}
            </Text>
          ) : null}
        </View>
      </View>
    );
  }

  if (normalizedType === "SYSTEM_MESSAGE") {
    const body = step.text ?? "";
    const isLong = body.length > 260;
    const shownText = isLong && !systemExpanded ? `${body.slice(0, 260)}…` : body;
    return (
      <View style={[styles.systemCard, { backgroundColor: st.fill, borderColor: st.line }]}>
        <View style={styles.stepMetaRow}>
          <View style={styles.stepMetaLeft}>
            <Icon name="Terminal" size={12} color={st.colors.foregroundMuted} />
            <Text style={[styles.stepKindLabel, { color: st.colors.foregroundMuted }]}>
              SYSTEM · #{step.index}
            </Text>
          </View>
          {timeLabel ? (
            <Text style={[styles.stepTime, { color: st.colors.foregroundMuted }]}>
              {timeLabel}
            </Text>
          ) : null}
        </View>
        {shownText ? (
          <Text
            selectable
            style={[
              styles.systemText,
              { color: st.colors.foregroundMuted, fontFamily: st.monoFont },
            ]}
          >
            {shownText}
          </Text>
        ) : null}
        {isLong ? (
          <Pressable
            onPress={() => setSystemExpanded((prev) => !prev)}
            style={styles.inlineToggleBtn}
          >
            <Text style={[styles.inlineToggleText, { color: st.colors.accent }]}>
              {systemExpanded ? "Show less" : "Show full system message"}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  if (normalizedType === "PLANNER_RESPONSE") {
    const hasThinking = Boolean(step.thinking && step.thinking.trim().length > 0);
    const thinkingPreview = hasThinking
      ? step.thinking!.replace(/\s+/g, " ").trim().slice(0, 90)
      : "";
    const toolCalls = step.toolCalls ?? [];
    const hasStatusPill =
      step.status &&
      step.status.toUpperCase() !== "DONE" &&
      step.status.toUpperCase() !== "COMPLETE";

    return (
      <View
        style={[
          styles.plannerCard,
          { backgroundColor: st.colors.surface1, borderColor: st.colors.border },
        ]}
      >
        <View style={styles.stepMetaRow}>
          <View style={styles.stepMetaLeft}>
            <Text style={[styles.stepKindLabel, { color: st.colors.foreground }]}>
              ASSISTANT · #{step.index}
            </Text>
            {hasStatusPill ? (
              <Badge
                label={step.status.toLowerCase()}
                theme={theme}
                tone={step.status.toUpperCase().includes("ERR") ? "danger" : "warning"}
              />
            ) : null}
          </View>
          {timeLabel ? (
            <Text style={[styles.stepTime, { color: st.colors.foregroundMuted }]}>
              {timeLabel}
            </Text>
          ) : null}
        </View>

        {hasThinking ? (
          <View style={[styles.thinkingBox, { backgroundColor: st.field, borderColor: st.line }]}>
            <Pressable
              onPress={() => setThinkingOpen((prev) => !prev)}
              style={styles.thinkingHeader}
            >
              <Icon
                name={thinkingOpen ? "ChevronDown" : "ChevronRight"}
                size={13}
                color={st.colors.foregroundMuted}
              />
              <Icon name="Brain" size={12} color={st.colors.foregroundMuted} />
              <Text style={[styles.thinkingLabel, { color: st.colors.foregroundMuted }]}>
                Thinking
              </Text>
              {!thinkingOpen && thinkingPreview ? (
                <Text
                  style={[styles.thinkingPreview, { color: st.faint }]}
                  numberOfLines={1}
                >
                  {thinkingPreview}
                </Text>
              ) : null}
            </Pressable>
            {thinkingOpen ? (
              <Text
                selectable
                style={[styles.thinkingBody, { color: st.colors.foregroundMuted }]}
              >
                {step.thinking}
              </Text>
            ) : null}
          </View>
        ) : null}

        {toolCalls.length > 0 ? (
          <View style={styles.toolList}>
            {toolCalls.map((tc, idx) => (
              <ToolCallPill key={`${step.index}-${tc.name}-${idx}`} toolCall={tc} theme={theme} />
            ))}
          </View>
        ) : null}

        {step.text && step.text.trim().length > 0 ? (
          <View style={styles.markdownWrap}>
            <Markdown>{step.text}</Markdown>
          </View>
        ) : null}

        {step.error ? (
          <View
            style={[
              styles.inlineError,
              { backgroundColor: st.dangerTint, borderLeftColor: st.colors.statusDanger },
            ]}
          >
            <Text
              selectable
              style={[
                styles.errorBody,
                { color: st.colors.statusDanger, fontFamily: st.monoFont },
              ]}
            >
              {step.error}
            </Text>
          </View>
        ) : null}
      </View>
    );
  }

  // Fallback for GENERIC / tool-result or other transcript step types
  const genericBody = step.text ?? "";
  const isLongGeneric = genericBody.length > 260;
  const shownGeneric = isLongGeneric && !systemExpanded ? `${genericBody.slice(0, 260)}…` : genericBody;
  return (
    <View style={[styles.systemCard, { backgroundColor: st.field, borderColor: st.line }]}>
      <View style={styles.stepMetaRow}>
        <View style={styles.stepMetaLeft}>
          <Text style={[styles.stepKindLabel, { color: st.colors.foregroundMuted }]}>
            {step.type || "STEP"} · #{step.index}
          </Text>
          {step.status ? <Badge label={step.status.toLowerCase()} theme={theme} /> : null}
        </View>
        {timeLabel ? (
          <Text style={[styles.stepTime, { color: st.colors.foregroundMuted }]}>
            {timeLabel}
          </Text>
        ) : null}
      </View>
      {step.toolCalls && step.toolCalls.length > 0 ? (
        <View style={styles.toolList}>
          {step.toolCalls.map((tc, idx) => (
            <ToolCallPill key={`${step.index}-${tc.name}-${idx}`} toolCall={tc} theme={theme} />
          ))}
        </View>
      ) : null}
      {shownGeneric ? (
        <Text
          selectable
          style={[
            styles.systemText,
            { color: st.colors.foregroundMuted, fontFamily: st.monoFont },
          ]}
        >
          {shownGeneric}
        </Text>
      ) : null}
      {isLongGeneric ? (
        <Pressable
          onPress={() => setSystemExpanded((prev) => !prev)}
          style={styles.inlineToggleBtn}
        >
          <Text style={[styles.inlineToggleText, { color: st.colors.accent }]}>
            {systemExpanded ? "Show less" : "Show more"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

interface WorkerTranscriptBodyProps {
  agentId: string;
  memberName: string;
  member?: SwarmMember | null;
  theme: PluginTheme;
  onClose: () => void;
  onPrefillComposer?: (text: string) => void;
}

function WorkerTranscriptBody({
  agentId,
  memberName,
  member,
  theme,
  onClose,
  onPrefillComposer,
}: WorkerTranscriptBodyProps) {
  const st = useSwarmTheme(theme);
  const toast = useToast();
  const listRef = useRef<NativeFlatList<TranscriptStep> | null>(null);

  const [transcript, setTranscript] = useState<SwarmMemberTranscriptEvent | null>(null);
  const [follow, setFollow] = useState(true);
  const [showLatestBtn, setShowLatestBtn] = useState(false);
  const initialScrolledRef = useRef(false);
  const prevStepCountRef = useRef(0);

  const handleEvent = useCallback((event: SwarmMemberTranscriptEvent) => {
    setTranscript(event);
  }, []);

  const subState = useSubscription(
    swarmMemberTranscriptSub,
    { agentId, memberName, tail: DEFAULT_TRANSCRIPT_TAIL },
    handleEvent,
  );

  const steps = transcript?.steps ?? [];
  const totalSteps = transcript?.totalSteps ?? member?.steps ?? steps.length;
  const conversationId = transcript?.conversationId || member?.conversationId || "";
  const effectiveStatus = member?.status || transcript?.status || "waiting";
  const shortModel = member?.model ? formatShortModel(member.model) : "";
  const showRoleBadge = Boolean(member?.role && member.role !== "worker");

  useEffect(() => {
    if (steps.length === 0) {
      return;
    }
    const grew = steps.length !== prevStepCountRef.current;
    prevStepCountRef.current = steps.length;
    if (!follow) {
      return;
    }
    if (!initialScrolledRef.current || grew) {
      const animated = initialScrolledRef.current;
      initialScrolledRef.current = true;
      const timer = setTimeout(() => {
        listRef.current?.scrollToEnd({ animated });
      }, 40);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [steps.length, follow]);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    const scrollable = contentSize.height > layoutMeasurement.height + 40;
    const nearBottom = distanceFromBottom < 80;
    setShowLatestBtn(scrollable && !nearBottom);
    if (initialScrolledRef.current && scrollable && !nearBottom) {
      setFollow(false);
    }
  }, []);

  const jumpToLatest = useCallback(() => {
    setFollow(true);
    setShowLatestBtn(false);
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const handleCopyConvId = useCallback(() => {
    if (!conversationId) {
      return;
    }
    void copyText(conversationId)
      .then(() => toast.show("Copied conversation ID", { variant: "success" }))
      .catch(() => toast.error("Failed to copy conversation ID"));
  }, [conversationId, toast]);

  const handleMention = useCallback(() => {
    if (!onPrefillComposer) {
      return;
    }
    onPrefillComposer(`@${memberName} `);
    onClose();
  }, [memberName, onClose, onPrefillComposer]);

  return (
    <View style={[styles.bodyRoot, { backgroundColor: st.colors.surface0 }]}>
      <View style={[styles.headerBar, { borderBottomColor: st.line, backgroundColor: st.colors.surface1 }]}>
        <View style={styles.headerTopRow}>
          <View style={styles.headerMetaLeft}>
            <StatusDot status={effectiveStatus} theme={theme} size={8} />
            <Text style={[styles.headerName, { color: st.colors.foreground }]} numberOfLines={1}>
              {memberName}
            </Text>
            {showRoleBadge && member?.role ? (
              <Badge
                label={member.role}
                theme={theme}
                tone={member.role === "coordinator" ? "accent" : "neutral"}
              />
            ) : null}
            {shortModel ? <Badge label={shortModel} theme={theme} mono /> : null}
            <Badge
              label={
                subState.status === "live"
                  ? "live"
                  : subState.status === "connecting"
                    ? "connecting"
                    : subState.status
              }
              theme={theme}
              tone={
                subState.status === "live"
                  ? "success"
                  : subState.status === "error"
                    ? "danger"
                    : "neutral"
              }
            />
          </View>

          <View style={styles.headerActions}>
            <CompactSwitch
              value={follow}
              onValueChange={(next) => {
                setFollow(next);
                if (next) {
                  setShowLatestBtn(false);
                  listRef.current?.scrollToEnd({ animated: true });
                }
              }}
              label="Follow"
              theme={theme}
            />
            {conversationId ? (
              <Pressable
                onPress={handleCopyConvId}
                accessibilityRole="button"
                accessibilityLabel="Copy conversation ID"
                style={({ pressed }) => [
                  styles.headerBtn,
                  { backgroundColor: pressed ? st.fillStrong : st.fill },
                ]}
              >
                <Icon name="Copy" size={12} color={st.colors.foreground} />
                <Text style={[styles.headerBtnText, { color: st.colors.foreground }]}>
                  Copy ID
                </Text>
              </Pressable>
            ) : null}
            {onPrefillComposer ? (
              <Pressable
                onPress={handleMention}
                accessibilityRole="button"
                accessibilityLabel={`Mention ${memberName}`}
                style={({ pressed }) => [
                  styles.headerBtn,
                  { backgroundColor: pressed ? st.fillStrong : st.fill },
                ]}
              >
                <Text style={[styles.headerBtnText, { color: st.colors.foreground }]}>
                  @{memberName}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        <View style={styles.headerSubRow}>
          <Text style={[styles.headerSubText, { color: st.colors.foregroundMuted }]}>
            {totalSteps > steps.length
              ? `Showing latest ${steps.length} of ${totalSteps} steps`
              : `${totalSteps} ${totalSteps === 1 ? "step" : "steps"}`}
          </Text>
          {conversationId ? (
            <Text
              style={[
                styles.headerSubText,
                { color: st.faint, fontFamily: st.monoFont },
              ]}
              numberOfLines={1}
            >
              {conversationId}
            </Text>
          ) : null}
        </View>
      </View>

      {subState.status === "error" ? (
        <View style={[styles.bannerError, { backgroundColor: st.dangerTint }]}>
          <Icon name="AlertCircle" size={14} color={st.colors.statusDanger} />
          <Text style={[styles.bannerErrorText, { color: st.colors.statusDanger }]}>
            {subState.error.message || "Failed to stream member transcript"}
          </Text>
        </View>
      ) : null}

      {transcript?.error ? (
        <View style={[styles.bannerError, { backgroundColor: st.warningTint }]}>
          <Icon name="AlertTriangle" size={14} color={st.colors.statusWarning} />
          <Text style={[styles.bannerErrorText, { color: st.colors.statusWarning }]}>
            {transcript.error}
          </Text>
        </View>
      ) : null}

      {!transcript && subState.status === "connecting" ? (
        <View style={styles.loadingWrap}>
          <Loading />
        </View>
      ) : steps.length === 0 ? (
        <EmptyBox
          icon="FileText"
          title="No transcript steps yet"
          body="This worker's live transcript will stream here as soon as its first step is recorded."
          theme={theme}
        />
      ) : (
        <View style={styles.feedWrap}>
          <FlatList
            ref={listRef}
            data={steps}
            keyExtractor={(item, idx) => `${item.index}-${item.type}-${idx}`}
            renderItem={({ item }) => <TranscriptStepCard step={item} theme={theme} />}
            contentContainerStyle={styles.stepsContent}
            onScroll={handleScroll}
            scrollEventThrottle={120}
            ItemSeparatorComponent={StepSeparator}
          />
          {showLatestBtn ? (
            <Pressable
              onPress={jumpToLatest}
              accessibilityRole="button"
              accessibilityLabel="Jump to latest step"
              style={({ pressed }) => [
                styles.latestFab,
                {
                  backgroundColor: pressed ? st.colors.surface2 : st.colors.surface1,
                  borderColor: st.colors.border,
                },
              ]}
            >
              <Icon name="ArrowDown" size={13} color={st.colors.foreground} />
              <Text style={[styles.latestFabText, { color: st.colors.foreground }]}>Latest</Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </View>
  );
}

export function WorkerTranscriptModal({
  open,
  onOpenChange,
  agentId,
  memberName,
  member,
  theme,
  onPrefillComposer,
}: WorkerTranscriptModalProps) {
  const isOpen = open && Boolean(memberName);
  const title = memberName ? `Transcript · ${memberName}` : "Worker Transcript";

  return (
    <Modal
      open={isOpen}
      onOpenChange={onOpenChange}
      title={title}
      icon={<Icon name="FileText" size={16} color={theme.colors.foreground} />}
    >
      <Modal.Content scrollable={false} style={styles.modalContent}>
        {isOpen && memberName ? (
          <WorkerTranscriptBody
            key={`${agentId}:${memberName}`}
            agentId={agentId}
            memberName={memberName}
            member={member}
            theme={theme}
            onClose={() => onOpenChange(false)}
            onPrefillComposer={onPrefillComposer}
          />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modalContent: {
    flex: 1,
    width: "100%",
    padding: 0,
  },
  bodyRoot: {
    flex: 1,
    width: "100%",
    minHeight: 360,
  },
  headerBar: {
    width: "100%",
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 6,
  },
  headerTopRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  headerMetaLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 1,
  },
  headerName: {
    fontSize: 14,
    fontWeight: "600",
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  headerBtn: {
    height: 26,
    paddingHorizontal: 9,
    borderRadius: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  headerBtnText: {
    fontSize: 12,
    fontWeight: "500",
  },
  headerSubRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  headerSubText: {
    fontSize: 11,
    flexShrink: 1,
  },
  bannerError: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  bannerErrorText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  loadingWrap: {
    flex: 1,
    width: "100%",
    minHeight: 240,
  },
  feedWrap: {
    flex: 1,
    width: "100%",
    position: "relative",
  },
  stepsContent: {
    width: "100%",
    padding: 14,
    paddingBottom: 40,
  },
  stepSeparator: {
    height: 10,
  },
  stepMetaRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  stepMetaLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  stepKindLabel: {
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.3,
  },
  stepTime: {
    fontSize: 11,
    flexShrink: 0,
  },
  userBubbleOuter: {
    width: "100%",
    alignItems: "flex-end",
  },
  userBubble: {
    width: "92%",
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 6,
  },
  userText: {
    fontSize: 13,
    lineHeight: 19,
  },
  plannerCard: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 8,
    padding: 11,
    gap: 8,
  },
  thinkingBox: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 6,
    gap: 6,
  },
  thinkingHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  thinkingLabel: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 0,
  },
  thinkingPreview: {
    fontSize: 11,
    flex: 1,
  },
  thinkingBody: {
    fontSize: 12,
    lineHeight: 17,
    paddingTop: 2,
  },
  toolList: {
    width: "100%",
    gap: 5,
  },
  toolPillWrap: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 6,
    overflow: "hidden",
  },
  toolPillHeader: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  toolName: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 0,
  },
  toolSummary: {
    flex: 1,
    fontSize: 12,
  },
  toolArgsBox: {
    width: "100%",
    borderTopWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  toolArgsText: {
    fontSize: 11,
    lineHeight: 16,
  },
  markdownWrap: {
    width: "100%",
  },
  errorCard: {
    width: "100%",
    borderLeftWidth: 3,
    borderRadius: 6,
    padding: 10,
    gap: 6,
  },
  inlineError: {
    width: "100%",
    borderLeftWidth: 2.5,
    borderRadius: 4,
    padding: 8,
  },
  errorBody: {
    fontSize: 12,
    lineHeight: 17,
  },
  systemCard: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 6,
    padding: 9,
    gap: 5,
  },
  systemText: {
    fontSize: 11,
    lineHeight: 16,
  },
  inlineToggleBtn: {
    alignSelf: "flex-start",
    paddingVertical: 2,
  },
  inlineToggleText: {
    fontSize: 11,
    fontWeight: "500",
  },
  latestFab: {
    position: "absolute",
    right: 16,
    bottom: 16,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: 15,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  latestFabText: {
    fontSize: 12,
    fontWeight: "500",
  },
});
