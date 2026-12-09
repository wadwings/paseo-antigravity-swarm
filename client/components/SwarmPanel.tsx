import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useComposers,
  useRpc,
  useSettings,
  useSubscription,
  type PluginAgentPanelProps,
  type PluginClientContext,
  type PluginSubscriptionState,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  swarmMessagesPageRpc,
  swarmWatchSub,
  type SwarmMessage,
  type SwarmSnapshot,
} from "../../shared/contracts";
import {
  DEFAULT_SWARM_SETTINGS,
  SWARM_SETTINGS,
  parsePollIntervalMs,
} from "../../shared/settings";
import {
  consumePendingSwarmTab,
  subscribePendingSwarmTab,
  updateAgentSwarmStatusFromSnapshot,
  updateCachedSwarmSettings,
  type SwarmTabKey,
} from "../chrome";
import { EmptyBox, formatRelativeTime, useSwarmTheme } from "../theme";
import { BoardTab } from "./BoardTab";
import { GraphTab } from "./GraphTab";
import { MembersTab } from "./MembersTab";
import { OverviewTab } from "./OverviewTab";
import { RawTab } from "./RawTab";
import { WorkerTranscriptModal } from "./WorkerTranscriptModal";

const DEFAULT_TAIL = 200;
const PAGE_SIZE = 200;

interface WatcherBridgeProps {
  agentId: string;
  pollIntervalMs: number;
  onSnapshot: (snapshot: SwarmSnapshot) => void;
  onStateChange: (state: PluginSubscriptionState) => void;
}

function SwarmWatcherBridge({
  agentId,
  pollIntervalMs,
  onSnapshot,
  onStateChange,
}: WatcherBridgeProps) {
  const input = useMemo(
    () => ({ agentId, tail: DEFAULT_TAIL, pollIntervalMs }),
    [agentId, pollIntervalMs],
  );
  const state = useSubscription(swarmWatchSub, input, onSnapshot);

  useEffect(() => {
    onStateChange(state);
  }, [state, onStateChange]);

  return null;
}

function isTabKey(value: unknown): value is SwarmTabKey {
  return (
    value === "overview" ||
    value === "board" ||
    value === "members" ||
    value === "graph" ||
    value === "raw"
  );
}

function readPersistedTab(state: unknown): SwarmTabKey | null {
  if (!state || typeof state !== "object") return null;
  const candidate = (state as Record<string, unknown>).activeTab;
  return isTabKey(candidate) ? candidate : null;
}

function countViewAttention(snapshot: SwarmSnapshot): number {
  const raw = snapshot.view?.json?.attention;
  return Array.isArray(raw) ? raw.length : 0;
}

function mergeMessages(
  earlier: readonly SwarmMessage[],
  live: readonly SwarmMessage[],
): SwarmMessage[] {
  if (earlier.length === 0) return [...live];
  const bySeq = new Map<number, SwarmMessage>();
  for (const msg of earlier) {
    bySeq.set(msg.seq, msg);
  }
  for (const msg of live) {
    bySeq.set(msg.seq, msg);
  }
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

export interface SwarmPanelExtraProps {
  client?: PluginClientContext;
}

export function SwarmPanel(props: PluginAgentPanelProps & SwarmPanelExtraProps) {
  const { workspaceId, params, theme, layout, tab, client } = props;
  const agentId = params?.agentId ?? props.agentId;
  const compact = layout.compact;
  const st = useSwarmTheme(theme);
  const toast = useToast();

  const settingsState = useSettings(SWARM_SETTINGS);
  const composers = useComposers({ agentId });
  const fetchMessagesPage = useRpc(swarmMessagesPageRpc);

  const settings =
    settingsState.status === "ready" ? settingsState.values : DEFAULT_SWARM_SETTINGS;

  useEffect(() => {
    if (settingsState.status === "ready") {
      updateCachedSwarmSettings(settingsState.values);
    }
  }, [settingsState]);

  const pollIntervalMs = parsePollIntervalMs(settings.pollIntervalMs);

  const [watchNonce, setWatchNonce] = useState(0);
  const [subState, setSubState] = useState<PluginSubscriptionState>({ status: "connecting" });
  const [liveSnapshot, setLiveSnapshot] = useState<SwarmSnapshot | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Tick relative timestamps while a swarm is displayed
  useEffect(() => {
    if (!liveSnapshot?.hasSwarm) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 15_000);
    return () => {
      clearInterval(timer);
    };
  }, [liveSnapshot?.hasSwarm]);

  // Paginated earlier board history merged with live tail
  const [earlierMessages, setEarlierMessages] = useState<SwarmMessage[]>([]);
  const [earlierOffset, setEarlierOffset] = useState<number | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [loadingAllHistory, setLoadingAllHistory] = useState(false);
  const paginationSwarmRef = useRef<string | null>(null);
  const prevLiveMessagesRef = useRef<SwarmMessage[]>([]);
  const earlierInFlightRef = useRef(false);

  // Tab navigation + cross-tab interactions
  const initialHint = useMemo(
    () => consumePendingSwarmTab(agentId) ?? readPersistedTab(tab.state),
    // Only evaluate once on mount / agent change
    [agentId],
  );
  const [activeTab, setActiveTab] = useState<SwarmTabKey>(initialHint ?? "board");
  const [userPickedTab, setUserPickedTab] = useState<boolean>(initialHint !== null);
  const [selectedMemberName, setSelectedMemberName] = useState<string | null>(null);
  const [focusSeq, setFocusSeq] = useState<{ seq: number; nonce: number } | null>(null);

  // Reset per-agent state if panel params change to a different agent
  useEffect(() => {
    setLiveSnapshot(null);
    setEarlierMessages([]);
    setEarlierOffset(null);
    setSelectedMemberName(null);
    setFocusSeq(null);
    paginationSwarmRef.current = null;
    prevLiveMessagesRef.current = [];
    const hint = consumePendingSwarmTab(agentId) ?? readPersistedTab(tab.state);
    setActiveTab(hint ?? "board");
    setUserPickedTab(hint !== null);
  }, [agentId]);

  // Listen for `/swarm-board <tab>` commands targeting an already-open panel
  useEffect(() => {
    return subscribePendingSwarmTab((targetAgentId, requestedTab) => {
      if (targetAgentId !== agentId) return;
      consumePendingSwarmTab(agentId);
      setActiveTab(requestedTab);
      setUserPickedTab(true);
      tab.setState({ activeTab: requestedTab });
    });
  }, [agentId, tab]);

  const handleSnapshot = useCallback(
    (next: SwarmSnapshot) => {
      const prevLive = prevLiveMessagesRef.current;
      prevLiveMessagesRef.current = next.messages;
      setLiveSnapshot(next);
      setNowMs(Date.now());
      updateAgentSwarmStatusFromSnapshot(agentId, workspaceId, next);

      const swarmKey = next.swarmId ?? next.conversationId ?? null;
      if (paginationSwarmRef.current !== swarmKey || next.messagesOffset === 0) {
        paginationSwarmRef.current = swarmKey;
        setEarlierMessages([]);
        setEarlierOffset(null);
      } else {
        // Preserve already-fetched history plus both the previous and incoming live
        // tails so sliding-window eviction never drops boundary messages.
        setEarlierMessages((prev) =>
          prev.length > 0
            ? mergeMessages(mergeMessages(prev, prevLive), next.messages)
            : prev,
        );
      }
    },
    [agentId, workspaceId],
  );

  const mergedSnapshot = useMemo<SwarmSnapshot | null>(() => {
    if (!liveSnapshot) return null;
    if (earlierMessages.length === 0 && earlierOffset === null) {
      return liveSnapshot;
    }
    const combined = mergeMessages(earlierMessages, liveSnapshot.messages);
    const nextOffset =
      earlierOffset !== null
        ? Math.min(earlierOffset, liveSnapshot.messagesOffset)
        : liveSnapshot.messagesOffset;
    return {
      ...liveSnapshot,
      messages: combined,
      messagesOffset: Math.max(0, nextOffset),
    };
  }, [liveSnapshot, earlierMessages, earlierOffset]);

  const hasOverview = Boolean(
    mergedSnapshot?.hasSwarm &&
      (mergedSnapshot.plan ||
        mergedSnapshot.view?.exists ||
        mergedSnapshot.frames.length > 0 ||
        mergedSnapshot.systemAttention.length > 0),
  );

  // Auto-select Overview on initial load if available and user has not manually chosen a tab
  useEffect(() => {
    if (!mergedSnapshot?.hasSwarm) return;
    if (!userPickedTab && hasOverview && activeTab !== "overview") {
      setActiveTab("overview");
    }
  }, [mergedSnapshot?.hasSwarm, hasOverview, userPickedTab, activeTab]);

  // Ensure active tab stays valid if settings or overview visibility change
  useEffect(() => {
    if (activeTab === "overview" && !hasOverview) {
      setActiveTab("board");
    } else if (activeTab === "graph" && !settings.showGraphTab) {
      setActiveTab("board");
    } else if (activeTab === "raw" && !settings.showRawTab) {
      setActiveTab("board");
    }
  }, [activeTab, hasOverview, settings.showGraphTab, settings.showRawTab]);

  const selectTab = useCallback(
    (next: SwarmTabKey) => {
      setActiveTab(next);
      setUserPickedTab(true);
      tab.setState({ activeTab: next });
    },
    [tab],
  );

  const handleRefresh = useCallback(() => {
    setWatchNonce((n) => n + 1);
  }, []);

  const handleLoadEarlier = useCallback(
    async (fromSeq?: number): Promise<boolean> => {
      if (!mergedSnapshot || mergedSnapshot.messagesOffset <= 0) return false;
      if (earlierInFlightRef.current) return false;

      earlierInFlightRef.current = true;
      setLoadingEarlier(true);
      const requestSwarmKey = paginationSwarmRef.current;
      const seedMessages = mergedSnapshot.messages;
      try {
        const before = mergedSnapshot.messagesOffset;
        const page = await fetchMessagesPage({
          agentId,
          before,
          limit: PAGE_SIZE,
          fromSeq,
        });
        if (paginationSwarmRef.current !== requestSwarmKey) return false;
        if (page.messages.length > 0 || page.offset < before) {
          setEarlierMessages((prev) =>
            mergeMessages(page.messages, mergeMessages(prev, seedMessages)),
          );
          setEarlierOffset((prev) => (prev === null ? page.offset : Math.min(prev, page.offset)));
        }
        return page.messages.length > 0 || page.offset < before;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        toast.error(`Failed to load earlier posts: ${message}`);
        return false;
      } finally {
        earlierInFlightRef.current = false;
        setLoadingEarlier(false);
      }
    },
    [agentId, fetchMessagesPage, mergedSnapshot, toast],
  );

  const handleLoadAllHistory = useCallback(async () => {
    if (!mergedSnapshot || mergedSnapshot.messagesOffset <= 0) return;
    if (earlierInFlightRef.current) return;

    earlierInFlightRef.current = true;
    setLoadingAllHistory(true);
    setLoadingEarlier(true);
    const requestSwarmKey = paginationSwarmRef.current;
    const seedMessages = mergedSnapshot.messages;
    try {
      let before = mergedSnapshot.messagesOffset;
      let accumulated: SwarmMessage[] = [];
      let safety = 0;
      while (before > 0 && safety < 25) {
        safety += 1;
        const page = await fetchMessagesPage({
          agentId,
          before,
          limit: 500,
        });
        if (paginationSwarmRef.current !== requestSwarmKey) return;
        if (page.messages.length > 0) {
          accumulated = mergeMessages(page.messages, accumulated);
        }
        if (page.offset >= before) break;
        before = page.offset;
      }
      if (paginationSwarmRef.current !== requestSwarmKey) return;
      if (accumulated.length > 0 || before < mergedSnapshot.messagesOffset) {
        setEarlierMessages((prev) =>
          mergeMessages(accumulated, mergeMessages(prev, seedMessages)),
        );
        setEarlierOffset((prev) => (prev === null ? before : Math.min(prev, before)));
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`Failed to load board history: ${message}`);
    } finally {
      earlierInFlightRef.current = false;
      setLoadingAllHistory(false);
      setLoadingEarlier(false);
    }
  }, [agentId, fetchMessagesPage, mergedSnapshot, toast]);

  const handleSelectMember = useCallback((memberName: string) => {
    if (!memberName) return;
    setSelectedMemberName(memberName);
  }, []);

  const handleJumpToSeq = useCallback(
    (seq: number) => {
      selectTab("board");
      setFocusSeq({ seq, nonce: Date.now() });
    },
    [selectTab],
  );

  const handlePrefillComposer = useCallback(
    (text: string) => {
      const composer = composers[0] ?? client?.composers({ agentId })[0];
      if (composer) {
        const existing = composer.prompt;
        const nextPrompt =
          existing.trim().length === 0
            ? text
            : `${existing}${existing.endsWith(" ") || existing.endsWith("\n") ? "" : "\n"}${text}`;
        composer.setPrompt(nextPrompt);
        void composer
          .focus({
            selection: { start: nextPrompt.length, end: nextPrompt.length },
          })
          .catch(() => {
            // Focus may be rejected if composer tab isn't mounted yet.
          });
        toast.show("Prefilled coordinator composer", { variant: "success" });
        return;
      }

      void copyText(text)
        .then(() => {
          toast.show("Copied prompt to clipboard (composer unavailable)", {
            variant: "info",
          });
        })
        .catch(() => {
          toast.error("Composer unavailable and clipboard copy failed");
        });
    },
    [agentId, client, composers, toast],
  );

  const selectedMember = useMemo(
    () =>
      selectedMemberName && mergedSnapshot
        ? (mergedSnapshot.members.find((m) => m.name === selectedMemberName) ?? null)
        : null,
    [mergedSnapshot, selectedMemberName],
  );

  const overviewBadgeCount = mergedSnapshot
    ? mergedSnapshot.systemAttention.length + countViewAttention(mergedSnapshot)
    : 0;
  const taskWorkerCount = mergedSnapshot
    ? mergedSnapshot.members.filter((m) => !m.roleWorker).length
    : 0;

  const tabs = useMemo<
    Array<{ key: SwarmTabKey; label: string; count?: number; alertBadge?: number }>
  >(() => {
    const items: Array<{
      key: SwarmTabKey;
      label: string;
      count?: number;
      alertBadge?: number;
    }> = [];
    if (hasOverview) {
      items.push({
        key: "overview",
        label: "Overview",
        alertBadge: overviewBadgeCount > 0 ? overviewBadgeCount : undefined,
      });
    }
    items.push({
      key: "board",
      label: "Board",
      count: mergedSnapshot?.totalMessages ?? 0,
    });
    items.push({
      key: "members",
      label: "Members",
      count: taskWorkerCount,
    });
    if (settings.showGraphTab) {
      items.push({ key: "graph", label: "Graph" });
    }
    if (settings.showRawTab) {
      items.push({ key: "raw", label: "Raw" });
    }
    return items;
  }, [
    hasOverview,
    mergedSnapshot?.totalMessages,
    overviewBadgeCount,
    settings.showGraphTab,
    settings.showRawTab,
    taskWorkerCount,
  ]);

  const liveColor =
    subState.status === "live"
      ? st.colors.statusSuccess
      : subState.status === "connecting"
        ? st.colors.statusWarning
        : st.colors.statusDanger;
  const liveLabel =
    subState.status === "live"
      ? "Live"
      : subState.status === "connecting"
        ? "Connecting"
        : "Offline";

  const metaParts = useMemo(() => {
    if (!mergedSnapshot?.hasSwarm) return [];
    const parts: string[] = [
      `${mergedSnapshot.activeCount} working`,
      `${mergedSnapshot.waitingCount} waiting`,
    ];
    if (mergedSnapshot.killedCount > 0) {
      parts.push(`${mergedSnapshot.killedCount} killed`);
    }
    if (mergedSnapshot.lastPostTime) {
      const rel = formatRelativeTime(mergedSnapshot.lastPostTime, nowMs);
      if (rel) parts.push(`last post ${rel}`);
    }
    if (mergedSnapshot.member) {
      parts.push(`you: ${mergedSnapshot.member}`);
    }
    return parts;
  }, [mergedSnapshot, nowMs]);

  return (
    <View style={[styles.root, { backgroundColor: st.colors.surface0 }]}>
      <SwarmWatcherBridge
        key={`${agentId}:${watchNonce}`}
        agentId={agentId}
        pollIntervalMs={pollIntervalMs}
        onSnapshot={handleSnapshot}
        onStateChange={setSubState}
      />

      {/* Initial Loading / Error / Closed */}
      {!mergedSnapshot && subState.status === "connecting" ? (
        <View style={styles.center}>
          <Loading />
        </View>
      ) : !mergedSnapshot && subState.status === "error" ? (
        <View style={styles.center}>
          <EmptyBox
            icon="AlertTriangle"
            title="Unable to watch Swarm"
            body={subState.error.message}
            theme={theme}
            action={{ label: "Retry", onPress: handleRefresh }}
          />
        </View>
      ) : !mergedSnapshot && subState.status === "closed" ? (
        <View style={styles.center}>
          <EmptyBox
            icon="WifiOff"
            title="Swarm stream disconnected"
            body="The live watcher stopped before sending a snapshot."
            theme={theme}
            action={{ label: "Reconnect", onPress: handleRefresh }}
          />
        </View>
      ) : !mergedSnapshot || !mergedSnapshot.hasSwarm ? (
        <View style={styles.emptyRoot}>
          <View
            style={[
              styles.header,
              styles.emptyHeader,
              {
                borderBottomColor: st.line,
                backgroundColor: st.colors.surface0,
                paddingHorizontal: compact ? 12 : 16,
              },
            ]}
          >
            <View style={styles.headerTopRow}>
              <View style={styles.titleGroup}>
                <Icon name="Network" size={15} color={st.colors.foregroundMuted} />
                <Text style={[styles.title, { color: st.colors.foreground }]} numberOfLines={1}>
                  Swarm
                </Text>
                <View style={[styles.livePill, { backgroundColor: st.fill }]}>
                  <View style={[styles.liveDot, { backgroundColor: liveColor }]} />
                  <Text style={[styles.liveText, { color: st.colors.foregroundMuted }]}>
                    {liveLabel}
                  </Text>
                </View>
              </View>
              <Pressable
                onPress={handleRefresh}
                accessibilityLabel="Refresh Swarm status"
                style={({ pressed }) => [
                  styles.refreshBtn,
                  {
                    backgroundColor: pressed ? st.fillHover : st.fill,
                    borderColor: st.line,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={13} color={st.colors.foreground} />
              </Pressable>
            </View>
          </View>
          <View style={styles.center}>
            <EmptyBox
              icon="Network"
              title="No swarm in this conversation"
              body="Run /swarm to start a multi-agent swarm. This panel updates automatically."
              theme={theme}
            />
          </View>
        </View>
      ) : (
        <>
          {/* Sticky Compact Header */}
          <View
            style={[
              styles.header,
              {
                borderBottomColor: st.line,
                backgroundColor: st.colors.surface0,
                paddingHorizontal: compact ? 12 : 16,
              },
            ]}
          >
            <View style={styles.headerTopRow}>
              <View style={styles.titleGroup}>
                <Text style={[styles.title, { color: st.colors.foreground }]} numberOfLines={1}>
                  {mergedSnapshot.title || "Swarm"}
                </Text>
                <View style={[styles.livePill, { backgroundColor: st.fill }]}>
                  <View style={[styles.liveDot, { backgroundColor: liveColor }]} />
                  <Text style={[styles.liveText, { color: st.colors.foregroundMuted }]}>
                    {liveLabel}
                  </Text>
                </View>
              </View>

              <Pressable
                onPress={handleRefresh}
                accessibilityLabel="Refresh Swarm board"
                style={({ pressed }) => [
                  styles.refreshBtn,
                  {
                    backgroundColor: pressed ? st.fillHover : st.fill,
                    borderColor: st.line,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={13} color={st.colors.foreground} />
              </Pressable>
            </View>

            {metaParts.length > 0 ? (
              <Text
                style={[styles.metaLine, { color: st.colors.foregroundMuted }]}
                numberOfLines={1}
              >
                {metaParts.join(" · ")}
              </Text>
            ) : null}

            {/* Underline Tab Bar */}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.tabRow}
            >
              {tabs.map((item) => {
                const selected = item.key === activeTab;
                return (
                  <Pressable
                    key={item.key}
                    onPress={() => selectTab(item.key)}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    style={[
                      styles.tabItem,
                      {
                        borderBottomColor: selected ? st.colors.accent : "transparent",
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.tabLabel,
                        {
                          color: selected ? st.colors.foreground : st.colors.foregroundMuted,
                          fontWeight: selected ? "600" : "500",
                        },
                      ]}
                    >
                      {item.label}
                    </Text>

                    {typeof item.alertBadge === "number" && item.alertBadge > 0 ? (
                      <View
                        style={[
                          styles.alertBadge,
                          { backgroundColor: st.colors.statusDanger },
                        ]}
                      >
                        <Text
                          style={[
                            styles.alertBadgeText,
                            { color: st.colors.accentForeground, fontFamily: st.monoFont },
                          ]}
                        >
                          {item.alertBadge}
                        </Text>
                      </View>
                    ) : typeof item.count === "number" ? (
                      <View style={[styles.countBadge, { backgroundColor: st.fill }]}>
                        <Text
                          style={[
                            styles.countBadgeText,
                            { color: st.colors.foregroundMuted, fontFamily: st.monoFont },
                          ]}
                        >
                          {item.count}
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>

          {/* Active Tab Content */}
          <View style={styles.body}>
            {activeTab === "overview" && hasOverview ? (
              <OverviewTab
                agentId={agentId}
                snapshot={mergedSnapshot}
                theme={theme}
                compact={compact}
                onSelectMember={handleSelectMember}
                onJumpToSeq={handleJumpToSeq}
                onPrefillComposer={handlePrefillComposer}
              />
            ) : null}

            {activeTab === "board" ? (
              <BoardTab
                snapshot={mergedSnapshot}
                theme={theme}
                compact={compact}
                focusSeq={focusSeq}
                loadingEarlier={loadingEarlier}
                onLoadEarlier={handleLoadEarlier}
                onSelectMember={handleSelectMember}
                onPrefillComposer={handlePrefillComposer}
              />
            ) : null}

            {activeTab === "members" ? (
              <MembersTab
                snapshot={mergedSnapshot}
                theme={theme}
                compact={compact}
                onSelectMember={handleSelectMember}
                onPrefillComposer={handlePrefillComposer}
              />
            ) : null}

            {activeTab === "graph" && settings.showGraphTab ? (
              <GraphTab
                snapshot={mergedSnapshot}
                theme={theme}
                compact={compact}
                onSelectMember={handleSelectMember}
                onJumpToSeq={handleJumpToSeq}
                onLoadAllHistory={handleLoadAllHistory}
                loadingHistory={loadingAllHistory}
              />
            ) : null}

            {activeTab === "raw" && settings.showRawTab ? (
              <RawTab
                agentId={agentId}
                snapshot={mergedSnapshot}
                theme={theme}
                compact={compact}
              />
            ) : null}
          </View>

          {/* Worker Transcript Inspector Modal */}
          <WorkerTranscriptModal
            open={selectedMemberName !== null}
            onOpenChange={(open) => {
              if (!open) setSelectedMemberName(null);
            }}
            agentId={agentId}
            memberName={selectedMemberName}
            member={selectedMember}
            theme={theme}
            onPrefillComposer={handlePrefillComposer}
          />
        </>
      )}
    </View>
  );
}

export function createSwarmPanel(client: PluginClientContext) {
  return function ConnectedSwarmPanel(props: PluginAgentPanelProps) {
    return <SwarmPanel {...props} client={client} />;
  };
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    width: "100%",
  },
  emptyRoot: {
    flex: 1,
    width: "100%",
  },
  center: {
    flex: 1,
    width: "100%",
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  header: {
    width: "100%",
    paddingTop: 10,
    borderBottomWidth: 1,
    gap: 4,
  },
  emptyHeader: {
    paddingBottom: 10,
  },
  headerTopRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 15,
    fontWeight: "700",
    flexShrink: 1,
  },
  livePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    flexShrink: 0,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  liveText: {
    fontSize: 11,
    fontWeight: "600",
  },
  refreshBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  metaLine: {
    fontSize: 12,
    lineHeight: 16,
  },
  tabRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingTop: 4,
  },
  tabItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 8,
    borderBottomWidth: 2,
  },
  tabLabel: {
    fontSize: 13,
  },
  countBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
  },
  countBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  alertBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
  },
  alertBadgeText: {
    fontSize: 10,
    fontWeight: "700",
  },
  body: {
    flex: 1,
    width: "100%",
  },
});
